# DSH Desktop

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的 Web GUI 封装成 Windows 原生桌面应用。

## 工作原理

- 主进程（Electron）在后台拉起 `dsh web` 服务（默认 `127.0.0.1:3080`，端口被占用时自动向后顺延）。
- 轮询服务就绪后，用原生窗口加载 DSH Web GUI。
- 附带系统托盘、原生菜单、外链跳默认浏览器、单实例锁、退出时干净关闭子进程（`taskkill /T` 杀整棵进程树）。

DSH 的 profile 与配置仍遵循标准布局：默认读取 `$DSH_HOME`（未设置则为 `~/.dsh`），因此本机已有的 web profile、插件与凭据都会被复用。

## DSH 定位顺序

1. 环境变量 `DSH_DESKTOP_DSH_CMD`（显式指定完整命令或脚本路径）。
2. 项目 `node_modules` 里的 `@deepseek-ai/dsh`（可选，见下方「内置打包」；优先用系统 `node`，找不到时用 Electron 以 node 模式运行）。
3. `PATH` 上的 `dsh`（解析 shim 后直接调 `node + bin.js`，避免控制台窗口闪现）。
4. `npx --yes @deepseek-ai/dsh`。

可选环境变量：

- `DSH_DESKTOP_PORT`：首选端口（默认 3080）。
- `DSH_DESKTOP_NODE`：指定 node 可执行文件路径。
- `DSH_DESKTOP_READY_TIMEOUT`：服务就绪超时毫秒数（默认 120000）。

## 开发

```bash
npm install          # 安装依赖（Electron、electron-builder）
npm run icon         # 生成 assets/icon.png（可选）
npm start            # 直接运行（开发模式）
```

## 构建 Windows 安装包

```bash
npm run build        # 产出 NSIS 安装器 + 便携版 exe 到 dist/
```

产物：

- `dist/DSH Desktop Setup 0.1.0.exe`（NSIS 安装器，可选安装目录、创建桌面/开始菜单快捷方式）
- `dist/DSH Desktop 0.1.0.exe`（便携版，免安装直接运行）

## 内置打包（可选，让 exe 更自包含）

默认情况下，程序从 `PATH`/`npx` 定位已安装的 `dsh`。若想把 DSH CLI 一并打进 exe：

```bash
npm install @deepseek-ai/dsh
npm run build
```

> 无论是否内置 CLI，DSH 的 web profile（GUI 与插件本体）都位于 `~/.dsh/profiles/web`，这是 DSH 的标准布局。目标机器若无 profile，请先初始化，例如：
> `dsh plugin --profile web add @linxin666/dsh-web-ui-all dsh-better-sidebar`（或按需只装 `@deepseek-ai/dsh-web-app`）。
