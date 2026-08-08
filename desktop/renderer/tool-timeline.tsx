import { useEffect, useId, useRef, useState, type JSX, type Ref } from "react";
import type {
    AgentApprovalDecision,
    AgentApprovalRequest,
    AgentToolStatus,
    AgentToolTrace,
} from "../contracts";

export type ToolTimelineProps = {
    traces: AgentToolTrace[];
    pendingApprovals: AgentApprovalRequest[];
    onApprove: (
        approval: AgentApprovalRequest,
        decision: Extract<AgentApprovalDecision, "allow_once" | "allow_run">,
    ) => void | Promise<void>;
    onDeny: (approval: AgentApprovalRequest) => void | Promise<void>;
};

function toolLabel(value: string): string {
    return value
        .split("_")
        .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
        .join(" ");
}

function statusLabel(status: AgentToolStatus): string {
    return status.replaceAll("_", " ").toUpperCase();
}

function statusSymbol(status: AgentToolStatus): string {
    if (status === "succeeded") return "✓";
    if (status === "failed") return "×";
    if (status === "awaiting_approval") return "!";
    if (status === "running") return "●";
    return "○";
}

function durationLabel(trace: AgentToolTrace): string | null {
    if (!trace.completedAt) return trace.status === "running" ? "RUNNING" : null;
    const startedAt = Date.parse(trace.startedAt);
    const completedAt = Date.parse(trace.completedAt);
    if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) return null;
    const elapsedMs = Math.max(0, completedAt - startedAt);
    if (elapsedMs < 1_000) return `${elapsedMs} MS`;
    return `${(elapsedMs / 1_000).toFixed(1)} S`;
}

function ToolTraceRow({ trace }: { trace: AgentToolTrace }): JSX.Element {
    const duration = durationLabel(trace);
    return (
        <li className={`tool-trace is-${trace.status}`}>
            <details className="tool-trace-details">
                <summary>
                    <span className="tool-trace-symbol" aria-hidden="true">
                        {statusSymbol(trace.status)}
                    </span>
                    <span className="tool-trace-name">{toolLabel(trace.name)}</span>
                    <span className="tool-trace-summary">{trace.summary}</span>
                    <span className="tool-trace-model">{trace.modelName}</span>
                    <span className="tool-trace-status">{statusLabel(trace.status)}</span>
                    {duration && <span className="tool-trace-duration">{duration}</span>}
                </summary>
                <div className="tool-trace-body">
                    <dl className="tool-trace-facts">
                        <div>
                            <dt>Task</dt>
                            <dd><code>{trace.taskId}</code></dd>
                        </div>
                        <div>
                            <dt>Model</dt>
                            <dd>{trace.modelName} · <code>{trace.modelId}</code></dd>
                        </div>
                        <div>
                            <dt>Started</dt>
                            <dd><time dateTime={trace.startedAt}>{trace.startedAt}</time></dd>
                        </div>
                        {trace.completedAt && (
                            <div>
                                <dt>Completed</dt>
                                <dd><time dateTime={trace.completedAt}>{trace.completedAt}</time></dd>
                            </div>
                        )}
                    </dl>
                    <div className="tool-trace-payload">
                        <h4>Input</h4>
                        <pre><code>{trace.input}</code></pre>
                    </div>
                    {trace.output !== undefined && (
                        <div className="tool-trace-payload">
                            <h4>Output</h4>
                            <pre><code>{trace.output || "No output"}</code></pre>
                        </div>
                    )}
                </div>
            </details>
        </li>
    );
}

type ApprovalCardProps = {
    approval: AgentApprovalRequest;
    attentionRef?: Ref<HTMLElement>;
    resolving: boolean;
    onResolve: (approval: AgentApprovalRequest, decision: AgentApprovalDecision) => Promise<void>;
};

