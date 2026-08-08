import { useMemo, type JSX } from "react";
import type {
    AgentExecutionGraph,
    AgentGraphEdge,
    AgentTask,
    AgentTaskStatus,
} from "../contracts";

const nodeWidth = 224;
const nodeHeight = 136;
const horizontalGap = 38;
const verticalGap = 54;
const canvasPadding = 34;

type PositionedTask = {
    task: AgentTask;
    x: number;
    y: number;
};

export type PipelineCanvasProps = {
    graph: AgentExecutionGraph | null;
    selectedTaskId?: string | null;
    onSelectTask?: (taskId: string) => void;
};

const roleLabels: Record<AgentTask["expertRole"], string> = {
    manager: "Orchestrator",
    research: "Research Specialist",
    maintainer: "Project Maintainer",
    coder: "Implementation Engineer",
    test: "Verification Engineer",
    security: "Security Analyst",
    critic: "Independent Critic",
};

const roleIcons: Record<AgentTask["expertRole"], string> = {
    manager: "⌘",
    research: "⌕",
    maintainer: "◇",
    coder: "⌁",
    test: "✓",
    security: "◈",
    critic: "◎",
};

function truncate(value: string, maximumLength: number): string {
    if (value.length <= maximumLength) return value;
    return `${value.slice(0, Math.max(0, maximumLength - 1)).trimEnd()}…`;
}

function statusLabel(status: AgentTaskStatus): string {
    return status.replaceAll("_", " ");
}

function graphEdges(graph: AgentExecutionGraph): AgentGraphEdge[] {
    if (graph.edges.length > 0) return graph.edges;
    return graph.tasks.flatMap((task) => task.dependsOn.map((dependencyId) => ({
        id: `dependency-${dependencyId}-${task.id}`,
        source: dependencyId,
        target: task.id,
        kind: "depends_on" as const,
    })));
}

function createTaskLayers(graph: AgentExecutionGraph): AgentTask[][] {
    const tasksById = new Map(graph.tasks.map((task) => [task.id, task]));
    const incoming = new Map<string, Set<string>>(
        graph.tasks.map((task) => [task.id, new Set(task.dependsOn)]),
    );
    for (const edge of graph.edges) {
        if (edge.kind !== "revision" && tasksById.has(edge.source) && tasksById.has(edge.target)) {
            incoming.get(edge.target)?.add(edge.source);
        }
    }

    const depths = new Map<string, number>();
    const visiting = new Set<string>();
    function depth(taskId: string): number {
        const cached = depths.get(taskId);
        if (cached !== undefined) return cached;
        if (visiting.has(taskId)) return 0;
        visiting.add(taskId);
        const dependencies = [...(incoming.get(taskId) ?? [])]
            .filter((dependencyId) => tasksById.has(dependencyId));
        const value = dependencies.length === 0
            ? 0
            : Math.max(...dependencies.map(depth)) + 1;
        visiting.delete(taskId);
        depths.set(taskId, value);
        return value;
    }

    const layers: AgentTask[][] = [];
    for (const task of graph.tasks) {
        const taskDepth = depth(task.id);
        if (!layers[taskDepth]) layers[taskDepth] = [];
        layers[taskDepth].push(task);
    }
    return layers
        .filter((layer): layer is AgentTask[] => Boolean(layer))
        .map((layer) => layer.sort((left, right) => (
            Number(left.kind !== "orchestrator") - Number(right.kind !== "orchestrator")
            || left.id.localeCompare(right.id)
        )));
}

function positionTasks(graph: AgentExecutionGraph): {
    tasks: PositionedTask[];
    width: number;
    height: number;
} {
    const layers = createTaskLayers(graph);
    const widestLayer = Math.max(1, ...layers.map((layer) => layer.length));
    const width = Math.max(
        720,
        canvasPadding * 2
            + widestLayer * nodeWidth
            + Math.max(0, widestLayer - 1) * horizontalGap,
    );
    const height = canvasPadding * 2
        + layers.length * nodeHeight
        + Math.max(0, layers.length - 1) * verticalGap;
    const tasks: PositionedTask[] = [];

    layers.forEach((layer, layerIndex) => {
        const layerWidth = layer.length * nodeWidth
            + Math.max(0, layer.length - 1) * horizontalGap;
        const startX = (width - layerWidth) / 2;
        layer.forEach((task, taskIndex) => {
            tasks.push({
                task,
                x: startX + taskIndex * (nodeWidth + horizontalGap),
                y: canvasPadding + layerIndex * (nodeHeight + verticalGap),
            });
        });
    });
    return { tasks, width, height };
}

function edgePath(source: PositionedTask, target: PositionedTask): string {
    const sourceX = source.x + nodeWidth / 2;
    const sourceY = source.y + nodeHeight;
    const targetX = target.x + nodeWidth / 2;
    const targetY = target.y;
    const midpointY = sourceY + (targetY - sourceY) / 2;
    return `M ${sourceX} ${sourceY} C ${sourceX} ${midpointY}, ${targetX} ${midpointY}, ${targetX} ${targetY}`;
}

