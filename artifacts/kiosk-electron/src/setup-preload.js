"use strict";
// Preload for the first-run setup window only. Deliberately narrow: the setup
// page can probe addresses and save one config, nothing else.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("aetherSetup", {
  probeServer: (url) => ipcRenderer.invoke("setup:probe", url),
  discoverServers: () => ipcRenderer.invoke("setup:discover"),
  completeSetup: (payload) => ipcRenderer.invoke("setup:complete", payload),
});
