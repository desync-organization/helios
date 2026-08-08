import type {
    AgentExecutionGraph,
    AgentExpertRole,
    AgentGraphEdge,
    AgentModelRole,
    AgentTask,
    AgentTaskBudget,
    AgentTaskKind,
    AgentToolName,
    DesktopModel,
    HermesMode,
} from "./contracts.js";

const MAX_PLANNER_JSON_CHARS = 256 * 1024;
const MAX_TASKS = 24;
const MAX_TITLE_CHARS = 96;
const MAX_PURPOSE_CHARS = 1_024;
const MAX_ACCEPTANCE_CRITERIA = 12;
const MAX_ACCEPTANCE_CRITERION_CHARS = 320;

export const orchestrationLimits = Object.freeze({
    maxTasks: MAX_TASKS,
    maxInputTokensPerTask: 16_384,
    maxOutputTokensPerTask: 4_096,
    maxToolCallsPerTask: 32,
    maxTimeoutMsPerTask: 600_000,
    maxTotalTokens: 96_000,
    maxTotalToolCalls: 96,
    maxTotalTimeoutMs: 3_600_000,
});

const taskKinds = [
    "orchestrator",
    "inspect",
    "implement",
    "verify",
    "review",
] as const satisfies readonly AgentTaskKind[];

const expertRoles = [
    "manager",
    "research",
    "maintainer",
    "coder",
    "test",
    "security",
    "critic",
] as const satisfies readonly AgentExpertRole[];

const modelRoles = [
    "fast",
    "planner",
    "coder",
] as const satisfies readonly AgentModelRole[];

const toolNames = [
    "list_directory",
    "read_file",
    "search_files",
    "create_directory",
    "write_file",
    "apply_patch",
    "git_status",
    "git_diff",
    "start_dev_server",
    "run_command",
] as const satisfies readonly AgentToolName[];

export const toolsByTaskKind: Readonly<Record<AgentTaskKind, readonly AgentToolName[]>> = Object.freeze({
    orchestrator: Object.freeze([
        "list_directory",
        "read_file",
        "search_files",
        "git_status",
        "git_diff",
    ] as const),
    inspect: Object.freeze([
        "list_directory",
        "read_file",
        "search_files",
        "git_status",
        "git_diff",
    ] as const),
    implement: Object.freeze([
        "list_directory",
        "read_file",
        "search_files",
        "create_directory",
        "write_file",
        "apply_patch",
        "git_status",
        "git_diff",
        "run_command",
    ] as const),
    verify: Object.freeze([
        "list_directory",
        "read_file",
        "search_files",
        "git_status",
        "git_diff",
        "start_dev_server",
        "run_command",
    ] as const),
    review: Object.freeze([
        "list_directory",
        "read_file",
        "search_files",
        "git_status",
        "git_diff",
    ] as const),
});

const kindsByExpertRole: Readonly<Record<AgentExpertRole, readonly AgentTaskKind[]>> = {
    manager: ["orchestrator"],
    research: ["inspect"],
    maintainer: ["inspect", "implement"],
    coder: ["implement"],
    test: ["verify"],
    security: ["inspect", "verify"],
    critic: ["review"],
};

const modelRolesByExpertRole: Readonly<Record<AgentExpertRole, readonly AgentModelRole[]>> = {
    manager: ["planner"],
    research: ["planner", "fast"],
    maintainer: ["fast", "planner", "coder"],
    coder: ["coder"],
    test: ["coder"],
    security: ["planner", "coder"],
    critic: ["planner"],
};

export type PlanValidationIssue = {
    code: string;
    path: string;
    message: string;
};

export class PlanValidationError extends Error {
    readonly issues: readonly PlanValidationIssue[];

    constructor(issues: readonly PlanValidationIssue[]) {
        super(issues.map((issue) => `[${issue.code}] ${issue.path}: ${issue.message}`).join("; "));
        this.name = "PlanValidationError";
        this.issues = [...issues];
    }
}

export type OrchestrationContext = {
    runId: string;
    requestId: string;
    objective: string;
    mode: HermesMode;
    models: readonly DesktopModel[];
};

type PlannerTask = Omit<
    AgentTask,
    "modelId" | "modelName" | "status" | "attempt" | "evidence" | "output" | "error"
>;

type PlannerDocument = {
    schemaVersion: 1;
    tasks: PlannerTask[];
};

function issue(code: string, path: string, message: string): PlanValidationError {
    return new PlanValidationError([{ code, path, message }]);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw issue("invalid_type", path, "Expected an object.");
    }
    return value as Record<string, unknown>;
}

