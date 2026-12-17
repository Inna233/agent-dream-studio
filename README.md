# Agent Dream Studio

面向 **Antigravity Desktop** 与 **Codex Desktop (Microsoft Store MSIX)** 的无侵入全屏壁纸与自适应配色主题框架。

内置 **Shadow-DOM Dream Studio 控制台（`Alt+T`）**、**36-bin 平滑 HSL 自动取色引擎**、**2D 画面焦点与安全阅读区实时调校（60fps）**、**Peek 纯享原画模式（`Alt+P`）**，支持导入任意本地图片并可选接驳 **Real-ESRGAN** 自动超分低分辨率原画。

> **免责声明 / Disclaimer**
> 本项目为非官方社区视觉美化工具，与 Google 或 OpenAI 无任何关联。本项目不修改任何已签名可执行文件或账号鉴权逻辑，支持一键还原默认外观。

---

## 项目组成

| 子目录 | 目标客户端 | 实现架构 | 核心特性 |
| :--- | :--- | :--- | :--- |
| **[`antigravity-theme/`](./antigravity-theme/README.md)** | Antigravity Desktop (Win32 Electron 2.41+) | 无侵入 Electron 预加载垫片 + `agy-theme://` 自定义协议 | 0 字节修改 `app.asar`、更新安全自动降级、19 个 Prism 语法令牌自适应、严格隔离内置浏览器与 SSH |
| **[`codex-theme/`](./codex-theme/README.md)** | Codex Desktop (Windows Store 只读签名 MSIX) | 单进程外部启动器 + 浏览器级 CDP (`Runtime.addBinding`) | 零守护进程（随退随消）、零 CSP 降级、全量 37 个 `--color-token-*` 动态覆盖、应用内重启自动续连 |

两个子项目的 **`theme.json` 预设格式 100% 互通**，仓库已内置精选示例预设 **`xiaoke-nocturne-4k-v1`（短发小克 · 暗夜·琥珀夜曲）**，开箱即用：

![短发小克 · 暗夜·琥珀夜曲](./codex-theme/presets/xiaoke-nocturne-4k-v1/wallpaper.webp)

---

## 快速开始

### 1. Antigravity Dream Studio

```powershell
# 克隆仓库后进入目录
cd antigravity-theme

# 方式 A：双击 激活主题并重启Antigravity.bat
# 方式 B：命令行激活
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Restart
```

随时还原 100% 原版：双击 `一键卸载恢复原版.bat` 或运行 `.\scripts\uninstall.ps1 -Restart`。

### 2. Codex Dream Studio

```powershell
cd codex-theme

# 安装零黑窗闪屏的桌面 & 开始菜单快捷方式（Codex Dream）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-shortcut.ps1

# 或直接命令行启动（需先退出已运行的原版非 CDP Codex，或追加 --replace-official）
node .\scripts\launch-codex-dream.mjs
```

### 3. 日常快捷键（两端通用）

- **`Alt+T`**：呼出 / 收起应用内 **Dream Studio 抽屉**（切换预设、导入任意本地图片自动取色、实时拖动 2D 焦点与遮罩透明滑块、一键暂停恢复原版）
- **`Alt+P`**：切换 **Peek 纯享原画模式**（隐藏对话区与侧边栏，无遮挡欣赏完整壁纸）
- **`Esc`**：退出 Peek 或关闭控制台（严格隔离事件冒泡，不干扰应用内弹窗/会话）

---

## 可选：接入本地图库与 Real-ESRGAN 自动超分

本仓库已内置精选预设 `xiaoke-nocturne-4k-v1`。你可以随时在应用内按 `Alt+T` → **「导入本地图」** 添加任意壁纸，也可以按需开启以下两项可选增强：

### 1. 配置本地壁纸画廊（零手改配置，面板一键选择）

在 Antigravity 或 Codex 内按 **`Alt+T`** → 切到 **「作品画廊」** → 点击 **「+ 添加壁纸文件夹」**，直接选中你本地任意存放壁纸的文件夹即可（支持多目录挂载与随时移除，绝不修改原图文件夹）：

- 自动递归扫描所有 `PNG / JPG / WebP`，自动探测分辨率打上 `4K / 2K / 1.5K` 标签；
- 按图片**真实宽高比**自动区分「横屏 / 竖屏」，按子文件夹自动分组筛选；
- 也可手动将 `config.example.json` 复制为 `config.json`（已被 `.gitignore` 忽略）批量配置 `galleryRoots`：

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "activePreset": "xiaoke-nocturne-4k-v1",
  "showCornerTrigger": true,
  "galleryRoots": [
    "D:\\Pictures\\Wallpapers"
  ],
  "titlesPath": "",
  "realesrganDir": "",
  "overrides": {}
}
```

### 2. 开启 Real-ESRGAN 自动超分（可选，完全非必需）

当你导入**长边小于 1600px** 的低分辨率原画时，如果本机装有开源的 [Real-ESRGAN-ncnn-vulkan](https://github.com/xinntao/Real-ESRGAN/releases)（动漫模型 `realesrgan-x4plus-anime`），引擎会自动将其超分至高清 4K/2.5K WebP；**如果未安装，会自动静默降级为直接导入，不影响任何功能**（2K/4K 高清图本身也不会触发超分）。

任选以下 **4 种方式之一** 即可自动被两端引擎与 `add-preset.py` 识别（按优先级排序）：

1. **`config.json` 指定目录**：设置 `"realesrganDir": "C:\\path\\to\\realesrgan"`
2. **环境变量**：设置 `DREAM_STUDIO_REALESRGAN_DIR` 或 `REALESRGAN_DIR`
3. **内置约定目录**：将 `realesrgan-ncnn-vulkan` 解压至仓库根目录 `tools/realesrgan/`（已被 `.gitignore` 忽略）
4. **系统 `PATH`**：将 `realesrgan-ncnn-vulkan.exe` 所在目录加入系统环境变量 `PATH`

---

## 自动化测试与隔离验证

所有测试均在临时沙箱目录运行，绝不修改本机配置、已有预设或运行中的应用进程：

```powershell
# Codex 单元测试（取色、图库、预设、37 个语义令牌、端口分配、重启续连状态机）
node .\codex-theme\scripts\test-unit.mjs

# Codex 端到端全链路实测（真实 webview.asar 样式渲染 + CDP 注入实测）
node .\codex-theme\scripts\verify-e2e.mjs

# Antigravity 隔离沙箱实测
node .\antigravity-theme\scripts\verify-live.mjs
```

---

## License

[MIT](./LICENSE)
