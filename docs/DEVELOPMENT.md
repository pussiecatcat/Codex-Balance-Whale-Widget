# 开发

## 环境

- Node.js 24+，先 `npm ci`（唯一的 devDependency 是 ESLint）。
- 发布包构建需要 Python 3。
- Windows 用 PowerShell 执行安装/回滚脚本；macOS 脚本保留但未实机验收。

## 运行

```bash
npm start          # = node scripts/control.mjs open，启动挂件与服务
npm run desktop    # 独立桌面模式
node scripts/control.mjs status | balance | usage | stop
```

日志与状态在 `%USERPROFILE%\.codex\whale-widget\`（macOS：`~/.codex/whale-widget/`）。

## 测试分层

| 命令 | 覆盖 |
|---|---|
| `npm test` | 单元 + 行为测试（纯 Node，不启动 Electron） |
| `npm run test:ui` | 渲染进程行为测试清单，CI 显式运行 |
| `npm run test:desktop` | Windows Electron 桌面审计，覆盖窗口、穿透、形状、设置页 |
| `node tests/settings-window-smoke.mjs <输出目录>` | 独立设置窗、私密字段和提醒编辑器 |
| `node scripts/smoke-desktop.mjs <输出目录>` | 挂件、渲染、币种、完整交互和原生遮挡串行回归 |
| `node tests/composition-screen.mjs <输出目录>` | Windows 非置顶宿主的真实屏幕像素和焦点切换 |
| `node tests/mode-integration.mjs <输出目录>` | 使用可见的 Codex 宿主和临时挂件配置，切换 16 次模式，检查 250 次空闲状态 |
| `node tests/bubble-visual.mjs` | 气泡视觉回归截图 |
| `npm run verify` | lint + 单测 + 包依赖 + 架构边界 + 发布包构建 |
| `npm run check:architecture` | 依赖方向、全局名、样式预算、生命周期计数 |

测试约定：

- 不要用 `vm` 切源码做断言；确实无法在 Node 导入的（`preload.cjs` 依赖 electron、`alpha-worker.js` 是 classic worker）要在文件头写明原因。
- 新功能模块至少有一个「构造 → 操作 → dispose 后不再回调」的行为测试。
- 删除/新增根目录文件时同步 `scripts/check-package.mjs` 与 `scripts/build-release.py` 的清单，否则 CI 会红。

### Windows 桌面回归

在已安装挂件 Electron 运行时的交互式 Windows 桌面上逐项运行，每次使用新的输出目录。需要 Python 的原生检查会优先读取 `WHALE_TEST_PYTHON`。各窗口测试应串行运行，避免它们相互抢焦点。

单跑 `scripts/smoke-desktop.mjs` 的某条路径时，把下表对应的一个环境变量设为 `1`。跑默认全流程前清除这些变量。功能专项有独立的模型增删场景，默认流程之外也应单独运行。

| 环境变量 | 测试内容 |
|---|---|
| `WHALE_FEATURE_UI_ONLY` | 服务商、单价、额度、记账页、删除确认 |
| `WHALE_CURRENCY_ONLY` | 币种、预览边界、原始精度、预警与预算 |
| `WHALE_COMPLETE_UI_ONLY` | 私密配置、任务通知、汇率、历史汇总、媒体错误、菜单与气泡轮廓 |

如果浮层或原生输入测试目录里出现 `waiting-for-host.json`，可以在准备阶段激活标记中指定的测试窗口。浮层检查要求整个底板无遮挡，原生输入检查要求当前像素属于该测试宿主。每个准备阶段最多等待 30 秒，超时会失败。采样或点击期间请避免其他窗口覆盖测试区。

运行 `composition-screen.mjs` 时，可以设置 `WHALE_TEST_ORIGIN=center` 避开屏幕边缘的工具条和通知，也可以设置 `top-left` 避开右下角已有的桌宠。若终端提示等待前台，请在准备阶段激活标题为 `Whale isolated visibility stress` 的测试窗口。开始采样后保持测试区域无遮挡。程序会自行切换测试窗口焦点。验收要求 13 次被动采样和 3 轮焦点切换，每次都有超过 100 个参考像素，匹配率至少 85%。等待前台或遮挡超时都会失败，报告为 `visibility-stress.json`。

Windows 下的 `tests/macos-supervisor.test.mjs` 用 Node 启动模拟探针，并通过进程间消息投递退出信号。守护进程、子进程和通信都实际运行。Swift 及 AppKit 窗口行为需要在 macOS 上另行验证。

## 调试

- 托盘「查看运行状态」：平台、跟随模式、PID、窗口可见性、恢复次数。
- `node scripts/control.mjs status`：服务版本、provider 配置摘要、GPU/渲染信息。
- 测试模式下渲染进程暴露 `window.__whaleRenderTest`、`__whaleInputTest`、`__whaleShapeTest`、`__whaleAccount`、`__whaleApiModels`；设置窗口暴露 `window.__whaleSettingsTest`。
- 诊断文件：`visibility-status.json`、`render-status.json`、`startup-timings.json`、`desktop-shutdown.json`。

## 代码约定

- 组合根构造依赖，功能模块只接收参数；不新增业务全局名，不发跨功能 `window` 事件。
- 所有监听/定时器挂 `scope`；浮层走 `services/popover.js`；层级走 `services/layers.js`。
- 网络请求只走 `services/request.js`；`localStorage` 只走 `services/ui-state.js`。
- 静态样式写 class；只有测量得到的几何属性和 `--dshw-*` 变量允许内联。
- 隐私：密钥、提供商名称、账号、本机路径、会话日志不得进入公开仓库、UI 或日志。

更完整的依赖规则与状态归属见 [ARCHITECTURE.md](ARCHITECTURE.md)。
