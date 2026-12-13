"use strict";

const { contextBridge, ipcRenderer } = require("electron");

function subscribe(channel, callback) {
  if (typeof callback !== "function") return () => {};
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld("agentDesktop", {
  isDesktop: true,
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  getStatus: () => ipcRenderer.invoke("desktop:get-status"),
  getConnectionConfig: () => ipcRenderer.invoke("desktop:get-connection-config"),
  saveConnectionConfig: (payload) => ipcRenderer.invoke("desktop:save-connection-config", payload),
  hideToTray: () => ipcRenderer.invoke("desktop:hide-to-tray"),
  quitKeepService: () => ipcRenderer.invoke("desktop:quit-keep-service"),
  quitAll: () => ipcRenderer.invoke("desktop:quit-all"),
  restartService: () => ipcRenderer.invoke("desktop:restart-service"),
  openExternal: (url) => ipcRenderer.invoke("desktop:open-external", url),
  openPath: (fsPath) => ipcRenderer.invoke("desktop:open-path", fsPath),
  installShortcuts: () => ipcRenderer.invoke("desktop:install-shortcuts"),
  notifyTest: () => ipcRenderer.invoke("desktop:notify-test"),
  onServiceStatus: (cb) => subscribe("desktop:service-status", cb),
  onServiceReconnected: (cb) => subscribe("desktop:service-reconnected", cb),
  onNavigate: (cb) => subscribe("desktop:navigate", cb),
  onCommand: (cb) => subscribe("desktop:command", cb),
});
