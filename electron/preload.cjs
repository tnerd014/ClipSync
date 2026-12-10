// Electron Preload Script for ClipSync
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  getLocalInfo: () => ipcRenderer.invoke('lan:get-info'),
  broadcast: (payload) => ipcRenderer.send('lan:broadcast', payload),
  onLanMessage: (callback) => {
    const handler = (event, data) => callback(data);
    ipcRenderer.on('lan:message', handler);
    return () => ipcRenderer.removeListener('lan:message', handler);
  },
  onClientCount: (callback) => {
    const handler = (event, count) => callback(count);
    ipcRenderer.on('lan:client-count', handler);
    return () => ipcRenderer.removeListener('lan:client-count', handler);
  },
  onClientConnected: (callback) => {
    const handler = (event, info) => callback(info);
    ipcRenderer.on('lan:client-connected', handler);
    return () => ipcRenderer.removeListener('lan:client-connected', handler);
  },
  setPin: (newPin) => ipcRenderer.invoke('lan:set-pin', newPin),
  regeneratePin: () => ipcRenderer.invoke('lan:regenerate-pin'),
  kickDevice: (deviceId) => ipcRenderer.invoke('lan:kick-device', deviceId),
  onPortUpdated: (callback) => {
    const handler = (event, port) => callback(port);
    ipcRenderer.on('lan:port-updated', handler);
    return () => ipcRenderer.removeListener('lan:port-updated', handler);
  },
  onPinUpdated: (callback) => {
    const handler = (event, pin) => callback(pin);
    ipcRenderer.on('lan:pin-updated', handler);
    return () => ipcRenderer.removeListener('lan:pin-updated', handler);
  },
  minimize: () => ipcRenderer.send('window:minimize'),
  minimizeWindow: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  maximizeWindow: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  closeWindow: () => ipcRenderer.send('window:close'),
  setAlwaysOnTop: (flag) => ipcRenderer.send('window:set-always-on-top', flag),
  toggleAlwaysOnTop: (flag) => ipcRenderer.invoke('window:toggle-always-on-top', flag),
  toggleWidgetMode: (isWidget) => ipcRenderer.invoke('window:toggle-widget-mode', isWidget),
  setThemeOverlay: (opts) => ipcRenderer.send('window:set-theme-overlay', opts),
  snapWindow: (layout) => ipcRenderer.send('window:snap', layout),
  getAppVersion: () => ipcRenderer.invoke('app:get-version'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  getSaveLocation: () => ipcRenderer.invoke('files:get-save-location'),
  pickSaveFolder: () => ipcRenderer.invoke('files:pick-save-folder'),
  resetSaveLocation: () => ipcRenderer.invoke('files:reset-save-location'),
  beginFileSave: (fileName) => ipcRenderer.invoke('files:begin-save', fileName),
  writeFileChunk: (token, base64Chunk) => ipcRenderer.invoke('files:write-chunk', token, base64Chunk),
  finishFileSave: (token) => ipcRenderer.invoke('files:finish-save', token),
  abortFileSave: (token) => ipcRenderer.invoke('files:abort-save', token),
  openSavedFile: (savedId) => ipcRenderer.invoke('files:open-saved', savedId),
  revealSavedFile: (savedId) => ipcRenderer.invoke('files:reveal-saved', savedId),
  checkSavedFile: (savedId) => ipcRenderer.invoke('files:check-saved', savedId),
  pickShareFiles: () => ipcRenderer.invoke('files:pick-share-files'),
  listSharedFiles: () => ipcRenderer.invoke('files:list-shared'),
  readSharedFileChunk: (sharedId, offset, length) =>
    ipcRenderer.invoke('files:read-shared-chunk', sharedId, offset, length),
  openSharedFile: (sharedId) => ipcRenderer.invoke('files:open-shared', sharedId),
  removeSharedFile: (sharedId) => ipcRenderer.invoke('files:remove-shared', sharedId),
  startFileDrag: (ref) => ipcRenderer.send('files:start-drag', ref),
  startTunnel: () => ipcRenderer.invoke('tunnel:start'),
  stopTunnel: () => ipcRenderer.invoke('tunnel:stop'),
  getTunnelStatus: () => ipcRenderer.invoke('tunnel:status'),
  onTunnelStatus: (callback) => {
    const handler = (event, data) => callback(data);
    ipcRenderer.on('tunnel:status', handler);
    return () => ipcRenderer.removeListener('tunnel:status', handler);
  },
  setLiveTypeEnabled: (flag) => ipcRenderer.invoke('livetype:set-enabled', flag),
  getLiveTypeEnabled: () => ipcRenderer.invoke('livetype:get-enabled'),
  sendLiveTypeDelta: (delta) => ipcRenderer.send('livetype:delta', delta),
  pickImageAndOcr: () => ipcRenderer.invoke('ocr:pick-and-extract'),
  downloadAppUpdate: (opts) => ipcRenderer.invoke('update:download', opts),
  cancelAppUpdate: () => ipcRenderer.invoke('update:cancel'),
  installAppUpdateAndRestart: () => ipcRenderer.invoke('update:install-and-restart'),
  getAppUpdateStatus: () => ipcRenderer.invoke('update:get-status'),
  onAppUpdateProgress: (callback) => {
    const handler = (event, data) => callback(data);
    ipcRenderer.on('update:progress', handler);
    return () => ipcRenderer.removeListener('update:progress', handler);
  },
});

