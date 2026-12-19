'use strict';

/**
 * CrashPreload — мост для окна отчёта о сбое (минимальный, независимый
 * от остального приложения, чтобы работать даже в аварийном состоянии).
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('zirconiumCrash', {
  getInfo: () => ipcRenderer.invoke('zr:crash-info'),
  copyLog: () => ipcRenderer.send('zr:crash-copy-log'),
  copyEmail: () => ipcRenderer.send('zr:crash-copy-email'),
  writeUs: () => ipcRenderer.send('zr:crash-mailto'),
  restart: () => ipcRenderer.send('zr:crash-restart'),
  close: () => window.close(),
});
