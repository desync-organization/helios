import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalAgentTools, type AgentToolCall } from "../../desktop/agent-tools";
import type {
    AgentTask,
    AgentToolTrace,
    HermesRequest,
    HermesStreamEvent,
} from "../../desktop/contracts";
import {
    agentActionResponseFormat,
    agentTaskEvidenceGap,
    exactSingleFileConstraint,
    LocalHeliosRuntime,
    parseAgentFinishAction,
    parseStrictCriticVerdict,
    plannerGraphResponseFormat,
} from "../../desktop/local-runtime";

const temporaryPaths: string[] = [];

afterEach(async () => {
    await Promise.all(temporaryPaths.splice(0).map((temporaryPath) => rm(temporaryPath, {
        force: true,
        recursive: true,
    })));
});

function task(
    kind: AgentTask["kind"],
    tools: AgentTask["tools"],
): AgentTask {
    return {
        id: kind,
        title: `${kind} task`,
        purpose: "Exercise deterministic runtime policy.",
        kind,
        expertRole: kind === "implement" ? "coder" : kind === "verify" ? "test" : "research",
        modelRole: kind === "inspect" ? "fast" : "coder",
        modelId: "local-model",
        modelName: "Local Model",
        dependsOn: [],
        tools,
        acceptanceCriteria: ["Evidence is deterministic."],
        budget: {
            maxInputTokens: 4_096,
            maxOutputTokens: 1_024,
            maxToolCalls: 8,
            timeoutMs: 60_000,
        },
        status: "running",
        attempt: 0,
        evidence: [],
    };
}

function trace(
    name: AgentToolTrace["name"],
    status: AgentToolTrace["status"],
    input = "{}",
): AgentToolTrace {
    const inputDigest = createHash("sha256")
        .update(`${name}\0${input}`)
        .digest("hex");
    const output = JSON.stringify({ ok: status === "succeeded" });
    return {
        id: `trace_${name}_${status}`,
        runId: "run",
        taskId: "task",
        name,
        status,
        summary: name,
        input,
        inputDigest,
        output,
        outputDigest: createHash("sha256").update(output).digest("hex"),
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:01.000Z",
    };
}

