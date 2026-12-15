'use strict';

/**
 * 主进程会话纯工具（从 main.js 拆出的职责模块）。
 * 只依赖 Node 内建 path，无 Electron / IPC / 全局状态；逻辑逐字取自 main.js。
 * main.js 通过解构引入，保持公开行为与静态守卫锚点不变。
 */
const path = require('path');

/**
 * 报告落盘前对采样数组做快照。
 * 之前用 JSON.parse(JSON.stringify(arr)) 深拷贝，长时采集（数千点 × 数十字段）时
 * 这一次「序列化 + 解析」要跑几百毫秒并阻塞主进程。写文件是同步的、采样对象每帧新建
 * 且之后不再改动，因此浅拷贝数组即可，省掉整轮深拷贝。
 */
function snapshotArr(arr) {
  return Array.isArray(arr) ? arr.slice() : [];
}

/**
 * adb 参数白名单校验。
 * deviceId / packageName 从渲染进程经 IPC 到达主进程，途中会被拼进 `adb -s <serial> shell …`：
 * serial 落在 adb 自己的参数位（以 - 开头会被当成选项），包名落在设备端 sh 的命令串里。
 * 设备侧命令已统一走 shellArg 转义，这里再把住主进程入口这一道，越界的输入直接拒掉。
 */
const SAFE_DEVICE_SERIAL = /^[\w][\w.:-]{0,127}$/;
const SAFE_PACKAGE_NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,255}$/u;

function invalidAdbArgs(deviceId, packageName) {
  if (deviceId != null && !SAFE_DEVICE_SERIAL.test(String(deviceId))) {
    return `设备序列号不合法: ${String(deviceId).slice(0, 40)}`;
  }
  if (packageName != null && !SAFE_PACKAGE_NAME.test(String(packageName))) {
    return `包名不合法: ${String(packageName).slice(0, 60)}`;
  }
  return null;
}

/**
 * 采集参数的展示顺序：renderer 把它放在 metricConfig.__order 里随 IPC 传过来。
 * 顺序只影响展示、不参与采集过滤，因此不进入 normalizeMetricConfig 的结果；
 * 这里单独抽出，写报告时放到 payload.metricOrder，报告端据此重排卡片与图表。
 */
function extractMetricOrder(rawCfg) {
  if (!rawCfg || typeof rawCfg !== 'object' || !Array.isArray(rawCfg.__order)) return null;
  const seen = new Set();
  const out = [];
  for (const g of rawCfg.__order) {
    if (typeof g !== 'string' || !g || g === '__order' || seen.has(g)) continue;
    seen.add(g);
    out.push(g);
  }
  return out.length ? out : null;
}

/** PC 上报 JSON：根级 category；device 包名/应用名为 exe 文件名；deviceId 用本机 UID 作上传 uid */
function buildPcReportDataJsPayload(pcSession, perfArr, tagArr, machineUid, metricConfig) {
  const raw = pcSession && pcSession.exePath ? String(pcSession.exePath) : '';
  const exeName = raw ? path.basename(raw) : 'PC';
  const uid = String(machineUid || '').trim();
  return {
    category: 'pc',
    device: {
      name: exeName,
      bundleId: exeName,
      appName: exeName,
      category: 'pc',
      udid: '',
      model: '',
      osVersion: '',
      deviceId: uid,
    },
    perf: snapshotArr(perfArr),
    tag: snapshotArr(tagArr),
    // 采集参数配置（勾选项）；报告端据此隐藏被移除指标的图表与指标行
    metricConfig: metricConfig && typeof metricConfig === 'object' ? JSON.parse(JSON.stringify(metricConfig)) : null,
    // 采集参数的展示顺序；报告端据此重排卡片与图表
    metricOrder: pcSession && Array.isArray(pcSession.metricOrder) ? pcSession.metricOrder.slice() : null,
  };
}

module.exports = {
  snapshotArr, invalidAdbArgs, extractMetricOrder, buildPcReportDataJsPayload,
  SAFE_DEVICE_SERIAL, SAFE_PACKAGE_NAME,
};
