import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type JSX } from "react";
import { createRoot } from "react-dom/client";
import type {
    DesktopBridge,
    DesktopModel,
    HermesMessage,
    HermesMode,
    HermesStreamEvent,
    HermesUsage,
    RuntimeLogEvent,
    RuntimeService,
    RuntimeSnapshot,
} from "../contracts";

declare global {
    interface Window {
        heliosDesktop?: DesktopBridge;
    }
}

type View = "hermes" | "models" | "services" | "activity";

type ConversationMessage = {
    id: string;
    role: "user" | "assistant";
    content: string;
    status?: string;
    usage?: HermesUsage;
};

const modeLabels: Array<{ id: HermesMode; label: string; description: string }> = [
    { id: "maintain", label: "Maintain", description: "Triage and repository maintenance" },
    { id: "build", label: "Build", description: "Requirements through implementation" },
    { id: "security_audit", label: "Audit", description: "Defensive repository review" },
    { id: "chat", label: "Chat", description: "Direct local model conversation" },
];

const initialLogs: RuntimeLogEvent[] = [{
    timestamp: new Date().toISOString(),
    source: "desktop",
    level: "info",
    message: "Local renderer initialized. Network access is disabled in this process.",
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
        <div className="runtime-badge">
            <StatusDot tone={modelReady ? "is-ready" : "is-idle"} />
            <span>{modelReady ? "INFERENCE READY" : "LOCAL RUNTIME"}</span>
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
    const [mode, setMode] = useState<HermesMode>("build");
    const [selectedModelId, setSelectedModelId] = useState("hermes-coder-7b");
    const [prompt, setPrompt] = useState("");
    const [requestId, setRequestId] = useState<string | null>(null);
    const [operationError, setOperationError] = useState<string | null>(null);
    const activeModelIdRef = useRef<string | null>(null);

    const handleHermesEvent = useCallback((event: HermesStreamEvent): void => {
        if (event.type === "status") {
            setMessages((current) => current.map((message) => (
                message.id === event.requestId ? { ...message, status: event.message } : message
            )));
            return;
        }
        if (event.type === "token") {
            setMessages((current) => current.map((message) => (
                message.id === event.requestId
                    ? { ...message, content: message.content + event.token, status: "Streaming locally" }
                    : message
            )));
            return;
        }
        if (event.type === "done") {
            setMessages((current) => current.map((message) => (
                message.id === event.requestId
                    ? { ...message, content: event.message, status: undefined, usage: event.usage }
                    : message
            )));
            setRequestId(null);
            return;
        }
        setMessages((current) => current.map((message) => (
            message.id === event.requestId
                ? { ...message, content: event.message, status: undefined }
                : message
        )));
        setRequestId(null);
    }, []);

    useEffect(() => {
        if (!bridge) return;
        const cleanups = [
            bridge.onRuntimeSnapshot((value) => {
                if (
                    activeModelIdRef.current
                    && value.activeModelId
                    && activeModelIdRef.current !== value.activeModelId
                ) {
                    setMessages([]);
                }
                activeModelIdRef.current = value.activeModelId;
                setSnapshot(value);
            }),
            bridge.onModelStatus((status) => {
                setLogs((current) => [...current.slice(-299), {
                    timestamp: new Date().toISOString(),
                    source: "models",
                    level: status.state === "error" ? "error" : "info",
                    message: `${status.id}: ${status.message}`,
                }]);
            }),
            bridge.onRuntimeLog((event) => setLogs((current) => [...current.slice(-299), event])),
            bridge.onHermesEvent((event) => handleHermesEvent(event)),
        ];
        void bridge.getRuntimeSnapshot()
            .then(setSnapshot)
            .catch((error: unknown) => setOperationError(error instanceof Error ? error.message : String(error)));
        return () => cleanups.forEach((cleanup) => cleanup());
    }, [bridge, handleHermesEvent]);

    useEffect(() => {
        document.getElementById("message-end")?.scrollIntoView({ behavior: "smooth", block: "end" });
    }, [messages]);

    const requestedModel = snapshot?.models.find((model) => model.id === selectedModelId) ?? null;
    const requestedModelIsUsable = requestedModel
        && requestedModel.role !== "embedding"
        && ["installed", "loading", "running"].includes(requestedModel.state);
    const usableChatModels = snapshot?.models
        .filter((model) => (
            model.role !== "embedding"
            && ["installed", "loading", "running"].includes(model.state)
        ))
        .sort((left, right) => (
            Number(right.active) - Number(left.active)
            || ["coder", "planner", "fast"].indexOf(left.role) - ["coder", "planner", "fast"].indexOf(right.role)
        )) ?? [];
    const selectedModel = requestedModelIsUsable ? requestedModel : usableChatModels[0] ?? null;
    const effectiveSelectedModelId = selectedModel?.id ?? selectedModelId;
    const installedChatModels = useMemo(
        () => snapshot?.models.filter((model) => model.role !== "embedding" && model.state !== "missing") ?? [],
        [snapshot],
    );

    async function runOperation(operation: () => Promise<RuntimeSnapshot>): Promise<void> {
        setOperationError(null);
        try {
            setSnapshot(await operation());
        } catch (error) {
            setOperationError(error instanceof Error ? error.message : String(error));
        }
    }

    async function sendPrompt(event: FormEvent): Promise<void> {
        event.preventDefault();
        if (!bridge || requestId || !prompt.trim()) return;
        if (!selectedModel || selectedModel.state === "missing" || selectedModel.role === "embedding") {
            setOperationError("Download and select a chat model before asking Hermes.");
            setView("models");
            return;
        }
        const cleanPrompt = prompt.trim();
        const id = `hermes_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
        const history: HermesMessage[] = messages
            .filter((message) => message.content.trim().length > 0)
            .slice(-20)
            .map((message) => ({ role: message.role, content: message.content }));
        setMessages((current) => [
            ...current,
            { id: `${id}_user`, role: "user", content: cleanPrompt },
            { id, role: "assistant", content: "", status: "Starting local inference" },
        ]);
        setPrompt("");
        setRequestId(id);
        setOperationError(null);
        try {
            await bridge.runHermes({
                requestId: id,
                modelId: selectedModel.id,
                mode,
                prompt: cleanPrompt,
                history,
            });
        } catch (error) {
            handleHermesEvent({
                requestId: id,
                type: "error",
                modelId: selectedModel.id,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async function cancelInference(): Promise<void> {
        if (!bridge || !requestId) return;
        await bridge.cancelHermes(requestId);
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
                    <span className="brand-product">HERMES LOCAL</span>
                </div>
                <RuntimeBadge snapshot={snapshot} />
            </header>

            <aside className="sidebar">
                <nav aria-label="Primary navigation">
                    {([
                        ["hermes", "01", "Hermes"],
                        ["models", "02", "Models"],
                        ["services", "03", "Services"],
                        ["activity", "04", "Activity"],
                    ] as Array<[View, string, string]>).map(([id, number, label]) => (
                        <button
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
                <div className="sidebar-foot">
                    <span>EXECUTION</span>
                    <strong>LOCAL ONLY</strong>
                    <small>Renderer network: blocked</small>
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
                        cancelInference={cancelInference}
                        installedModels={installedChatModels}
                        messages={messages}
                        mode={mode}
                        openWorkspace={() => bridge.openWorkspaceFolder()}
                        prompt={prompt}
                        requestId={requestId}
                        selectedModel={selectedModel}
                        selectedModelId={effectiveSelectedModelId}
                        sendPrompt={sendPrompt}
                        setMode={setMode}
                        setPrompt={setPrompt}
                        setSelectedModelId={setSelectedModelId}
                        snapshot={snapshot}
                        startRuntime={() => runOperation(() => bridge.startAllServices())}
                    />
                )}
                {view === "models" && (
                    <ModelsView
                        snapshot={snapshot}
                        downloadModel={(modelId) => runOperation(() => bridge.downloadModel(modelId))}
                        importOllamaModel={(modelId) => runOperation(() => bridge.importOllamaModel(modelId))}
                        openFolder={() => bridge.openModelsFolder()}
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
    cancelInference: () => Promise<void>;
    installedModels: DesktopModel[];
    messages: ConversationMessage[];
    mode: HermesMode;
    openWorkspace: () => Promise<void>;
    prompt: string;
    requestId: string | null;
    selectedModel: DesktopModel | null;
    selectedModelId: string;
    sendPrompt: (event: FormEvent) => Promise<void>;
    setMode: (mode: HermesMode) => void;
    setPrompt: (prompt: string) => void;
    setSelectedModelId: (modelId: string) => void;
    snapshot: RuntimeSnapshot | null;
    startRuntime: () => Promise<void>;
};

function HermesView(props: HermesViewProps): JSX.Element {
    const activeModel = props.snapshot?.models.find((model) => model.active);
    return (
        <section className="hermes-layout view-enter">
            <div className="conversation">
                <div className="section-heading conversation-heading">
                    <div>
                        <p>LOCAL AGENCY / PRIVATE INFERENCE</p>
                        <h1>Hermes</h1>
                    </div>
                    <div className="mode-switcher" aria-label="Hermes mode">
                        {modeLabels.map((item) => (
                            <button
                                className={props.mode === item.id ? "is-active" : ""}
                                key={item.id}
                                onClick={() => props.setMode(item.id)}
                                title={item.description}
                                type="button"
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="message-list" aria-live="polite">
                    {props.messages.length === 0 && (
                        <div className="empty-conversation">
                            <span className="empty-index">H/01</span>
                            <h2>Your local software agency.</h2>
                            <p>
                                Choose an installed model and ask Hermes to maintain, build, audit,
                                or reason. Prompts and responses stay inside this Electron process.
                            </p>
                            {!activeModel && props.installedModels.length > 0 && (
                                <button className="text-action" onClick={props.startRuntime} type="button">
                                    START LOCAL RUNTIME →
                                </button>
                            )}
                        </div>
                    )}
                    {props.messages.map((message) => (
                        <article className={`message message-${message.role}`} key={message.id}>
                            <div className="message-meta">
                                <span>{message.role === "user" ? "YOU" : "HERMES"}</span>
                                {message.status && <small>{message.status}</small>}
                            </div>
                            <div className={message.status ? "message-content is-streaming" : "message-content"}>
                                {message.content || " "}
                            </div>
                            {message.usage && (
                                <div className="message-usage">
                                    {message.usage.totalTokens} TOKENS · {(message.usage.elapsedMs / 1000).toFixed(1)} S · $0.000 LOCAL
                                </div>
                            )}
                        </article>
                    ))}
                    <div id="message-end" />
                </div>

                <form className="composer" onSubmit={props.sendPrompt}>
                    <textarea
                        aria-label="Message Hermes"
                        disabled={Boolean(props.requestId)}
                        onChange={(event) => props.setPrompt(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.shiftKey) {
                                event.preventDefault();
                                event.currentTarget.form?.requestSubmit();
                            }
                        }}
                        placeholder="Give Hermes a repository task…"
                        rows={3}
                        value={props.prompt}
                    />
                    <div className="composer-toolbar">
                        <div className="model-select-wrap">
                            <span>MODEL</span>
                            <select
                                aria-label="Local model"
                                onChange={(event) => props.setSelectedModelId(event.target.value)}
                                value={props.selectedModelId}
                            >
                                {(props.snapshot?.models ?? [])
                                    .filter((model) => model.role !== "embedding")
                                    .map((model) => (
                                        <option disabled={model.state === "missing"} key={model.id} value={model.id}>
                                            {model.name}{model.state === "missing" ? " — download required" : ""}
                                        </option>
                                    ))}
                            </select>
                        </div>
                        {props.requestId ? (
                            <button className="primary-action stop-action" onClick={props.cancelInference} type="button">
                                STOP
                            </button>
                        ) : (
                            <button
                                className="primary-action"
                                disabled={!props.prompt.trim() || props.selectedModel?.state === "missing"}
                                type="submit"
                            >
                                RUN LOCALLY
                            </button>
                        )}
                    </div>
                </form>
            </div>

            <aside className="runtime-inspector">
                <p className="inspector-label">ACTIVE RUNTIME</p>
                <div className="active-model">
                    <span>{activeModel ? "RUNNING" : "STANDBY"}</span>
                    <strong>{activeModel?.name ?? "No model loaded"}</strong>
                    <small>{activeModel?.family ?? "Start the runtime from Models"}</small>
                </div>
                <div className="runtime-meter" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                    <i />
                    <i />
                    <i />
                </div>
                <dl className="runtime-facts">
                    <div>
                        <dt>Execution</dt>
                        <dd>ON DEVICE</dd>
                    </div>
                    <div>
                        <dt>Renderer network</dt>
                        <dd>BLOCKED</dd>
                    </div>
                    <div>
                        <dt>Model endpoint</dt>
                        <dd>LOOPBACK + TOKEN</dd>
                    </div>
                    <div>
                        <dt>Cloud cost</dt>
                        <dd>$0.000</dd>
                    </div>
                </dl>
                <div className="inspector-services">
                    {(props.snapshot?.services ?? []).slice(0, 4).map((service) => (
                        <div key={service.id}>
                            <StatusDot tone={statusTone(service.state)} />
                            <span>{service.name}</span>
                            <small>{stateLabel(service.state)}</small>
                        </div>
                    ))}
                </div>
                <button className="text-action workspace-action" onClick={props.openWorkspace} type="button">
                    OPEN LOCAL WORKSPACE →
                </button>
            </aside>
        </section>
    );
}

type ModelsViewProps = {
    snapshot: RuntimeSnapshot | null;
    downloadModel: (modelId: string) => Promise<void>;
    importOllamaModel: (modelId: string) => Promise<void>;
    openFolder: () => Promise<void>;
    startModel: (modelId: string) => Promise<void>;
    startRuntime: () => Promise<void>;
};

function ModelsView(props: ModelsViewProps): JSX.Element {
    return (
        <section className="models-view view-enter">
            <div className="section-heading models-heading">
                <div>
                    <p>PINNED GGUF / SHA-256 VERIFIED</p>
                    <h1>Local models</h1>
                </div>
                <div className="heading-actions">
                    <button onClick={props.openFolder} type="button">OPEN STORAGE</button>
                    <button className="button-bright" onClick={props.startRuntime} type="button">START ALL</button>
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
                                        <button onClick={() => props.importOllamaModel(model.id)} type="button">
                                            IMPORT LOCAL
                                        </button>
                                    )}
                                    <button onClick={() => props.downloadModel(model.id)} type="button">DOWNLOAD</button>
                                </>
                            )}
                            {model.state === "installed" && (
                                <button onClick={() => props.startModel(model.id)} type="button">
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
                    <p>PROCESS MAP / LOCAL BOUNDARY</p>
                    <h1>Services</h1>
                </div>
            </div>
            <div className="service-diagram">
                <div className="diagram-node diagram-user">YOU</div>
                <span>IPC</span>
                <div className="diagram-node">ELECTRON</div>
                <span>IN PROCESS</span>
                <div className="diagram-node">HERMES</div>
                <span>127.0.0.1</span>
                <div className="diagram-node diagram-model">LLAMA.CPP</div>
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
                        <code>{service.pid ? `PID ${service.pid}` : "IN-PROCESS"}</code>
                    </article>
                ))}
            </div>
            <div className="local-boundary">
                <strong>ZERO HOSTED DEPENDENCIES</strong>
                <p>
                    The renderer cannot make network requests. Model traffic travels from the
                    Electron main process to a token-protected llama.cpp server bound to loopback.
                    Runtime records and workspaces are stored in local application data.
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
                    <p>HONEST TELEMETRY / LOCAL EVENTS</p>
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
                <span>WORKSPACE</span>
                <code>{snapshot?.workspacePath ?? "Initializing…"}</code>
            </footer>
        </section>
    );
}

createRoot(document.getElementById("root")!).render(<App />);