describe("rigid agent runtime policy", () => {
    test("constrains specialist actions to granted JSON-schema branches", () => {
        const format = agentActionResponseFormat(["write_file"], true) as {
            type: string;
            json_schema: {
                strict: boolean;
                schema: {
                    oneOf: Array<{
                        properties: {
                            name: { const: string };
                        };
                    }>;
                };
            };
        };
        expect(format.type).toBe("json_schema");
        expect(format.json_schema.strict).toBe(true);
        expect(format.json_schema.schema.oneOf).toHaveLength(1);
        expect(format.json_schema.schema.oneOf[0]?.properties.name.const).toBe("write_file");

        const withFinish = agentActionResponseFormat(["read_file"], false) as typeof format;
        expect(withFinish.json_schema.schema.oneOf.map((branch) => branch.properties.name.const))
            .toEqual(["read_file", "finish_task"]);
        expect(parseAgentFinishAction(
            "{\"name\":\"finish_task\",\"arguments\":{\"result\":\"verified\"}}",
        )).toBe("verified");
        expect(parseAgentFinishAction(
            "{\"name\":\"finish_task\",\"arguments\":{\"result\":\"ok\",\"extra\":true}}",
        )).toBeNull();

        const plannerFormat = plannerGraphResponseFormat() as {
            json_schema: {
                strict: boolean;
                schema: {
                    properties: {
                        tasks: { minItems: number; maxItems: number };
                    };
                };
            };
        };
        expect(plannerFormat.json_schema.strict).toBe(true);
        expect(plannerFormat.json_schema.schema.properties.tasks).toEqual({
            type: "array",
            items: expect.any(Object),
            minItems: 2,
            maxItems: 24,
        });
        expect(exactSingleFileConstraint(
            "Create a file named proof.txt. Do not create any other files.",
        )).toBe("proof.txt");
        expect(exactSingleFileConstraint(
            "Create whatever files are needed.",
        )).toBeNull();
    });

    test("accepts only one exact critic verdict on the first non-empty line", () => {
        expect(parseStrictCriticVerdict("\nVERDICT: PASS\nEvidence is sufficient.")).toBe("PASS");
        expect(parseStrictCriticVerdict("VERDICT: REVISE\nFix the failed check.")).toBe("REVISE");
        expect(parseStrictCriticVerdict("Analysis first.\nVERDICT: PASS")).toBeNull();
        expect(parseStrictCriticVerdict("VERDICT: PASS because it looks good")).toBeNull();
        expect(parseStrictCriticVerdict("VERDICT: PASS\nVERDICT: BLOCKED")).toBeNull();
    });

    test("requires real mutations for implementation and commands for verification", () => {
        expect(agentTaskEvidenceGap(
            task("implement", ["read_file", "write_file"]),
            [trace("read_file", "succeeded")],
        )).toContain("successful project mutation");
        expect(agentTaskEvidenceGap(
            task("implement", ["read_file", "write_file"]),
            [trace("write_file", "succeeded")],
        )).toBeNull();
        expect(agentTaskEvidenceGap(
            task("verify", ["git_diff", "run_command"]),
            [trace("git_diff", "succeeded")],
        )).toContain("verification command");
        expect(agentTaskEvidenceGap(
            task("verify", ["git_diff", "run_command"]),
            [trace("run_command", "succeeded", "{\"command\":\"bun test\"}")],
        )).toBeNull();
    });

    test("keeps failed commands authoritative until the exact action succeeds", () => {
        const verify = task("verify", ["run_command"]);
        const commandInput = "{\"command\":\"bun test\"}";
        expect(agentTaskEvidenceGap(
            verify,
            [trace("run_command", "failed", commandInput)],
        )).toContain("unresolved failed");
        expect(agentTaskEvidenceGap(
            verify,
            [
                trace("run_command", "failed", commandInput),
                trace("run_command", "succeeded", commandInput),
            ],
        )).toBeNull();
        expect(agentTaskEvidenceGap(
            verify,
            [
                trace("run_command", "failed", commandInput),
                trace("run_command", "succeeded", "{\"command\":\"echo ok\"}"),
            ],
        )).toContain("unresolved failed");
        const tamperedTrace = trace("run_command", "succeeded", commandInput);
        tamperedTrace.input = "{\"command\":\"echo tampered\"}";
        expect(agentTaskEvidenceGap(verify, [tamperedTrace])).toContain("invalid payload digest");
    });

    test("pins the selected project identity before an agent run", async () => {
        const rootPath = await mkdtemp(path.join(tmpdir(), "helios-agent-grant-"));
        temporaryPaths.push(rootPath);
        const projectPath = path.join(rootPath, "project");
        const replacedPath = path.join(rootPath, "replaced-project");
        await mkdir(projectPath);
        const runtime = new LocalHeliosRuntime({
            appDataPath: path.join(rootPath, "app-data"),
            onModelStatus: () => undefined,
            onSnapshot: () => undefined,
            onHermesEvent: () => undefined,
            onLog: () => undefined,
        });
        await runtime.initialize();
        await runtime.setProjectPath(projectPath);
        const pinnedTools = Reflect.get(runtime, "projectTools") as LocalAgentTools;
        expect(pinnedTools.getProjectRoot()).toBe(await realpath(projectPath));

        await rename(projectPath, replacedPath);
        await mkdir(projectPath);
        expect(() => pinnedTools.assertProjectAccess()).toThrow(
            "selected project root changed after access was granted",
        );
        await runtime.shutdown();
    });

    test("persists exact tool payloads while bounding renderer events", async () => {
        const rootPath = await mkdtemp(path.join(tmpdir(), "helios-agent-trace-"));
        temporaryPaths.push(rootPath);
        const projectPath = path.join(rootPath, "project");
        await mkdir(projectPath);
        const events: HermesStreamEvent[] = [];
        const runtime = new LocalHeliosRuntime({
            appDataPath: path.join(rootPath, "app-data"),
            onModelStatus: () => undefined,
            onSnapshot: () => undefined,
            onHermesEvent: (event) => events.push(event),
            onLog: () => undefined,
        });
        await runtime.initialize();
        await runtime.setProjectPath(projectPath);
        const executeAgentTool = Reflect.get(runtime, "executeAgentTool") as (
            request: HermesRequest,
            agentTask: AgentTask,
            toolCall: AgentToolCall,
            tools: LocalAgentTools,
            signal: AbortSignal,
            approvedForRun: Set<string>,
            onStatus: (status: AgentTask["status"]) => Promise<void>,
            onTrace: (agentTrace: AgentToolTrace) => Promise<void>,
        ) => Promise<{ result: string; trace: AgentToolTrace }>;
        const content = "x".repeat(40_000);
        const toolCall: AgentToolCall = {
            id: "call_large_write",
            type: "function",
            function: {
                name: "write_file",
                arguments: JSON.stringify({
                    path: "large-proof.txt",
                    content,
                }),
            },
        };
        const persistedTraces: AgentToolTrace[] = [];
        try {
            await executeAgentTool.call(
                runtime,
                {
                    requestId: "run_large_trace",
                    modelId: "auto",
                    mode: "build",
                    accessMode: "project",
                    prompt: "Write a bounded trace fixture.",
                    history: [],
                },
                task("implement", ["write_file"]),
                toolCall,
                new LocalAgentTools(projectPath),
                new AbortController().signal,
                new Set<string>(),
                async () => undefined,
                async (agentTrace) => {
                    persistedTraces.push(agentTrace);
                },
            );
            expect(persistedTraces).toHaveLength(1);
            expect(JSON.parse(persistedTraces[0]?.input ?? "{}")).toEqual({
                path: "large-proof.txt",
                content,
            });
            expect(agentTaskEvidenceGap(
                task("implement", ["write_file"]),
                persistedTraces,
            )).toBeNull();
            const rendererTrace = events
                .filter((event) => event.type === "tool")
                .at(-1);
            expect(rendererTrace?.type).toBe("tool");
            if (rendererTrace?.type !== "tool") throw new Error("Missing renderer trace.");
            expect(rendererTrace.trace.input).toContain("…output truncated by Helios");
            expect(rendererTrace.trace.input.length).toBeLessThan(persistedTraces[0]!.input.length);
            expect(rendererTrace.trace.inputDigest).toBe(persistedTraces[0]?.inputDigest);
        } finally {
            await runtime.shutdown();
        }
    });

    test("records a denied or cancelled approval trace exactly once before rejecting", async () => {
        const rootPath = await mkdtemp(path.join(tmpdir(), "helios-agent-approval-"));
        temporaryPaths.push(rootPath);
        const events: HermesStreamEvent[] = [];
        const runtime = new LocalHeliosRuntime({
            appDataPath: path.join(rootPath, "app-data"),
            onModelStatus: () => undefined,
            onSnapshot: () => undefined,
            onHermesEvent: (event) => events.push(event),
            onLog: () => undefined,
        });
        await runtime.initialize();
        const executeAgentTool = Reflect.get(runtime, "executeAgentTool") as (
            request: HermesRequest,
            agentTask: AgentTask,
            toolCall: AgentToolCall,
            tools: LocalAgentTools,
            signal: AbortSignal,
            approvedForRun: Set<string>,
            onStatus: (status: AgentTask["status"]) => Promise<void>,
            onTrace: (agentTrace: AgentToolTrace) => Promise<void>,
        ) => Promise<{ result: string; trace: AgentToolTrace }>;
        const request = (requestId: string): HermesRequest => ({
            requestId,
            modelId: "auto",
            mode: "build",
            accessMode: "project",
            prompt: "Run an approved local verification.",
            history: [],
        });
        const commandCall: AgentToolCall = {
            id: "call_verify",
            type: "function",
            function: {
                name: "run_command",
                arguments: "{\"command\":\"printf ok\"}",
            },
        };
        const waitForApproval = async (requestId: string): Promise<string> => {
            for (let attempt = 0; attempt < 50; attempt += 1) {
                const approval = events.find((event) => (
                    event.requestId === requestId && event.type === "approval"
                ));
                if (approval?.type === "approval") return approval.approval.id;
                await Bun.sleep(1);
            }
            throw new Error("Approval event was not emitted.");
        };

        try {
            const deniedTraces: AgentToolTrace[] = [];
            const denied = executeAgentTool.call(
                runtime,
                request("run_denied"),
                task("verify", ["run_command"]),
                commandCall,
                new LocalAgentTools(rootPath),
                new AbortController().signal,
                new Set<string>(),
                async () => undefined,
                async (agentTrace) => {
                    deniedTraces.push(agentTrace);
                },
            );
            runtime.resolveApproval(await waitForApproval("run_denied"), "deny");
            await expect(denied).rejects.toThrow("Permission denied");
            expect(deniedTraces).toHaveLength(1);
            expect(deniedTraces[0]?.status).toBe("failed");
            expect(events.filter((event) => (
                event.requestId === "run_denied"
                && event.type === "tool"
                && event.trace.status === "failed"
            ))).toHaveLength(1);

            const cancelledTraces: AgentToolTrace[] = [];
            const controller = new AbortController();
            const cancelled = executeAgentTool.call(
                runtime,
                request("run_cancelled"),
                task("verify", ["run_command"]),
                commandCall,
                new LocalAgentTools(rootPath),
                controller.signal,
                new Set<string>(),
                async () => undefined,
                async (agentTrace) => {
                    cancelledTraces.push(agentTrace);
                },
            );
            await waitForApproval("run_cancelled");
            controller.abort();
            await expect(cancelled).rejects.toThrow("Permission denied");
            expect(cancelledTraces).toHaveLength(1);
            expect(cancelledTraces[0]?.status).toBe("failed");
            expect(events.filter((event) => (
                event.requestId === "run_cancelled"
                && event.type === "tool"
                && event.trace.status === "failed"
            ))).toHaveLength(1);
        } finally {
            await runtime.shutdown();
        }
    });
});
