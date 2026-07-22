import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, DesktopModelStatus } from "./contracts.js";

const desktopIpc = {
    installModel: "helios:model:install",
    listInstalledModels: "helios:model:list",
    modelStatus: "helios:model:status",
} as const;

const bridge: DesktopBridge = Object.freeze({
    isDesktop: true,
    installModel: (slug: string) => ipcRenderer.invoke(desktopIpc.installModel, String(slug)),
    listInstalledModels: () => ipcRenderer.invoke(desktopIpc.listInstalledModels),
    onModelStatus: (listener: (status: DesktopModelStatus) => void) => {
        if (typeof listener !== "function") throw new TypeError("A model status listener is required.");
        const wrappedListener = (_event: Electron.IpcRendererEvent, status: DesktopModelStatus) => listener(status);
        ipcRenderer.on(desktopIpc.modelStatus, wrappedListener);
        return () => ipcRenderer.removeListener(desktopIpc.modelStatus, wrappedListener);
    },
});

contextBridge.exposeInMainWorld("heliosDesktop", bridge);
