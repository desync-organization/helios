import { describe, expect, test } from "bun:test";
import type {
    AgentTask,
    DesktopModel,
} from "../../desktop/contracts";
import {
    createDeterministicFallbackGraph,
    isCommandExecutionObjective,
    isProjectLaunchObjective,
    objectiveTaskTitle,
    orchestrationLimits,
    parsePlannerGraph,
    PlanValidationError,
    routeModelForTask,
    stableTopologicalOrder,
} from "../../desktop/orchestrator";

function model(overrides: Partial<DesktopModel> & Pick<DesktopModel, "id" | "role">): DesktopModel {
    return {
        id: overrides.id,
        name: overrides.name ?? overrides.id,
        family: overrides.family ?? "Fixture",
        role: overrides.role,
        repository: overrides.repository ?? "fixture/model",
        fileName: overrides.fileName ?? `${overrides.id}.gguf`,
        sha256: overrides.sha256 ?? "a".repeat(64),
        sizeBytes: overrides.sizeBytes ?? 1_000_000,
        ramGb: overrides.ramGb ?? 4,
        contextTokens: overrides.contextTokens ?? 16_384,
        capabilities: overrides.capabilities ?? [],
        license: overrides.license ?? "test",
        state: overrides.state ?? "installed",
        progress: overrides.progress ?? 100,
        installedBytes: overrides.installedBytes ?? overrides.sizeBytes ?? 1_000_000,
        active: overrides.active ?? false,
        localImportAvailable: overrides.localImportAvailable ?? false,
        ...(overrides.error ? { error: overrides.error } : {}),
    };
}

const installedModels: DesktopModel[] = [
    model({ id: "fast-small", role: "fast", ramGb: 2 }),
    model({ id: "planner-cold", role: "planner", ramGb: 4 }),
    model({ id: "planner-active", role: "planner", ramGb: 6, active: true, state: "running" }),
    model({ id: "coder", role: "coder", ramGb: 8 }),
    model({ id: "embedding", role: "embedding", contextTokens: 2_048 }),
];

const context = {
    runId: "run_1",
    requestId: "request_1",
    objective: "Implement and verify a bounded local change.",
    mode: "build" as const,
    models: installedModels,
};

function plannerDocument(): Record<string, unknown> {
    return {
        schemaVersion: 1,
        tasks: [
            {
                id: "manager",
                title: "Plan work",
                purpose: "Delegate bounded work.",
                kind: "orchestrator",
                expertRole: "manager",
                modelRole: "planner",
                dependsOn: [],
                tools: [],
                acceptanceCriteria: ["The graph is valid."],
                budget: {
                    maxInputTokens: 2_048,
                    maxOutputTokens: 512,
                    maxToolCalls: 0,
                    timeoutMs: 30_000,
                },
            },
            {
                id: "inspect",
                title: "Inspect",
                purpose: "Collect evidence.",
                kind: "inspect",
                expertRole: "research",
                modelRole: "fast",
                dependsOn: ["manager"],
                tools: ["list_directory", "read_file", "search_files"],
                acceptanceCriteria: ["Evidence identifies relevant files."],
                budget: {
                    maxInputTokens: 2_048,
                    maxOutputTokens: 512,
                    maxToolCalls: 8,
                    timeoutMs: 60_000,
                },
            },
            {
                id: "implement",
                title: "Implement",
                purpose: "Apply the scoped change.",
                kind: "implement",
                expertRole: "coder",
                modelRole: "coder",
                dependsOn: ["inspect"],
                tools: ["read_file", "apply_patch", "run_command"],
                acceptanceCriteria: ["The change satisfies the objective."],
                budget: {
                    maxInputTokens: 4_096,
                    maxOutputTokens: 1_024,
                    maxToolCalls: 12,
                    timeoutMs: 120_000,
                },
            },
            {
                id: "verify",
                title: "Verify",
                purpose: "Run exact checks.",
                kind: "verify",
                expertRole: "test",
                modelRole: "coder",
                dependsOn: ["implement"],
                tools: ["read_file", "git_diff", "run_command"],
                acceptanceCriteria: ["Checks report exact results."],
                budget: {
                    maxInputTokens: 2_048,
                    maxOutputTokens: 512,
                    maxToolCalls: 8,
                    timeoutMs: 120_000,
                },
            },
            {
                id: "critic",
                title: "Review",
                purpose: "Independently review evidence.",
                kind: "review",
                expertRole: "critic",
                modelRole: "planner",
                dependsOn: ["verify"],
                tools: [],
                acceptanceCriteria: ["The verdict is evidence based."],
                budget: {
                    maxInputTokens: 2_048,
                    maxOutputTokens: 512,
                    maxToolCalls: 0,
                    timeoutMs: 60_000,
                },
            },
        ],
    };
}