function ApprovalCard({
    approval,
    attentionRef,
    resolving,
    onResolve,
}: ApprovalCardProps): JSX.Element {
    const headingId = `approval-${approval.id}-heading`;
    return (
        <article
            aria-labelledby={headingId}
            className={`approval-request is-${approval.risk}`}
            ref={attentionRef}
            tabIndex={-1}
        >
            <header className="approval-request-heading">
                <div>
                    <p>PERMISSION REQUIRED · {approval.risk.toUpperCase()} RISK</p>
                    <h3 id={headingId}>{toolLabel(approval.toolName)}</h3>
                </div>
                <span>PAUSED</span>
            </header>
            <p className="approval-request-reason">{approval.reason}</p>
            <dl className="approval-request-facts">
                <div>
                    <dt>Task</dt>
                    <dd><code>{approval.taskId}</code></dd>
                </div>
                <div>
                    <dt>Working directory</dt>
                    <dd><code>{approval.cwd}</code></dd>
                </div>
            </dl>
            {approval.command && (
                <div className="approval-request-command">
                    <h4>Command</h4>
                    <pre><code>{approval.command}</code></pre>
                </div>
            )}
            <div className="approval-request-resources">
                <h4>Affected resources</h4>
                <ul>
                    {approval.resources.map((resource) => (
                        <li key={resource}><code>{resource}</code></li>
                    ))}
                </ul>
            </div>
            <div className="approval-request-actions">
                <button
                    disabled={resolving}
                    onClick={() => void onResolve(approval, "deny")}
                    type="button"
                >
                    Deny
                </button>
                <button
                    className="approval-primary"
                    disabled={resolving}
                    onClick={() => void onResolve(approval, "allow_once")}
                    type="button"
                >
                    Allow once
                </button>
                <button
                    disabled={resolving}
                    onClick={() => void onResolve(approval, "allow_run")}
                    type="button"
                >
                    Allow for this run
                </button>
            </div>
        </article>
    );
}

export function ToolTimeline({
    traces,
    pendingApprovals,
    onApprove,
    onDeny,
}: ToolTimelineProps): JSX.Element | null {
    const [resolvingIds, setResolvingIds] = useState<Set<string>>(() => new Set());
    const headingId = useId();
    const newestApprovalId = pendingApprovals.at(-1)?.id ?? null;
    const newestApprovalRef = useRef<HTMLElement>(null);

    useEffect(() => {
        if (!newestApprovalId) return;
        const frame = requestAnimationFrame(() => {
            const approval = newestApprovalRef.current;
            if (!approval) return;
            const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            approval.scrollIntoView({
                behavior: reducedMotion ? "auto" : "smooth",
                block: "center",
            });
            approval.focus({ preventScroll: true });
        });
        return () => cancelAnimationFrame(frame);
    }, [newestApprovalId]);

    if (traces.length === 0 && pendingApprovals.length === 0) return null;

    async function resolve(
        approval: AgentApprovalRequest,
        decision: AgentApprovalDecision,
    ): Promise<void> {
        if (resolvingIds.has(approval.id)) return;
        setResolvingIds((current) => new Set(current).add(approval.id));
        try {
            if (decision === "deny") {
                await onDeny(approval);
            } else {
                await onApprove(approval, decision);
            }
        } finally {
            setResolvingIds((current) => {
                const next = new Set(current);
                next.delete(approval.id);
                return next;
            });
        }
    }

    return (
        <section className="tool-timeline" aria-labelledby={headingId}>
            <header className="tool-timeline-heading">
                <h3 id={headingId}>Live execution activity</h3>
                <span>{traces.length} TOOL {traces.length === 1 ? "CALL" : "CALLS"}</span>
            </header>

            {traces.length > 0 && (
                <ol className="tool-trace-list" aria-label="Tool execution timeline">
                    {traces.map((trace) => <ToolTraceRow key={trace.id} trace={trace} />)}
                </ol>
            )}

            {pendingApprovals.length > 0 && (
                <section
                    aria-atomic="true"
                    aria-label="Pending permission requests"
                    aria-live="assertive"
                    className="approval-request-list"
                >
                    {pendingApprovals.map((approval) => (
                        <ApprovalCard
                            approval={approval}
                            attentionRef={approval.id === newestApprovalId ? newestApprovalRef : undefined}
                            key={approval.id}
                            onResolve={resolve}
                            resolving={resolvingIds.has(approval.id)}
                        />
                    ))}
                </section>
            )}
        </section>
    );
}
