# Codex Dream Studio

面向 **Codex Desktop (Microsoft Store MSIX / OpenAI Owl Chromium)** 的极简现代 CDP 桌面主题框架，与 `antigravity-theme` 共用同一套预设格式与交互方法论：

- **全屏沉浸壁纸画布**：不依赖 Win11 Mica（Win10/Win11 通用），通过 `body { isolation: isolate }` + `body::before { z-index: -1 }` 呈现边缘到边缘的无断层原画画布，并按首页（展示态）/ 对话（阅读遮罩态）/ 设置面板分层调校。
- **随退随消、零守护进程**：单进程轻量 Node.js 启动与注入器，通过 MSIX 官方 App Execution Alias (`chatgpt-desktop.exe`) 启动 Codex；Codex 退出后启动器自动干净退出，**无计划任务、无系统托盘常驻、无注册表项、不改动 `~/.codex/config.toml` 或任何 Store 签名文件**。
- **零 CSP 降级、零本地 HTTP 端口暴露**：基于浏览器级 CDP（`Target.setDiscoverTargets` + `Runtime.addBinding`）完成双向 RPC，壁纸通过 Blob URL (`blob:app://-/...`) 注入，100% 遵守 Codex 原生严苛的 Content-Security-Policy。
- **精准对接真实 `webview.asar` 语义令牌与结构**：覆盖 Codex 全部 37 个 `--color-token-*` 及 `--app-color-*` / `--color-surface*` / `--color-codex-*` 变量，完整保护弹窗（`.codex-dialog` / `.settings-dialog`）、下拉菜单、Portal、代码 Diff 与 `[data-codex-xterm]` 终端区不误透明、不错位。
- **同款应用内控制台 & 互通预设**：支持 `config.json` 挂载本地图片画廊目录与可选 Real-ESRGAN 超分，预设 `theme.json` 与 `antigravity-theme` 保持 100% 兼容。

---

## 快速启动与重启持久化

### 方式 A：桌面 / 开始菜单原生图标快捷方式（推荐入口，零黑窗闪屏）
- 在 `codex-theme/` 目录下安装或卸载带 Codex 原生图标且**零黑窗闪屏**的 **`Codex Dream`** 快捷方式（可右键固定到任务栏）：
  ```powershell
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-shortcut.ps1
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-shortcut.ps1 -Uninstall
  ```
- **应用内重启 / 更新自动续连**：当 Codex 内部触发更新重启（`app.relaunch()`）、刷新（`Ctrl+R`）或从系统托盘重新打开窗口时，启动器内置重启宽限自动重连机制（默认 12 秒），自动重新注入主题与 Dream Studio；彻底退出 Codex 后 ~3 秒内自动干净退出，保持**零常驻后台**。
- **防止系统通知 / `codex://` 触发额外原版白窗（Singleton Relay Bridge）**：Chromium 136+ 要求 CDP 使用独立 `--user-data-dir`，因此过去点击 Codex 的 Windows 系统通知（`WpnUserService` `type=click&tag=...`）或 `codex://` 链接时，Windows 会额外拉起一个原版白底 Codex 并引发「已在另一个应用中打开」冲突。现已内置零侵入单实例转发桥（`scripts/singleton-bridge.ps1`）：在 Dream 运行期间自动接管默认目录的 `Chrome_MessageWindow` 单实例转发，把通知点击与深链直接路由回 Dream 窗口；若原版 Codex 已在运行则自动礼让待机，Dream 退出瞬间由内核立刻释放锁与消息窗口（可用 `--no-singleton-bridge` 关闭）。
- **避免「已在另一个应用中打开」提示**：若曾打开原版非 CDP Codex（含最小化在系统托盘中的原版进程），请先退出原版 Codex，或传 `--replace-official` 显式接管后日常统一点击 `Codex Dream` 快捷方式启动。
- 如需手动仅关闭由 Dream Studio 启动的 Codex 实例（绝不干扰官方未加 CDP 的 Codex）：双击 **[Stop-Codex-Dream.bat](./Stop-Codex-Dream.bat)**。

### 方式 B：命令行启动 / 调试
```powershell
# 标准启动（自动挑选可用 127.0.0.1 端口，默认首选 19222）
node .\scripts\launch-codex-dream.mjs

# 显式先关闭原版非 CDP Codex 再启动 Dream
node .\scripts\launch-codex-dream.mjs --replace-official

# 指定固定环回端口（若被占用直接报错）
node .\scripts\launch-codex-dream.mjs --port 19222 --strict-port

# 检查当前状态（可执行路径、是否已有官方或 Dream 实例运行）
node .\scripts\launch-codex-dream.mjs --check

# 仅附着到已运行的 CDP Codex 实例
node .\scripts\launch-codex-dream.mjs --attach-only
```

