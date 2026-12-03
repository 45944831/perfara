'use strict';

/**
 * echarts 延迟加载器。
 *
 * 为什么单独成文件：4 个渲染页都带 CSP `script-src 'self'`，内联 <script> 会被
 * 浏览器直接拒绝执行，所以加载逻辑只能放在外部脚本里。
 *
 * 为什么不在 <head> 里同步 <script src>：echarts.min.js 有 1.1MB，同步加载会让
 * 窗口先等它下载+解析完才开始渲染；改成运行时注入后，窗口/按钮/日志面板先出来，
 * 图表后补。charts.js 的 ChartManager.init() 会 await window.echartsReady()。
 *
 * 为什么要额外加载 theme/dark.js：echarts 6.0 重写了内置 `dark` 主题 —— 背景
 * 从 #100C2A 变成纯黑、整套 darkColor 调色板与轴线/网格线配色全部更换。采集页
 * 和导出的报告页都写死 `echarts.init(el, 'dark')`，不覆盖的话升级后图表会在卡片
 * 里抠出一块纯黑区域。加载 5.x 的 dark 定义把同名主题注册回去，两处视觉与升级前
 * 保持一致（报告页用 reports/echarts-dark-theme.js 做同样的事）。
 */
(function () {
  let p = null;

  function load(src) {
    return new Promise(function (resolve) {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(true); };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
  }

  /** 覆盖内置 dark 主题；失败只是退回 6.x 的新暗色风格，不影响图表功能。 */
  function ensureDarkTheme() {
    if (typeof echarts === 'undefined' || typeof echarts.registerTheme !== 'function') {
      return Promise.resolve(false);
    }
    return load('../node_modules/echarts/theme/dark.js');
  }

  function inject() {
    return load('../node_modules/echarts/dist/echarts.min.js').then(function (ok) {
      if (!ok || typeof echarts === 'undefined') {
        console.warn('[charts] echarts 加载失败：图表区域留空，其余功能照常');
        return false;
      }
      return ensureDarkTheme().then(function () { return true; });
    });
  }

  window.echartsReady = function () {
    if (p) return p;
    p = (typeof echarts !== 'undefined')
      ? ensureDarkTheme().then(function () { return true; })
      : inject();
    return p;
  };
})();
