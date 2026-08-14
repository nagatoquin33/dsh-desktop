'use strict';

const { app, BrowserWindow, Menu, Tray, shell, dialog, nativeImage } = require('electron');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');

const APP_NAME = 'DSH Desktop';
const HOST = '127.0.0.1';
const PREFERRED_PORT = Number(process.env.DSH_DESKTOP_PORT) || 3080;
const READY_TIMEOUT_MS = Number(process.env.DSH_DESKTOP_READY_TIMEOUT) || 120000;

let dshProc = null;
let mainWindow = null;
let tray = null;
let serverUrl = null;
let quitting = false;
let spawnError = null;
const dshLogTail = [];
const DSH_LOG_TAIL_MAX = 60;

// ---------------------------------------------------------------------------
// 路径 / 资源
// ---------------------------------------------------------------------------

function appPath() {
  return app.getAppPath();
}

function iconPath() {
  const p = path.join(appPath(), 'assets', 'icon.png');
  return fs.existsSync(p) ? p : undefined;
}

function trayImage() {
  const p = iconPath();
  if (!p) return undefined;
  const img = nativeImage.createFromPath(p);
  return img.isEmpty() ? undefined : img.resize({ width: 16, height: 16 });
}

// ---------------------------------------------------------------------------
// DSH 命令解析：env 覆盖 → 内置 CLI → PATH 上的 dsh → npx
// ---------------------------------------------------------------------------

function findOnPath(name) {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(probe, [name], { encoding: 'utf8', windowsHide: true });
  if (r.status === 0 && r.stdout && r.stdout.trim()) {
    return r.stdout.trim().split(/\r?\n/)[0];
  }
  return null;
}

function bundledDshBin() {
  const p = path.join(appPath(), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  return fs.existsSync(p) ? p : null;
}

// 从 PATH 上的 dsh shim 推导出真实的 bin.js，直接用 node 调用（避免 shell 导致控制台窗口闪现）。
function resolveDshBinFromPath() {
  const shimName = process.platform === 'win32' ? 'dsh.cmd' : 'dsh';
  const shim = findOnPath(shimName);
  if (!shim) return null;
  const binJs = path.join(path.dirname(shim), '..', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!fs.existsSync(binJs)) return null;
  const node = process.env.DSH_DESKTOP_NODE || findOnPath('node');
  if (!node) return null;
  return { node, binJs };
}

// 返回 { cmd, args, env, useShell, label }
function resolveDshLaunch(port) {
  const webArgs = ['web', '--host', HOST, '--port', String(port)];

  // 1. 显式覆盖（可指定完整命令或脚本路径）
  if (process.env.DSH_DESKTOP_DSH_CMD) {
    return {
      cmd: process.env.DSH_DESKTOP_DSH_CMD,
      args: webArgs,
      env: {},
      useShell: true,
      label: process.env.DSH_DESKTOP_DSH_CMD,
    };
  }

  // 2. 打包内置的 @deepseek-ai/dsh CLI
  const bin = bundledDshBin();
  if (bin) {
    const node = process.env.DSH_DESKTOP_NODE || findOnPath('node');
    if (node) {
      return { cmd: node, args: [bin, ...webArgs], env: {}, useShell: false, label: node };
    }
    // 系统没有 node 时，用 electron 以 node 模式运行（完全自包含）
    return {
      cmd: process.execPath,
      args: [bin, ...webArgs],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      useShell: false,
      label: 'electron-as-node',
    };
  }

  // 3. PATH 上的 dsh（优先直接调 node + bin.js）
  const direct = resolveDshBinFromPath();
  if (direct) {
    return {
      cmd: direct.node,
      args: [direct.binJs, ...webArgs],
      env: {},
      useShell: false,
      label: `node ${direct.binJs}`,
    };
  }

  // 3b. 回退：直接调用 dsh 命令（带 shell）
  const dsh = process.platform === 'win32' ? 'dsh.cmd' : 'dsh';
  if (findOnPath(dsh)) {
    return { cmd: dsh, args: webArgs, env: {}, useShell: process.platform === 'win32', label: 'dsh' };
  }

  // 4. npx 拉取
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  return {
    cmd: npx,
    args: ['--yes', '@deepseek-ai/dsh', ...webArgs],
    env: {},
    useShell: process.platform === 'win32',
    label: 'npx @deepseek-ai/dsh',
  };
}

// ---------------------------------------------------------------------------
// 端口选择与服务就绪探测
// ---------------------------------------------------------------------------

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, HOST);
  });
}

async function pickPort() {
  const limit = PREFERRED_PORT + 100;
  for (let p = PREFERRED_PORT; p < limit; p++) {
    if (await isPortFree(p)) return p;
  }
  throw new Error(`在 ${PREFERRED_PORT}–${limit - 1} 之间找不到可用端口`);
}

function waitForServer(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let okCount = 0;
    const timer = setInterval(() => {
      if (spawnError) {
        clearInterval(timer);
        return reject(spawnError);
      }
      if (dshProc && dshProc.exitCode !== null) {
        clearInterval(timer);
        return reject(new Error(`DSH 进程提前退出 (code ${dshProc.exitCode})`));
      }
      const req = http.get(url, { timeout: 1500 }, (res) => {
        res.resume();
        okCount++;
        if (okCount >= 2) {
          clearInterval(timer);
          resolve();
        }
      });
      req.on('error', () => {});
      req.on('timeout', () => req.destroy());
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('等待 DSH 服务就绪超时'));
      }
    }, 500);
  });
}

