'use strict';

/**
 * adb 无线连接目标（ip:port）的格式白名单。
 *
 * 从 IPC 到达主进程的 ipPort 会直接进入 `adb connect <target>` 的参数位：
 * 以 '-' 开头会被 adb 当成选项，因此不能只做 trim，必须按 ip:port 校验。
 * 纯函数、不依赖 Electron，主进程与离线测试共用。
 */
const SAFE_WIFI_TARGET = /^(\d{1,3}\.){3}\d{1,3}:\d{1,5}$/;

function invalidWifiTarget(ipPort) {
  const s = String(ipPort == null ? '' : ipPort).trim();
  const m = SAFE_WIFI_TARGET.exec(s);
  if (!m) return `无线连接地址不合法: ${s.slice(0, 40)}`;
  const parts = s.split(':');
  if (parts[0].split('.').some((n) => Number(n) > 255)) {
    return `无线连接地址不合法: ${s.slice(0, 40)}`;
  }
  if (Number(parts[1]) < 1 || Number(parts[1]) > 65535) {
    return `无线连接端口不合法: ${s.slice(0, 40)}`;
  }
  return null;
}

module.exports = { SAFE_WIFI_TARGET, invalidWifiTarget };
