import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type FormEvent,
    type JSX,
} from "react";
import { createRoot } from "react-dom/client";
import type {
    AgentAccessMode,
    AgentApprovalDecision,
    AgentApprovalRequest,
    AgentExecutionGraph,
    AgentTask,
    AgentToolTrace,
    DesktopBridge,
    DesktopModel,
    HermesConversation,
    HermesMessage,
    HermesMode,
    HermesStreamEvent,
    HermesUsage,
    RuntimeLogEvent,
    RuntimeService,
    RuntimeSnapshot,
} from "../contracts";
import { PipelineCanvas } from "./pipeline-canvas";
import { ToolTimeline } from "./tool-timeline";

declare global {
    interface Window {
        heliosDesktop?: DesktopBridge;
    }
}

type View = "hermes" | "models" | "services" | "activity";

type ConversationMessage = {
    id: string;
    requestId: string;
    role: "user" | "assistant";
    content: string;
    modelId?: string;
    status?: string;
    usage?: HermesUsage;
};

type GraphsByRequest = Record<string, AgentExecutionGraph>;
type TracesByRequest = Record<string, AgentToolTrace[]>;
type ApprovalsByRequest = Record<string, AgentApprovalRequest[]>;

const modeLabels: Array<{ id: HermesMode; label: string; description: string }> = [
    { id: "maintain", label: "Maintain", description: "Triage and repository maintenance" },
    { id: "build", label: "Build", description: "Plan and execute implementation work" },
    { id: "security_audit", label: "Audit", description: "Defensive repository review" },
    { id: "chat", label: "Chat", description: "Direct local model conversation" },
];

const accessModeLabels: Array<{
    id: AgentAccessMode;
    label: string;
    description: string;
}> = [
    { id: "ask", label: "Ask", description: "Ask before commands and project mutations" },
    { id: "project", label: "Project", description: "Run normal project work; ask for risky commands" },
    { id: "full", label: "Full access", description: "Execute as your signed-in computer user after one session confirmation" },
];

const initialLogs: RuntimeLogEvent[] = [{
    timestamp: new Date().toISOString(),
    source: "desktop",
    level: "info",
    message: "Local renderer initialized. Renderer network access is blocked.",
}];