function requireExactKeys(
    value: Record<string, unknown>,
    allowedKeys: readonly string[],
    path: string,
): void {
    const allowed = new Set(allowedKeys);
    const unknownKeys = Object.keys(value).filter((key) => !allowed.has(key)).sort();
    if (unknownKeys.length > 0) {
        throw issue("unknown_key", path, `Unknown field${unknownKeys.length === 1 ? "" : "s"}: ${unknownKeys.join(", ")}.`);
    }
    const missingKeys = allowedKeys.filter((key) => !Object.hasOwn(value, key));
    if (missingKeys.length > 0) {
        throw issue("missing_key", path, `Missing field${missingKeys.length === 1 ? "" : "s"}: ${missingKeys.join(", ")}.`);
    }
}

function requireString(value: unknown, path: string, maximumLength: number): string {
    if (typeof value !== "string") throw issue("invalid_type", path, "Expected a string.");
    const normalized = value.trim();
    if (normalized.length === 0 || normalized.length > maximumLength) {
        throw issue("invalid_string", path, `Expected 1-${maximumLength} non-whitespace characters.`);
    }
    return normalized;
}

function requireIdentifier(value: unknown, path: string): string {
    const identifier = requireString(value, path, 64);
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(identifier)) {
        throw issue("invalid_identifier", path, "Expected a lowercase, stable task identifier.");
    }
    return identifier;
}

function requireEnum<T extends string>(
    value: unknown,
    allowedValues: readonly T[],
    path: string,
): T {
    if (typeof value !== "string" || !allowedValues.includes(value as T)) {
        throw issue("invalid_enum", path, `Expected one of: ${allowedValues.join(", ")}.`);
    }
    return value as T;
}

function requireInteger(
    value: unknown,
    path: string,
    minimum: number,
    maximum: number,
): number {
    if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
        throw issue("invalid_budget", path, `Expected an integer from ${minimum} through ${maximum}.`);
    }
    return value as number;
}

function requireUniqueStringArray(
    value: unknown,
    path: string,
    options: {
        maximumItems: number;
        maximumStringLength: number;
        identifiers?: boolean;
        allowEmpty?: boolean;
    },
): string[] {
    if (!Array.isArray(value)) throw issue("invalid_type", path, "Expected an array.");
    if ((!options.allowEmpty && value.length === 0) || value.length > options.maximumItems) {
        const minimum = options.allowEmpty ? 0 : 1;
        throw issue("invalid_array", path, `Expected ${minimum}-${options.maximumItems} entries.`);
    }
    const strings = value.map((entry, index) => (
        options.identifiers
            ? requireIdentifier(entry, `${path}[${index}]`)
            : requireString(entry, `${path}[${index}]`, options.maximumStringLength)
    ));
    if (new Set(strings).size !== strings.length) {
        throw issue("duplicate_value", path, "Entries must be unique.");
    }
    return strings;
}

function parseBudget(value: unknown, path: string): AgentTaskBudget {
    const budget = requireRecord(value, path);
    requireExactKeys(
        budget,
        ["maxInputTokens", "maxOutputTokens", "maxToolCalls", "timeoutMs"],
        path,
    );
    return {
        maxInputTokens: requireInteger(
            budget.maxInputTokens,
            `${path}.maxInputTokens`,
            128,
            orchestrationLimits.maxInputTokensPerTask,
        ),
        maxOutputTokens: requireInteger(
            budget.maxOutputTokens,
            `${path}.maxOutputTokens`,
            64,
            orchestrationLimits.maxOutputTokensPerTask,
        ),
        maxToolCalls: requireInteger(
            budget.maxToolCalls,
            `${path}.maxToolCalls`,
            0,
            orchestrationLimits.maxToolCallsPerTask,
        ),
        timeoutMs: requireInteger(
            budget.timeoutMs,
            `${path}.timeoutMs`,
            1_000,
            orchestrationLimits.maxTimeoutMsPerTask,
        ),
    };
}

function parsePlannerTask(value: unknown, index: number): PlannerTask {
    const path = `$.tasks[${index}]`;
    const task = requireRecord(value, path);
    requireExactKeys(
        task,
        [
            "id",
            "title",
            "purpose",
            "kind",
            "expertRole",
            "modelRole",
            "dependsOn",
            "tools",
            "acceptanceCriteria",
            "budget",
        ],
        path,
    );
    const kind = requireEnum(task.kind, taskKinds, `${path}.kind`);
    const tools = requireUniqueStringArray(task.tools, `${path}.tools`, {
        maximumItems: toolNames.length,
        maximumStringLength: 64,
        allowEmpty: true,
    }).map((tool, toolIndex) => (
        requireEnum(tool, toolNames, `${path}.tools[${toolIndex}]`)
    ));
    return {
        id: requireIdentifier(task.id, `${path}.id`),
        title: requireString(task.title, `${path}.title`, MAX_TITLE_CHARS),
        purpose: requireString(task.purpose, `${path}.purpose`, MAX_PURPOSE_CHARS),
        kind,
        expertRole: requireEnum(task.expertRole, expertRoles, `${path}.expertRole`),
        modelRole: requireEnum(task.modelRole, modelRoles, `${path}.modelRole`),
        dependsOn: requireUniqueStringArray(task.dependsOn, `${path}.dependsOn`, {
            maximumItems: MAX_TASKS - 1,
            maximumStringLength: 64,
            identifiers: true,
            allowEmpty: true,
        }),
        tools,
        acceptanceCriteria: requireUniqueStringArray(
            task.acceptanceCriteria,
            `${path}.acceptanceCriteria`,
            {
                maximumItems: MAX_ACCEPTANCE_CRITERIA,
                maximumStringLength: MAX_ACCEPTANCE_CRITERION_CHARS,
            },
        ),
        budget: parseBudget(task.budget, `${path}.budget`),
    };
}

