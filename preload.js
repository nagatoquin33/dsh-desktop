'use strict';

const { contextBridge } = require('electron');

// 暴露给渲染进程（DSH Web GUI）的最小桥接，标识当前运行在桌面壳中。
contextBridge.exposeInMainWorld('dshDesktop', {
  isDesktop: true,
  version: process.env.DSH_DESKTOP_VERSION || '0.1.0',
});
