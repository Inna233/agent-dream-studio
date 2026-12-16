# Antigravity Dream Studio

面向 **Antigravity Desktop (2.41+)** 的零侵入桌面主题框架：无需开启 CDP 调试端口、无需常驻后台守护进程、不改动 `Antigravity.exe` 和 `app.asar`。

## 核心原理
- 将原版 `resources\app.asar` 无损改名为 `resources\app-orig.asar`（**0 字节修改，SHA-256 哈希完全不变**），并在 `resources\app\` 放置极简引导层（`package.json` + `bootstrap.js` + `theme-root.json`）。
- 引导层自动同步原版版本号，通过 Electron 原生 `agy-theme://` 自定义协议和 `webContents.insertCSS({ cssOrigin: 'user' })` 仅向本地 Antigravity Hub 窗口注入主题与内置控制台，然后正常拉起 `../app-orig.asar/dist/main.js`。
- 若未来 Antigravity 官方自动更新写入了新版 `resources\app.asar`，Electron 会优先加载新版原版客户端（绝不因版本不匹配崩溃），随后双击一次激活脚本即可 1 秒同步适配新版本。
- 严格隔离内置浏览器标签页（`data-has-browser-hole="true"`）、MCP App 视图与 SSH 远程会话。

## 快捷键与日常操作
- **`Alt+T`**：打开 / 关闭应用内 **Dream Studio 侧边抽屉**（切换预设、浏览本地图库、导入本地图片自动取色生成新主题、60fps 实时拖动 2D 焦点与遮罩滑块、一键开关恢复原版）。
- **`Alt+P`**：切换 **Peek 纯享原画模式**（隐藏对话区与侧边栏，无遮挡欣赏完整壁纸）。
- **`Esc`**：退出 Peek 模式或关闭 Dream Studio 面板。
- 右下角默认提供低存在感悬浮入口，可在面板底部取消勾选隐藏（隐藏后仍可随时按 `Alt+T` 呼出）。

## 常用脚本

### 1. 一键激活 / 官方更新后重新激活（不改 `app.asar`）
- 直接双击：[激活主题并重启Antigravity.bat](./激活主题并重启Antigravity.bat)
- 或在当前目录 PowerShell 执行：
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Restart
```

### 2. 一键卸载还原 100% 原版
- 直接双击：[一键卸载恢复原版.bat](./一键卸载恢复原版.bat)
- 或在当前目录 PowerShell 执行：
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1 -Restart
```

### 3. 快速新增任意壁纸预设（两种方式）
- **方式 A（最简单，推荐）**：在 Antigravity 内按 `Alt+T` → 切到 **「作品画廊」** 标签页 → 点击 **「导入本地图」**（或从 `config.json` 配置的 `galleryRoots` 图库点选）→ 点击 **「自动取色生成并应用主题」**，立即生效。
- **方式 B（命令行批量制作高清 WebP 预设）**：
```powershell
uv run --no-project --with pillow python .\scripts\add-preset.py `
  "C:\path\to\your-wallpaper.png" `
  --name "My Nocturne Theme" --mode dark --safe center --activate
```

### 4. 可选配置（`config.json`）
可复制 [config.example.json](./config.example.json) 为 `config.json` 配置本地 `galleryRoots`（画廊扫描目录）与可选的 `realesrganDir`（低分辨率图片 `<1600px` 自动超分，详见根目录 [README.md](../README.md)）。