function parsePlannerDocument(rawDocument: string): PlannerDocument {
    if (typeof rawDocument !== "string" || rawDocument.length === 0) {
        throw issue("invalid_json", "$", "Planner output must be a non-empty JSON string.");
    }
    if (rawDocument.length > MAX_PLANNER_JSON_CHARS) {
        throw issue("planner_output_too_large", "$", "Planner output exceeds the 256 KB limit.");
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawDocument);
    } catch {
        throw issue("invalid_json", "$", "Planner output is not valid JSON.");
    }
    const document = requireRecord(parsed, "$");
    requireExactKeys(document, ["schemaVersion", "tasks"], "$");
    if (document.schemaVersion !== 1) {
        throw issue("unsupported_schema", "$.schemaVersion", "Only orchestration schema version 1 is accepted.");
    }
    if (!Array.isArray(document.tasks) || document.tasks.length < 2 || document.tasks.length > MAX_TASKS) {
        throw issue("invalid_task_count", "$.tasks", `Expected 2-${MAX_TASKS} tasks.`);
    }
    return {
        schemaVersion: 1,
        tasks: document.tasks.map(parsePlannerTask),
    };
}

function graphIssues(tasks: readonly PlannerTask[]): PlanValidationIssue[] {
    const issues: PlanValidationIssue[] = [];
    const taskById = new Map<string, PlannerTask>();
    const indexes = new Map<string, number>();
    for (const [index, task] of tasks.entries()) {
        if (taskById.has(task.id)) {
            issues.push({
                code: "duplicate_task_id",
                path: `$.tasks[${index}].id`,
                message: `Task '${task.id}' is declared more than once.`,
            });
            continue;
        }
        taskById.set(task.id, task);
        indexes.set(task.id, index);
    }
    for (const [index, task] of tasks.entries()) {
        if (!kindsByExpertRole[task.expertRole].includes(task.kind)) {
            issues.push({
                code: "expert_kind_mismatch",
                path: `$.tasks[${index}]`,
                message: `${task.expertRole} cannot execute a ${task.kind} task.`,
            });
        }
        if (!modelRolesByExpertRole[task.expertRole].includes(task.modelRole)) {
            issues.push({
                code: "expert_model_mismatch",
                path: `$.tasks[${index}].modelRole`,
                message: `${task.expertRole} cannot use the ${task.modelRole} model role.`,
            });
        }
        const allowedTools = new Set(toolsByTaskKind[task.kind]);
        for (const tool of task.tools) {
            if (!allowedTools.has(tool)) {
                issues.push({
                    code: "tool_grant_denied",
                    path: `$.tasks[${index}].tools`,
                    message: `${tool} is not granted to ${task.kind} tasks.`,
                });
            }
        }
        if (task.tools.length === 0 && task.budget.maxToolCalls !== 0) {
            issues.push({
                code: "unused_tool_budget",
                path: `$.tasks[${index}].budget.maxToolCalls`,
                message: "Tasks without tool grants must have a zero tool-call budget.",
            });
        }
        if (task.tools.length > 0 && task.budget.maxToolCalls === 0) {
            issues.push({
                code: "missing_tool_budget",
                path: `$.tasks[${index}].budget.maxToolCalls`,
                message: "Tasks with tool grants require a positive tool-call budget.",
            });
        }
        for (const dependency of task.dependsOn) {
            if (dependency === task.id) {
                issues.push({
                    code: "self_dependency",
                    path: `$.tasks[${index}].dependsOn`,
                    message: `Task '${task.id}' cannot depend on itself.`,
                });
            } else if (!taskById.has(dependency)) {
                issues.push({
                    code: "missing_dependency",
                    path: `$.tasks[${index}].dependsOn`,
                    message: `Dependency '${dependency}' does not exist.`,
                });
            }
        }
    }

    const managerCandidates = tasks.filter((task) => (
        task.kind === "orchestrator" || task.expertRole === "manager"
    ));
    if (
        managerCandidates.length !== 1
        || managerCandidates[0]?.kind !== "orchestrator"
        || managerCandidates[0]?.expertRole !== "manager"
    ) {
        issues.push({
            code: "invalid_manager",
            path: "$.tasks",
            message: "The graph requires exactly one manager/orchestrator task.",
        });
    } else if (managerCandidates[0].dependsOn.length !== 0) {
        issues.push({
            code: "manager_not_root",
            path: `$.tasks[${indexes.get(managerCandidates[0].id) ?? 0}].dependsOn`,
            message: "The manager/orchestrator must be a root task.",
        });
    }

    const criticCandidates = tasks.filter((task) => (
        task.kind === "review" || task.expertRole === "critic"
    ));
    let critic: PlannerTask | undefined;
    if (
        criticCandidates.length !== 1
        || criticCandidates[0]?.kind !== "review"
        || criticCandidates[0]?.expertRole !== "critic"
    ) {
        issues.push({
            code: "invalid_critic",
            path: "$.tasks",
            message: "The graph requires exactly one review/critic task.",
        });
    } else {
        critic = criticCandidates[0];
    }

    const totalInputTokens = tasks.reduce((sum, task) => sum + task.budget.maxInputTokens, 0);
    const totalOutputTokens = tasks.reduce((sum, task) => sum + task.budget.maxOutputTokens, 0);
    const totalToolCalls = tasks.reduce((sum, task) => sum + task.budget.maxToolCalls, 0);
    const totalTimeoutMs = tasks.reduce((sum, task) => sum + task.budget.timeoutMs, 0);
    if (totalInputTokens + totalOutputTokens > orchestrationLimits.maxTotalTokens) {
        issues.push({
            code: "token_budget_exceeded",
            path: "$.tasks",
            message: `Aggregate token budget exceeds ${orchestrationLimits.maxTotalTokens}.`,
        });
    }
    if (totalToolCalls > orchestrationLimits.maxTotalToolCalls) {
        issues.push({
            code: "tool_budget_exceeded",
            path: "$.tasks",
            message: `Aggregate tool-call budget exceeds ${orchestrationLimits.maxTotalToolCalls}.`,
        });
    }
    if (totalTimeoutMs > orchestrationLimits.maxTotalTimeoutMs) {
        issues.push({
            code: "timeout_budget_exceeded",
            path: "$.tasks",
            message: `Aggregate timeout budget exceeds ${orchestrationLimits.maxTotalTimeoutMs}.`,
        });
    }

    if (issues.some((entry) => (
        entry.code === "duplicate_task_id"
        || entry.code === "missing_dependency"
        || entry.code === "self_dependency"
    ))) {
        return issues;
    }

    const dependents = new Map(tasks.map((task) => [task.id, [] as string[]]));
    for (const task of tasks) {
        for (const dependency of task.dependsOn) dependents.get(dependency)?.push(task.id);
    }
    const terminalTasks = tasks.filter((task) => dependents.get(task.id)?.length === 0);
    if (!critic || terminalTasks.length !== 1 || terminalTasks[0]?.id !== critic.id) {
        issues.push({
            code: "critic_not_terminal",
            path: "$.tasks",
            message: "The review/critic must be the graph's only terminal task.",
        });
    }
    const rootTasks = tasks.filter((task) => task.dependsOn.length === 0);
    if (
        managerCandidates.length === 1
        && (rootTasks.length !== 1 || rootTasks[0]?.id !== managerCandidates[0]?.id)
    ) {
        issues.push({
            code: "manager_not_unique_root",
            path: "$.tasks",
            message: "Every specialist must descend from the single manager/orchestrator.",
        });
    }
    return issues;
}

