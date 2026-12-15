'use strict';

/**
 * 温度与电池纯算法（从 adb.js 拆出的职责模块）。
 * 口径未变：函数名、常量、阈值与 adb.js 原有实现逐字一致，仅迁出为单一实现源。
 * adb.js 通过 require 引入并在 __algo 中原名 re-export。
 */

function normalizeBatteryVoltageMv(raw) {
  const v = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!isFinite(v) || v <= 0) return null;
  if (v > 100000) return Math.round(v / 1000);   // µV → mV
  if (v < 20)     return Math.round(v * 1000);   // V  → mV
  return Math.round(v);                          // mV
}

/**
 * 电池电流统一成 mA，保留符号（负 = 充电 / 正 = 放电）。
 * unitMicroAmp 由设备自报的 current_max 量级给出；为 null 时用「|v| > 10000」兜底。
 */
function normalizeCurrentMa(raw, unitMicroAmp) {
  const v = typeof raw === 'number' ? raw : parseInt(raw, 10);
  if (!isFinite(v)) return null;
  const ua = unitMicroAmp != null ? !!unitMicroAmp : Math.abs(v) > 10000;
  return ua ? Math.round(v / 100) / 10 : v;
}

/**
 * 解析「dumpsys battery + 三个电流节点」的合并输出（纯函数，便于离线锁定单位换算）。
 * 段标记由 getBatteryInfo 下发的同一条命令写入：---CMAX--- / ---CUA--- / ---CNOW---。
 */
function parseBatteryDump(raw) {
  const text = String(raw || '');
  const seg = (startMark, endMark) => {
    const from = startMark ? text.indexOf(startMark) : 0;
    if (from < 0) return '';
    const begin = startMark ? from + startMark.length : 0;
    const end = endMark ? text.indexOf(endMark, begin) : -1;
    return text.slice(begin, end >= 0 ? end : text.length);
  };
  const out     = seg(null, '---CMAX---');
  const cmaxRaw = seg('---CMAX---', '---CUA---').trim();
  const cuaRaw  = seg('---CUA---', '---CNOW---').trim();
  const cnowRaw = seg('---CNOW---', null).trim();

  // 只匹配行首字段：部分 ROM 会先输出 "Max charging voltage: 5000000"（µV），
  // 不加 ^ 会把它当成电池电压，进而算出荒谬的功耗。
  const get = (k) => {
    const m = out.match(new RegExp(`^\\s*${k}:\\s+([\\d.]+)`, 'm'));
    return m ? parseFloat(m[1]) : null;
  };
  const level = get('level');
  const voltage = normalizeBatteryVoltageMv(get('voltage'));
  // temperature 为十分度 °C
  const tRaw = get('temperature');
  const temperature = (tRaw != null && tRaw > 0) ? Math.round(tRaw) / 10 : null;

  // 电流统一 mA 并保留符号（负 = 充电 / 正 = 放电）。单位不能只看数值猜：
  // 部分机型 current_now=-227、current_max=2000 是 mA，AOSP 标准是 µA。
  // 以设备自报 current_max 的量级为主判据，数值阈值仅兜底。
  let isMicroAmp = null;
  const mx = Math.abs(parseInt(cmaxRaw, 10));
  if (isFinite(mx) && mx > 0) isMicroAmp = mx >= 100000;
  const toMa = (v) => normalizeCurrentMa(v, isMicroAmp);

  let currentNow = null;
  // ① 节点名自带单位：batt_current_ua_now 明确是 µA（三星等）
  if (cuaRaw) {
    const v = parseInt(cuaRaw, 10);
    if (isFinite(v) && v !== 0) currentNow = normalizeCurrentMa(v, true);
  }
  // ② dumpsys battery 的 "current now:"（部分 ROM 会省略该字段）
  if (currentNow == null) {
    const curMatch = out.match(/^\s*current now:\s*(-?\d+)/im);
    if (curMatch) currentNow = toMa(curMatch[1]);
  }
  // ③ sysfs current_now（无 dumpsys 电流字段的机型走这里）
  if (currentNow == null && cnowRaw) currentNow = toMa(cnowRaw);

  // 功耗 mW = |电流 mA| × 电压 mV / 1000；任一输入无效就不编造 0mW
  const power = (currentNow != null && voltage != null)
    ? Math.round(Math.abs(currentNow) * voltage / 1000) : null;

  return { level, voltage, temperature, currentNow, power };
}


