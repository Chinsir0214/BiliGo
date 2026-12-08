const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('basBridge', {
  onRender(callback) {
    ipcRenderer.on('bas:render', (_event, request) => callback(request));
  },
  sendResult(result) {
    ipcRenderer.send('bas:result', result);
  }
});