function modePolicyIssues(
    tasks: readonly PlannerTask[],
    mode: HermesMode,
): PlanValidationIssue[] {
    if (mode !== "security_audit") return [];
    const issues: PlanValidationIssue[] = [];
    const mutatingTools = new Set<AgentToolName>([
        "create_directory",
        "write_file",
        "apply_patch",
        "start_dev_server",
        "run_command",
    ]);
    for (const [index, task] of tasks.entries()) {
        if (task.kind === "implement") {
            issues.push({
                code: "security_implement_forbidden",
                path: `$.tasks[${index}].kind`,
                message: "Security-audit plans are read-only and cannot contain implementation tasks.",
            });
        }
        for (const tool of task.tools) {
            if (!mutatingTools.has(tool)) continue;
            issues.push({
                code: "security_mutation_forbidden",
                path: `$.tasks[${index}].tools`,
                message: `${tool} is not allowed in a read-only security-audit plan.`,
            });
        }
    }
    return issues;
}

function objectivePolicyIssues(
    tasks: readonly PlannerTask[],
    objective: string,
    mode: HermesMode,
): PlanValidationIssue[] {
    const launchObjective = isProjectLaunchObjective(objective);
    const commandObjective = isCommandExecutionObjective(objective);
    if ((!launchObjective && !commandObjective) || mode === "security_audit") {
        return [];
    }
    const issues: PlanValidationIssue[] = [];
    for (const [index, task] of tasks.entries()) {
        if (task.kind !== "implement") continue;
        issues.push({
            code: launchObjective
                ? "launch_implementation_forbidden"
                : "command_implementation_forbidden",
            path: `$.tasks[${index}].kind`,
            message: launchObjective
                ? "A request to launch the existing project must not create an implementation task."
                : "A request to execute a command must use a verification task, not invent a project implementation.",
        });
    }
    if (
        launchObjective
        && !tasks.some((task) => (
            task.kind === "verify" && task.tools.includes("start_dev_server")
        ))
    ) {
        issues.push({
            code: "launch_tool_required",
            path: "$.tasks",
            message: "A project-launch plan must include a verification task granted start_dev_server.",
        });
    }
    if (
        commandObjective
        && !tasks.some((task) => (
            task.kind === "verify" && task.tools.includes("run_command")
        ))
    ) {
        issues.push({
            code: "command_tool_required",
            path: "$.tasks",
            message: "A command-execution plan must include a verification task granted run_command.",
        });
    }
    return issues;
}