const THERMAL_NAME_ALIAS = Object.freeze({
  // 电池 / 机身主值
  BATTERY: 'battery', BAT: 'battery', BATT: 'battery',
  SUBBAT: 'battery', SUBBATRAW: 'battery', BATTERY_TEMP: 'battery',
  // 外壳 / 机身
  SKIN: 'skin', LRB: 'skin', LRF: 'skin', LRP: 'skin',
  SHELL: 'skin', CASE: 'skin', BACK: 'skin', PANEL: 'skin',
  SURFACE: 'skin', BODY: 'skin', BOARD: 'skin', CHASSIS: 'skin',
  // 结温：应用处理器
  CPU: 'cpu', AP: 'cpu', SOC: 'cpu', APSS: 'cpu', MPSS: 'cpu',
  // 结温：GPU
  GPU: 'gpu', GPUTS: 'gpu', GPU0: 'gpu',
  // 其它结温（不冒充机身温度，也不冒充 CPU 结温）
  NPU: 'die', DSP: 'die', CDSP: 'die', ADSP: 'die', MODEM: 'die',
  // 外围器件 / 明确非机身：不进主值
  USB: 'peripheral', USB_PORT: 'peripheral', PA: 'peripheral',
  POWER_AMPLIFIER: 'peripheral', WIFI: 'peripheral', WLAN: 'peripheral',
  CAMERA: 'peripheral', DDR: 'peripheral', PMIC: 'peripheral',
  CHARGER: 'peripheral',
  // BCL 虚拟传感器：单位 mV / mA / %. 不是摄氏度
  BCL_VOLTAGE: 'nonTemp', BCL_CURRENT: 'nonTemp', BCL_PERCENTAGE: 'nonTemp',
});

/**
 * AOSP ThermalHAL mType → 语义类别。
 *   1.0 types.hal: UNKNOWN=-1 CPU=0 GPU=1 BATTERY=2 SKIN=3
 *   2.0 types.hal: 继承 1.0，追加 USB_PORT=4 POWER_AMPLIFIER=5
 *                  BCL_VOLTAGE=6 BCL_CURRENT=7 BCL_PERCENTAGE=8 NPU=9
 * 6/7/8 是电池充电限流虚拟量（mV/mA/%），绝不能当温度 —— 旧版只按
 * 0<v<150 过滤，BCL_PERCENTAGE=80 会被当成 80°C 冒充机身温度。
 * 例外：部分非标准 ROM 用 mType=8 标 BOARD 等真实机身传感器，
 *       若 mName 明确命中别名表，则以 mName 为准（保持老机型兼容）。
 */
const THERMAL_TYPE_CATEGORY = Object.freeze({
  0: 'cpu', 1: 'gpu', 2: 'battery', 3: 'skin',
  4: 'peripheral', 5: 'peripheral',
  6: 'nonTemp', 7: 'nonTemp', 8: 'nonTemp',
  9: 'die',
});