// ---------------------------------------------------------------------------
// 启动 / 停止 DSH 子进程
// ---------------------------------------------------------------------------

async function startServer() {
  const port = await pickPort();
  if (port !== PREFERRED_PORT && mainWindow) {
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '端口被占用',
      message: `首选端口 ${PREFERRED_PORT} 已被占用，本次使用 ${port}。`,
      detail: '若占用者是另一个 DSH（如浏览器版），请勿同时运行两个实例——两个进程同时读写同一会话可能造成冲突，建议先关闭其中一个。',
      buttons: ['知道了'],
    }).catch(() => {});
  }

  const launch = resolveDshLaunch(port);
  console.log(`[dsh-desktop] 启动: ${launch.label} web --host ${HOST} --port ${port}`);

  spawnError = null;
  const env = { ...process.env, ...launch.env };
  dshProc = spawn(launch.cmd, launch.args, {
    cwd: appPath(),
    env,
    shell: launch.useShell,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const pipeLine = (d) => {
    const text = String(d);
    try {
      process.stdout.write(`[dsh] ${text}`);
    } catch {
      /* 打包后无控制台时忽略写入错误 */
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      dshLogTail.push(line);
      if (dshLogTail.length > DSH_LOG_TAIL_MAX) dshLogTail.shift();
    }
  };
  dshProc.stdout.on('data', pipeLine);
  dshProc.stderr.on('data', pipeLine);
  dshProc.on('error', (e) => {
    spawnError = e;
    console.error('[dsh-desktop] DSH 启动失败:', e);
  });
  dshProc.on('exit', (code, sig) => {
    console.log(`[dsh-desktop] DSH 退出 code=${code} sig=${sig}`);
    if (!quitting && mainWindow) {
      mainWindow.webContents.send('dsh:stopped', { code, sig });
    }
  });

  const url = `http://${HOST}:${port}`;
  await waitForServer(url, READY_TIMEOUT_MS);
  serverUrl = url;
  return url;
}

function killDsh() {
  if (!dshProc || dshProc.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(dshProc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(-dshProc.pid, 'SIGTERM');
    }
  } catch (e) {
    /* 进程可能已退出 */
  }
}

// ---------------------------------------------------------------------------
// 窗口 / 菜单 / 托盘
// ---------------------------------------------------------------------------

function isInternal(url) {
  if (!serverUrl) return false;
  try {
    const u = new URL(url);
    const base = new URL(serverUrl);
    return u.host === base.host || u.host === 'localhost' || u.host === HOST;
  } catch {
    return false;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 620,
    show: false,
    title: APP_NAME,
    icon: iconPath(),
    backgroundColor: '#0b1220',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  // 先展示加载页，服务就绪后再加载真实 GUI
  mainWindow.loadFile(path.join(__dirname, 'assets', 'loading.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // 外链一律交给系统默认浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isInternal(url)) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!isInternal(url)) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '打开 DSH 数据目录',
          click: () => {
            const home = process.env.DSH_HOME || path.join(app.getPath('home'), '.dsh');
            shell.openPath(home);
          },
        },
        {
          label: '在默认浏览器打开',
          click: () => {
            if (serverUrl) shell.openExternal(serverUrl);
          },
        },
        { type: 'separator' },
        { label: `关于 ${APP_NAME}`, click: () => showAbout() },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function showAbout() {
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: `关于 ${APP_NAME}`,
    message: APP_NAME,
    detail: `DeepSeek Harness 桌面封装\n版本 ${app.getVersion()}\n服务地址：${serverUrl || '未启动'}`,
    buttons: ['确定'],
  });
}

function createTray() {
  const img = trayImage();
  if (!img) return;
  tray = new Tray(img);
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示主窗口', click: () => showWindow() },
      { label: '在默认浏览器打开', click: () => serverUrl && shell.openExternal(serverUrl) },
      { type: 'separator' },
      { label: '退出', click: () => quitApp() },
    ])
  );
  tray.on('click', () => showWindow());
}

function showWindow() {
  if (!mainWindow) {
    createWindow();
    if (serverUrl) mainWindow.loadURL(serverUrl);
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function quitApp() {
  quitting = true;
  killDsh();
  app.quit();
}

// ---------------------------------------------------------------------------
// 启动流程
// ---------------------------------------------------------------------------

async function bootstrap() {
  buildMenu();
  createWindow();
  createTray();

  try {
    const url = await startServer();
    if (mainWindow) {
      await mainWindow.loadURL(url);
    }
    console.log(`[dsh-desktop] GUI 已加载: ${url}`);
  } catch (err) {
    const reason = String(err && err.message ? err.message : err);
    const tail = dshLogTail.length ? `\n\nDSH 输出：\n${dshLogTail.join('\n')}` : '';
    console.error('[dsh-desktop] 启动失败:', err);
    if (mainWindow) {
      await mainWindow.loadFile(path.join(__dirname, 'assets', 'loading.html'), {
        query: { error: encodeURIComponent(reason + tail) },
      });
    }
    dialog.showErrorBox(`${APP_NAME} 启动失败`, reason + tail);
  }
}

// 单实例锁
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setAppUserModelId('com.dsh.desktop');
  app.on('second-instance', () => showWindow());

  app.whenReady().then(bootstrap);

  app.on('before-quit', () => {
    quitting = true;
    killDsh();
  });

  app.on('window-all-closed', () => {
    quitting = true;
    killDsh();
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}