export function validatePlannerTasks(tasks: readonly PlannerTask[]): void {
    const issues = graphIssues(tasks);
    if (issues.length > 0) throw new PlanValidationError(issues);
    stableTopologicalOrder(tasks);
}

export function stableTopologicalOrder(
    tasks: readonly Pick<PlannerTask, "id" | "dependsOn">[],
): string[] {
    const indexes = new Map<string, number>();
    const taskById = new Map<string, Pick<PlannerTask, "id" | "dependsOn">>();
    const preliminaryIssues: PlanValidationIssue[] = [];
    for (const [index, task] of tasks.entries()) {
        if (taskById.has(task.id)) {
            preliminaryIssues.push({
                code: "duplicate_task_id",
                path: `$.tasks[${index}].id`,
                message: `Task '${task.id}' is declared more than once.`,
            });
        } else {
            indexes.set(task.id, index);
            taskById.set(task.id, task);
        }
    }
    for (const [index, task] of tasks.entries()) {
        for (const dependency of task.dependsOn) {
            if (!taskById.has(dependency)) {
                preliminaryIssues.push({
                    code: "missing_dependency",
                    path: `$.tasks[${index}].dependsOn`,
                    message: `Dependency '${dependency}' does not exist.`,
                });
            }
        }
    }
    if (preliminaryIssues.length > 0) throw new PlanValidationError(preliminaryIssues);

    const indegree = new Map(tasks.map((task) => [task.id, task.dependsOn.length]));
    const dependents = new Map(tasks.map((task) => [task.id, [] as string[]]));
    for (const task of tasks) {
        for (const dependency of task.dependsOn) dependents.get(dependency)?.push(task.id);
    }
    const byDeclarationOrder = (left: string, right: string) => (
        (indexes.get(left) ?? Number.MAX_SAFE_INTEGER) - (indexes.get(right) ?? Number.MAX_SAFE_INTEGER)
    );
    const ready = tasks
        .filter((task) => indegree.get(task.id) === 0)
        .map((task) => task.id)
        .sort(byDeclarationOrder);
    const order: string[] = [];
    while (ready.length > 0) {
        const taskId = ready.shift();
        if (!taskId) break;
        order.push(taskId);
        for (const dependentId of (dependents.get(taskId) ?? []).sort(byDeclarationOrder)) {
            const nextIndegree = (indegree.get(dependentId) ?? 0) - 1;
            indegree.set(dependentId, nextIndegree);
            if (nextIndegree === 0) {
                ready.push(dependentId);
                ready.sort(byDeclarationOrder);
            }
        }
    }
    if (order.length !== tasks.length) {
        const cyclicTaskIds = tasks
            .map((task) => task.id)
            .filter((taskId) => !order.includes(taskId));
        throw new PlanValidationError([{
            code: "cycle_detected",
            path: "$.tasks",
            message: `Dependency cycle includes: ${cyclicTaskIds.join(", ")}.`,
        }]);
    }
    return order;
}

function modelRouteRoles(task: Pick<AgentTask, "expertRole" | "modelRole">): readonly AgentModelRole[] {
    if (task.expertRole === "manager") return ["coder", "planner"];
    if (task.expertRole === "critic") return ["coder", "planner"];
    if (task.expertRole === "research" || task.expertRole === "security") {
        return ["coder", "planner", "fast"];
    }
    if (task.expertRole === "coder" || task.expertRole === "test") return ["coder"];
    if (task.modelRole === "fast") return ["fast", "planner"];
    return [task.modelRole];
}

function modelIsInstalled(model: DesktopModel): boolean {
    return model.state === "installed" || model.state === "loading" || model.state === "running";
}