/** 把一条 thermalservice 读数归入语义类别，供主值/分项取值共用。 */
function classifyThermalRow(rawName, type) {
  const key = String(rawName == null ? '' : rawName)
    .trim().toUpperCase().replace(/[^A-Z0-9]/g, '_')
    .replace(/_+/g, '_').replace(/^_|_$/g, '');
  const byName = THERMAL_NAME_ALIAS[key];
  const byType = type == null ? undefined : THERMAL_TYPE_CATEGORY[type];

  if (byType === 'nonTemp') return byName && byName !== 'nonTemp' ? byName : 'nonTemp';
  if (byType) return byType;
  if (byName) return byName;

  // 未知名字的保守兜底：先排除外围/非温度，再认语义关键词。
  if (/(BATT|BATTERY)/.test(key)) return 'battery';
  if (/(SKIN|SHELL|CASE|BACK|SURFACE|CHASSIS|BODY)/.test(key)) return 'skin';
  if (/(CPU|APSS|SOC)/.test(key) || key === 'AP') return 'cpu';
  if (/(GPU)/.test(key)) return 'gpu';
  return 'unknown';
}

/** 芯片结温类传感器：不得作为主温度来源 */
const DIE_TEMP_NAMES = new Set([
  'CPU', 'GPU', 'NPU', 'MODEM', 'DSP', 'BSP', 'CHARGER', 'WIFI', 'WLAN',
  'CAMERA', 'POWER_AMPLIFIER', 'USB', 'DDR', 'PMIC', 'SOC',
]);
/** 机身 / 电池类传感器：主温度只从这里取 */
const BODY_TEMP_NAMES = new Set([
  'SKIN', 'BATTERY', 'BOARD', 'SHELL', 'CASE', 'BACK', 'PANEL', 'SURFACE', 'AMBIENT',
]);

const _r1 = (v) => Math.round(v * 10) / 10;
const _avgRows = (rows) => rows.reduce((s, r) => s + r.value, 0) / rows.length;

/** FIX-09 的设备端脚本：head -v 一次读全部 zone 的 type 与 temp（仅 1 次 fork） */
function buildThermalSysfsScript() {
  return 'head -v -c 256 /sys/class/thermal/thermal_zone*/type '
    + '/sys/class/thermal/thermal_zone*/temp 2>/dev/null';
}

/**
 * FIX-09：解析 head -v 的多文件输出，把每个 thermal_zone 的 type 与 temp 配对。
 *
 * glob 展开按字母序：每个 zone 的 temp 节在 type 节**之前**（'temp' < 'type'），
 * 每个节头是 `==> 路径 <==`，节内容 1 行（-c 256 足够）。按「同 zone 号的
 * temp 节 + type 节」配对，绝不按出现顺序串位。
 * 超量程 / 负温 / 异常单位经 normalizeThermalSysfsTemp 过滤（不猜）。
 * 抽成纯函数供离线用例锁定配对正确性。
 * @returns {Array<{name:string, value:number}>}
 */
function parseThermalSysfsDump(out) {
  const sections = [];
  let cur = null;
  for (const line of String(out || '').split('\n')) {
    const t = line.trim();
    const m = /^==>\s+(.+?)\s+<==$/.exec(t);
    if (m) { cur = { path: m[1], text: '' }; sections.push(cur); continue; }
    if (cur && t) cur.text += t + '\n';
  }
  const byZone = new Map();   // zone 目录号 → {tempMs, typeName}
  for (const sec of sections) {
    const mz = /thermal_zone(\d+)\/(type|temp)$/.exec(sec.path);
    if (!mz) continue;
    const entry = byZone.get(mz[1]) || {};
    if (mz[2] === 'temp') {
      const v = normalizeThermalSysfsTemp(sec.text.trim());
      if (v != null) entry.tempMs = v;
    } else {
      entry.typeName = sec.text.trim();
    }
    byZone.set(mz[1], entry);
  }
  const rows = [];
  for (const entry of byZone.values()) {
    if (entry.tempMs == null || !entry.typeName) continue;
    const name = entry.typeName.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    if (!name) continue;
    rows.push({ name, value: entry.tempMs });
  }
  return rows;
}