function edgeState(source: AgentTask, target: AgentTask): string {
    if (["failed", "blocked"].includes(source.status) || ["failed", "blocked"].includes(target.status)) {
        return "failed";
    }
    if (["running", "loading_model", "verifying", "awaiting_approval"].includes(target.status)) {
        return "active";
    }
    if (source.status === "succeeded") return "complete";
    return "idle";
}

function capabilityRows(task: AgentTask): string[] {
    const tools = task.tools.slice(0, 2).map((tool) => tool.replaceAll("_", " "));
    if (tools.length > 0) return tools;
    return task.acceptanceCriteria.slice(0, 2);
}

export function PipelineCanvas({
    graph,
    selectedTaskId = null,
    onSelectTask,
}: PipelineCanvasProps): JSX.Element {
    const layout = useMemo(() => graph ? positionTasks(graph) : null, [graph]);

    if (!graph || graph.tasks.length === 0 || !layout) {
        return (
            <section className="pipeline-panel pipeline-panel-empty" aria-labelledby="pipeline-heading">
                <div className="pipeline-heading">
                    <p>LIVE AGENT GRAPH</p>
                    <h2 id="pipeline-heading">No active plan</h2>
                </div>
                <p>The prompt-specific SLM graph will appear here as soon as Hermes delegates the work.</p>
            </section>
        );
    }

    const positionedById = new Map(layout.tasks.map((positioned) => [
        positioned.task.id,
        positioned,
    ]));

    return (
        <section className="pipeline-panel" aria-labelledby="pipeline-heading">
            <div className="pipeline-heading">
                <div>
                    <p>LIVE AGENT GRAPH · PLAN V{graph.revision}</p>
                    <h2 id="pipeline-heading">{graph.objective}</h2>
                </div>
                <span className={`pipeline-run-status is-${graph.status}`}>
                    {graph.status.replaceAll("_", " ")}
                </span>
            </div>

            <div className="pipeline-canvas-scroll">
                <div
                    className="agent-graph-stage"
                    style={{ width: layout.width, height: layout.height }}
                >
                    <svg
                        aria-hidden="true"
                        className="agent-graph-edges"
                        height={layout.height}
                        viewBox={`0 0 ${layout.width} ${layout.height}`}
                        width={layout.width}
                    >
                        {graphEdges(graph).map((edge) => {
                            const source = positionedById.get(edge.source);
                            const target = positionedById.get(edge.target);
                            if (!source || !target) return null;
                            const state = edgeState(source.task, target.task);
                            return (
                                <path
                                    className={`agent-graph-edge is-${state} is-${edge.kind}`}
                                    d={edgePath(source, target)}
                                    fill="none"
                                    key={edge.id}
                                />
                            );
                        })}
                    </svg>

                    {layout.tasks.map(({ task, x, y }) => {
                        const rows = capabilityRows(task);
                        const selected = task.id === selectedTaskId;
                        return (
                            <button
                                aria-current={selected ? "step" : undefined}
                                className={`agent-node is-${task.status}${selected ? " is-selected" : ""}`}
                                key={task.id}
                                onClick={() => onSelectTask?.(task.id)}
                                style={{ left: x, top: y, width: nodeWidth, height: nodeHeight }}
                                type="button"
                            >
                                <span className="agent-node-input" aria-hidden="true" />
                                <span className="agent-node-header">
                                    <span className="agent-node-icon" aria-hidden="true">
                                        {roleIcons[task.expertRole]}
                                    </span>
                                    <span className="agent-node-identity">
                                        <strong>{truncate(task.title, 29)}</strong>
                                        <small>{roleLabels[task.expertRole]}</small>
                                    </span>
                                </span>
                                <span className="agent-node-capabilities">
                                    {rows.map((row) => (
                                        <span key={row}>
                                            <i aria-hidden="true" />
                                            {truncate(row, 31)}
                                        </span>
                                    ))}
                                </span>
                                <span className="agent-node-footer">
                                    <span className="agent-node-status">
                                        <i aria-hidden="true" />
                                        {statusLabel(task.status)}
                                    </span>
                                    <span className="agent-node-model">
                                        {truncate(task.modelName ?? task.modelId ?? "routing model", 24)}
                                    </span>
                                </span>
                                <span className="agent-node-ports" aria-hidden="true">
                                    <i />
                                    <i />
                                    <i />
                                </span>
                            </button>
                        );
                    })}
                </div>
            </div>

            <div className="pipeline-legend" aria-label="Graph legend">
                <span><i className="is-active" /> Running route</span>
                <span><i className="is-complete" /> Evidence complete</span>
                <span>{graph.tasks.length} SLM assignments</span>
            </div>
        </section>
    );
}
