import { useMemo, type JSX } from "react";
import type {
    AgentExecutionGraph,
    AgentGraphEdge,
    AgentTask,
    AgentTaskStatus,
} from "../contracts";

const nodeWidth = 228;
const nodeHeight = 58;
const horizontalGap = 18;
const verticalGap = 8;
const canvasPadding = 10;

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

function truncate(value: string, maximumLength: number): string {
    if (value.length <= maximumLength) return value;
    return `${value.slice(0, Math.max(0, maximumLength - 1)).trimEnd()}…`;
}

function statusStroke(status: AgentTaskStatus): string {
    if (status === "failed" || status === "blocked") return "#ff6b6b";
    if (status === "awaiting_approval" || status === "revision_requested") return "#d3c9a0";
    if (status === "succeeded") return "#f4f4ef";
    if (status === "running" || status === "loading_model" || status === "verifying") return "#b8b8b3";
    return "#555552";
}

function statusLabel(status: AgentTaskStatus): string {
    return status.replaceAll("_", " ").toUpperCase();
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
        if (
            edge.kind !== "revision"
            && tasksById.has(edge.source)
            && tasksById.has(edge.target)
        ) {
            incoming.get(edge.target)?.add(edge.source);
        }
    }

    const cachedDepth = new Map<string, number>();
    const visiting = new Set<string>();

    function depth(taskId: string): number {
        const cached = cachedDepth.get(taskId);
        if (cached !== undefined) return cached;
        if (visiting.has(taskId)) return 0;
        visiting.add(taskId);
        const dependencies = [...(incoming.get(taskId) ?? [])]
            .filter((dependencyId) => tasksById.has(dependencyId));
        const taskDepth = dependencies.length === 0
            ? 0
            : Math.max(...dependencies.map((dependencyId) => depth(dependencyId))) + 1;
        visiting.delete(taskId);
        cachedDepth.set(taskId, taskDepth);
        return taskDepth;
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
    const width = canvasPadding * 2
        + widestLayer * nodeWidth
        + Math.max(0, widestLayer - 1) * horizontalGap;
    const height = canvasPadding * 2
        + layers.length * nodeHeight
        + Math.max(0, layers.length - 1) * verticalGap;
    const positioned: PositionedTask[] = [];

    layers.forEach((layer, layerIndex) => {
        const layerWidth = layer.length * nodeWidth
            + Math.max(0, layer.length - 1) * horizontalGap;
        const startX = (width - layerWidth) / 2;
        layer.forEach((task, taskIndex) => {
            positioned.push({
                task,
                x: startX + taskIndex * (nodeWidth + horizontalGap),
                y: canvasPadding + layerIndex * (nodeHeight + verticalGap),
            });
        });
    });

    return { tasks: positioned, width, height };
}

