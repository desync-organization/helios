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

export type AgentAccessMode = "ask" | "project" | "full";

export type AgentModelRole = "fast" | "planner" | "coder" | "embedding";

export type AgentExpertRole =
    | "manager"
    | "research"
    | "maintainer"
    | "coder"
    | "test"
    | "security"
    | "critic";

export type AgentToolName =
    | "list_directory"
    | "read_file"
    | "search_files"
    | "create_directory"
    | "write_file"
    | "apply_patch"
    | "git_status"
    | "git_diff"
    | "start_dev_server"
    | "run_command";

export type AgentTaskKind =
    | "orchestrator"
    | "inspect"
    | "implement"
    | "verify"
    | "review";

export type AgentTaskStatus =
    | "queued"
    | "ready"
    | "loading_model"
    | "running"
    | "awaiting_approval"
    | "verifying"
    | "succeeded"
    | "revision_requested"
    | "blocked"
    | "failed"
    | "cancelled"
    | "skipped";

export type AgentRunStatus =
    | "planning"
    | "validating"
    | "running"
    | "awaiting_approval"
    | "reviewing"
    | "completed"
    | "blocked"
    | "failed"
    | "cancelled";

export type AgentTaskBudget = {
    maxInputTokens: number;
    maxOutputTokens: number;
    maxToolCalls: number;
    timeoutMs: number;
};

export type AgentTask = {
    id: string;
    title: string;
    purpose: string;
    kind: AgentTaskKind;
    expertRole: AgentExpertRole;
    modelRole: AgentModelRole;
    modelId: string | null;
    modelName: string | null;
    dependsOn: string[];
    tools: AgentToolName[];
    acceptanceCriteria: string[];
    budget: AgentTaskBudget;
    status: AgentTaskStatus;
    attempt: number;
    evidence: string[];
    output?: string;
    error?: string;
};

export type AgentGraphEdge = {
    id: string;
    source: string;
    target: string;
    kind: "delegates" | "depends_on" | "revision" | "fallback";
};

export type AgentExecutionGraph = {
    schemaVersion: 1;
    runId: string;
    requestId: string;
    objective: string;
    revision: number;
    validated: boolean;
    status: AgentRunStatus;
    sequence: number;
    tasks: AgentTask[];
    edges: AgentGraphEdge[];
};

export type AgentToolStatus = "queued" | "awaiting_approval" | "running" | "succeeded" | "failed";

export type AgentToolTrace = {
    id: string;
    runId: string;
    taskId: string;
    name: AgentToolName;
    modelId: string;
    modelName: string;
    status: AgentToolStatus;
    summary: string;
    input: string;
    inputDigest: string;
    output?: string;
    outputDigest?: string;
    startedAt: string;
    completedAt?: string;
};

export type AgentApprovalDecision = "deny" | "allow_once" | "allow_run";

export type AgentApprovalRequest = {
    id: string;
    runId: string;
    requestId: string;
    taskId: string;
    toolName: AgentToolName;
    reason: string;
    command?: string;
    cwd: string;
    resources: string[];
    risk: "medium" | "high";
};

export type RuntimeServiceState = "stopped" | "starting" | "ready" | "error";

export type RuntimeService = {
    id:
        | "desktop"
        | "control-plane"
        | "hermes"
        | "policy"
        | "goose"
        | "model-server"
        | "embedding-index";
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
    projectPath: string;
    accessMode: AgentAccessMode;
    sglangPythonPath: string | null;
    activeModelId: string | null;
    services: RuntimeService[];
    models: DesktopModel[];
};

export type HermesMode = "maintain" | "build" | "security_audit" | "chat";

export type HermesMessage = {
    role: "user" | "assistant";
    content: string;
};

export type HermesConversation = {
    schemaVersion: 1;
    projectPath: string;
    messages: HermesMessage[];
    updatedAt: string | null;
};

export type HermesRequest = {
    requestId: string;
    modelId: string;
    mode: HermesMode;
    accessMode: AgentAccessMode;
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
        sequence?: number;
        timestamp?: string;
        type: "status";
        message: string;
        modelId: string;
    }
    | {
        requestId: string;
        sequence?: number;
        timestamp?: string;
        type: "token";
        token: string;
        modelId: string;
    }
    | {
        requestId: string;
        sequence?: number;
        timestamp?: string;
        type: "graph";
        graph: AgentExecutionGraph;
        modelId: string;
    }
    | {
        requestId: string;
        sequence?: number;
        timestamp?: string;
        type: "tool";
        trace: AgentToolTrace;
        modelId: string;
    }
    | {
        requestId: string;
        sequence?: number;
        timestamp?: string;
        type: "approval";
        approval: AgentApprovalRequest;
        modelId: string;
    }
    | {
        requestId: string;
        sequence?: number;
        timestamp?: string;
        type: "done";
        message: string;
        modelId: string;
        usage: HermesUsage;
    }
    | {
        requestId: string;
        sequence?: number;
        timestamp?: string;
        type: "error";
        message: string;
        modelId: string;
    };

export type RuntimeLogEvent = {
    timestamp: string;
    source: "desktop" | "models" | "sglang" | "hermes" | "security";
    level: "info" | "warning" | "error";
    message: string;
};

export type DesktopBridge = {
    isDesktop: true;
    getRuntimeSnapshot: () => Promise<RuntimeSnapshot>;
    getConversation: () => Promise<HermesConversation>;
    clearConversation: () => Promise<HermesConversation>;
    downloadModel: (modelId: string) => Promise<RuntimeSnapshot>;
    importOllamaModel: (modelId: string) => Promise<RuntimeSnapshot>;
    startModel: (modelId: string) => Promise<RuntimeSnapshot>;
    startAllServices: () => Promise<RuntimeSnapshot>;
    stopModel: () => Promise<RuntimeSnapshot>;
    runHermes: (request: HermesRequest) => Promise<void>;
    cancelHermes: (requestId: string) => Promise<void>;
    chooseProjectFolder: () => Promise<RuntimeSnapshot>;
    setAccessMode: (mode: AgentAccessMode) => Promise<RuntimeSnapshot>;
    resolveApproval: (approvalId: string, decision: AgentApprovalDecision) => Promise<void>;
    openModelsFolder: () => Promise<void>;
    openWorkspaceFolder: () => Promise<void>;
    onModelStatus: (listener: (status: DesktopModelStatus) => void) => () => void;
    onRuntimeSnapshot: (listener: (snapshot: RuntimeSnapshot) => void) => () => void;
    onHermesEvent: (listener: (event: HermesStreamEvent) => void) => () => void;
    onRuntimeLog: (listener: (event: RuntimeLogEvent) => void) => () => void;
};

export const desktopIpc = {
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
