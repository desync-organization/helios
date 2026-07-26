import { contextBridge, ipcRenderer } from "electron";
import type {
    AgentAccessMode,
    AgentApprovalDecision,
    DesktopBridge,
    DesktopModelStatus,
    HermesConversation,
    HermesRequest,
    HermesStreamEvent,
    RuntimeLogEvent,
    RuntimeSnapshot,
} from "./contracts.js";

const desktopIpc = {
    getRuntimeSnapshot: "helios:runtime:snapshot",
    getConversation: "helios:conversation:get",
    clearConversation: "helios:conversation:clear",
    downloadModel: "helios:model:download",
    importOllamaModel: "helios:model:import-ollama",
    startModel: "helios:model:start",
    startAllServices: "helios:runtime:start-all",
    stopModel: "helios:model:stop",
    runHermes: "helios:hermes:run",
    cancelHermes: "helios:hermes:cancel",
    chooseProjectFolder: "helios:project:choose-folder",
    setAccessMode: "helios:project:set-access-mode",
    resolveApproval: "helios:agent:resolve-approval",
    openModelsFolder: "helios:models:open-folder",
    openWorkspaceFolder: "helios:workspace:open-folder",
    modelStatus: "helios:event:model-status",
    runtimeSnapshot: "helios:event:runtime-snapshot",
    hermesEvent: "helios:event:hermes",
    runtimeLog: "helios:event:runtime-log",
} as const;

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
    if (typeof listener !== "function") throw new TypeError("An event listener is required.");
    const wrappedListener = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
    ipcRenderer.on(channel, wrappedListener);
    return () => ipcRenderer.removeListener(channel, wrappedListener);
}

const bridge: DesktopBridge = Object.freeze({
    isDesktop: true,
    getRuntimeSnapshot: () => ipcRenderer.invoke(desktopIpc.getRuntimeSnapshot) as Promise<RuntimeSnapshot>,
    getConversation: () => ipcRenderer.invoke(desktopIpc.getConversation) as Promise<HermesConversation>,
    clearConversation: () => ipcRenderer.invoke(desktopIpc.clearConversation) as Promise<HermesConversation>,
    downloadModel: (modelId: string) => (
        ipcRenderer.invoke(desktopIpc.downloadModel, String(modelId)) as Promise<RuntimeSnapshot>
    ),
    importOllamaModel: (modelId: string) => (
        ipcRenderer.invoke(desktopIpc.importOllamaModel, String(modelId)) as Promise<RuntimeSnapshot>
    ),
    startModel: (modelId: string) => (
        ipcRenderer.invoke(desktopIpc.startModel, String(modelId)) as Promise<RuntimeSnapshot>
    ),
    startAllServices: () => ipcRenderer.invoke(desktopIpc.startAllServices) as Promise<RuntimeSnapshot>,
    stopModel: () => ipcRenderer.invoke(desktopIpc.stopModel) as Promise<RuntimeSnapshot>,
    runHermes: (request: HermesRequest) => (
        ipcRenderer.invoke(desktopIpc.runHermes, request) as Promise<void>
    ),
    cancelHermes: (requestId: string) => (
        ipcRenderer.invoke(desktopIpc.cancelHermes, String(requestId)) as Promise<void>
    ),
    chooseProjectFolder: () => (
        ipcRenderer.invoke(desktopIpc.chooseProjectFolder) as Promise<RuntimeSnapshot>
    ),
    setAccessMode: (mode: AgentAccessMode) => (
        ipcRenderer.invoke(desktopIpc.setAccessMode, mode) as Promise<RuntimeSnapshot>
    ),
    resolveApproval: (approvalId: string, decision: AgentApprovalDecision) => (
        ipcRenderer.invoke(desktopIpc.resolveApproval, approvalId, decision) as Promise<void>
    ),
    openModelsFolder: () => ipcRenderer.invoke(desktopIpc.openModelsFolder) as Promise<void>,
    openWorkspaceFolder: () => ipcRenderer.invoke(desktopIpc.openWorkspaceFolder) as Promise<void>,
    onModelStatus: (listener: (status: DesktopModelStatus) => void) => (
        subscribe(desktopIpc.modelStatus, listener)
    ),
    onRuntimeSnapshot: (listener: (snapshot: RuntimeSnapshot) => void) => (
        subscribe(desktopIpc.runtimeSnapshot, listener)
    ),
    onHermesEvent: (listener: (event: HermesStreamEvent) => void) => (
        subscribe(desktopIpc.hermesEvent, listener)
    ),
    onRuntimeLog: (listener: (event: RuntimeLogEvent) => void) => (
        subscribe(desktopIpc.runtimeLog, listener)
    ),
});

contextBridge.exposeInMainWorld("heliosDesktop", bridge);