/**
 * sysfs 热区 temp 节点（thermal_zoneN/temp）的单位并不统一：
 *   标准 Linux thermal sysfs 是**毫摄氏度**（36500 → 36.5°C）；
 *   部分老 ROM / 厂商 HAL 写**十分度**（345 → 34.5°C）；
 *   少数直接写摄氏度（36 → 36°C）。
 * 旧实现只有 `if (v > 1000) v /= 1000`，十分度值 340 既没换算、又被随后的
 * `v < 120` 判为非法丢弃 —— 这类机型整段机身温度都是「无数据」。
 * 按数量级判定（与电池电压同思路），换算后仍落在 (0,120) 才接受。
 */
function normalizeThermalSysfsTemp(raw) {
  const v = typeof raw === 'number' ? raw : parseFloat(raw);
  if (!isFinite(v) || v <= 0) return null;
  let c;
  if (v >= 1000)      c = v / 1000;   // 毫摄氏度（标准 sysfs）
  else if (v >= 100)  c = v / 10;     // 十分度（老 ROM）
  else                c = v;          // 摄氏度
  return (c > 0 && c < 120) ? _r1(c) : null;
}

/**
 * 解析 dumpsys thermalservice。
 * 返回 { main, gpu, cpu, battery, skin, source }：
 *   main    = 机身/电池温度（BATTERY 优先，其次 SKIN），不再取 CPU 结温
 *   source  = battery | skin | body | board | die（die 表示只有结温可读，数值偏高）
 *   cpu/gpu/skin/battery = 各路传感器原始读数，单独返回，不与机身温度混用
 */
