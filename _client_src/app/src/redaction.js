'use strict';
/**
 * 对外产物脱敏（S-02）—— 客户端侧实现。
 *
 * 分享报告、对比报告、Excel 都是**要转发给第三方**的产物。按项目的脱敏铁律：
 * 真机型号 / 设备 ID / 真实包名 / 应用名禁止出现在对外材料中。
 *
 * 此前这里只有 `redactSharedPayload` 一处，且只脱 deviceId / udid，
 * 品牌、型号、真实包名、应用名全部保留；对比包标题印设备名、内联 Excel 完全
 * 未脱敏、公开接口也只清了 owner_uid —— 四处口径不一致。
 *
 * 现在统一口径：
 *   - device.deviceId / device.udid        → 已脱敏
 *   - device.brand / model / name          → 平台级标签（Android 设备 / iOS 设备 / PC 设备）
 *   - device.bundleId                      → com.example.app
 *   - device.appName                       → 示例应用
 *
 * 后端侧对应实现：perfara/backend/redaction.py（公开链接 /api/public/test 用）。
 * 两端的字段分组与占位符由 tools/check_redaction_sync.py 做一致性守卫。
 */

const REDACTED_ID = '已脱敏';
const REDACTED_PACKAGE = 'com.example.app';
const REDACTED_APP_NAME = '示例应用';

/** 字段分组：两端必须完全一致（守卫按名字逐组比对） */
const DEVICE_ID_FIELDS = ['deviceId', 'udid'];
const DEVICE_MODEL_FIELDS = ['brand', 'model', 'name'];
const APP_ID_FIELDS = ['bundleId'];
const APP_NAME_FIELDS = ['appName'];

const PLATFORM_LABELS = { android: 'Android 设备', ios: 'iOS 设备', pc: 'PC 设备' };

/** 平台级标签：不带型号、不带系统版本，避免「型号 + 系统」组合仍可定位到具体机器 */
function platformLabel(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return PLATFORM_LABELS[v] || '未知设备';
}

/**
 * 脱敏设备对象（浅拷贝，不改原对象）。
 * @param {*} device
 * @returns {*} 脱敏后的副本；非对象原样返回
 */
function redactDevice(device) {
  if (!device || typeof device !== 'object' || Array.isArray(device)) return device;
  const out = Object.assign({}, device);
  for (const f of DEVICE_ID_FIELDS) {
    if (out[f]) out[f] = REDACTED_ID;
  }
  const label = platformLabel(out.category || out.platform);
  for (const f of DEVICE_MODEL_FIELDS) {
    if (out[f]) out[f] = label;
  }
  for (const f of APP_ID_FIELDS) {
    if (out[f]) out[f] = REDACTED_PACKAGE;
  }
  for (const f of APP_NAME_FIELDS) {
    if (out[f]) out[f] = REDACTED_APP_NAME;
  }
  return out;
}

/**
 * 分享用 payload 脱敏：只动 device 这一层。
 * perf 数组可能上万点，深拷贝既慢又没必要（真正要脱敏的只有设备身份字段）。
 */
function redactSharedPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const out = Object.assign({}, payload);
  if (payload.device && typeof payload.device === 'object') {
    out.device = redactDevice(payload.device);
  }
  return out;
}

/**
 * 收集设备身份原文，供文本级兜底替换用。
 * 例：原始采样页里某拍带了应用名，汇总页已脱敏但明细页仍会漏出去。
 * @returns {Array<{from: string, to: string}>}
 */
function collectDeviceSecrets(device) {
  if (!device || typeof device !== 'object') return [];
  const label = platformLabel(device.category || device.platform);
  const pairs = [];
  const push = (v, to) => {
    const s = String(v == null ? '' : v).trim();
    if (!s || s.length < 2) return;   // 太短的串（如 'a'）替换会误伤正常文案
    pairs.push({ from: s, to });
  };
  for (const f of DEVICE_ID_FIELDS) push(device[f], REDACTED_ID);
  for (const f of DEVICE_MODEL_FIELDS) push(device[f], label);
  for (const f of APP_ID_FIELDS) push(device[f], REDACTED_PACKAGE);
  for (const f of APP_NAME_FIELDS) push(device[f], REDACTED_APP_NAME);
  // 长的排前面：先替换更具体的串，避免短串先命中把长串切碎
  pairs.sort((a, b) => b.from.length - a.from.length);
  return pairs;
}

/**
 * 对比包元信息脱敏：机型与真实包名都不能出现在对外标题/副标题/文件名里。
 * 机型统一降到平台级标签（Android 设备 / iOS 设备 / PC 设备）。
 *
 * @param {Array} reps 报告元信息数组（原始值）
 * @param {(s: string) => string} escape HTML 转义函数
 * @returns {{title: string, sub: string, appLine: string}}
 */
function buildRedactedCompareMeta(reps, escape) {
  const esc = typeof escape === 'function' ? escape : (s) => String(s == null ? '' : s);
  const list = Array.isArray(reps) ? reps : [];
  const platLabel = (p) => {
    const v = String(p || '').toLowerCase();
    return v === 'android' ? 'Android' : v === 'ios' ? 'iOS' : v === 'pc' ? 'PC' : (p || '—');
  };
  const safe = list.map((r) => ({
    platform: r.platform,
    deviceName: platformLabel(r.platform),
    app: r.app ? REDACTED_PACKAGE : '',
    createdAtLocal: r.createdAtLocal,
    createdAt: r.createdAt,
    id: r.id,
    samples: r.samples,
  }));
  const devs = Array.from(new Set(safe.map((r) => r.deviceName || '未知设备')));
  const apps = Array.from(new Set(safe.map((r) => r.app).filter(Boolean)));
  const title = devs.length === 1
    ? `Perfara 对比报告 · ${devs[0]}`
    : `Perfara 对比报告 · ${devs.slice(0, 2).join(' vs ')}${devs.length > 2 ? ' 等' : ''}`;
  const sub = safe.map((r, i) =>
    `${i + 1}. ${esc(platLabel(r.platform))} · ${esc(r.deviceName || '未知设备')}`
    + ` · ${esc(r.createdAtLocal || r.createdAt || r.id)}`
    + (r.app ? ` · ${esc(r.app)}` : '')
    + (r.samples ? ` · ${r.samples} 个采样` : '')
  ).join('<br>');
  return { title: esc(title), sub, appLine: apps.join('、') };
}

/**
 * 对比包文件名：同样不能带真机型号（文件名会跟着文件一起转发）。
 * @param {Array} reps
 * @returns {string} 机型段
 */
function compareNameDevicePart(reps) {
  const list = Array.isArray(reps) ? reps : [];
  const devs = Array.from(new Set(list.map((r) => platformLabel(r.platform))));
  return devs.length === 1 ? devs[0] : devs.slice(0, 2).join('-') + (devs.length > 2 ? '等' : '');
}


module.exports = {
  REDACTED_ID,
  REDACTED_PACKAGE,
  REDACTED_APP_NAME,
  DEVICE_ID_FIELDS,
  DEVICE_MODEL_FIELDS,
  APP_ID_FIELDS,
  APP_NAME_FIELDS,
  platformLabel,
  redactDevice,
  redactSharedPayload,
  collectDeviceSecrets,
  buildRedactedCompareMeta,
  compareNameDevicePart,
};
