import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    classifyAgentCommandRisk,
    LocalAgentTools,
    type AgentToolCall,
} from "../../desktop/agent-tools";
import type {
    AgentExecutionGraph,
    AgentTask,
    AgentToolTrace,
    HermesRequest,
    HermesStreamEvent,
} from "../../desktop/contracts";
import {
    agentActionResponseFormat,
    agentToolRequiresApproval,
    criticVerdictResponseFormat,
    decideHermesExecutionStrategy,
    directConversationPrompt,
    extractStrictJsonDocument,
    agentTaskEvidenceGap,
    compactAgentActionLedger,
    exactSingleFileConstraint,
    firstTurnTools,
    implementationToolIssue,
    LocalHeliosRuntime,
    modelToolObservation,
    PausableTaskDeadline,
    parseAgentFinishAction,
    parseStrictCriticVerdict,
    plannerGraphResponseFormat,
    preferredInspectionFile,
    projectMessagesForBudget,
    verificationCommandIssue,
    verifiedProjectLaunchEvidence,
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
    result?: Record<string, unknown>,
): AgentToolTrace {
    const inputDigest = createHash("sha256")
        .update(`${name}\0${input}`)
        .digest("hex");
    let inputPath = "fixture.txt";
    try {
        const parsedInput = JSON.parse(input) as { path?: unknown };
        if (typeof parsedInput.path === "string") inputPath = parsedInput.path;
    } catch {
        // Keep the deterministic fixture path.
    }
    const defaultResult = name === "write_file"
        ? {
            ok: status === "succeeded",
            path: inputPath,
            created: true,
            beforeSha256: null,
            afterSha256: "after",
        }
        : name === "apply_patch"
            ? {
                ok: status === "succeeded",
                path: inputPath,
                created: false,
                beforeSha256: "before",
                afterSha256: "after",
            }
            : { ok: status === "succeeded" };
    const output = JSON.stringify(result ?? defaultResult);
    return {
        id: `trace_${name}_${status}`,
        runId: "run",
        taskId: "task",
        name,
        modelId: "hermes-test",
        modelName: "Hermes Test",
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
    test("routes conversation directly and reserves planning for project work", () => {
        expect(decideHermesExecutionStrategy({
            modelId: "auto",
            mode: "build",
            prompt: "hello",
        })).toBe("direct");
        expect(decideHermesExecutionStrategy({
            modelId: "auto",
            mode: "maintain",
            prompt: "What is SGLang?",
        })).toBe("direct");
        expect(decideHermesExecutionStrategy({
            modelId: "auto",
            mode: "build",
            prompt: "Fix the renderer state bug in desktop/renderer/app.tsx and run the tests.",
        })).toBe("planned");
        expect(decideHermesExecutionStrategy({
            modelId: "auto",
            mode: "build",
            prompt: "fix this",
        })).toBe("planned");
        expect(decideHermesExecutionStrategy({
            modelId: "auto",
            mode: "build",
            prompt: "continue",
            history: [{
                role: "user",
                content: "Implement the Electron runtime change in this repository.",
            }],
        })).toBe("planned");
        expect(decideHermesExecutionStrategy({
            modelId: "auto",
            mode: "security_audit",
            prompt: "Audit the repository permission boundary.",
        })).toBe("planned");
        expect(decideHermesExecutionStrategy({
            modelId: "hermes-coder-1-5b",
            mode: "build",
            prompt: "Fix the renderer.",
        })).toBe("planned");
        expect(decideHermesExecutionStrategy({
            modelId: "hermes-coder-1-5b",
            mode: "chat",
            prompt: "Replace the hero text in src/pages/index.astro.",
        })).toBe("planned");
        expect(decideHermesExecutionStrategy({
            modelId: "hermes-coder-1-5b",
            mode: "chat",
            prompt: "Open Safari.",
        })).toBe("planned");
    });

    test("treats Full Access confirmation as approval for host commands", () => {
        const destructive = classifyAgentCommandRisk("rm -rf /tmp/helios-fixture");

        expect(agentToolRequiresApproval("ask", "write_file", null)).toBe(true);
        expect(agentToolRequiresApproval("project", "run_command", destructive)).toBe(true);
        expect(agentToolRequiresApproval("full", "run_command", destructive)).toBe(false);
        expect(agentToolRequiresApproval("full", "write_file", null)).toBe(false);
    });

    test("accepts only raw JSON or one complete fenced JSON document", () => {
        expect(extractStrictJsonDocument("{\"schemaVersion\":1}"))
            .toBe("{\"schemaVersion\":1}");
        expect(extractStrictJsonDocument("```json\n{\"schemaVersion\":1}\n```"))
            .toBe("{\"schemaVersion\":1}");
        expect(extractStrictJsonDocument("analysis\n```json\n{}\n```"))
            .toBe("analysis\n```json\n{}\n```");
    });

    test("flattens persisted context for SGLang backends with unreliable multi-turn templates", () => {
        expect(directConversationPrompt("What is the code word?", [
            { role: "user", content: "The code word is alpha." },
            { role: "assistant", content: "I will remember it." },
        ])).toBe([
            "Recent conversation context (JSON Lines):",
            "{\"role\":\"user\",\"content\":\"The code word is alpha.\"}",
            "{\"role\":\"assistant\",\"content\":\"I will remember it.\"}",
            "",
            "Current user request:",
            "What is the code word?",
        ].join("\n"));
        expect(directConversationPrompt("hello", [])).toBe("hello");
    });

    test("forces a bounded mutation tool while implementation evidence is incomplete", () => {
        const implementTask = task("implement", [
            "list_directory",
            "read_file",
            "create_directory",
            "write_file",
            "apply_patch",
        ]);

        expect(firstTurnTools(
            implementTask,
            "Put a 3D E in this site.",
            true,
            "Implement task must integrate visible work into an existing application file.",
        )).toEqual(["write_file", "apply_patch"]);
    });

    test("grants only the managed server tool for a project launch task", () => {
        const launchTask = task("verify", [
            "read_file",
            "start_dev_server",
            "run_command",
        ]);

        expect(firstTurnTools(
            launchTask,
            "run the website",
            true,
            "The project must report a local URL.",
        )).toEqual(["start_dev_server"]);
    });

    test("does not charge approval waits against the execution deadline", () => {
        const deadline = new PausableTaskDeadline(300, () => undefined);

        expect(deadline.resume(0)).toBe(300);
        expect(deadline.pause(100)).toBe(200);
        expect(deadline.pause(900)).toBe(200);
        expect(deadline.resume(10_000)).toBe(200);
        expect(deadline.pause(10_150)).toBe(50);
        expect(deadline.resume(20_000)).toBe(50);
        expect(deadline.remaining(20_025)).toBe(25);
        expect(deadline.pause(20_050)).toBe(0);
    });

    test("pauses and resumes the real execution timer while preserving genuine expiry", async () => {
        let pausedExpired = false;
        const pausedDeadline = new PausableTaskDeadline(30, () => {
            pausedExpired = true;
        });
        pausedDeadline.resume();
        pausedDeadline.pause();
        await Bun.sleep(45);
        expect(pausedExpired).toBe(false);
        pausedDeadline.resume();
        await Bun.sleep(45);
        expect(pausedExpired).toBe(true);

        let activeExpired = false;
        const activeDeadline = new PausableTaskDeadline(20, () => {
            activeExpired = true;
        });
        activeDeadline.resume();
        await Bun.sleep(35);
        expect(activeExpired).toBe(true);
    });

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
        const criticFormat = criticVerdictResponseFormat() as {
            json_schema: {
                strict: boolean;
                schema: {
                    properties: {
                        verdict: { enum: string[] };
                    };
                };
            };
        };
        expect(criticFormat.json_schema.strict).toBe(true);
        expect(criticFormat.json_schema.schema.properties.verdict.enum)
            .toEqual(["PASS", "REVISE", "BLOCKED"]);
        expect(parseStrictCriticVerdict(
            "{\"verdict\":\"PASS\",\"reason\":\"Every acceptance criterion has evidence.\"}",
        )).toBe("PASS");
        expect(parseStrictCriticVerdict(
            "```json\n{\"verdict\":\"PASS\",\"reason\":\"Every acceptance criterion has evidence.\"}\n```",
        )).toBe("PASS");
        expect(parseStrictCriticVerdict(
            "{\"verdict\":\"PASS\",\"reason\":\"\"}",
        )).toBeNull();
        expect(parseStrictCriticVerdict(
            "Preface\n```json\n{\"verdict\":\"PASS\",\"reason\":\"Every acceptance criterion has evidence.\"}\n```",
        )).toBeNull();
        expect(parseStrictCriticVerdict("\nVERDICT: PASS\nEvidence is sufficient.")).toBe("PASS");
        expect(parseStrictCriticVerdict("VERDICT: REVISE\nFix the failed check.")).toBe("REVISE");
        expect(parseStrictCriticVerdict("Analysis first.\nVERDICT: PASS")).toBeNull();
        expect(parseStrictCriticVerdict("VERDICT: PASS because it looks good")).toBeNull();
        expect(parseStrictCriticVerdict("VERDICT: PASS\nVERDICT: BLOCKED")).toBeNull();
    });

    test("accepts only digest-valid local development server evidence", () => {
        const launch = trace(
            "start_dev_server",
            "succeeded",
            "{\"script\":\"dev\"}",
            {
                ok: true,
                action: "started_dev_server",
                script: "dev",
                url: "http://localhost:4321",
            },
        );
        expect(verifiedProjectLaunchEvidence([launch])?.id).toBe(launch.id);

        const tampered = { ...launch, outputDigest: "0".repeat(64) };
        expect(verifiedProjectLaunchEvidence([tampered])).toBeNull();
        expect(verifiedProjectLaunchEvidence([
            trace(
                "start_dev_server",
                "succeeded",
                "{\"script\":\"dev\"}",
                {
                    ok: true,
                    action: "started_dev_server",
                    script: "dev",
                    url: "https://example.com:4321",
                },
            ),
        ])).toBeNull();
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
            task("implement", ["create_directory"]),
            [trace(
                "create_directory",
                "succeeded",
                "{\"path\":\"src/existing\"}",
                { ok: true, path: "src/existing", created: false },
            )],
        )).toContain("successful project mutation");
        expect(agentTaskEvidenceGap(
            task("implement", ["create_directory"]),
            [trace(
                "create_directory",
                "succeeded",
                "{\"path\":\"src/new\"}",
                { ok: true, path: "src/new", created: true },
            )],
        )).toBeNull();
        expect(agentTaskEvidenceGap(
            task("verify", ["git_diff", "run_command"]),
            [trace("git_diff", "succeeded")],
        )).toContain("verification command");
        expect(agentTaskEvidenceGap(
            task("verify", ["git_diff", "run_command"]),
            [trace("run_command", "succeeded", "{\"command\":\"bun test\"}")],
        )).toBeNull();
        expect(agentTaskEvidenceGap(
            task("inspect", ["list_directory", "read_file"]),
            [trace("list_directory", "succeeded")],
        )).toContain("read at least one real project file");
        expect(agentTaskEvidenceGap(
            task("inspect", ["list_directory", "read_file"]),
            [trace("read_file", "succeeded", "{\"path\":\"package.json\"}")],
        )).toBeNull();
        expect(agentTaskEvidenceGap(
            task("implement", ["write_file", "apply_patch"]),
            [trace("write_file", "succeeded", "{\"path\":\"src/New.astro\"}")],
            "Put a 3D E in this website.",
        )).toContain("integrate visible work");
        const integrated = trace(
            "apply_patch",
            "succeeded",
            JSON.stringify({
                path: "src/pages/index.astro",
                oldText: "<main />",
                newText: [
                    "<main class=\"scene\">",
                    "  <div class=\"letter\">E</div>",
                    "</main>",
                    "<style>.scene{perspective:800px}.letter{transform-style:preserve-3d;transform:rotateY(20deg) translateZ(20px)}</style>",
                ].join("\n"),
            }),
        );
        expect(agentTaskEvidenceGap(
            task("implement", ["write_file", "apply_patch"]),
            [integrated],
            "Put a 3D E in this website.",
        )).toBeNull();

        const validComponentContent = [
            "<div class=\"scene\"><div class=\"letter\">E</div></div>",
            "<style>",
            ".scene { perspective: 800px; }",
            ".letter { transform-style: preserve-3d; transform: rotateY(20deg) translateZ(20px); }",
            "</style>",
        ].join("\n");
        const created = trace(
            "write_file",
            "succeeded",
            JSON.stringify({
                path: "src/components/New.astro",
                content: validComponentContent,
            }),
            {
                ok: true,
                path: "src/components/New.astro",
                created: true,
                beforeSha256: null,
                afterSha256: "new",
            },
        );
        const overwritten = trace(
            "write_file",
            "succeeded",
            JSON.stringify({
                path: "src/components/New.astro",
                content: `${validComponentContent}\n<!-- revised -->`,
            }),
            {
                ok: true,
                path: "src/components/New.astro",
                created: false,
                beforeSha256: "new",
                afterSha256: "revised",
            },
        );
        const patchedNewFile = trace(
            "apply_patch",
            "succeeded",
            JSON.stringify({
                path: "src/components/New.astro",
                oldText: "rotateY(20deg)",
                newText: "rotateY(24deg)",
            }),
            {
                ok: true,
                path: "src/components/New.astro",
                created: false,
                beforeSha256: "revised",
                afterSha256: "patched",
            },
        );
        const unchangedEntry = trace(
            "write_file",
            "succeeded",
            JSON.stringify({
                path: "src/pages/index.astro",
                content: "---\nimport New from '../components/New.astro';\n---\n<New />",
            }),
            {
                ok: true,
                path: "src/pages/index.astro",
                created: false,
                beforeSha256: "same",
                afterSha256: "same",
            },
        );
        expect(agentTaskEvidenceGap(
            task("implement", ["write_file", "apply_patch"]),
            [created, overwritten, patchedNewFile, unchangedEntry],
            "Put a 3D E in this website.",
        )).toContain("integrate visible work");
        const changedEntry = trace(
            "apply_patch",
            "succeeded",
            JSON.stringify({
                path: "src/pages/index.astro",
                oldText: "<main />",
                newText: "---\nimport New from '../components/New.astro';\n---\n<New />",
            }),
            {
                ok: true,
                path: "src/pages/index.astro",
                created: false,
                beforeSha256: "same",
                afterSha256: "changed",
            },
        );
        expect(agentTaskEvidenceGap(
            task("implement", ["write_file", "apply_patch"]),
            [created, overwritten, patchedNewFile, unchangedEntry, changedEntry],
            "Put a 3D E in this website.",
        )).toBeNull();
        const packageOnlyPatch = trace(
            "apply_patch",
            "succeeded",
            JSON.stringify({
                path: "package.json",
                oldText: "\"private\": true",
                newText: "\"private\": true, \"description\": \"3D E\"",
            }),
        );
        expect(agentTaskEvidenceGap(
            task("implement", ["write_file", "apply_patch"]),
            [created, packageOnlyPatch],
            "Put a 3D E in this website.",
        )).toContain("integrate visible work");
    });

    test("rejects GUI and interactive verifier commands before execution", () => {
        const command = (value: string): AgentToolCall => ({
            id: "call_verify",
            type: "function",
            function: {
                name: "run_command",
                arguments: JSON.stringify({ command: value }),
            },
        });

        expect(verificationCommandIssue(command("open"))).toContain("GUI");
        expect(verificationCommandIssue(command("open -a Safari"), null, true)).toBeNull();
        expect(verificationCommandIssue(command("open public/index.html"))).toContain("GUI");
        expect(verificationCommandIssue(command("vim src/index.ts"))).toContain("non-interactive");
        expect(verificationCommandIssue(command("bun run build"))).toBeNull();
        expect(verificationCommandIssue(command("test -f src/pages/index.astro"))).toBeNull();
        expect(verificationCommandIssue({
            id: "call_start",
            type: "function",
            function: {
                name: "start_dev_server",
                arguments: JSON.stringify({ script: "preview" }),
            },
        }, "dev")).toContain("declared 'dev'");
    });

    test("rejects placeholder and self-recursive visual writes before approval", () => {
        const write = (filePath: string, content: string): AgentToolCall => ({
            id: "call_write",
            type: "function",
            function: {
                name: "write_file",
                arguments: JSON.stringify({ path: filePath, content }),
            },
        });

        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write("src/components/E/E.astro", "---\n---\n\n<E />\n"),
        )).toContain("self-recursive");
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write("src/components/E/E.astro", "<div>E</div>"),
        )).toContain("substantive");
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write(
                "src/components/E/E.astro",
                "<div class=\"letter\">E</div><style>.letter { color: white; padding: 5rem; }</style>",
            ),
        )).toContain("perspective");
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write(
                "src/components/E/E.astro",
                [
                    "<div class=\"scene\"><div class=\"letter\">E</div></div>",
                    "<style>",
                    ".scene { perspective: 800px; }",
                    ".letter { transform-style: preserve-3d; transform: rotateY(20deg) translateZ(20px); }",
                    "</style>",
                ].join("\n"),
            ),
        )).toBeNull();
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write(
                "src/components/ThreeDE.astro",
                [
                    "<canvas id=\"3d-e\"></canvas>",
                    "<script>",
                    "import * as THREE from \"three\";",
                    "const eGroup = new THREE.Group();",
                    "eGroup.add(new THREE.Mesh(new THREE.BoxGeometry(1, 4, 1)));",
                    "eGroup.add(new THREE.Mesh(new THREE.BoxGeometry(3, 1, 1)));",
                    "eGroup.add(new THREE.Mesh(new THREE.BoxGeometry(2, 1, 1)));",
                    "eGroup.add(new THREE.Mesh(new THREE.BoxGeometry(3, 1, 1)));",
                    "</script>",
                ].join("\n"),
            ),
            { declaredPackages: new Set(["three"]) },
        )).toBeNull();
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write(
                "src/components/E/E.astro",
                [
                    "<div class=\"scene\" aria-label=\"3D letter E\"><i></i><b></b><b></b><b></b></div>",
                    "<style>",
                    ".scene { perspective: 800px; transform-style: preserve-3d; }",
                    ".scene > * { transform: rotateY(20deg) translateZ(20px); }",
                    "</style>",
                ].join("\n"),
            ),
        )).toBeNull();
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write(
                "src/components/3d/3DE.astro",
                [
                    "<div id=\"3d-e-container\" style=\"perspective: 1000px\">",
                    "  <canvas id=\"3d-e-canvas\"></canvas>",
                    "</div>",
                    "<script>",
                    "  // 3D E implementation goes here",
                    "  const ctx = document.querySelector('canvas')!.getContext('2d')!;",
                    "  // Draw 3D E here",
                    "  ctx.fillText('E', 100, 100);",
                    "</script>",
                ].join("\n"),
            ),
        )).toContain("placeholder");
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write(
                "src/components/Flat.astro",
                [
                    "<canvas id=\"flat\"></canvas>",
                    "<script>",
                    "  // WebGLRenderingContext support may be added later.",
                    "  const ctx = document.querySelector('canvas')!.getContext('2d')!;",
                    "  ctx.fillText('E', 10, 10);",
                    "</script>",
                ].join("\n"),
            ),
        )).toContain("depth transforms");
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            write(
                "src/components/Cube.astro",
                [
                    "<astro:component>",
                    "  <canvas id=\"scene\"></canvas>",
                    "  <script>import * as THREE from 'three'; new THREE.Scene();</script>",
                    "</astro:component>",
                ].join("\n"),
            ),
            { declaredPackages: new Set(["astro"]) },
        )).toContain("directly renderable");

        const patch: AgentToolCall = {
            id: "call_patch",
            type: "function",
            function: {
                name: "apply_patch",
                arguments: JSON.stringify({
                    path: "src/pages/index.astro",
                    oldText: "<main />",
                    newText: "<canvas>E</canvas><!-- WebGLRenderingContext -->",
                }),
            },
        };
        expect(implementationToolIssue(
            "Put a 3D E in this site.",
            patch,
        )).toContain("substantive");

        expect(implementationToolIssue(
            "Update the existing page.",
            {
                id: "call_truncated_sha",
                type: "function",
                function: {
                    name: "write_file",
                    arguments: JSON.stringify({
                        path: "src/pages/index.astro",
                        content: "<main>Updated content with enough detail for the requested page change.</main>",
                        expectedSha256: "e3b0c44298fc1c149afbf4c899df8b33",
                    }),
                },
            },
        )).toContain("64-character lowercase digest");
    });

    test("bounds model observations and compacts complete turns with exact token counts", async () => {
        const originalContent = `HEAD_MARKER\n${"x".repeat(15_218)}\nTAIL_MARKER`;
        const exactResult = JSON.stringify({
            ok: true,
            action: "read_file",
            path: "src/components/WaterScene.astro",
            bytes: originalContent.length,
            sha256: "abc123",
            content: originalContent,
        });
        const observation = modelToolObservation("read_file", exactResult);
        expect(observation.length).toBeLessThan(5_000);
        expect(observation).toContain("HEAD_MARKER");
        expect(observation).toContain("TAIL_MARKER");
        expect(observation).toContain("middle omitted");
        expect(observation).toContain("\"modelObservationTruncated\":true");
        expect(exactResult).toContain("x".repeat(10_000));

        const writeCall: AgentToolCall = {
            id: "call_write",
            type: "function",
            function: {
                name: "write_file",
                arguments: JSON.stringify({
                    path: "src/components/Letter.astro",
                    content: "UNIQUE_WRITE_BODY_MARKER",
                }),
            },
        };
        const writeTrace = trace(
            "write_file",
            "succeeded",
            writeCall.function.arguments,
        );
        const ledger = compactAgentActionLedger([writeCall], [writeTrace]);
        expect(ledger).toContain("src/components/Letter.astro");
        expect(ledger).toContain(writeTrace.inputDigest);
        expect(ledger).not.toContain("UNIQUE_WRITE_BODY_MARKER");

        const messages = [
            { role: "system" as const, content: "policy" },
            { role: "user" as const, content: "objective" },
            { role: "assistant" as const, content: "old-action" },
            { role: "user" as const, content: "o".repeat(10_000) },
            { role: "assistant" as const, content: "latest-action" },
            { role: "user" as const, content: `EVIDENCE BLOCKER\n${observation}` },
        ];
        const projected = await projectMessagesForBudget(
            messages,
            4_096,
            async (candidate) => Math.ceil(
                candidate.reduce(
                    (sum, message) => sum + String(message.content ?? "").length,
                    0,
                ) / 2,
            ),
        );
        expect(projected.promptTokens).toBeLessThanOrEqual(4_096);
        expect(projected.messages.map((message) => message.content)).not.toContain("old-action");
        expect(projected.messages.map((message) => message.content)).toContain("latest-action");
        expect(projected.messages.at(-1)?.content).toContain("EVIDENCE BLOCKER");
        expect(projected.messages.slice(2)).toHaveLength(2);

        await expect(projectMessagesForBudget(
            [
                { role: "system" as const, content: "s".repeat(5_000) },
                { role: "user" as const, content: "u".repeat(5_000) },
                { role: "assistant" as const, content: "latest-action" },
                { role: "user" as const, content: "latest-result" },
            ],
            4_096,
            async (candidate) => candidate.reduce(
                (sum, message) => sum + String(message.content ?? "").length,
                0,
            ),
        )).rejects.toThrow("validated input-context budget");
    });

    test("selects an actual framework entry file from bounded directory evidence", () => {
        expect(preferredInspectionFile("src/pages", [
            { name: "about.astro", type: "file" },
            { name: "index.astro", type: "file" },
        ])).toBe("src/pages/index.astro");
        expect(preferredInspectionFile("src", [
            { name: "main.tsx", type: "file" },
            { name: "components", type: "directory" },
        ])).toBe("src/main.tsx");
        expect(preferredInspectionFile(".", [
            { name: "package.json", type: "file" },
            { name: "assets", type: "directory" },
        ])).toBeNull();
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

    test("persists and clears project-scoped conversation context", async () => {
        const rootPath = await mkdtemp(path.join(tmpdir(), "helios-agent-context-"));
        temporaryPaths.push(rootPath);
        const projectPath = path.join(rootPath, "project");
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
        const persistConversationExchange = Reflect.get(
            runtime,
            "persistConversationExchange",
        ) as (prompt: string, response: string) => Promise<void>;

        await persistConversationExchange.call(runtime, "Remember alpha.", "Alpha is remembered.");
        await expect(runtime.getConversation()).resolves.toMatchObject({
            schemaVersion: 1,
            projectPath: await realpath(projectPath),
            messages: [
                { role: "user", content: "Remember alpha." },
                { role: "assistant", content: "Alpha is remembered." },
            ],
        });
        await expect(runtime.clearConversation()).resolves.toMatchObject({
            messages: [],
            updatedAt: null,
        });
        await runtime.shutdown();
    });

    test("summarizes agent evidence without dumping raw tool ledgers", () => {
        const runtime = new LocalHeliosRuntime({
            appDataPath: path.join(tmpdir(), "helios-agent-summary"),
            onModelStatus: () => undefined,
            onSnapshot: () => undefined,
            onHermesEvent: () => undefined,
            onLog: () => undefined,
        });
        const inspectTask = task("inspect", ["read_file"]);
        inspectTask.id = "inspect";
        inspectTask.title = "Audit package.json";
        inspectTask.status = "succeeded";
        inspectTask.output = "read_file: {\"ok\":true,\"action\":\"read_file\",\"path\":\"package.json\"}";
        const criticTask = task("review", []);
        criticTask.id = "critic";
        criticTask.title = "Review package.json audit";
        criticTask.expertRole = "critic";
        criticTask.modelRole = "planner";
        criticTask.dependsOn = ["inspect"];
        criticTask.status = "succeeded";
        criticTask.output = "{\"verdict\":\"PASS\",\"reason\":\"Evidence is bounded.\"}";
        const graph: AgentExecutionGraph = {
            schemaVersion: 1,
            runId: "summary_run",
            requestId: "summary_request",
            objective: "Audit package.json dependencies.",
            revision: 0,
            validated: true,
            status: "completed",
            sequence: 1,
            tasks: [inspectTask, criticTask],
            edges: [{
                id: "edge_inspect_critic",
                source: "inspect",
                target: "critic",
                kind: "depends_on",
            }],
        };
        const summary = (Reflect.get(runtime, "agentRunSummary") as (
            value: AgentExecutionGraph,
            traces: AgentToolTrace[],
        ) => string).call(runtime, graph, [
            trace("read_file", "succeeded", "{\"path\":\"package.json\"}", {
                ok: true,
                action: "read_file",
                path: "package.json",
            }),
        ]);

        expect(summary).toContain("Completed: Audit package.json dependencies");
        expect(summary).toContain("Read `package.json`");
        expect(summary).toContain("dependency CVEs were not verified");
        expect(summary).not.toContain("read_file: {");
        expect(summary).not.toContain("\"verdict\":\"PASS\"");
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

    test("distinguishes denial from cancellation and registers approval before emitting", async () => {
        const rootPath = await mkdtemp(path.join(tmpdir(), "helios-agent-approval-"));
        temporaryPaths.push(rootPath);
        const events: HermesStreamEvent[] = [];
        const runtimeRef: { current: LocalHeliosRuntime | null } = { current: null };
        const runtime = new LocalHeliosRuntime({
            appDataPath: path.join(rootPath, "app-data"),
            approvalTimeoutMs: 200,
            onModelStatus: () => undefined,
            onSnapshot: () => undefined,
            onHermesEvent: (event) => {
                events.push(event);
                if (event.requestId === "run_immediate" && event.type === "approval") {
                    runtimeRef.current?.resolveApproval(event.approval.id, "allow_once");
                }
            },
            onLog: () => undefined,
        });
        runtimeRef.current = runtime;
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
            accessMode: "ask",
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
            expect(deniedTraces[0]?.output).toBe("Permission denied by user.");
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
            await expect(cancelled).rejects.toThrow("Approval cancelled");
            expect(cancelledTraces).toHaveLength(1);
            expect(cancelledTraces[0]?.status).toBe("failed");
            expect(cancelledTraces[0]?.output).toContain("cancelled");
            expect(cancelledTraces[0]?.output).not.toContain("denied");
            expect(events.filter((event) => (
                event.requestId === "run_cancelled"
                && event.type === "tool"
                && event.trace.status === "failed"
            ))).toHaveLength(1);

            const immediateTraces: AgentToolTrace[] = [];
            const immediate = await executeAgentTool.call(
                runtime,
                request("run_immediate"),
                task("verify", ["run_command"]),
                commandCall,
                new LocalAgentTools(rootPath),
                new AbortController().signal,
                new Set<string>(),
                async () => undefined,
                async (agentTrace) => {
                    immediateTraces.push(agentTrace);
                },
            );
            expect(JSON.parse(immediate.result)).toMatchObject({
                ok: true,
                stdout: "ok",
            });
            expect(immediateTraces).toHaveLength(1);
            expect(immediateTraces[0]?.status).toBe("succeeded");

            const expiredTraces: AgentToolTrace[] = [];
            const expired = executeAgentTool.call(
                runtime,
                request("run_expired"),
                task("verify", ["run_command"]),
                commandCall,
                new LocalAgentTools(rootPath),
                new AbortController().signal,
                new Set<string>(),
                async () => undefined,
                async (agentTrace) => {
                    expiredTraces.push(agentTrace);
                },
            );
            await expect(expired).rejects.toThrow("expired");
            expect(expiredTraces).toHaveLength(1);
            expect(expiredTraces[0]?.output).toContain("expired");
            expect(expiredTraces[0]?.output).not.toContain("denied");
            expect((Reflect.get(runtime, "pendingApprovals") as Map<string, unknown>).size).toBe(0);
        } finally {
            await runtime.shutdown();
        }
    });
});