function parseThermalService(out) {
  if (!out) return null;
  // HAL 是实时读数；Cached 是上一次采样（实测可低 10°C 以上），仅在无 HAL 时使用
  const halIdx = out.indexOf('Current temperatures from HAL');
  const cachedIdx = out.indexOf('Cached temperatures');
  let section;
  if (halIdx >= 0) section = out.slice(halIdx, cachedIdx > halIdx ? cachedIdx : out.length);
  else if (cachedIdx >= 0) section = out.slice(cachedIdx);
  else section = out;

  const rows = [];
  // FIX-06：mStatus!=0 表示该传感器被系统判定异常 / 停用，必须过滤
  // （真机实测 SKIN mStatus=3 报 53.6°C，比机身主值 43.0 还高，物理关系反常）。
  // 兼容增强：mName 官方明确 "not standardised" —— 放行大小写 / 数字 / 空格，
  // 避免 Samsung 的 AP/BAT/LRB 与国产 ROM 的 "test temperature sensor" 被整行丢弃。
  // mType / mStatus 做成可选：老 ROM 精简格式仍能解析；mStatus 缺省视为 0；
  // mValue=NaN（文档化的无读数哨兵）不匹配数值正则，自然跳过。
  const re = /Temperature\{mValue=([-\d.]+)(?:,\s*mType=(-?\d+))?(?:,\s*mName=([^,}]+?))?(?:,\s*mStatus=(\d+))?\}/g;
  let m;
  while ((m = re.exec(section)) !== null) {
    const v = parseFloat(m[1]);
    const type = m[2] == null ? null : parseInt(m[2], 10);
    const name = (m[3] || '').trim();
    const st = m[4] == null ? 0 : parseInt(m[4], 10);
    if (!isFinite(v) || v <= 0 || v >= 150 || st !== 0) continue;
    rows.push({ value: v, name, type, category: classifyThermalRow(name, type) });
  }

  // ADPF Thermal Status（0 NONE ~ 6 SHUTDOWN）：系统判定的节流等级，
  // 比温度更直接 —— 掉帧归因时「Status>0」就是系统在限频的铁证。
  // 全文找（该行在温度段之外），取不到写 null。
  let status = null;
  const ms = /(?:^|\n)\s*Thermal Status:\s*(\d+)/.exec(String(out));
  if (ms) {
    const s = parseInt(ms[1], 10);
    if (Number.isFinite(s) && s >= 0 && s <= 6) status = s;
  }

  // 冷却设备动作量（cpu_adaptive 等被主动施压的幅度）：mValue 越大限得越狠。
  // 取动作量最大的设备；全部为 0 时也如实返回（value=0 的最大者）。
  let cooling = null;
  const cr = /CoolingDevice\{mValue=(-?[\d.]+),\s*mType=(\d+),\s*mName=([A-Za-z0-9_]+)\}/g;
  while ((m = cr.exec(out)) !== null) {
    const v = parseFloat(m[1]);
    if (!Number.isFinite(v)) continue;
    if (!cooling || v > cooling.value) cooling = { name: m[3], value: v };
  }

  if (!rows.length) {
    // 没有温度行也可能有 Status / Cooling（ROM 只开了部分传感器）：仍返回节流信号
    if (status == null && !cooling) return null;
    return {
      main: null, source: null, gpu: null, cpu: null, battery: null, skin: null,
      thermalStatus: status, coolingName: cooling ? cooling.name : null,
      coolingValue: cooling ? cooling.value : null,
    };
  }

  const rowsOf = (cat) => rows.filter((r) => r.category === cat);
  // 同一语义的多颗传感器（Samsung LRB/LRF/LRP 三颗外壳）取平均，比只取第一颗
  // 更接近整机手感；mStatus!=0 的异常颗已在上面滤掉。
  const skinRows = rowsOf('skin');
  const batteryRows = rowsOf('battery');
  const skin = skinRows.length ? { value: _avgRows(skinRows) } : null;
  const battery = batteryRows.length ? { value: _avgRows(batteryRows) } : null;
  const isRealTemp = (c) => c !== 'cpu' && c !== 'gpu' && c !== 'die'
    && c !== 'peripheral' && c !== 'nonTemp' && c !== 'unknown';
  const bodyRows = rows.filter((r) => isRealTemp(r.category)
    && BODY_TEMP_NAMES.has(r.name) && r.category !== 'skin' && r.category !== 'battery');
  const nonDieRows = rows.filter((r) => isRealTemp(r.category));

  // 电池热敏电阻是真实、稳定、最贴近手感的读数，优先于厂商算法估算的 SKIN
  let main, source;
  if (battery)                { main = battery.value;    source = 'battery'; }
  else if (skin)              { main = skin.value;       source = 'skin'; }
  else if (bodyRows.length)   { main = _avgRows(bodyRows);   source = 'body'; }
  else if (nonDieRows.length) { main = _avgRows(nonDieRows); source = 'board'; }
  // 只有芯片结温可读时不编造「机身温度」：返回 null，交给下一级（电池）兜底，
  // 否则又会复现「手摸不热却 60 多度」。结温仍在 cpu/gpu 字段里完整保留。
  else                        { main = null;                 source = 'die'; }

  const cpuRow = rows.find((r) => r.category === 'cpu');
  const gpuRow = rows.find((r) => r.category === 'gpu');
  const cpu = cpuRow ? { value: cpuRow.value } : null;
  const gpu = gpuRow ? { value: gpuRow.value } : null;
  return {
    main: main == null ? null : _r1(main),
    source,
    gpu: gpu ? _r1(gpu.value) : null,
    cpu: cpu ? _r1(cpu.value) : null,
    battery: battery ? _r1(battery.value) : null,
    skin: skin ? _r1(skin.value) : null,
    thermalStatus: status,
    coolingName: cooling ? cooling.name : null,
    coolingValue: cooling ? cooling.value : null,
  };
}

/**
 * 温度采集：返回 { temperature, tempSource, gpuTemp, cpuTemp, batteryTemp, skinTemp }。
 * temperature 为机身/电池温度（null = 采不到）；cpuTemp / gpuTemp 为芯片结温，
 * skinTemp 为厂商估算的外壳温度，三者互不混用。
 */

module.exports = {
  normalizeBatteryVoltageMv, normalizeCurrentMa, parseBatteryDump,
  THERMAL_NAME_ALIAS, THERMAL_TYPE_CATEGORY, classifyThermalRow,
  buildThermalSysfsScript, parseThermalSysfsDump, normalizeThermalSysfsTemp,
  parseThermalService,
  _r1,
};