export function routeModelForTask(
    task: Pick<AgentTask, "expertRole" | "modelRole" | "budget">,
    models: readonly DesktopModel[],
): DesktopModel | null {
    if (task.modelRole === "embedding") return null;
    const requiredContext = task.budget.maxInputTokens + task.budget.maxOutputTokens;
    for (const role of modelRouteRoles(task)) {
        const candidates = models
            .filter((model) => (
                model.role === role
                && modelIsInstalled(model)
                && model.contextTokens >= requiredContext
            ))
            .sort((left, right) => (
                Number(right.active) - Number(left.active)
                || left.ramGb - right.ramGb
                || left.id.localeCompare(right.id)
            ));
        if (candidates[0]) return candidates[0];
    }
    return null;
}

function graphEdges(tasks: readonly AgentTask[]): AgentGraphEdge[] {
    const managerId = tasks.find((task) => task.kind === "orchestrator")?.id;
    return tasks.flatMap((task) => task.dependsOn.map((dependency) => ({
        id: `edge_${dependency}_${task.id}`,
        source: dependency,
        target: task.id,
        kind: dependency === managerId ? "delegates" as const : "depends_on" as const,
    })));
}

function requireContext(context: OrchestrationContext): void {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(context.runId)) {
        throw issue("invalid_run_id", "$context.runId", "Run ID is invalid.");
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(context.requestId)) {
        throw issue("invalid_request_id", "$context.requestId", "Request ID is invalid.");
    }
    requireString(context.objective, "$context.objective", 32_768);
}

export function parsePlannerGraph(
    rawDocument: string,
    context: OrchestrationContext,
): AgentExecutionGraph {
    requireContext(context);
    const document = parsePlannerDocument(rawDocument);
    validatePlannerTasks(document.tasks);
    const policyIssues = [
        ...modePolicyIssues(document.tasks, context.mode),
        ...objectivePolicyIssues(document.tasks, context.objective, context.mode),
    ];
    if (policyIssues.length > 0) throw new PlanValidationError(policyIssues);
    const order = stableTopologicalOrder(document.tasks);
    const taskById = new Map(document.tasks.map((task) => [task.id, task]));
    const tasks = order.map((taskId): AgentTask => {
        const task = taskById.get(taskId);
        if (!task) throw issue("missing_task", "$.tasks", `Task '${taskId}' disappeared during validation.`);
        const model = routeModelForTask(task, context.models);
        return {
            ...task,
            modelRole: model?.role ?? task.modelRole,
            modelId: model?.id ?? null,
            modelName: model?.name ?? null,
            status: task.dependsOn.length === 0 ? "ready" : "queued",
            attempt: 0,
            evidence: [],
        };
    });
    return {
        schemaVersion: 1,
        runId: context.runId,
        requestId: context.requestId,
        objective: context.objective.trim(),
        revision: 0,
        validated: true,
        status: "running",
        sequence: 0,
        tasks,
        edges: graphEdges(tasks),
    };
}

export function objectiveTaskTitle(objective: string): string {
    const normalized = objective
        .replace(/\s+/g, " ")
        .trim()
        .replace(
            /^(?:please\s+|could you\s+|can you\s+|would you\s+|i (?:need|want) you to\s+|do one thing[,:]?\s*)+/i,
            "",
        )
        .replace(/[.!?]+$/, "")
        .trim();
    const fallback = "Complete the requested project work";
    const candidate = normalized || fallback;
    if (candidate.length <= 72) {
        return candidate.charAt(0).toUpperCase() + candidate.slice(1);
    }
    const bounded = candidate.slice(0, 69);
    const lastSpace = bounded.lastIndexOf(" ");
    const title = `${bounded.slice(0, lastSpace >= 42 ? lastSpace : 69).trimEnd()}…`;
    return title.charAt(0).toUpperCase() + title.slice(1);
}

export function isProjectLaunchObjective(objective: string): boolean {
    const normalized = objective.replace(/\s+/g, " ").trim();
    if (
        !/\b(?:run|start|serve|launch|preview)\b/i.test(normalized)
        || !/\b(?:website|site|web\s+app|application|app|frontend|project|dev(?:elopment)?\s+server)\b/i
            .test(normalized)
    ) {
        return false;
    }
    return !/\b(?:create|implement|add|fix|change|edit|update|rewrite|replace|delete|remove)\b/i
        .test(normalized);
}