function mutateTask(
    document: Record<string, unknown>,
    taskId: string,
    mutate: (task: Record<string, unknown>) => void,
): Record<string, unknown> {
    const tasks = document.tasks as Array<Record<string, unknown>>;
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task) throw new Error(`Fixture task ${taskId} is missing.`);
    mutate(task);
    return document;
}

function issueCodes(operation: () => unknown): string[] {
    try {
        operation();
        return [];
    } catch (error) {
        if (!(error instanceof PlanValidationError)) throw error;
        return error.issues.map((entry) => entry.code);
    }
}

describe("pure local orchestration", () => {
    test("strictly parses, validates, orders, links, and routes a planner graph", () => {
        const graph = parsePlannerGraph(JSON.stringify(plannerDocument()), context);

        expect(graph.validated).toBe(true);
        expect(graph.tasks.map((task) => task.id)).toEqual([
            "manager",
            "inspect",
            "implement",
            "verify",
            "critic",
        ]);
        expect(graph.tasks[0]?.status).toBe("ready");
        expect(graph.tasks.slice(1).every((task) => task.status === "queued")).toBe(true);
        expect(graph.tasks.find((task) => task.id === "manager")?.modelId).toBe("coder");
        expect(graph.tasks.find((task) => task.id === "inspect")?.modelId).toBe("coder");
        expect(graph.tasks.find((task) => task.id === "implement")?.modelId).toBe("coder");
        expect(graph.edges).toEqual([
            { id: "edge_manager_inspect", source: "manager", target: "inspect", kind: "delegates" },
            { id: "edge_inspect_implement", source: "inspect", target: "implement", kind: "depends_on" },
            { id: "edge_implement_verify", source: "implement", target: "verify", kind: "depends_on" },
            { id: "edge_verify_critic", source: "verify", target: "critic", kind: "depends_on" },
        ]);
    });

    test("rejects unknown planner fields, unsafe task-kind grants, and excessive budgets", () => {
        const unknownField = plannerDocument();
        (unknownField as Record<string, unknown>).prompt = "hidden";
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(unknownField), context)))
            .toContain("unknown_key");

        const unsafeReview = mutateTask(plannerDocument(), "critic", (task) => {
            task.tools = ["write_file"];
            task.budget = {
                maxInputTokens: 2_048,
                maxOutputTokens: 512,
                maxToolCalls: 1,
                timeoutMs: 60_000,
            };
        });
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(unsafeReview), context)))
            .toContain("tool_grant_denied");

        const excessiveBudget = mutateTask(plannerDocument(), "implement", (task) => {
            task.budget = {
                maxInputTokens: orchestrationLimits.maxInputTokensPerTask + 1,
                maxOutputTokens: 512,
                maxToolCalls: 1,
                timeoutMs: 60_000,
            };
        });
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(excessiveBudget), context)))
            .toContain("invalid_budget");
    });

    test("rejects duplicate IDs, missing dependencies, and self-dependencies", () => {
        const duplicate = plannerDocument();
        const duplicateTasks = duplicate.tasks as Array<Record<string, unknown>>;
        duplicateTasks[2]!.id = "inspect";
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(duplicate), context)))
            .toContain("duplicate_task_id");

        const missing = mutateTask(plannerDocument(), "implement", (task) => {
            task.dependsOn = ["does_not_exist"];
        });
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(missing), context)))
            .toContain("missing_dependency");

        const self = mutateTask(plannerDocument(), "inspect", (task) => {
            task.dependsOn = ["inspect"];
        });
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(self), context)))
            .toContain("self_dependency");
    });

    test("uses Kahn cycle detection and reports every task left in the cycle", () => {
        const cyclic = plannerDocument();
        mutateTask(cyclic, "inspect", (task) => {
            task.dependsOn = ["manager", "implement"];
        });

        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(cyclic), context)))
            .toContain("cycle_detected");
    });

    test("requires exactly one terminal review/critic and one root manager", () => {
        const noCritic = mutateTask(plannerDocument(), "critic", (task) => {
            task.kind = "verify";
            task.expertRole = "test";
            task.modelRole = "coder";
        });
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(noCritic), context)))
            .toContain("invalid_critic");

        const nonTerminalCritic = plannerDocument();
        const nonTerminalTasks = nonTerminalCritic.tasks as Array<Record<string, unknown>>;
        nonTerminalTasks.push({
            id: "after_review",
            title: "Unreviewed output",
            purpose: "Produce an unsafe terminal output.",
            kind: "inspect",
            expertRole: "research",
            modelRole: "fast",
            dependsOn: ["critic"],
            tools: [],
            acceptanceCriteria: ["Output exists."],
            budget: {
                maxInputTokens: 512,
                maxOutputTokens: 128,
                maxToolCalls: 0,
                timeoutMs: 10_000,
            },
        });
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(nonTerminalCritic), context)))
            .toContain("critic_not_terminal");

        const secondRoot = mutateTask(plannerDocument(), "inspect", (task) => {
            task.dependsOn = [];
        });
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(secondRoot), context)))
            .toContain("manager_not_unique_root");
    });

    test("preserves declaration order among simultaneously ready tasks", () => {
        const order = stableTopologicalOrder([
            { id: "manager", dependsOn: [] },
            { id: "research_b", dependsOn: ["manager"] },
            { id: "research_a", dependsOn: ["manager"] },
            { id: "critic", dependsOn: ["research_b", "research_a"] },
        ]);

        expect(order).toEqual(["manager", "research_b", "research_a", "critic"]);
    });

    test("routes only installed, context-capable models with safe role fallbacks", () => {
        const task = {
            expertRole: "research" as const,
            modelRole: "fast" as const,
            budget: {
                maxInputTokens: 4_096,
                maxOutputTokens: 1_024,
                maxToolCalls: 0,
                timeoutMs: 10_000,
            },
        };
        expect(routeModelForTask(task, [
            model({ id: "fast-missing", role: "fast", state: "missing" }),
            model({ id: "fast-too-small", role: "fast", contextTokens: 4_096 }),
            model({ id: "planner-fallback", role: "planner", contextTokens: 8_192 }),
        ])?.id).toBe("planner-fallback");
        expect(routeModelForTask(task, [
            model({ id: "fast-ready", role: "fast", contextTokens: 8_192 }),
            model({ id: "planner-tool-capable", role: "planner", contextTokens: 8_192 }),
        ])?.id).toBe("planner-tool-capable");

        const coderTask: Pick<AgentTask, "expertRole" | "modelRole" | "budget"> = {
            ...task,
            expertRole: "coder",
            modelRole: "coder",
        };
        expect(routeModelForTask(coderTask, [
            model({ id: "planner", role: "planner" }),
            model({ id: "coder-error", role: "coder", state: "error" }),
        ])).toBeNull();
    });

    test("rejects embedding models as generative workers", () => {
        const embeddingPlan = mutateTask(plannerDocument(), "inspect", (task) => {
            task.modelRole = "embedding";
        });
        expect(issueCodes(() => parsePlannerGraph(JSON.stringify(embeddingPlan), context)))
            .toContain("invalid_enum");

        expect(routeModelForTask({
            expertRole: "research",
            modelRole: "embedding",
            budget: {
                maxInputTokens: 512,
                maxOutputTokens: 128,
                maxToolCalls: 0,
                timeoutMs: 10_000,
            },
        }, [
            model({ id: "embedding-ready", role: "embedding", contextTokens: 2_048 }),
        ])).toBeNull();
    });

    test("keeps security-audit graphs structurally read-only", () => {
        const issueList = issueCodes(() => parsePlannerGraph(
            JSON.stringify(plannerDocument()),
            {
                ...context,
                mode: "security_audit",
            },
        ));
        expect(issueList).toContain("security_implement_forbidden");
        expect(issueList).toContain("security_mutation_forbidden");

        const security = createDeterministicFallbackGraph({
            ...context,
            runId: "run_security_policy",
            requestId: "request_security_policy",
            mode: "security_audit",
        });
        expect(security.tasks.some((task) => task.kind === "implement")).toBe(false);
        expect(security.tasks.flatMap((task) => task.tools)).not.toContain("run_command");
        expect(security.tasks.flatMap((task) => task.tools)).not.toContain("write_file");
        expect(security.tasks.flatMap((task) => task.tools)).not.toContain("apply_patch");
    });

    test("routes the independent critic to the stable code-capable model", () => {
        const criticTask: Pick<AgentTask, "expertRole" | "modelRole" | "budget"> = {
            expertRole: "critic",
            modelRole: "planner",
            budget: {
                maxInputTokens: 2_048,
                maxOutputTokens: 512,
                maxToolCalls: 0,
                timeoutMs: 60_000,
            },
        };
        expect(routeModelForTask(criticTask, [
            model({ id: "fast-only", role: "fast" }),
            model({ id: "coder-only", role: "coder" }),
        ])?.id).toBe("coder-only");
        expect(routeModelForTask(criticTask, [
            model({ id: "planner-ready", role: "planner" }),
            model({ id: "coder-ready", role: "coder" }),
            model({ id: "fast-active", role: "fast", active: true, state: "running" }),
        ])?.id).toBe("coder-ready");
    });

    test("creates deterministic, policy-valid fallback graphs for each mode", () => {
        const first = createDeterministicFallbackGraph(context);
        const second = createDeterministicFallbackGraph(context);
        expect(first).toEqual(second);
        expect(first.tasks.map((task) => task.id)).toEqual([
            "manager",
            "inspect",
            "implement",
            "verify",
            "critic",
        ]);
        expect(first.tasks.at(-1)).toMatchObject({
            id: "critic",
            kind: "review",
            expertRole: "critic",
        });
        expect(first.tasks[0]?.title).toBe("Implement and verify a bounded local change");
        expect(first.tasks.map((task) => task.title)).not.toContain("Plan and delegate");
        expect(first.tasks.map((task) => task.title)).not.toContain("Implement scoped change");
        expect(first.tasks.map((task) => task.title)).not.toContain("Independent review");

        const security = createDeterministicFallbackGraph({
            ...context,
            runId: "run_security",
            requestId: "request_security",
            mode: "security_audit",
        });
        expect(security.tasks.map((task) => task.id)).toEqual(["manager", "inspect", "critic"]);
        expect(security.tasks.find((task) => task.id === "inspect")).toMatchObject({
            expertRole: "security",
            kind: "inspect",
        });
        expect(security.tasks.some((task) => task.kind === "implement")).toBe(false);
    });

    test("routes project launch requests through a non-mutating managed server task", () => {
        const graph = createDeterministicFallbackGraph({
            ...context,
            runId: "run_launch",
            requestId: "request_launch",
            objective: "run the website",
        });

        expect(graph.tasks.map((task) => task.id)).toEqual([
            "manager",
            "inspect",
            "launch",
            "critic",
        ]);
        expect(graph.tasks.some((task) => task.kind === "implement")).toBe(false);
        expect(graph.tasks.find((task) => task.id === "launch")).toMatchObject({
            kind: "verify",
            tools: ["read_file", "start_dev_server"],
        });
        expect(graph.tasks.flatMap((task) => task.tools)).not.toContain("write_file");
        expect(graph.tasks.flatMap((task) => task.tools)).not.toContain("apply_patch");
    });

    test("recognizes launch-only objectives without swallowing implementation requests", () => {
        expect(isProjectLaunchObjective("run the website")).toBe(true);
        expect(isProjectLaunchObjective("Please start the local dev server.")).toBe(true);
        expect(isProjectLaunchObjective("run the tests")).toBe(false);
        expect(isProjectLaunchObjective("fix and run the website")).toBe(false);
    });

    test("routes explicit computer actions through the command executor", () => {
        const graph = createDeterministicFallbackGraph({
            ...context,
            runId: "run_command",
            requestId: "request_command",
            objective: "execute this shell command: uname -a",
            mode: "chat",
        });

        expect(graph.tasks.map((task) => task.id)).toEqual([
            "manager",
            "execute",
            "critic",
        ]);
        expect(graph.tasks.find((task) => task.id === "execute")).toMatchObject({
            kind: "verify",
            tools: ["run_command"],
        });
        expect(graph.tasks.some((task) => task.kind === "implement")).toBe(false);
        expect(isCommandExecutionObjective("open -a Safari")).toBe(true);
        expect(isCommandExecutionObjective("run the tests")).toBe(true);
        expect(isCommandExecutionObjective("fix the bug and run the tests")).toBe(false);
        expect(isCommandExecutionObjective("replace the hero text")).toBe(false);
    });

    test("derives bounded task titles from the actual objective", () => {
        expect(objectiveTaskTitle("Please fix the SGLang routing bug."))
            .toBe("Fix the SGLang routing bug");
        expect(objectiveTaskTitle("hello")).toBe("Hello");
        expect(objectiveTaskTitle("x".repeat(200)).length).toBeLessThanOrEqual(72);
    });
});
