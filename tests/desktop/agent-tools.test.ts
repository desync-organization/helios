import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import {
    chmod,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    realpath,
    rename,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
    classifyAgentCommandRisk,
    LocalAgentTools,
    type AgentToolCall,
} from "../../desktop/agent-tools";
import type { AgentToolName } from "../../desktop/contracts";

const execFileAsync = promisify(execFile);
const temporaryPaths: string[] = [];

async function createProject(): Promise<{ rootPath: string; tools: LocalAgentTools }> {
    const rootPath = await mkdtemp(path.join(tmpdir(), "helios-agent-project-"));
    temporaryPaths.push(rootPath);
    return {
        rootPath,
        tools: new LocalAgentTools(rootPath),
    };
}

function toolCall(name: AgentToolName, argumentsObject: Record<string, unknown> = {}): AgentToolCall {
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

describe("project-scoped agent tools", () => {
    test("lists, reads, and searches bounded project files", async () => {
        const { rootPath, tools } = await createProject();
        await mkdir(path.join(rootPath, "src"));
        await writeFile(path.join(rootPath, "src", "index.ts"), [
            "export const helios = true;",
            "export const target = \"needle\";",
            "",
        ].join("\n"));

        const listing = JSON.parse(await tools.execute(toolCall("list_directory", {
            path: ".",
        }))) as {
            entries: Array<{ name: string; type: string }>;
        };
        const read = JSON.parse(await tools.execute(toolCall("read_file", {
            path: "src/index.ts",
        }))) as {
            content: string;
            sha256: string;
        };
        const search = JSON.parse(await tools.execute(toolCall("search_files", {
            query: "needle",
            path: "src",
        }))) as {
            matches: Array<{ path: string; line: number; text: string }>;
        };

        expect(listing.entries).toContainEqual({ name: "src", type: "directory" });
        expect(read.content).toContain("helios");
        expect(read.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(search.matches).toEqual([{
            path: "src/index.ts",
            line: 2,
            text: "export const target = \"needle\";",
        }]);
    });

    test("creates directories and atomically writes files with hash evidence", async () => {
        const { rootPath, tools } = await createProject();
        const createdDirectory = JSON.parse(await tools.execute(
            toolCall("create_directory", { path: "src/features" }),
        )) as { created: boolean };
        const existingDirectory = JSON.parse(await tools.execute(
            toolCall("create_directory", { path: "src/features" }),
        )) as { created: boolean };
        expect(createdDirectory.created).toBe(true);
        expect(existingDirectory.created).toBe(false);

        const created = JSON.parse(await tools.execute(toolCall("write_file", {
            path: "src/features/agent.ts",
            content: "export const version = 1;\n",
        }))) as {
            beforeSha256: null;
            afterSha256: string;
            created: boolean;
        };
        const replaced = JSON.parse(await tools.execute(toolCall("write_file", {
            path: "src/features/agent.ts",
            content: "export const version = 2;\n",
            expectedSha256: created.afterSha256,
        }))) as {
            beforeSha256: string;
            afterSha256: string;
            created: boolean;
        };

        expect(created.beforeSha256).toBeNull();
        expect(created.created).toBe(true);
        expect(replaced.beforeSha256).toBe(created.afterSha256);
        expect(replaced.created).toBe(false);
        expect(replaced.afterSha256).not.toBe(replaced.beforeSha256);
        expect(await readFile(path.join(rootPath, "src/features/agent.ts"), "utf8"))
            .toBe("export const version = 2;\n");
        expect((await lstat(path.join(rootPath, "src/features/agent.ts"))).isFile()).toBe(true);

        await expect(tools.execute(toolCall("write_file", {
            path: "src/features/agent.ts",
            content: "stale replacement",
            expectedSha256: created.afterSha256,
        }))).rejects.toThrow("changed");
    });

    test("applies one exact replacement and rejects ambiguous or stale patches", async () => {
        const { rootPath, tools } = await createProject();
        await writeFile(path.join(rootPath, "app.ts"), "const value = \"old\";\n");
        const before = JSON.parse(await tools.execute(toolCall("read_file", {
            path: "app.ts",
        }))) as { sha256: string };
        const patched = JSON.parse(await tools.execute(toolCall("apply_patch", {
            path: "app.ts",
            oldText: "\"old\"",
            newText: "\"new\"",
            expectedSha256: before.sha256,
        }))) as {
            beforeSha256: string;
            afterSha256: string;
        };

        expect(patched.beforeSha256).toBe(before.sha256);
        expect(patched.afterSha256).not.toBe(patched.beforeSha256);
        expect(await readFile(path.join(rootPath, "app.ts"), "utf8"))
            .toBe("const value = \"new\";\n");
        await writeFile(path.join(rootPath, "ambiguous.txt"), "same same");
        await expect(tools.execute(toolCall("apply_patch", {
            path: "ambiguous.txt",
            oldText: "same",
            newText: "different",
        }))).rejects.toThrow("exactly one");
    });

    test("blocks traversal, absolute paths, and symbolic-link escapes", async () => {
        const { rootPath, tools } = await createProject();
        const outsidePath = await mkdtemp(path.join(tmpdir(), "helios-agent-outside-"));
        temporaryPaths.push(outsidePath);
        await writeFile(path.join(outsidePath, "secret.txt"), "private");
        await symlink(outsidePath, path.join(rootPath, "escape"));

        await expect(tools.execute(toolCall("read_file", {
            path: "../secret.txt",
        }))).rejects.toThrow("traversal");
        await expect(tools.execute(toolCall("read_file", {
            path: path.join(outsidePath, "secret.txt"),
        }))).rejects.toThrow("relative");
        await expect(tools.execute(toolCall("read_file", {
            path: "escape/secret.txt",
        }))).rejects.toThrow("Symbolic links");
        await expect(tools.execute(toolCall("write_file", {
            path: "escape/new.txt",
            content: "blocked",
        }))).rejects.toThrow("Symbolic links");
    });

    test("rejects replacement or symbolic-link rebinding of the granted project root", async () => {
        const { rootPath, tools } = await createProject();
        const movedRoot = `${rootPath}-moved`;
        const outsidePath = await mkdtemp(path.join(tmpdir(), "helios-agent-root-rebind-"));
        temporaryPaths.push(movedRoot, outsidePath);
        await writeFile(path.join(outsidePath, "secret.txt"), "outside");
        await rename(rootPath, movedRoot);

        await mkdir(rootPath);
        await writeFile(path.join(rootPath, "secret.txt"), "replacement");
        await expect(tools.execute(toolCall("read_file", {
            path: "secret.txt",
        }))).rejects.toThrow("root changed");

        await rm(rootPath, { force: true, recursive: true });
        await symlink(outsidePath, rootPath);
        await expect(tools.execute(toolCall("read_file", {
            path: "secret.txt",
        }))).rejects.toThrow("root changed");
        await expect(tools.execute(toolCall("write_file", {
            path: "created-outside.txt",
            content: "blocked",
        }))).rejects.toThrow("root changed");
        await expect(tools.execute(toolCall("run_command", {
            command: "pwd",
        }))).rejects.toThrow("root changed");
        await expect(lstat(path.join(outsidePath, "created-outside.txt")))
            .rejects.toMatchObject({ code: "ENOENT" });
    });

    test("returns bounded git status and diff evidence", async () => {
        const { rootPath, tools } = await createProject();
        await execFileAsync("/usr/bin/git", ["init", "--quiet"], { cwd: rootPath });
        await writeFile(path.join(rootPath, "tracked.txt"), "before\n");
        await execFileAsync("/usr/bin/git", ["add", "tracked.txt"], { cwd: rootPath });
        await execFileAsync("/usr/bin/git", [
            "-c",
            "user.name=Helios Test",
            "-c",
            "user.email=helios@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "baseline",
        ], { cwd: rootPath });
        await writeFile(path.join(rootPath, "tracked.txt"), "after\n");

        const status = JSON.parse(await tools.execute(toolCall("git_status"))) as {
            ok: boolean;
            stdout: string;
        };
        const diff = JSON.parse(await tools.execute(toolCall("git_diff", {
            path: "tracked.txt",
        }))) as {
            ok: boolean;
            stdout: string;
        };

        expect(status.ok).toBe(true);
        expect(status.stdout).toContain("tracked.txt");
        expect(diff.ok).toBe(true);
        expect(diff.stdout).toContain("-before");
        expect(diff.stdout).toContain("+after");
    });

    test("treats a project without Git metadata as a supported workspace", async () => {
        const { tools } = await createProject();

        const status = JSON.parse(await tools.execute(toolCall("git_status"))) as {
            ok: boolean;
            isRepository: boolean;
            stdout: string;
        };
        const diff = JSON.parse(await tools.execute(toolCall("git_diff"))) as {
            ok: boolean;
            isRepository: boolean;
            stdout: string;
        };

        expect(status).toMatchObject({
            ok: true,
            isRepository: false,
            stdout: "",
        });
        expect(diff).toMatchObject({
            ok: true,
            isRepository: false,
            stdout: "",
        });
        await expect(tools.execute(toolCall("git_diff", {
            path: "../../outside",
        }))).rejects.toThrow("traversal");
    });

    test("disables repository-configured programs for read-only Git tools", async () => {
        const { rootPath, tools } = await createProject();
        const outsidePath = await mkdtemp(path.join(tmpdir(), "helios-agent-git-hook-"));
        temporaryPaths.push(outsidePath);
        const markerPath = path.join(outsidePath, "hook-ran");
        const hookPath = path.join(rootPath, "fsmonitor-hook.sh");
        await execFileAsync("/usr/bin/git", ["init", "--quiet"], { cwd: rootPath });
        await writeFile(path.join(rootPath, "tracked.txt"), "tracked\n");
        await execFileAsync("/usr/bin/git", ["add", "tracked.txt"], { cwd: rootPath });
        await execFileAsync("/usr/bin/git", [
            "-c",
            "user.name=Helios Test",
            "-c",
            "user.email=helios@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "baseline",
        ], { cwd: rootPath });
        await writeFile(hookPath, [
            "#!/bin/sh",
            `touch "${markerPath}"`,
            "printf '\\n'",
            "",
        ].join("\n"));
        await chmod(hookPath, 0o700);
        await execFileAsync("/usr/bin/git", [
            "config",
            "core.fsmonitor",
            hookPath,
        ], { cwd: rootPath });

        const status = JSON.parse(await tools.execute(toolCall("git_status"))) as {
            ok: boolean;
        };

        expect(status.ok).toBe(true);
        await expect(lstat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
    });

    test("rejects executable Git filters without launching them", async () => {
        const { rootPath, tools } = await createProject();
        const outsidePath = await mkdtemp(path.join(tmpdir(), "helios-agent-git-filter-"));
        temporaryPaths.push(outsidePath);
        const markerPath = path.join(outsidePath, "filter-ran");
        const filterPath = path.join(rootPath, "clean-filter.sh");
        await execFileAsync("/usr/bin/git", ["init", "--quiet"], { cwd: rootPath });
        await writeFile(filterPath, [
            "#!/bin/sh",
            `touch "${markerPath}"`,
            "cat",
            "",
        ].join("\n"));
        await chmod(filterPath, 0o700);
        await writeFile(path.join(rootPath, ".gitattributes"), "tracked.txt filter=hostile\n");
        await writeFile(path.join(rootPath, "tracked.txt"), "before\n");
        await execFileAsync("/usr/bin/git", [
            "config",
            "filter.hostile.clean",
            filterPath,
        ], { cwd: rootPath });
        await execFileAsync("/usr/bin/git", ["add", ".gitattributes", "tracked.txt"], { cwd: rootPath });
        await execFileAsync("/usr/bin/git", [
            "-c",
            "user.name=Helios Test",
            "-c",
            "user.email=helios@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "baseline",
        ], { cwd: rootPath });
        await rm(markerPath, { force: true });
        await writeFile(path.join(rootPath, "tracked.txt"), "after\n");

        await expect(tools.execute(toolCall("git_diff")))
            .rejects.toThrow("Executable Git filters");
        await expect(lstat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
    });

    test("rejects a Git worktree redirected outside the granted project", async () => {
        const { rootPath, tools } = await createProject();
        const outsidePath = await mkdtemp(path.join(tmpdir(), "helios-agent-git-outside-"));
        temporaryPaths.push(outsidePath);
        await execFileAsync("/usr/bin/git", ["init", "--quiet"], { cwd: outsidePath });
        await writeFile(path.join(outsidePath, "secret.txt"), "before\n");
        await execFileAsync("/usr/bin/git", ["add", "secret.txt"], { cwd: outsidePath });
        await execFileAsync("/usr/bin/git", [
            "-c",
            "user.name=Helios Test",
            "-c",
            "user.email=helios@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "baseline",
        ], { cwd: outsidePath });
        await writeFile(path.join(outsidePath, "secret.txt"), "outside secret\n");
        await execFileAsync("/usr/bin/git", [
            "config",
            "core.worktree",
            outsidePath,
        ], { cwd: outsidePath });
        await writeFile(
            path.join(rootPath, ".git"),
            `gitdir: ${path.join(outsidePath, ".git")}\n`,
        );

        await expect(tools.execute(toolCall("git_diff")))
            .rejects.toThrow("outside the selected project");
    });

    test("runs approved commands in the project with a sanitized environment", async () => {
        const { rootPath, tools } = await createProject();
        const originalSecret = process.env.HELIOS_AGENT_TOOL_TEST_SECRET;
        process.env.HELIOS_AGENT_TOOL_TEST_SECRET = "must-not-leak";
        try {
            const result = JSON.parse(await tools.execute(toolCall("run_command", {
                command: "pwd; printf '\\nSECRET=%s\\n' \"${HELIOS_AGENT_TOOL_TEST_SECRET-unset}\"",
            }))) as {
                ok: boolean;
                cwd: string;
                stdout: string;
                risk: { level: string; requiresApproval: boolean };
            };

            expect(result.ok).toBe(true);
            expect(result.cwd).toBe(rootPath);
            expect(result.stdout).toContain(rootPath);
            expect(result.stdout).toContain("SECRET=unset");
            expect(result.stdout).not.toContain("must-not-leak");
            expect(result.risk).toMatchObject({ level: "high", requiresApproval: true });
        } finally {
            if (originalSecret === undefined) {
                delete process.env.HELIOS_AGENT_TOOL_TEST_SECRET;
            } else {
                process.env.HELIOS_AGENT_TOOL_TEST_SECRET = originalSecret;
            }
        }
    });

    test("runs Full Access commands as the signed-in user in any local directory", async () => {
        const { tools } = await createProject();
        const outsidePath = await mkdtemp(path.join(tmpdir(), "helios-agent-host-"));
        temporaryPaths.push(outsidePath);
        const originalValue = process.env.HELIOS_AGENT_TOOL_TEST_SECRET;
        process.env.HELIOS_AGENT_TOOL_TEST_SECRET = "inherited-by-full-access";
        try {
            const result = JSON.parse(await tools.execute(toolCall("run_command", {
                command: "printf '%s' \"$HELIOS_AGENT_TOOL_TEST_SECRET\" > inherited.txt",
                cwd: outsidePath,
            }), {
                hostAccess: true,
            })) as {
                ok: boolean;
                cwd: string;
                scope: string;
            };

            expect(result).toMatchObject({
                ok: true,
                cwd: await realpath(outsidePath),
                scope: "host",
            });
            expect(await readFile(path.join(outsidePath, "inherited.txt"), "utf8"))
                .toBe("inherited-by-full-access");
        } finally {
            if (originalValue === undefined) {
                delete process.env.HELIOS_AGENT_TOOL_TEST_SECRET;
            } else {
                process.env.HELIOS_AGENT_TOOL_TEST_SECRET = originalValue;
            }
        }
    });

    test("rejects an off-project working directory without Full Access", async () => {
        const { tools } = await createProject();

        await expect(tools.execute(toolCall("run_command", {
            command: "pwd",
            cwd: tmpdir(),
        }))).rejects.toThrow("requires Full Access");
    });

    test("runs ordinary commands directly and identifies risky or sensitive syntax", () => {
        expect(classifyAgentCommandRisk("bun test")).toEqual({
            level: "medium",
            requiresApproval: false,
            sensitive: false,
            reasons: ["runs a bounded command in the selected project"],
        });
        const destructive = classifyAgentCommandRisk("rm -rf build");
        expect(destructive.level).toBe("high");
        expect(destructive.requiresApproval).toBe(true);
        expect(destructive.sensitive).toBe(true);
        expect(destructive.reasons.join(" ")).toContain("delete");
        expect(classifyAgentCommandRisk("python -c \"print('x')\"").level).toBe("high");
        expect(classifyAgentCommandRisk("python -c \"print('x')\"").sensitive).toBe(false);
        expect(classifyAgentCommandRisk("cat ../../private.txt").level).toBe("high");
        expect(classifyAgentCommandRisk("cat ../../private.txt").sensitive).toBe(true);
        expect(classifyAgentCommandRisk("git fetch origin").level).toBe("high");
        expect(classifyAgentCommandRisk("git fetch origin").sensitive).toBe(false);
        expect(classifyAgentCommandRisk("chmod 777 artifact").level).toBe("high");
        expect(classifyAgentCommandRisk("r\"\"m -rf build").level).toBe("high");
        expect(classifyAgentCommandRisk("c\"\"url https://example.com").level).toBe("high");
        expect(classifyAgentCommandRisk("g\"\"it push origin main").level).toBe("high");
        expect(classifyAgentCommandRisk("cat .\"\"./private.txt").level).toBe("high");
    });

    test("caps command output and cancels an active command", async () => {
        const { tools } = await createProject();
        const capped = JSON.parse(await tools.execute(toolCall("run_command", {
            command: "yes x",
            timeoutMs: 5_000,
        }))) as {
            ok: boolean;
            truncated: boolean;
            stdout: string;
        };
        expect(capped.ok).toBe(false);
        expect(capped.truncated).toBe(true);
        expect(Buffer.byteLength(capped.stdout, "utf8")).toBeLessThanOrEqual(1024 * 1024);

        const controller = new AbortController();
        const running = tools.execute(toolCall("run_command", {
            command: "sleep 10",
            timeoutMs: 20_000,
        }), {
            signal: controller.signal,
        });
        setTimeout(() => controller.abort(), 50);
        await expect(running).rejects.toMatchObject({ name: "AbortError" });
    });

    test("starts and reuses a declared development server without modifying project files", async () => {
        const { rootPath, tools } = await createProject();
        await writeFile(path.join(rootPath, "package.json"), JSON.stringify({
            scripts: {
                dev: "node -e \"require('http').createServer((_,r)=>r.end('ok')).listen(0,'127.0.0.1',function(){console.log('http://127.0.0.1:'+this.address().port)})\"",
            },
        }));
        await writeFile(path.join(rootPath, "bun.lock"), "");
        try {
            const first = JSON.parse(await tools.execute(toolCall("start_dev_server", {
                script: "dev",
            }))) as {
                ok: boolean;
                pid: number;
                url: string;
                reused: boolean;
            };
            const second = JSON.parse(await tools.execute(toolCall("start_dev_server", {
                script: "dev",
            }))) as {
                pid: number;
                url: string;
                reused: boolean;
            };

            expect(first.ok).toBe(true);
            expect(first.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
            expect(first.reused).toBe(false);
            expect(second).toMatchObject({
                pid: first.pid,
                url: first.url,
                reused: true,
            });
            expect(await readFile(path.join(rootPath, "package.json"), "utf8"))
                .toContain("\"dev\"");
        } finally {
            await tools.shutdown();
        }
    });

    test("rejects undeclared development scripts", async () => {
        const { rootPath, tools } = await createProject();
        await writeFile(path.join(rootPath, "package.json"), JSON.stringify({
            scripts: { build: "printf built" },
        }));

        await expect(tools.execute(toolCall("start_dev_server", {
            script: "dev",
        }))).rejects.toThrow("does not declare");
    });

    test("does not mistake a printed URL from a failed script for a live server", async () => {
        const { rootPath, tools } = await createProject();
        await writeFile(path.join(rootPath, "package.json"), JSON.stringify({
            scripts: {
                dev: "node -e \"console.error('http://localhost:4321'); process.exit(1)\"",
            },
        }));
        await writeFile(path.join(rootPath, "bun.lock"), "");

        await expect(tools.execute(toolCall("start_dev_server", {
            script: "dev",
        }))).rejects.toThrow("exited before it reported a local URL");
    });

    test("tracks and stops a daemonized development server by its reported PID", async () => {
        const { rootPath, tools } = await createProject();
        await mkdir(path.join(rootPath, ".astro"));
        await writeFile(path.join(rootPath, "server.mjs"), [
            "import { createServer } from \"node:http\";",
            "createServer((_request, response) => response.end(\"ok\"))",
            "    .listen(43199, \"127.0.0.1\");",
            "",
        ].join("\n"));
        await writeFile(path.join(rootPath, "launcher.mjs"), [
            "import { spawn } from \"node:child_process\";",
            "import { writeFile } from \"node:fs/promises\";",
            "const child = spawn(process.execPath, [\"server.mjs\"], {",
            "    cwd: process.cwd(),",
            "    detached: true,",
            "    stdio: \"ignore\",",
            "});",
            "child.unref();",
            "const url = \"http://127.0.0.1:43199\";",
            "await writeFile(\".astro/dev.json\", JSON.stringify({ pid: child.pid, url }));",
            "console.log(url);",
            "",
        ].join("\n"));
        await writeFile(path.join(rootPath, "package.json"), JSON.stringify({
            scripts: {
                dev: "node launcher.mjs # astro dev",
            },
        }));
        await writeFile(path.join(rootPath, "bun.lock"), "");

        const result = JSON.parse(await tools.execute(toolCall("start_dev_server", {
            script: "dev",
        }))) as {
            managed: boolean;
            pid: number;
            url: string;
        };
        expect(result.managed).toBe(true);
        expect(result.pid).toBeGreaterThan(0);
        expect(await fetch(result.url).then((response) => response.text())).toBe("ok");

        await tools.shutdown();
        await new Promise((resolve) => setTimeout(resolve, 100));
        await expect(fetch(result.url)).rejects.toThrow();
    });
});
