export type DesktopModelState =
    | "missing"
    | "downloading"
    | "verifying"
    | "installed"
    | "loading"
    | "running"
    | "error";

export type DesktopModelStatus = {
    id: string;
    state: DesktopModelState;
    progress: number;
    message: string;
};

export type DesktopModel = {
    id: string;
    name: string;
    family: string;
    role: "fast" | "planner" | "coder" | "embedding";
    repository: string;
    fileName: string;
    sha256: string;
    sizeBytes: number;
    ramGb: number;
    contextTokens: number;
    capabilities: string[];
    license: string;
    state: DesktopModelState;
    progress: number;
    installedBytes: number;
    active: boolean;
    localImportAvailable: boolean;
    error?: string;
};

export type RuntimeServiceState = "stopped" | "starting" | "ready" | "error";

export type RuntimeService = {
    id: "desktop" | "control-plane" | "hermes" | "policy" | "model-server" | "embedding-index";
    name: string;
    state: RuntimeServiceState;
    detail: string;
    pid?: number;
};

export type RuntimeSnapshot = {
    localOnly: true;
    appDataPath: string;
    modelsPath: string;
    workspacePath: string;
    llamaServerPath: string | null;
    activeModelId: string | null;
    services: RuntimeService[];
    models: DesktopModel[];
};

export type HermesMode = "maintain" | "build" | "security_audit" | "chat";

export type HermesMessage = {
    role: "user" | "assistant";
    content: string;
};

export type HermesRequest = {
    requestId: string;
    modelId: string;
    mode: HermesMode;
    prompt: string;
    history: HermesMessage[];
};

export type HermesUsage = {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    elapsedMs: number;
};

export type HermesStreamEvent =
    | {
        requestId: string;
        type: "status";
        message: string;
        modelId: string;
    }
    | {
        requestId: string;
        type: "token";
        token: string;
        modelId: string;
    }
    | {
        requestId: string;
        type: "done";
        message: string;
        modelId: string;
        usage: HermesUsage;
    }
    | {
        requestId: string;
        type: "error";
        message: string;
        modelId: string;
    };

export type RuntimeLogEvent = {
    timestamp: string;
    source: "desktop" | "models" | "llama.cpp" | "hermes" | "security";
    level: "info" | "warning" | "error";
    message: string;
};

export type DesktopBridge = {
    isDesktop: true;
    getRuntimeSnapshot: () => Promise<RuntimeSnapshot>;
    downloadModel: (modelId: string) => Promise<RuntimeSnapshot>;
    importOllamaModel: (modelId: string) => Promise<RuntimeSnapshot>;
    startModel: (modelId: string) => Promise<RuntimeSnapshot>;
    startAllServices: () => Promise<RuntimeSnapshot>;
    stopModel: () => Promise<RuntimeSnapshot>;
    runHermes: (request: HermesRequest) => Promise<void>;
    cancelHermes: (requestId: string) => Promise<void>;
    openModelsFolder: () => Promise<void>;
    openWorkspaceFolder: () => Promise<void>;
    onModelStatus: (listener: (status: DesktopModelStatus) => void) => () => void;
    onRuntimeSnapshot: (listener: (snapshot: RuntimeSnapshot) => void) => () => void;
    onHermesEvent: (listener: (event: HermesStreamEvent) => void) => () => void;
    onRuntimeLog: (listener: (event: RuntimeLogEvent) => void) => () => void;
};

export const desktopIpc = {
    getRuntimeSnapshot: "helios:runtime:snapshot",
    downloadModel: "helios:model:download",
    importOllamaModel: "helios:model:import-ollama",
    startModel: "helios:model:start",
    startAllServices: "helios:runtime:start-all",
    stopModel: "helios:model:stop",
    runHermes: "helios:hermes:run",
    cancelHermes: "helios:hermes:cancel",
    openModelsFolder: "helios:models:open-folder",
    openWorkspaceFolder: "helios:workspace:open-folder",
    modelStatus: "helios:event:model-status",
    runtimeSnapshot: "helios:event:runtime-snapshot",
    hermesEvent: "helios:event:hermes",
    runtimeLog: "helios:event:runtime-log",
} as const;
