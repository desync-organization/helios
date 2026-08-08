import { describe, expect, test } from "bun:test";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dir, "../..");

describe("Electron security boundary", () => {
    test("loads a bundled renderer with a sandboxed, deny-by-default boundary", async () => {
        const mainSource = await Bun.file(path.join(repositoryRoot, "desktop/main.ts")).text();
        const rendererSource = await Bun.file(path.join(repositoryRoot, "desktop/renderer/index.html")).text();

        expect(mainSource).toContain("contextIsolation: true");
        expect(mainSource).toContain("nodeIntegration: false");
        expect(mainSource).toContain("sandbox: true");
        expect(mainSource).toContain("webSecurity: true");
        expect(mainSource).toContain("allowRunningInsecureContent: false");
        expect(mainSource).toContain("setPermissionRequestHandler");
        expect(mainSource).toContain("callback(false)");
        expect(mainSource).toContain("requestSingleInstanceLock");
        expect(mainSource).toContain("senderFrame.top !== senderFrame");
        expect(mainSource).toContain("loadFile(rendererPath)");
        expect(mainSource).not.toContain("helios-slms.vercel.app");
        expect(mainSource).not.toContain("loadURL(");
        expect(rendererSource).toContain("connect-src 'none'");
        expect(rendererSource).toContain("object-src 'none'");
    });

    test("exposes only narrow local-runtime IPC methods to the renderer", async () => {
        const preloadSource = await Bun.file(path.join(repositoryRoot, "desktop/preload.ts")).text();
        const mainSource = await Bun.file(path.join(repositoryRoot, "desktop/main.ts")).text();

        expect(preloadSource).toContain("getRuntimeSnapshot:");
        expect(preloadSource).toContain("getConversation:");
        expect(preloadSource).toContain("clearConversation:");
        expect(preloadSource).toContain("downloadModel:");
        expect(preloadSource).toContain("importOllamaModel:");
        expect(preloadSource).toContain("openWorkspaceFolder:");
        expect(preloadSource).toContain("runHermes:");
        expect(preloadSource).toContain("cancelHermes:");
        expect(preloadSource).toContain("chooseProjectFolder:");
        expect(preloadSource).toContain("setAccessMode:");
        expect(preloadSource).toContain("resolveApproval:");
        expect(mainSource).toContain("ipcMain.handle(desktopIpc.chooseProjectFolder");
        expect(mainSource).toContain("ipcMain.handle(desktopIpc.getConversation");
        expect(mainSource).toContain("ipcMain.handle(desktopIpc.clearConversation");
        expect(mainSource).toContain("ipcMain.handle(desktopIpc.setAccessMode");
        expect(mainSource).toContain("desktopIpc.resolveApproval");
        expect(mainSource).toContain('properties: ["openDirectory"]');
        expect(preloadSource).not.toContain("createDecryptedModelStream");
        expect(preloadSource).not.toMatch(/\b(?:fs|filesystem|readFile|writeFile|runCommand|execute|shell|spawn|exec)\s*:/);
        expect(preloadSource).not.toContain("ipcRenderer.send(");
        expect(preloadSource).not.toContain("exposeInMainWorld(\"ipcRenderer\"");
    });

    test("routes simple conversation directly and project work through the agent", async () => {
        const runtimeSource = await Bun.file(path.join(repositoryRoot, "desktop/local-runtime.ts")).text();
        const dispatcher = runtimeSource.slice(
            runtimeSource.indexOf("async runHermes"),
            runtimeSource.indexOf("private async runDirectHermes"),
        );

        expect(runtimeSource).toContain("export function decideHermesExecutionStrategy");
        expect(dispatcher).toContain("const strategy = decideHermesExecutionStrategy(request)");
        expect(dispatcher).toContain('strategy === "direct"');
        expect(dispatcher).toContain("resolveDirectModelId");
        expect(dispatcher).toContain("await this.runOrchestratedHermes(request, controller.signal)");
        expect(dispatcher).toContain("persistConversationExchange");
        expect(runtimeSource).toContain("!failedTaskIds.has(candidate.id)");
    });

    test("keeps project grants immutable and makes confirmed Full Access session-only", async () => {
        const runtimeSource = await Bun.file(path.join(repositoryRoot, "desktop/local-runtime.ts")).text();
        const mainSource = await Bun.file(path.join(repositoryRoot, "desktop/main.ts")).text();

        expect(runtimeSource).toContain('this.assertNoActiveAgentRun("change the selected project")');
        expect(runtimeSource).toContain('this.assertNoActiveAgentRun("change the agent access policy")');
        expect(runtimeSource).toContain('accessMode: this.accessMode === "full" ? "project" : this.accessMode');
        expect(runtimeSource).toContain('if (accessMode === "full") return false');
        expect(runtimeSource).toContain("Boolean(risk?.requiresApproval)");
        expect(runtimeSource).toContain('hostAccess: request.accessMode === "full"');
        expect(runtimeSource).toContain("private projectTools: LocalAgentTools | null = null");
        expect(runtimeSource).toContain("agentTools.assertProjectAccess()");
        expect(runtimeSource).not.toContain("const agentTools = new LocalAgentTools(this.projectPath)");
        expect(mainSource).toContain('title: "Enable Full Access?"');
        expect(mainSource).toContain("signed-in computer user without per-command approval");
        expect(mainSource).toContain("Full Access resets when Helios restarts.");
    });

    test("rechecks approved model integrity before launching SGLang", async () => {
        const runtimeSource = await Bun.file(path.join(repositoryRoot, "desktop/local-runtime.ts")).text();

        expect(runtimeSource).toContain("Rechecking model integrity before launch");
        expect(runtimeSource).toContain("await this.modelDirectoryIntegrity(this.modelFilePath(model), signal)");
        expect(runtimeSource).toContain("integrity.sha256 !== manifest.sha256");
        expect(runtimeSource).toContain("removeStaleRuntimeTokens");
        expect(runtimeSource).toContain("\"sglang.launch_server\"");
        expect(runtimeSource).toContain("\"--api-key\"");
        expect(runtimeSource).toContain("\"127.0.0.1\"");
        expect(runtimeSource).toContain("\"--load-format\"");
        expect(runtimeSource).toContain("\"auto\"");
        expect(runtimeSource).toContain("\"--json-model-override-args\"");
        expect(runtimeSource).toContain("{\\\"quantization_config\\\":null}");
        expect(runtimeSource).toContain("\"--disable-cuda-graph\"");
        expect(runtimeSource).toContain("SGLANG_USE_MLX");
        expect(runtimeSource).toContain("SGLANG_GRPC_PORT: String(grpcPort)");
        expect(runtimeSource).toContain("cwd: path.dirname(this.sglangPythonPath)");
        expect(runtimeSource).toContain("enable_thinking: false");
        expect(runtimeSource).toContain("Strict response schema:");
        expect(runtimeSource).toContain("routeModelForTask(managerTask, models)");
        expect(runtimeSource).not.toContain("response_format:");
        expect(runtimeSource).not.toContain("tool_choice:");
        expect(runtimeSource).toContain("this.chatServer = null");
        expect(runtimeSource).toContain("this.embeddingServer = null");
        expect(runtimeSource).toContain('server.state = "stopped"');
    });

    test("pins model sources, sizes, and hashes instead of accepting arbitrary URLs", async () => {
        const registry = await import("../../desktop/model-registry");

        expect(registry.localModelRegistry.length).toBeGreaterThanOrEqual(2);
        expect(registry.localModelRegistry.some((model) => model.role === "planner")).toBe(true);
        expect(registry.localModelRegistry.some((model) => model.role === "coder")).toBe(true);
        for (const model of registry.localModelRegistry) {
            expect(model.sourceUrl.startsWith("https://huggingface.co/")).toBe(true);
            expect(model.sourceUrl).toContain(`/tree/${model.revision}`);
            expect(model.revision).toMatch(/^[a-f0-9]{40}$/);
            expect(model.sha256).toMatch(/^[a-f0-9]{64}$/);
            expect(model.sizeBytes).toBeGreaterThan(1_000_000);
            expect(model.artifactFormat).toBe("mlx");
            expect(model.fileName.endsWith("-mlx")).toBe(true);
        }
    });

    test("locks down the packaged Electron runtime with fuses", async () => {
        const packageJson = await Bun.file(path.join(repositoryRoot, "package.json")).json() as {
            build: {
                asarUnpack: string[];
                electronFuses: Record<string, boolean>;
            };
        };
        expect(packageJson.build.asarUnpack).toEqual(["dist-electron/renderer/**/*"]);
        expect(packageJson.build.electronFuses).toMatchObject({
            runAsNode: false,
            enableCookieEncryption: true,
            enableNodeOptionsEnvironmentVariable: false,
            enableNodeCliInspectArguments: false,
            enableEmbeddedAsarIntegrityValidation: true,
            onlyLoadAppFromAsar: true,
            grantFileProtocolExtraPrivileges: false,
        });
    });
});
