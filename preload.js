const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  invoke: (ch, data) => ipcRenderer.invoke(ch, data),
  on: (ch, fn) => ipcRenderer.on(ch, (_, d) => fn(d)),
});
