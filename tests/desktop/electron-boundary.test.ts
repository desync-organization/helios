import { describe, expect, test } from "bun:test";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dir, "../..");

describe("Electron security boundary", () => {
    test("keeps the remote renderer sandboxed and deny-by-default", async () => {
        const mainSource = await Bun.file(path.join(repositoryRoot, "desktop/main.ts")).text();

        expect(mainSource).toContain("contextIsolation: true");
        expect(mainSource).toContain("nodeIntegration: false");
        expect(mainSource).toContain("sandbox: true");
        expect(mainSource).toContain("webSecurity: true");
        expect(mainSource).toContain("allowRunningInsecureContent: false");
        expect(mainSource).toContain("setPermissionRequestHandler");
        expect(mainSource).toContain("callback(false)");
        expect(mainSource).toContain("senderFrame.top !== senderFrame");
    });

    test("exposes no plaintext or generic IPC primitive to the renderer", async () => {
        const preloadSource = await Bun.file(path.join(repositoryRoot, "desktop/preload.ts")).text();

        expect(preloadSource).toContain("installModel:");
        expect(preloadSource).toContain("listInstalledModels:");
        expect(preloadSource).not.toContain("createDecryptedModelStream");
        expect(preloadSource).not.toContain("ipcRenderer.send:");
        expect(preloadSource).not.toContain("ipcRenderer.invoke:");
    });

    test("locks down the packaged Electron runtime with fuses", async () => {
        const packageJson = await Bun.file(path.join(repositoryRoot, "package.json")).json() as {
            build: { electronFuses: Record<string, boolean> };
        };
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
