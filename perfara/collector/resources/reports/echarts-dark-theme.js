/*!
 * Perfara 报告页暗色主题（echarts 5.x 的 dark 定义）
 *
 * 为什么需要这个文件：
 *   echarts 6.0 重写了内置 `dark` 主题 —— 背景由 #100C2A 改为纯黑、整套
 *   darkColor 调色板与轴线/网格线配色全部更换。报告页的卡片背景是 CSS 的
 *   --bg2 (#161922)，图表如果自己画成纯黑，就会在卡片里抠出一块突兀的黑洞，
 *   网格线也几乎看不见（2026-12-03 升级 6.1.0 时的截图回归）。
 *
 *   这里把 5.x 的 dark 主题原样注册回去（覆盖同名内置主题），使 6.1.0 的
 *   渲染结果与升级前一致；同时修掉 GHSA-fgmj-fm8m-jvvx（<6.1.0 XSS）。
 *
 * 用法：echarts 就绪后加载本文件即可（registerTheme 幂等，重复加载无害）。
 * 来源：echarts@6.1.0 包内 theme/dark.js（Apache-2.0），内容与 5.x 内置 dark 一致。
 */
(function () {
  if (typeof echarts === 'undefined' || typeof echarts.registerTheme !== 'function') {
    return;
  }

  var contrastColor = '#B9B8CE';
  var backgroundColor = '#100C2A';
  var axisCommon = function () {
      return {
          axisLine: {
              lineStyle: {
                  color: contrastColor
              }
          },
          splitLine: {
              lineStyle: {
                  color: '#484753'
              }
          },
          splitArea: {
              areaStyle: {
                  color: ['rgba(255,255,255,0.02)', 'rgba(255,255,255,0.05)']
              }
          },
          minorSplitLine: {
              lineStyle: {
                  color: '#20203B'
              }
          }
      };
  };

  var colorPalette = [
      '#4992ff',
      '#7cffb2',
      '#fddd60',
      '#ff6e76',
      '#58d9f9',
      '#05c091',
      '#ff8a45',
      '#8d48e3',
      '#dd79ff'
  ];
  var theme = {
      darkMode: true,

      color: colorPalette,
      backgroundColor: backgroundColor,
      axisPointer: {
          lineStyle: {
              color: '#817f91'
          },
          crossStyle: {
              color: '#817f91'
          },
          label: {
              // TODO Contrast of label backgorundColor
              color: '#fff'
          }
      },
      legend: {
          textStyle: {
              color: contrastColor
          }
      },
      textStyle: {
          color: contrastColor
      },
      title: {
          textStyle: {
              color: '#EEF1FA'
          },
          subtextStyle: {
              color: '#B9B8CE'
          }
      },
      toolbox: {
          iconStyle: {
              borderColor: contrastColor
          }
      },
      dataZoom: {
          borderColor: '#71708A',
          textStyle: {
              color: contrastColor
          },
          brushStyle: {
              color: 'rgba(135,163,206,0.3)'
          },
          handleStyle: {
              color: '#353450',
              borderColor: '#C5CBE3'
          },
          moveHandleStyle: {
              color: '#B0B6C3',
              opacity: 0.3
          },
          fillerColor: 'rgba(135,163,206,0.2)',
          emphasis: {
              handleStyle: {
                  borderColor: '#91B7F2',
                  color: '#4D587D'
              },
              moveHandleStyle: {
                  color: '#636D9A',
                  opacity: 0.7
              }
          },
          dataBackground: {
              lineStyle: {
                  color: '#71708A',
                  width: 1
              },
              areaStyle: {
                  color: '#71708A'
              }
          },
          selectedDataBackground: {
              lineStyle: {
                  color: '#87A3CE'
              },
              areaStyle: {
                  color: '#87A3CE'
              }
          }
      },
      visualMap: {
          textStyle: {
              color: contrastColor
          }
      },
      timeline: {
          lineStyle: {
              color: contrastColor
          },
          label: {
              color: contrastColor
          },
          controlStyle: {
              color: contrastColor,
              borderColor: contrastColor
          }
      },
      calendar: {
          itemStyle: {
              color: backgroundColor
          },
          dayLabel: {
              color: contrastColor
          },
          monthLabel: {
              color: contrastColor
          },
          yearLabel: {
              color: contrastColor
          }
      },
      timeAxis: axisCommon(),
      logAxis: axisCommon(),
      valueAxis: axisCommon(),
      categoryAxis: axisCommon(),

      line: {
          symbol: 'circle'
      },
      graph: {
          color: colorPalette
      },
      gauge: {
          title: {
              color: contrastColor
          }
      },
      candlestick: {
          itemStyle: {
              color: '#FD1050',
              color0: '#0CF49B',
              borderColor: '#FD1050',
              borderColor0: '#0CF49B'
          }
      }
  };
  theme.categoryAxis.splitLine.show = false;

  echarts.registerTheme('dark', theme);

  // 已注册标记：perf.html 的 echartsReady 会先查它，已注册就不再请求本文件。
  // 导出「单文件分享报告」时 main.js 的 inlineEcharts 会把本文件一起内联，
  // 有了这个标记，内联后的页面不会再发一次 file:// 请求（否则离线打开会报
  // ERR_FILE_NOT_FOUND，控制台一片红）。
  window.__perfaraDarkThemeReady = true;
})();