export function isCommandExecutionObjective(objective: string): boolean {
    const normalized = objective.replace(/\s+/g, " ").trim();
    if (!normalized || isProjectLaunchObjective(normalized)) return false;
    const beginsWithAction = /^(?:please\s+)?(?:run|execute|open|launch|start|stop|restart|kill|install|uninstall|download|upload|copy|move|rename|delete|remove)\b/i
        .test(normalized);
    const namesCommand = /\b(?:run|execute)\s+(?:(?:this|the|a|following)\s+)?(?:shell\s+|terminal\s+)?(?:command|script)\b/i
        .test(normalized);
    const includesShellBlock = /```(?:sh|bash|zsh|shell|powershell|cmd)\b/i.test(objective);
    if (!beginsWithAction && !namesCommand && !includesShellBlock) return false;
    return !/\b(?:fix|implement|develop|refactor|change|edit|update|rewrite|replace|add)\b/i
        .test(normalized);
}

function stagedTaskTitle(stage: string, objectiveTitle: string): string {
    const available = MAX_TITLE_CHARS - stage.length - 2;
    const subject = objectiveTitle.length <= available
        ? objectiveTitle
        : `${objectiveTitle.slice(0, Math.max(1, available - 1)).trimEnd()}…`;
    return `${stage}: ${subject}`;
}

function fallbackTasks(mode: HermesMode, objective: string): PlannerTask[] {
    const normalizedObjective = objective.toLowerCase();
    const taskTitle = objectiveTaskTitle(objective);
    const interfaceWork = /\b(ui|ux|frontend|interface|canvas|graph|electron|desktop|react|css)\b/.test(
        normalizedObjective,
    );
    const runtimeWork = /\b(runtime|backend|api|server|model|inference|sglang|service|database)\b/.test(
        normalizedObjective,
    );
    const securityWork = /\b(access|permission|security|sensitive|encrypt|credential|approval|rbac)\b/.test(
        normalizedObjective,
    );
    const manager: PlannerTask = {
        id: "manager",
        title: taskTitle,
        purpose: `Route the exact objective "${taskTitle}" into the smallest policy-valid execution graph.`,
        kind: "orchestrator",
        expertRole: "manager",
        modelRole: "planner",
        dependsOn: [],
        tools: [],
        acceptanceCriteria: ["The task graph is explicit, bounded, and policy compatible."],
        budget: {
            maxInputTokens: 4_096,
            maxOutputTokens: 1_024,
            maxToolCalls: 0,
            timeoutMs: 90_000,
        },
    };
    const inspect: PlannerTask = {
        id: "inspect",
        title: stagedTaskTitle(mode === "security_audit" ? "Audit" : "Inspect", taskTitle),
        purpose: mode === "security_audit"
            ? "Collect repository evidence without changing project files."
            : "Collect the minimum repository evidence required for the objective.",
        kind: "inspect",
        expertRole: mode === "security_audit" ? "security" : "research",
        modelRole: mode === "security_audit" ? "planner" : "fast",
        dependsOn: ["manager"],
        tools: ["list_directory", "read_file", "search_files", "git_status", "git_diff"],
        acceptanceCriteria: ["Every conclusion cites inspected local evidence."],
        budget: {
            maxInputTokens: 4_096,
            maxOutputTokens: 1_024,
            maxToolCalls: 12,
            timeoutMs: 120_000,
        },
    };
    const critic: PlannerTask = {
        id: "critic",
        title: stagedTaskTitle("Review", taskTitle),
        purpose: `Reject unsupported claims and verify the evidence for "${taskTitle}".`,
        kind: "review",
        expertRole: "critic",
        modelRole: "planner",
        dependsOn: [],
        tools: [],
        acceptanceCriteria: ["The verdict is based only on declared evidence and acceptance criteria."],
        budget: {
            maxInputTokens: 4_096,
            maxOutputTokens: 1_024,
            maxToolCalls: 0,
            timeoutMs: 90_000,
        },
    };
    const parallelInspections: PlannerTask[] = [inspect];
    if (mode !== "security_audit" && mode !== "chat" && interfaceWork) {
        parallelInspections.push({
            id: "inspect_interface",
            title: stagedTaskTitle("Trace interface", taskTitle),
            purpose: "Trace the exact interface components, state, and visual constraints affected by this prompt.",
            kind: "inspect",
            expertRole: "research",
            modelRole: "fast",
            dependsOn: ["manager"],
            tools: ["list_directory", "read_file", "search_files", "git_diff"],
            acceptanceCriteria: ["The implementation entry points and visual constraints are identified from local evidence."],
            budget: {
                maxInputTokens: 4_096,
                maxOutputTokens: 1_024,
                maxToolCalls: 10,
                timeoutMs: 120_000,
            },
        });
    }
    if (mode !== "security_audit" && mode !== "chat" && runtimeWork) {
        parallelInspections.push({
            id: "inspect_runtime",
            title: stagedTaskTitle("Trace runtime", taskTitle),
            purpose: "Identify the local service, model-routing, and process boundaries needed by this prompt.",
            kind: "inspect",
            expertRole: "maintainer",
            modelRole: "planner",
            dependsOn: ["manager"],
            tools: ["list_directory", "read_file", "search_files", "git_status", "git_diff"],
            acceptanceCriteria: ["The runtime path and every affected consumer are identified before mutation."],
            budget: {
                maxInputTokens: 4_096,
                maxOutputTokens: 1_024,
                maxToolCalls: 12,
                timeoutMs: 120_000,
            },
        });
    }
    if (mode !== "security_audit" && mode !== "chat" && securityWork) {
        parallelInspections.push({
            id: "inspect_policy",
            title: stagedTaskTitle("Check permissions", taskTitle),
            purpose: "Separate normal autonomous work from actions that require an explicit security decision.",
            kind: "inspect",
            expertRole: "security",
            modelRole: "planner",
            dependsOn: ["manager"],
            tools: ["read_file", "search_files", "git_diff"],
            acceptanceCriteria: ["Approval boundaries are evidence-based and preserve explicit gates for sensitive actions."],
            budget: {
                maxInputTokens: 4_096,
                maxOutputTokens: 1_024,
                maxToolCalls: 10,
                timeoutMs: 120_000,
            },
        });
    }
    if (mode === "security_audit") {
        critic.dependsOn = parallelInspections.map((task) => task.id);
        return [manager, ...parallelInspections, critic];
    }
    if (isProjectLaunchObjective(objective)) {
        const launch: PlannerTask = {
            id: "launch",
            title: stagedTaskTitle("Launch", taskTitle),
            purpose: `Start the existing project for "${taskTitle}" with its declared development script.`,
            kind: "verify",
            expertRole: "test",
            modelRole: "coder",
            dependsOn: parallelInspections.map((task) => task.id),
            tools: ["read_file", "start_dev_server"],
            acceptanceCriteria: [
                "No project file is created or changed.",
                "A package script declared by the selected project starts and reports a local URL.",
            ],
            budget: {
                maxInputTokens: 4_096,
                maxOutputTokens: 1_024,
                maxToolCalls: 4,
                timeoutMs: 120_000,
            },
        };
        critic.dependsOn = ["launch"];
        return [manager, ...parallelInspections, launch, critic];
    }
    if (isCommandExecutionObjective(objective)) {
        const command: PlannerTask = {
            id: "execute",
            title: stagedTaskTitle("Execute", taskTitle),
            purpose: `Execute the requested local computer action for "${taskTitle}" and capture its exact result.`,
            kind: "verify",
            expertRole: "test",
            modelRole: "coder",
            dependsOn: ["manager"],
            tools: ["run_command"],
            acceptanceCriteria: [
                "Hermes executes the requested action instead of only printing instructions.",
                "The exact command result and exit status are recorded as local evidence.",
            ],
            budget: {
                maxInputTokens: 4_096,
                maxOutputTokens: 1_024,
                maxToolCalls: 8,
                timeoutMs: 300_000,
            },
        };
        critic.dependsOn = ["execute"];
        return [manager, command, critic];
    }
    const implement: PlannerTask = {
        id: "implement",
        title: stagedTaskTitle("Implement", taskTitle),
        purpose: `Apply the smallest project change that completes "${taskTitle}".`,
        kind: "implement",
        expertRole: "coder",
        modelRole: "coder",
        dependsOn: parallelInspections.map((task) => task.id),
        tools: [
            "list_directory",
            "read_file",
            "search_files",
            "create_directory",
            "write_file",
            "apply_patch",
            "git_status",
            "git_diff",
            "run_command",
        ],
        acceptanceCriteria: [
            "Changed files are scoped to the objective and remain reviewable.",
            "The implementation visibly satisfies the run objective.",
            "Application work is integrated into the existing project entry structure.",
        ],
        budget: {
            maxInputTokens: 8_192,
            maxOutputTokens: 2_048,
            maxToolCalls: 24,
            timeoutMs: 300_000,
        },
    };
    const verify: PlannerTask = {
        id: "verify",
        title: stagedTaskTitle("Verify", taskTitle),
        purpose: `Run bounded checks for "${taskTitle}" and report exact outcomes without overriding failures.`,
        kind: "verify",
        expertRole: "test",
        modelRole: "coder",
        dependsOn: ["implement"],
        tools: ["list_directory", "read_file", "search_files", "git_status", "git_diff", "run_command"],
        acceptanceCriteria: [
            "Every invoked check records its exact result.",
            "At least one project-declared, non-interactive verification command exits successfully.",
        ],
        budget: {
            maxInputTokens: 4_096,
            maxOutputTokens: 1_024,
            maxToolCalls: 16,
            timeoutMs: 300_000,
        },
    };
    critic.dependsOn = ["verify"];
    return [manager, ...parallelInspections, implement, verify, critic];
}

export function createDeterministicFallbackGraph(
    context: OrchestrationContext,
): AgentExecutionGraph {
    const document: PlannerDocument = {
        schemaVersion: 1,
        tasks: fallbackTasks(context.mode, context.objective),
    };
    return parsePlannerGraph(JSON.stringify(document), context);
}
