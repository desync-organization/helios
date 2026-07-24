import { afterEach, describe, expect, test } from "bun:test";
import {
    mkdtemp,
    readFile,
    rm,
    stat,
    symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    LocalWorkspaceTools,
    type WorkspaceToolCall,
} from "../../desktop/workspace-tools";
import {
    extractTextToolCalls,
    inferDeterministicWorkspaceToolCall,
    summarizeWorkspaceToolResult,
} from "../../desktop/local-runtime";

const temporaryPaths: string[] = [];

async function createWorkspace(): Promise<{ rootPath: string; tools: LocalWorkspaceTools }> {
    const rootPath = await mkdtemp(path.join(tmpdir(), "helios-workspace-"));
    temporaryPaths.push(rootPath);
    return { rootPath, tools: new LocalWorkspaceTools(rootPath) };
}

function toolCall(name: string, argumentsObject: Record<string, unknown>): WorkspaceToolCall {
    return {
        id: `call_${name}`,
        type: "function",
        function: {
            name,
            arguments: JSON.stringify(argumentsObject),
        },
    };
}

afterEach(async () => {
    await Promise.all(temporaryPaths.splice(0).map((temporaryPath) => rm(temporaryPath, {
        force: true,
        recursive: true,
    })));
});

describe("local Hermes workspace tools", () => {
    test("parses llama.cpp fenced and tagged text tool calls without executing example blocks", () => {
        const fencedCalls = extractTextToolCalls([
            "```json",
            "{\"name\":\"create_directory\",\"arguments\":{\"path\":\"project\"}}",
            "```",
            "Example only:",
            "```json",
            "{\"name\":\"write_file\",\"arguments\":{\"path\":\"project/example.txt\",\"content\":\"ignore\"}}",
            "```",
        ].join("\n"));
        const taggedCalls = extractTextToolCalls(
            "<function_call>{\"name\":\"list_directory\",\"arguments\":{\"path\":\".\"}}</function_call>",
        );
        const unfinishedFenceCalls = extractTextToolCalls(
            "```json\n{\"name\":\"create_directory\",\"arguments\":{\"path\":\"raw-project\"}}\n",
        );

        expect(fencedCalls).toHaveLength(1);
        expect(fencedCalls[0]?.function.name).toBe("create_directory");
        expect(taggedCalls[0]?.function.name).toBe("list_directory");
        expect(unfinishedFenceCalls[0]?.function.arguments).toContain("raw-project");
    });

    test("maps an explicit named-folder request to the bounded directory tool", () => {
        const calls = inferDeterministicWorkspaceToolCall(
            "Create a folder for a project called gofuckyourself in the local workspace.",
        );

        expect(calls).toHaveLength(1);
        expect(calls[0]?.function.name).toBe("create_directory");
        expect(calls[0]?.function.arguments).toBe("{\"path\":\"gofuckyourself\"}");
        expect(inferDeterministicWorkspaceToolCall("Explain what a folder is.")).toHaveLength(0);

        const fileCalls = inferDeterministicWorkspaceToolCall(
            "Create the file gofuckyourself/README.md with exactly this content: # Local Hermes Project. Actually use the tool.",
        );
        expect(fileCalls[0]?.function.name).toBe("write_file");
        expect(fileCalls[0]?.function.arguments).toBe(
            "{\"path\":\"gofuckyourself/README.md\",\"content\":\"# Local Hermes Project\"}",
        );
    });

    test("reports canonical executor results without a model paraphrase", () => {
        expect(summarizeWorkspaceToolResult(JSON.stringify({
            ok: true,
            action: "wrote_file",
            path: "project/README.md",
            bytes: 8,
            workspace: "/private/helios/workspace",
        }))).toBe(
            "Wrote `project/README.md` (8 bytes) in `/private/helios/workspace`.",
        );
        expect(summarizeWorkspaceToolResult(JSON.stringify({
            ok: false,
            error: "Workspace path traversal is blocked.",
        }))).toBe("Workspace action blocked: Workspace path traversal is blocked.");
    });

    test("creates directories and owner-only UTF-8 files inside the workspace", async () => {
        const { rootPath, tools } = await createWorkspace();

        const directoryResult = JSON.parse(await tools.execute(toolCall("create_directory", {
            path: "donut-site/src",
        }))) as { ok: boolean; path: string };
        const fileResult = JSON.parse(await tools.execute(toolCall("write_file", {
            path: "donut-site/src/index.html",
            content: "<main>local</main>",
        }))) as { ok: boolean; bytes: number };

        expect(directoryResult).toMatchObject({ ok: true, path: "donut-site/src" });
        expect(fileResult).toMatchObject({ ok: true, bytes: 18 });
        expect(await readFile(path.join(rootPath, "donut-site/src/index.html"), "utf8"))
            .toBe("<main>local</main>");
        expect((await stat(path.join(rootPath, "donut-site/src/index.html"))).mode & 0o777).toBe(0o600);
    });

    test("reads and lists only local workspace content", async () => {
        const { tools } = await createWorkspace();
        await tools.execute(toolCall("write_file", {
            path: "project/README.md",
            content: "# Helios",
        }));

        const readResult = JSON.parse(await tools.execute(toolCall("read_file", {
            path: "project/README.md",
        }))) as { content: string };
        const listResult = JSON.parse(await tools.execute(toolCall("list_directory", {
            path: "project",
        }))) as { entries: Array<{ name: string; type: string }> };

        expect(readResult.content).toBe("# Helios");
        expect(listResult.entries).toContainEqual({ name: "README.md", type: "file" });
    });

    test("blocks path traversal and symbolic-link escapes", async () => {
        const { rootPath, tools } = await createWorkspace();
        const outsidePath = await mkdtemp(path.join(tmpdir(), "helios-outside-"));
        temporaryPaths.push(outsidePath);
        await symlink(outsidePath, path.join(rootPath, "escape"));

        await expect(tools.execute(toolCall("create_directory", {
            path: "../outside",
        }))).rejects.toThrow("traversal");
        await expect(tools.execute(toolCall("write_file", {
            path: "escape/leak.txt",
            content: "blocked",
        }))).rejects.toThrow("Symbolic links");
    });
});