function formatBytes(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${Math.round(bytes / 1024)} KB`;
}

function formatTime(timestamp: string): string {
    return new Intl.DateTimeFormat("en", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    }).format(new Date(timestamp));
}

function stateLabel(state: DesktopModel["state"] | RuntimeService["state"]): string {
    return state.replaceAll("_", " ").toUpperCase();
}

function statusTone(state: DesktopModel["state"] | RuntimeService["state"]): string {
    if (state === "ready" || state === "running" || state === "installed") return "is-ready";
    if (state === "error") return "is-error";
    if (state === "starting" || state === "loading" || state === "downloading" || state === "verifying") {
        return "is-working";
    }
    return "is-idle";
}

function projectName(projectPath: string | undefined): string {
    if (!projectPath) return "Choose project";
    const segments = projectPath.split(/[\\/]/).filter(Boolean);
    return segments.at(-1) ?? projectPath;
}

function persistedConversationMessages(conversation: HermesConversation): ConversationMessage[] {
    return conversation.messages.map((message, index) => {
        const requestId = `history_${Math.floor(index / 2)}`;
        return {
            id: `${requestId}_${message.role}_${index}`,
            requestId,
            role: message.role,
            content: message.content,
        };
    });
}

function BrandMark(): JSX.Element {
    return (
        <span className="brand-mark" aria-hidden="true">
            <span />
        </span>
    );
}

function StatusDot({ tone }: { tone: string }): JSX.Element {
    return <span className={`status-dot ${tone}`} aria-hidden="true" />;
}

function RuntimeBadge({ snapshot }: { snapshot: RuntimeSnapshot | null }): JSX.Element {
    const modelReady = Boolean(snapshot?.activeModelId);
    return (
        <div className="runtime-badge" aria-label={modelReady ? "Local inference ready" : "Local runtime idle"}>
            <StatusDot tone={modelReady ? "is-ready" : "is-idle"} />
            <span>{modelReady ? "INFERENCE READY" : "RUNTIME IDLE"}</span>
            <span className="runtime-divider">/</span>
            <strong>ON DEVICE</strong>
        </div>
    );
}

function App(): JSX.Element {
    const bridge = window.heliosDesktop;
    const [view, setView] = useState<View>("hermes");
    const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null);
    const [logs, setLogs] = useState<RuntimeLogEvent[]>(initialLogs);
    const [messages, setMessages] = useState<ConversationMessage[]>([]);
    const [graphsByRequest, setGraphsByRequest] = useState<GraphsByRequest>({});
    const [tracesByRequest, setTracesByRequest] = useState<TracesByRequest>({});
    const [approvalsByRequest, setApprovalsByRequest] = useState<ApprovalsByRequest>({});
    const [focusedRunId, setFocusedRunId] = useState<string | null>(null);
    const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
    const [mode, setMode] = useState<HermesMode>("build");
    const [selectedModelId, setSelectedModelId] = useState("auto");
    const [prompt, setPrompt] = useState("");
    const [requestId, setRequestId] = useState<string | null>(null);
    const [operationError, setOperationError] = useState<string | null>(null);
    const lastSequenceByRequest = useRef<Record<string, number>>({});
    const projectPathRef = useRef<string | null>(null);

    const clearTaskState = useCallback((): void => {
        setMessages([]);
        setGraphsByRequest({});
        setTracesByRequest({});
        setApprovalsByRequest({});
        setPrompt("");
        setFocusedRunId(null);
        setSelectedTaskId(null);
        setSelectedModelId("auto");
        lastSequenceByRequest.current = {};
    }, []);

    const acceptSnapshot = useCallback((value: RuntimeSnapshot): void => {
        const previousProjectPath = projectPathRef.current;
        projectPathRef.current = value.projectPath;
        if (previousProjectPath !== null && previousProjectPath !== value.projectPath) {
            clearTaskState();
        }
        setSnapshot(value);
    }, [clearTaskState]);

    const handleHermesEvent = useCallback((event: HermesStreamEvent): void => {
        if (
            event.sequence !== undefined
            && event.sequence <= (lastSequenceByRequest.current[event.requestId] ?? -1)
        ) {
            return;
        }
        if (event.sequence !== undefined) {
            lastSequenceByRequest.current[event.requestId] = event.sequence;
        }
        setFocusedRunId(event.requestId);

        if (event.type === "graph") {
            setGraphsByRequest((current) => ({ ...current, [event.requestId]: event.graph }));
            const runningTask = event.graph.tasks.find((task) => (
                ["loading_model", "running", "verifying"].includes(task.status)
            ));
            setMessages((current) => current.map((message) => (
                message.id === event.requestId
                    ? {
                        ...message,
                        modelId: event.modelId,
                        status: event.graph.status === "awaiting_approval"
                            ? "Waiting for permission"
                            : runningTask
                                ? `${runningTask.modelName ?? runningTask.modelId ?? "Routing model"} · ${runningTask.title} · ${runningTask.status.replaceAll("_", " ")}`
                                : event.graph.status === "completed"
                                    ? "Finalizing verified result"
                                    : event.graph.status.replaceAll("_", " "),
                    }
                    : message
            )));
            setSelectedTaskId((current) => (
                current && event.graph.tasks.some((task) => task.id === current)
                    ? current
                    : event.graph.tasks.find((task) => task.status === "running")?.id
                        ?? event.graph.tasks[0]?.id
                        ?? null
            ));
            return;
        }
        if (event.type === "tool") {
            setTracesByRequest((current) => {
                const existing = current[event.requestId] ?? [];
                const traceIndex = existing.findIndex((trace) => trace.id === event.trace.id);
                const next = [...existing];
                if (traceIndex === -1) next.push(event.trace);
                else next[traceIndex] = event.trace;
                return { ...current, [event.requestId]: next };
            });
            return;
        }
        if (event.type === "approval") {
            setApprovalsByRequest((current) => {
                const existing = current[event.requestId] ?? [];
                const next = [
                    ...existing.filter((approval) => approval.id !== event.approval.id),
                    event.approval,
                ];
                return { ...current, [event.requestId]: next };
            });
            setMessages((current) => current.map((message) => (
                message.id === event.requestId
                    ? { ...message, status: `Approval required for ${event.approval.toolName.replaceAll("_", " ")}` }
                    : message
            )));
            return;
        }
        if (event.type === "status") {
            setMessages((current) => current.map((message) => (
                message.id === event.requestId
                    ? { ...message, modelId: event.modelId, status: event.message }
                    : message
            )));
            return;
        }
        if (event.type === "token") {
            setMessages((current) => current.map((message) => (
                message.id === event.requestId
                    ? {
                        ...message,
                        content: message.content + event.token,
                        modelId: event.modelId,
                        status: `${event.modelId} · responding directly`,
                    }
                    : message
            )));
            return;
        }
        if (event.type === "done") {
            setMessages((current) => current.map((message) => (
                message.id === event.requestId
                    ? {
                        ...message,
                        content: event.message,
                        modelId: event.modelId,
                        status: undefined,
                        usage: event.usage,
                    }
                    : message
            )));
            setApprovalsByRequest((current) => ({ ...current, [event.requestId]: [] }));
            setRequestId((current) => current === event.requestId ? null : current);
            return;
        }
        if (event.type === "error") {
            setMessages((current) => current.map((message) => (
                message.id === event.requestId
                    ? { ...message, content: event.message, modelId: event.modelId, status: undefined }
                    : message
            )));
            setApprovalsByRequest((current) => ({ ...current, [event.requestId]: [] }));
            setRequestId((current) => current === event.requestId ? null : current);
        }
    }, []);

    useEffect(() => {
        if (!bridge) return;
        const cleanups = [
            bridge.onRuntimeSnapshot(acceptSnapshot),
            bridge.onModelStatus((status) => {
                setLogs((current) => [...current.slice(-299), {
                    timestamp: new Date().toISOString(),
                    source: "models",
                    level: status.state === "error" ? "error" : "info",
                    message: `${status.id}: ${status.message}`,
                }]);
            }),
            bridge.onRuntimeLog((event) => setLogs((current) => [...current.slice(-299), event])),
            bridge.onHermesEvent(handleHermesEvent),
        ];
        void bridge.getRuntimeSnapshot()
            .then(acceptSnapshot)
            .catch((error: unknown) => setOperationError(error instanceof Error ? error.message : String(error)));
        return () => cleanups.forEach((cleanup) => cleanup());
    }, [acceptSnapshot, bridge, handleHermesEvent]);

    useEffect(() => {
        if (!bridge || !snapshot?.projectPath) return;
        const expectedProjectPath = snapshot.projectPath;
        void bridge.getConversation()
            .then((conversation) => {
                if (conversation.projectPath !== expectedProjectPath) return;
                setMessages(persistedConversationMessages(conversation));
            })
            .catch((error: unknown) => {
                setOperationError(error instanceof Error ? error.message : String(error));
            });
    }, [bridge, snapshot?.projectPath]);

    const usableChatModels = useMemo(() => (
        snapshot?.models
            .filter((model) => (
                model.role !== "embedding"
                && ["installed", "loading", "running"].includes(model.state)
            ))
            .sort((left, right) => (
                ["coder", "planner", "fast"].indexOf(left.role)
                - ["coder", "planner", "fast"].indexOf(right.role)
                || Number(right.active) - Number(left.active)
            )) ?? []
    ), [snapshot]);
    const autoModel = usableChatModels[0] ?? null;
    const selectedModel = selectedModelId === "auto" || mode !== "chat"
        ? autoModel
        : usableChatModels.find((model) => model.id === selectedModelId) ?? null;
    const installedChatModels = useMemo(
        () => snapshot?.models.filter((model) => model.role !== "embedding" && model.state !== "missing") ?? [],
        [snapshot],
    );
    const activeGraph = focusedRunId ? graphsByRequest[focusedRunId] ?? null : null;
    const selectedTask = activeGraph?.tasks.find((task) => task.id === selectedTaskId) ?? null;

    async function runOperation(operation: () => Promise<RuntimeSnapshot>): Promise<void> {
        setOperationError(null);
        try {
            acceptSnapshot(await operation());
        } catch (error) {
            setOperationError(error instanceof Error ? error.message : String(error));
        }
    }

    async function runVoidOperation(operation: () => Promise<void>): Promise<void> {
        setOperationError(null);
        try {
            await operation();
        } catch (error) {
            setOperationError(error instanceof Error ? error.message : String(error));
        }
    }

    async function sendPrompt(event: FormEvent): Promise<void> {
        event.preventDefault();
        if (!bridge || requestId || !prompt.trim()) return;
        if (!selectedModel) {
            setOperationError(
                selectedModelId === "auto"
                    ? "Auto requires at least one installed local chat model."
                    : "The selected Direct Chat model is not installed.",
            );
            setView("models");
            return;
        }
        const cleanPrompt = prompt.trim();
        const id = `hermes_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
        const history: HermesMessage[] = messages
            .filter((message) => message.content.trim().length > 0)
            .slice(-20)
            .map((message) => ({
                role: message.role,
                content: message.content.slice(0, 8_192),
            }));
        setMessages((current) => [
            ...current,
            { id: `${id}_user`, requestId: id, role: "user", content: cleanPrompt },
            { id, requestId: id, role: "assistant", content: "", status: "Choosing the fastest valid route" },
        ]);
        setPrompt("");
        setRequestId(id);
        setFocusedRunId(id);
        setSelectedTaskId(null);
        setOperationError(null);
        const requestedModelId = selectedModelId === "auto" ? "auto" : selectedModel.id;
        try {
            await bridge.runHermes({
                requestId: id,
                modelId: requestedModelId,
                mode,
                accessMode: snapshot?.accessMode ?? "project",
                prompt: cleanPrompt,
                history,
            });
        } catch (error) {
            handleHermesEvent({
                requestId: id,
                type: "error",
                modelId: requestedModelId,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async function cancelInference(): Promise<void> {
        if (!bridge || !requestId) return;
        await runVoidOperation(() => bridge.cancelHermes(requestId));
    }

    async function startNewConversation(): Promise<void> {
        if (!bridge || requestId) return;
        setView("hermes");
        setOperationError(null);
        try {
            await bridge.clearConversation();
            clearTaskState();
        } catch (error) {
            setOperationError(error instanceof Error ? error.message : String(error));
        }
    }

    async function resolveApproval(
        approval: AgentApprovalRequest,
        decision: AgentApprovalDecision,
    ): Promise<void> {
        if (!bridge) return;
        try {
            await bridge.resolveApproval(approval.id, decision);
            setApprovalsByRequest((current) => ({
                ...current,
                [approval.requestId]: (current[approval.requestId] ?? [])
                    .filter((candidate) => candidate.id !== approval.id),
            }));
            setMessages((current) => current.map((message) => (
                message.id === approval.requestId
                    ? {
                        ...message,
                        status: decision === "deny"
                            ? "Permission denied · stopping task"
                            : "Permission granted · resuming pipeline",
                    }
                    : message
            )));
        } catch (error) {
            setOperationError(error instanceof Error ? error.message : String(error));
        }
    }

    if (!bridge) {
        return (
            <main className="fatal-state">
                <BrandMark />
                <p>HELIOS STARTUP FAILURE</p>
                <h1>Secure desktop bridge unavailable.</h1>
            </main>
        );
    }

    return (
        <div className="app-shell">
            <header className="topbar">
                <div className="brand">
                    <BrandMark />
                    <span>HELIOS</span>
                    <span className="brand-slash">/</span>
                    <span className="brand-product">HERMES</span>
                </div>
                <div className="project-controls">
                    <button
                        className="project-selector"
                        disabled={Boolean(requestId)}
                        onClick={() => runOperation(() => bridge.chooseProjectFolder())}
                        title={snapshot?.projectPath}
                        type="button"
                    >
                        <span>PROJECT</span>
                        <strong>{projectName(snapshot?.projectPath)}</strong>
                    </button>
                    <label className="access-selector">
                        <span>ACCESS</span>
                        <select
                            aria-label="Agent access policy"
                            disabled={Boolean(requestId)}
                            onChange={(event) => runOperation(() => (
                                bridge.setAccessMode(event.target.value as AgentAccessMode)
                            ))}
                            title={accessModeLabels.find((item) => item.id === snapshot?.accessMode)?.description}
                            value={snapshot?.accessMode ?? "project"}
                        >
                            {accessModeLabels.map((item) => (
                                <option key={item.id} value={item.id}>{item.label}</option>
                            ))}
                        </select>
                    </label>
                </div>
                <RuntimeBadge snapshot={snapshot} />
            </header>

            <aside className="sidebar">
                <div>
                    <button
                        className="new-task-button"
                        disabled={Boolean(requestId)}
                        onClick={() => void startNewConversation()}
                        type="button"
                    >
                        <span aria-hidden="true">＋</span>
                        New task
                    </button>
                    <nav aria-label="Primary navigation">
                        {([
                            ["hermes", "01", "Agent"],
                            ["models", "02", "Models"],
                            ["services", "03", "Runtime"],
                            ["activity", "04", "Activity"],
                        ] as Array<[View, string, string]>).map(([id, number, label]) => (
                            <button
                                aria-pressed={view === id}
                                className={view === id ? "nav-item is-active" : "nav-item"}
                                key={id}
                                onClick={() => setView(id)}
                                type="button"
                            >
                                <span>{number}</span>
                                {label}
                            </button>
                        ))}
                    </nav>
                </div>
                <div className="sidebar-foot">
                    <span>MODEL EXECUTION</span>
                    <strong>ON DEVICE</strong>
                    <small>Renderer network blocked</small>
                </div>
            </aside>

            <main className="workspace">
                {operationError && (
                    <div className="error-strip" role="alert">
                        <span>{operationError}</span>
                        <button onClick={() => setOperationError(null)} type="button">DISMISS</button>
                    </div>
                )}
                {view === "hermes" && (
                    <HermesView
                        activeGraph={activeGraph}
                        activeRunId={focusedRunId}
                        approvalsByRequest={approvalsByRequest}
                        cancelInference={cancelInference}
                        installedModels={installedChatModels}
                        messages={messages}
                        mode={mode}
                        openWorkspace={() => runVoidOperation(() => bridge.openWorkspaceFolder())}
                        prompt={prompt}
                        requestId={requestId}
                        resolveApproval={resolveApproval}
                        selectedModel={selectedModel}
                        selectedModelId={selectedModelId}
                        selectedTask={selectedTask}
                        selectedTaskId={selectedTaskId}
                        sendPrompt={sendPrompt}
                        setMode={(nextMode) => {
                            setMode(nextMode);
                            if (nextMode !== "chat") setSelectedModelId("auto");
                        }}
                        setPrompt={setPrompt}
                        setSelectedModelId={setSelectedModelId}
                        setSelectedTaskId={setSelectedTaskId}
                        snapshot={snapshot}
                        startRuntime={() => runOperation(() => bridge.startAllServices())}
                        tracesByRequest={tracesByRequest}
                    />
                )}
                {view === "models" && (
                    <ModelsView
                        downloadModel={(modelId) => runOperation(() => bridge.downloadModel(modelId))}
                        importOllamaModel={(modelId) => runOperation(() => bridge.importOllamaModel(modelId))}
                        openFolder={() => runVoidOperation(() => bridge.openModelsFolder())}
                        runActive={Boolean(requestId)}
                        snapshot={snapshot}
                        startModel={(modelId) => runOperation(() => bridge.startModel(modelId))}
                        startRuntime={() => runOperation(() => bridge.startAllServices())}
                    />
                )}
                {view === "services" && <ServicesView snapshot={snapshot} />}
                {view === "activity" && <ActivityView logs={logs} snapshot={snapshot} />}
            </main>
        </div>
    );
}

type HermesViewProps = {
    activeGraph: AgentExecutionGraph | null;
    activeRunId: string | null;
    approvalsByRequest: ApprovalsByRequest;
    cancelInference: () => Promise<void>;
    installedModels: DesktopModel[];
    messages: ConversationMessage[];
    mode: HermesMode;
    openWorkspace: () => Promise<void>;
    prompt: string;
    requestId: string | null;
    resolveApproval: (
        approval: AgentApprovalRequest,
        decision: AgentApprovalDecision,
    ) => Promise<void>;
    selectedModel: DesktopModel | null;
    selectedModelId: string;
    selectedTask: AgentTask | null;
    selectedTaskId: string | null;
    sendPrompt: (event: FormEvent) => Promise<void>;
    setMode: (mode: HermesMode) => void;
    setPrompt: (prompt: string) => void;
    setSelectedModelId: (modelId: string) => void;
    setSelectedTaskId: (taskId: string | null) => void;
    snapshot: RuntimeSnapshot | null;
    startRuntime: () => Promise<void>;
    tracesByRequest: TracesByRequest;
};

function ExecutionSummary({ graph }: { graph: AgentExecutionGraph }): JSX.Element {
    const current = graph.tasks.find((task) => (
        ["awaiting_approval", "loading_model", "running", "verifying"].includes(task.status)
    )) ?? [...graph.tasks].reverse().find((task) => task.status === "succeeded") ?? graph.tasks[0];
    if (!current) return <></>;
    const completed = graph.tasks.filter((task) => task.status === "succeeded").length;
    return (
        <section className={`execution-summary is-${current.status}`} aria-label="Current execution summary">
            <div className="execution-summary-heading">
                <span>WHAT HERMES IS DOING</span>
                <small>{completed}/{graph.tasks.length} STEPS COMPLETE</small>
            </div>
            <strong>{current.title}</strong>
            <p>{current.purpose}</p>
            <dl>
                <div>
                    <dt>Model</dt>
                    <dd>{current.modelName ?? current.modelId ?? "Selecting compatible SLM"}</dd>
                </div>
                <div>
                    <dt>Role</dt>
                    <dd>{current.expertRole.replaceAll("_", " ")}</dd>
                </div>
                <div>
                    <dt>Status</dt>
                    <dd>{current.status.replaceAll("_", " ")}</dd>
                </div>
            </dl>
            <small className="execution-summary-note">
                Operational summary only · private model reasoning is never exposed
            </small>
        </section>
    );
}

function HermesView(props: HermesViewProps): JSX.Element {
    const messageListRef = useRef<HTMLDivElement>(null);
    const shouldFollowRef = useRef(true);
    const activeModel = props.snapshot?.models.find((model) => model.active);
    const liveStatus = props.requestId
        ? props.messages.find((message) => message.id === props.requestId)?.status ?? "Agent running"
        : "Agent idle";

    useEffect(() => {
        if (!shouldFollowRef.current) return;
        const list = messageListRef.current;
        if (list) list.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
    }, [props.messages, props.tracesByRequest, props.approvalsByRequest]);

    return (
        <section className="hermes-layout view-enter">
            <div className="conversation">
                <header className="agent-header">
                    <div>
                        <p>LOCAL AGENT</p>
                        <h1>{props.requestId ? "Working on task" : "New task"}</h1>
                    </div>
                    <div className="mode-switcher" aria-label="Hermes mode" role="group">
                        {modeLabels.map((item) => (
                            <button
                                aria-pressed={props.mode === item.id}
                                className={props.mode === item.id ? "is-active" : ""}
                                disabled={Boolean(props.requestId)}
                                key={item.id}
                                onClick={() => props.setMode(item.id)}
                                title={item.description}
                                type="button"
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                </header>

                <div
                    className="message-list"
                    onScroll={(event) => {
                        const element = event.currentTarget;
                        shouldFollowRef.current = (
                            element.scrollHeight - element.scrollTop - element.clientHeight < 96
                        );
                    }}
                    ref={messageListRef}
                >
                    <p className="sr-only" aria-live="polite">{liveStatus}</p>
                    {props.messages.length === 0 && (
                        <div className="empty-conversation">
                            <span className="empty-index">HERMES / AUTO</span>
                            <h2>What should Hermes do?</h2>
                            <p>
                                Hermes answers simple requests directly. Coding work gets an objective-specific
                                plan, local SLM assignments, tool execution, and verification.
                            </p>
                            <div className="empty-context">
                                <span>PROJECT</span>
                                <code>{props.snapshot?.projectPath ?? "Choose a project from the top bar"}</code>
                            </div>
                            {!activeModel && props.installedModels.length > 0 && (
                                <button className="text-action" onClick={props.startRuntime} type="button">
                                    START LOCAL RUNTIME →
                                </button>
                            )}
                        </div>
                    )}
                    <div className="thread">
                        {props.messages.map((message) => {
                            const traces = props.tracesByRequest[message.requestId] ?? [];
                            const approvals = props.approvalsByRequest[message.requestId] ?? [];
                            const graph = props.activeGraph?.requestId === message.requestId
                                ? props.activeGraph
                                : null;
                            return (
                                <article className={`message message-${message.role}`} key={message.id}>
                                    <div className="message-meta">
                                        <span>{message.role === "user" ? "YOU" : "HERMES"}</span>
                                        {(message.status || message.modelId) && (
                                            <small>{message.status ?? `MODEL · ${message.modelId}`}</small>
                                        )}
                                    </div>
                                    <div className="message-body">
                                        {message.role === "assistant" && graph && (
                                            <ExecutionSummary graph={graph} />
                                        )}
                                        {message.role === "assistant" && (traces.length > 0 || approvals.length > 0) && (
                                            <ToolTimeline
                                                onApprove={(approval, decision) => (
                                                    props.resolveApproval(approval, decision)
                                                )}
                                                onDeny={(approval) => props.resolveApproval(approval, "deny")}
                                                pendingApprovals={approvals}
                                                traces={traces}
                                            />
                                        )}
                                        {(message.content || message.role === "assistant") && (
                                            <div
                                                className={message.status
                                                    ? "message-content is-streaming"
                                                    : "message-content"}
                                            >
                                                {message.content || " "}
                                            </div>
                                        )}
                                        {message.usage && (
                                            <div className="message-usage">
                                                {message.usage.totalTokens} TOKENS ·{" "}
                                                {(message.usage.elapsedMs / 1000).toFixed(1)} S · $0.000 LOCAL
                                            </div>
                                        )}
                                    </div>
                                </article>
                            );
                        })}
                    </div>
                </div>

                <form className="composer" onSubmit={props.sendPrompt}>
                    <textarea
                        aria-label="Give Hermes a task"
                        disabled={Boolean(props.requestId)}
                        onChange={(event) => props.setPrompt(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.shiftKey) {
                                event.preventDefault();
                                event.currentTarget.form?.requestSubmit();
                            }
                        }}
                        placeholder="Ask Hermes to inspect, build, test, or change this project…"
                        rows={3}
                        value={props.prompt}
                    />
                    <div className="composer-toolbar">
                        <div className="model-select-wrap">
                            <span>AGENT</span>
                            <select
                                aria-label="Agent model routing"
                                disabled={Boolean(props.requestId)}
                                onChange={(event) => props.setSelectedModelId(event.target.value)}
                                value={props.selectedModelId}
                            >
                                <option value="auto">Auto · adaptive Hermes routing</option>
                                {props.mode === "chat" && (
                                    (props.snapshot?.models ?? [])
                                        .filter((model) => model.role !== "embedding")
                                        .map((model) => (
                                            <option disabled={model.state === "missing"} key={model.id} value={model.id}>
                                                Direct Chat · {model.name}
                                                {model.state === "missing" ? " — download required" : ""}
                                            </option>
                                        ))
                                )}
                            </select>
                        </div>
                        <div className="composer-context">
                            <span>{props.snapshot?.accessMode?.toUpperCase() ?? "PROJECT"} ACCESS</span>
                            <span aria-hidden="true">·</span>
                            <span>
                                {props.selectedModelId === "auto"
                                    ? "DIRECT ANSWER OR PLANNED AGENT"
                                    : `DIRECT CHAT · ${props.selectedModel?.name ?? "NO MODEL"}`}
                            </span>
                        </div>
                        {props.requestId ? (
                            <button className="primary-action stop-action" onClick={props.cancelInference} type="button">
                                STOP
                            </button>
                        ) : (
                            <button
                                className="primary-action"
                                disabled={!props.prompt.trim() || !props.selectedModel}
                                type="submit"
                            >
                                RUN TASK
                            </button>
                        )}
                    </div>
                </form>
            </div>

            <aside className="execution-inspector" aria-label="Execution inspector">
                <PipelineCanvas
                    graph={props.activeGraph}
                    onSelectTask={props.setSelectedTaskId}
                    selectedTaskId={props.selectedTaskId}
                />
                <TaskDetails task={props.selectedTask} />
                <div className="inspector-runtime">
                    <div className="inspector-runtime-heading">
                        <span>LOCAL SERVICES</span>
                        <small>{props.activeRunId ? "RUN SELECTED" : "IDLE"}</small>
                    </div>
                    <div className="inspector-services">
                        {(props.snapshot?.services ?? []).map((service) => (
                            <div key={service.id}>
                                <StatusDot tone={statusTone(service.state)} />
                                <span>{service.name}</span>
                                <small>{stateLabel(service.state)}</small>
                            </div>
                        ))}
                    </div>
                    <button className="text-action workspace-action" onClick={props.openWorkspace} type="button">
                        OPEN PROJECT →
                    </button>
                </div>
            </aside>
        </section>
    );
}

function TaskDetails({ task }: { task: AgentTask | null }): JSX.Element {
    if (!task) {
        return (
            <section className="task-details task-details-empty">
                <p>SELECTED STEP</p>
                <span>Select a pipeline node to inspect its assignment and evidence.</span>
            </section>
        );
    }
    return (
        <section className="task-details" aria-labelledby="selected-task-heading">
            <p>SELECTED STEP · {task.status.replaceAll("_", " ").toUpperCase()}</p>
            <h3 id="selected-task-heading">{task.title}</h3>
            <span>{task.purpose}</span>
            <dl>
                <div>
                    <dt>SLM</dt>
                    <dd>{task.modelName ?? task.modelId ?? "Awaiting assignment"}</dd>
                </div>
                <div>
                    <dt>Role</dt>
                    <dd>{task.expertRole.replaceAll("_", " ")}</dd>
                </div>
                <div>
                    <dt>Attempt</dt>
                    <dd>{task.attempt}</dd>
                </div>
            </dl>
            {task.tools.length > 0 && (
                <div className="task-detail-list">
                    <strong>TOOLS</strong>
                    <p>{task.tools.map((tool) => tool.replaceAll("_", " ")).join(" · ")}</p>
                </div>
            )}
            {task.acceptanceCriteria.length > 0 && (
                <div className="task-detail-list">
                    <strong>ACCEPTANCE</strong>
                    <ul>
                        {task.acceptanceCriteria.map((criterion) => (
                            <li key={criterion}>{criterion}</li>
                        ))}
                    </ul>
                </div>
            )}
            {task.evidence.length > 0 && (
                <div className="task-detail-list">
                    <strong>EVIDENCE</strong>
                    <ul>
                        {task.evidence.map((evidence) => <li key={evidence}>{evidence}</li>)}
                    </ul>
                </div>
            )}
        </section>
    );
}

type ModelsViewProps = {
    snapshot: RuntimeSnapshot | null;
    downloadModel: (modelId: string) => Promise<void>;
    importOllamaModel: (modelId: string) => Promise<void>;
    openFolder: () => Promise<void>;
    runActive: boolean;
    startModel: (modelId: string) => Promise<void>;
    startRuntime: () => Promise<void>;
};

function ModelsView(props: ModelsViewProps): JSX.Element {
    return (
        <section className="models-view view-enter">
            <div className="section-heading models-heading">
                <div>
                    <p>PINNED LOCAL WEIGHTS / SHA-256 VERIFIED</p>
                    <h1>Local models</h1>
                </div>
                <div className="heading-actions">
                    <button onClick={props.openFolder} type="button">OPEN STORAGE</button>
                    <button
                        className="button-bright"
                        disabled={props.runActive}
                        onClick={props.startRuntime}
                        type="button"
                    >
                        START INSTALLED
                    </button>
                </div>
            </div>
            <div className="model-table-head">
                <span>MODEL</span>
                <span>ROLE</span>
                <span>STORAGE / RAM</span>
                <span>LICENSE</span>
                <span>STATE</span>
                <span />
            </div>
            <div className="model-list">
                {(props.snapshot?.models ?? []).map((model, index) => (
                    <article className="model-row" key={model.id}>
                        <div className="model-identity">
                            <span className="model-number">{String(index + 1).padStart(2, "0")}</span>
                            <div>
                                <strong>{model.name}</strong>
                                <small>{model.family}</small>
                                <p>{model.capabilities.join(" · ")}</p>
                            </div>
                        </div>
                        <span className="model-role">{model.role.toUpperCase()}</span>
                        <span className="model-spec">{formatBytes(model.sizeBytes)} / {model.ramGb} GB</span>
                        <span className="model-license">{model.license}</span>
                        <div className="model-state">
                            <span className={statusTone(model.state)}>
                                <StatusDot tone={statusTone(model.state)} />
                                {stateLabel(model.state)}
                            </span>
                            {(model.state === "downloading" || model.state === "verifying") && (
                                <progress max={100} value={model.progress}>{model.progress}%</progress>
                            )}
                        </div>
                        <div className="model-action">
                            {(model.state === "missing" || model.state === "error") && (
                                <>
                                    {model.localImportAvailable && (
                                        <button
                                            disabled={props.runActive}
                                            onClick={() => props.importOllamaModel(model.id)}
                                            type="button"
                                        >
                                            IMPORT LOCAL
                                        </button>
                                    )}
                                    <button
                                        disabled={props.runActive}
                                        onClick={() => props.downloadModel(model.id)}
                                        type="button"
                                    >
                                        DOWNLOAD
                                    </button>
                                </>
                            )}
                            {model.state === "installed" && (
                                <button
                                    disabled={props.runActive}
                                    onClick={() => props.startModel(model.id)}
                                    type="button"
                                >
                                    {model.role === "embedding" ? "START INDEX" : "LOAD MODEL"}
                                </button>
                            )}
                            {(model.state === "loading" || model.state === "downloading" || model.state === "verifying") && (
                                <span>{model.progress}%</span>
                            )}
                            {model.state === "running" && <strong>ACTIVE</strong>}
                        </div>
                    </article>
                ))}
            </div>
            <footer className="models-foot">
                <span>MODEL PATH</span>
                <code>{props.snapshot?.modelsPath ?? "Initializing…"}</code>
                <span>NO .ENV REQUIRED</span>
            </footer>
        </section>
    );
}

function ServicesView({ snapshot }: { snapshot: RuntimeSnapshot | null }): JSX.Element {
    return (
        <section className="services-view view-enter">
            <div className="section-heading">
                <div>
                    <p>ACTUAL PROCESSES / LOCAL BOUNDARY</p>
                    <h1>Runtime</h1>
                </div>
            </div>
            <div className="service-diagram" aria-label="Local runtime request path">
                <div className="diagram-node diagram-user">YOU</div>
                <span>IPC</span>
                <div className="diagram-node">ELECTRON</div>
                <span>PLAN + POLICY</span>
                <div className="diagram-node">HERMES</div>
                <span>127.0.0.1</span>
                <div className="diagram-node diagram-model">SGLANG</div>
            </div>
            <div className="service-list">
                {(snapshot?.services ?? []).map((service, index) => (
                    <article key={service.id}>
                        <span>{String(index + 1).padStart(2, "0")}</span>
                        <div>
                            <strong>{service.name}</strong>
                            <p>{service.detail}</p>
                        </div>
                        <div className={`service-state ${statusTone(service.state)}`}>
                            <StatusDot tone={statusTone(service.state)} />
                            {stateLabel(service.state)}
                        </div>
                        <code>{service.pid ? `PID ${service.pid}` : "IN PROCESS"}</code>
                    </article>
                ))}
            </div>
            <div className="local-boundary">
                <strong>LOCAL INFERENCE BOUNDARY</strong>
                <p>
                    The renderer cannot make network requests. Model traffic travels through the
                    Electron main process to token-protected SGLang endpoints bound to loopback.
                    Agent tools operate under the selected project and access policy shown above.
                </p>
            </div>
        </section>
    );
}

function ActivityView({ logs, snapshot }: {
    logs: RuntimeLogEvent[];
    snapshot: RuntimeSnapshot | null;
}): JSX.Element {
    return (
        <section className="activity-view view-enter">
            <div className="section-heading">
                <div>
                    <p>LOCAL EVENT STREAM</p>
                    <h1>Activity</h1>
                </div>
                <span className="event-count">{logs.length} EVENTS</span>
            </div>
            <div className="activity-console">
                {logs.slice().reverse().map((log, index) => (
                    <div className={`log-line log-${log.level}`} key={`${log.timestamp}-${index}`}>
                        <time>{formatTime(log.timestamp)}</time>
                        <span>{log.source.toUpperCase()}</span>
                        <p>{log.message}</p>
                    </div>
                ))}
            </div>
            <footer className="activity-foot">
                <span>PROJECT</span>
                <code>{snapshot?.projectPath ?? "Initializing…"}</code>
            </footer>
        </section>
    );
}

createRoot(document.getElementById("root")!).render(<App />);