> **关于隔离 Profile 与数据共享**：Chromium 136+ 强制要求 CDP 使用非默认 `--user-data-dir`，因此启动器会将 Electron 浏览器缓存隔离在 `codex-theme/profile/`，同时**完全共享**你的 `~/.codex/`（`config.toml`、`auth.json`、历史会话、MCP、Skills、Worktrees），且绝不修改 `~/.codex/config.toml`。

---

## 快捷键与控制台操作

- **`Alt+T`**：打开 / 关闭右侧 **Codex Dream Studio 抽屉**（预设一键切换、2D 画面焦点拖拽、阅读安全区方向、60fps 实时滑块、画廊一键生成、导入本地图、一键开关恢复 Codex 原版外观）。
- **`Alt+P`**：切换 **Peek 纯享原画模式**（平滑隐藏对话区与侧边栏，无遮挡欣赏完整壁纸）。
- **`Esc`**：退出 Peek 模式或关闭 Dream Studio 面板（严格拦截事件冒泡，绝不误触 Codex 内部取消/弹窗关闭）。
- 右侧边缘提供低存在感半透明悬浮胶囊，可在面板底部取消勾选隐藏（隐藏后随时按 `Alt+T` 呼出）。

---

## 新增任意图片预设（两种方式）

1. **应用内一键生成（推荐）**：按 `Alt+T` → 切到 **「作品画廊」** → 点击 **「+ 添加壁纸文件夹」**（一键挂载本地任意壁纸目录，自动按真实宽高比区分横屏/竖屏）或 **「导入单张图」** → 点选图片并点击 **「自动取色生成并应用主题」**（若配置了可选的 Real-ESRGAN，低分辨率图 `< 1600px` 会自动超分，再做 36-bin 平滑 HSL 自动取色并输出高清 WebP）。
2. **命令行制作预设**：
```powershell
uv run --no-project --with pillow python .\scripts\add-preset.py `
  "C:\path\to\your-wallpaper.png" `
  --name "My Dream Theme" --mode dark --safe left --focus-x 68 --focus-y 28 --auto-upscale --activate
```

---

## 目录结构

```text
codex-theme/
├── config.example.json         # 配置模板（复制为 config.json 自定义本地图库与可选 Real-ESRGAN）
├── Stop-Codex-Dream.bat        # 纯 ASCII + CRLF 仅关闭 Dream Codex 会话
├── README.md
├── engine/
│   ├── palette.js              # 36-bin 平滑 HSL 取色、图片头尺寸探测、原子 JSON 工具
│   ├── gallery.js              # 只读扫描本地图库 + titles.json + .thumbs/ 复用与去重
│   ├── presets.js              # 预设加载/校验/可选 Real-ESRGAN 超分/创建/删除
│   ├── css-builder.js          # 全量 37 个 --color-token-* + AppShell/Diff/Terminal/Syntax 动态令牌生成
│   ├── theme-core.css          # 极简克制「平衡沉浸」样式（全规则门控在 [data-codex-dream="active"] 下）
│   ├── studio-ui.js            # Shadow-DOM 应用内控制台（纯 CDP RPC，零网络/CSP 暴露）
│   └── cdp-controller.js       # 零依赖 Node 24 浏览器级 CDP 控制器 + fs.watch 热更新
├── presets/                    # 预置示例主题（与 antigravity-theme 100% 通用）
├── scripts/
│   ├── launch-codex-dream.mjs  # 单进程启动与 CDP 注入入口
│   ├── singleton-bridge.ps1    # 零侵入单实例转发桥（拦截通知点击与深链，防止另起原版白窗）
│   ├── launch-hidden.ps1       # 隐藏启动与就绪检测辅助脚本
│   ├── launch-silent.vbs       # 零黑窗闪屏启动包装器
│   ├── install-shortcut.ps1    # 桌面/开始菜单快捷方式安装与自动提取图标脚本
│   ├── add-preset.py           # 命令行/RPC 共用的 WebP + 可选 Real-ESRGAN + 36-bin 取色生成器
│   ├── test-unit.mjs           # 单元测试（取色、图库、预设、CSS 令牌、端口分配、边界用例）
│   └── verify-e2e.mjs          # 端到端隔离实测（真实 webview.asar 样式渲染 + CDP 注入实测）
├── cache/                      # 运行状态、日志与缩略图缓存（已 gitignore，可随时清空）
└── profile/                    # 首次启动生成的独立 Chromium Profile（已 gitignore，可随时重置）
```

---

## 运行测试与隔离验证

```powershell
# 1. 单元测试（全隔离，不触碰任何外部仓库或运行中进程）
node .\scripts\test-unit.mjs

# 2. 端到端全链路实测（真实 webview.asar CSS 渲染 + CDP 注入实测）
node .\scripts\verify-e2e.mjs
```