function edgePath(source: PositionedTask, target: PositionedTask): string {
    const sourceX = source.x + nodeWidth / 2;
    const sourceY = source.y + nodeHeight;
    const targetX = target.x + nodeWidth / 2;
    const targetY = target.y;
    const midpointY = sourceY + (targetY - sourceY) / 2;
    return `M ${sourceX} ${sourceY} C ${sourceX} ${midpointY}, ${targetX} ${midpointY}, ${targetX} ${targetY}`;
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
                    <p>EXECUTION PIPELINE</p>
                    <h2 id="pipeline-heading">No active plan</h2>
                </div>
                <p>A validated SLM pipeline will appear when Hermes plans a task.</p>
            </section>
        );
    }

    const positionedById = new Map(layout.tasks.map((positioned) => [
        positioned.task.id,
        positioned,
    ]));
    const edges = graphEdges(graph);

    return (
        <section className="pipeline-panel" aria-labelledby="pipeline-heading">
            <div className="pipeline-heading">
                <div>
                    <p>EXECUTION PIPELINE · PLAN V{graph.revision}</p>
                    <h2 id="pipeline-heading">{graph.objective}</h2>
                </div>
                <span className={`pipeline-run-status is-${graph.status}`}>
                    {graph.status.replaceAll("_", " ")}
                </span>
            </div>

            <div className="pipeline-canvas-scroll">
                <svg
                    aria-hidden="true"
                    className="pipeline-canvas"
                    preserveAspectRatio="xMidYMin meet"
                    viewBox={`0 0 ${layout.width} ${layout.height}`}
                >
                    <defs>
                        <marker
                            id={`pipeline-arrow-${graph.runId}`}
                            markerHeight="7"
                            markerWidth="7"
                            orient="auto"
                            refX="6"
                            refY="3.5"
                            viewBox="0 0 7 7"
                        >
                            <path d="M 0 0 L 7 3.5 L 0 7 Z" fill="#686864" />
                        </marker>
                    </defs>

                    <g className="pipeline-edges" aria-hidden="true">
                        {edges.map((edge) => {
                            const source = positionedById.get(edge.source);
                            const target = positionedById.get(edge.target);
                            if (!source || !target) return null;
                            return (
                                <path
                                    className={`pipeline-edge pipeline-edge-${edge.kind}`}
                                    d={edgePath(source, target)}
                                    fill="none"
                                    key={edge.id}
                                    markerEnd={`url(#pipeline-arrow-${graph.runId})`}
                                    stroke="#686864"
                                    strokeDasharray={edge.kind === "revision" ? "4 4" : undefined}
                                    strokeWidth="1.25"
                                    vectorEffect="non-scaling-stroke"
                                />
                            );
                        })}
                    </g>

                    <g className="pipeline-nodes">
                        {layout.tasks.map(({ task, x, y }) => {
                            const selected = task.id === selectedTaskId;
                            const stroke = statusStroke(task.status);
                            const model = task.modelName ?? task.modelId ?? "Awaiting assignment";
                            return (
                                <g
                                    className={`pipeline-node pipeline-node-${task.kind} is-${task.status}${selected ? " is-selected" : ""}`}
                                    key={task.id}
                                    onClick={() => onSelectTask?.(task.id)}
                                    transform={`translate(${x} ${y})`}
                                >
                                    <rect
                                        fill="#090909"
                                        height={nodeHeight}
                                        rx="5"
                                        stroke={stroke}
                                        strokeWidth={selected ? 2.5 : 1.25}
                                        vectorEffect="non-scaling-stroke"
                                        width={nodeWidth}
                                    />
                                    {task.kind === "verify" && (
                                        <rect
                                            fill="none"
                                            height={nodeHeight - 8}
                                            rx="3"
                                            stroke={stroke}
                                            strokeWidth="0.75"
                                            vectorEffect="non-scaling-stroke"
                                            width={nodeWidth - 8}
                                            x="4"
                                            y="4"
                                        />
                                    )}
                                    <circle cx="12" cy="11" fill={stroke} r="3" />
                                    <text
                                        className="pipeline-node-status"
                                        fill="#868681"
                                        fontSize="7"
                                        letterSpacing="0.7"
                                        x="21"
                                        y="13.5"
                                    >
                                        {statusLabel(task.status)}
                                    </text>
                                    <text
                                        className="pipeline-node-title"
                                        fill="#f4f4ef"
                                        fontSize="10.5"
                                        fontWeight="600"
                                        x="12"
                                        y="29"
                                    >
                                        {truncate(task.title, 32)}
                                    </text>
                                    <text
                                        className="pipeline-node-purpose"
                                        fill="#a0a09b"
                                        fontSize="7.5"
                                        x="12"
                                        y="42"
                                    >
                                        {truncate(task.purpose, 44)}
                                    </text>
                                    <text
                                        className="pipeline-node-model"
                                        fill="#686864"
                                        fontSize="7"
                                        x="12"
                                        y="53"
                                    >
                                        {truncate(model, 40)}
                                    </text>
                                </g>
                            );
                        })}
                    </g>
                </svg>
            </div>

            <ol className="pipeline-task-list" aria-label="Pipeline tasks">
                {graph.tasks.map((task) => (
                    <li className={`pipeline-task-list-item is-${task.status}`} key={task.id}>
                        <button
                            aria-current={task.id === selectedTaskId ? "true" : undefined}
                            onClick={() => onSelectTask?.(task.id)}
                            type="button"
                        >
                            <span className="pipeline-task-list-title">{task.title}</span>
                            <span className="pipeline-task-list-purpose">{task.purpose}</span>
                            <span className="pipeline-task-list-model">
                                {task.modelName ?? task.modelId ?? "Unassigned model"}
                            </span>
                            <span className="pipeline-task-list-status">{statusLabel(task.status)}</span>
                        </button>
                    </li>
                ))}
            </ol>
        </section>
    );
}
