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

        expect(preloadSource).toContain("getRuntimeSnapshot:");
        expect(preloadSource).toContain("downloadModel:");
        expect(preloadSource).toContain("importOllamaModel:");
        expect(preloadSource).toContain("openWorkspaceFolder:");
        expect(preloadSource).toContain("runHermes:");
        expect(preloadSource).toContain("cancelHermes:");
        expect(preloadSource).not.toContain("createDecryptedModelStream");
        expect(preloadSource).not.toContain("ipcRenderer.send(");
        expect(preloadSource).not.toContain("exposeInMainWorld(\"ipcRenderer\"");
    });

    test("rechecks approved model integrity before launching llama.cpp", async () => {
        const runtimeSource = await Bun.file(path.join(repositoryRoot, "desktop/local-runtime.ts")).text();

        expect(runtimeSource).toContain("Rechecking model integrity before launch");
        expect(runtimeSource).toContain("await this.hashFile(this.modelFilePath(model))");
        expect(runtimeSource).toContain("digest !== manifest.sha256");
        expect(runtimeSource).toContain("removeStaleRuntimeTokens");
        expect(runtimeSource).toContain("\"--api-key-file\"");
        expect(runtimeSource).toContain("\"127.0.0.1\"");
    });

    test("pins model sources, sizes, and hashes instead of accepting arbitrary URLs", async () => {
        const registry = await import("../../desktop/model-registry");

        expect(registry.localModelRegistry.length).toBeGreaterThanOrEqual(4);
        for (const model of registry.localModelRegistry) {
            expect(model.sourceUrl.startsWith("https://huggingface.co/")).toBe(true);
            expect(model.sha256).toMatch(/^[a-f0-9]{64}$/);
            expect(model.sizeBytes).toBeGreaterThan(1_000_000);
            expect(model.fileName.endsWith(".gguf")).toBe(true);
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
