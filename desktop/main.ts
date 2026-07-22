import path from "node:path";
import {
    app,
    BrowserWindow,
    dialog,
    ipcMain,
    Menu,
    session,
    shell,
    type IpcMainInvokeEvent,
    type WebContents,
} from "electron";
import { desktopIpc, type DesktopModelStatus } from "./contracts.js";
import { ModelVault } from "./model-vault.js";

const MARKETPLACE_ORIGIN = "https://helios-slms.vercel.app";
const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' https://*.blob.vercel-storage.com",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
].join("; ");

let mainWindow: BrowserWindow | null = null;
let modelVault: ModelVault | null = null;

app.enableSandbox();

function isMarketplaceUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl);
        return parsed.origin === MARKETPLACE_ORIGIN;
    } catch {
        return false;
    }
}

function isAllowedExternalUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === "https:"
            && (parsed.hostname === "checkout.stripe.com" || parsed.hostname === "connect.stripe.com");
    } catch {
        return false;
    }
}

function assertTrustedIpc(event: IpcMainInvokeEvent): void {
    const senderFrame = event.senderFrame;
    if (!senderFrame || senderFrame.top !== senderFrame || !isMarketplaceUrl(senderFrame.url)) {
        throw new Error("Desktop request rejected: untrusted renderer origin or frame.");
    }
}

function sendStatus(status: DesktopModelStatus): void {
    if (!mainWindow || mainWindow.isDestroyed() || !isMarketplaceUrl(mainWindow.webContents.getURL())) return;
    mainWindow.webContents.send(desktopIpc.modelStatus, status);
}

function configureSession(): void {
    const electronSession = session.defaultSession;
    electronSession.setPermissionCheckHandler(() => false);
    electronSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    electronSession.on("will-download", (event) => event.preventDefault());
    electronSession.webRequest.onHeadersReceived(
        { urls: [`${MARKETPLACE_ORIGIN}/*`] },
        (details, callback) => {
            const responseHeaders = { ...details.responseHeaders };
            for (const key of Object.keys(responseHeaders)) {
                if (key.toLowerCase() === "content-security-policy") delete responseHeaders[key];
            }
            responseHeaders["Content-Security-Policy"] = [CONTENT_SECURITY_POLICY];
            callback({ responseHeaders });
        },
    );
}

function hardenWebContents(webContents: WebContents): void {
    webContents.on("will-attach-webview", (event) => event.preventDefault());
    webContents.on("will-navigate", (event, destination) => {
        if (isMarketplaceUrl(destination)) return;
        event.preventDefault();
        if (isAllowedExternalUrl(destination)) void shell.openExternal(destination);
    });
    webContents.setWindowOpenHandler(({ url }) => {
        if (isAllowedExternalUrl(url)) void shell.openExternal(url);
        return { action: "deny" };
    });
}

async function createWindow(): Promise<void> {
    mainWindow = new BrowserWindow({
        width: 1440,
        height: 940,
        minWidth: 980,
        minHeight: 680,
        show: false,
        backgroundColor: "#050505",
        title: "Helios SLM Marketplace",
        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInWorker: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            experimentalFeatures: false,
            webviewTag: false,
            spellcheck: false,
        },
    });
    mainWindow.once("ready-to-show", () => mainWindow?.show());
    mainWindow.on("closed", () => {
        mainWindow = null;
    });
    await mainWindow.loadURL(MARKETPLACE_ORIGIN);
}

function registerIpc(): void {
    ipcMain.handle(desktopIpc.installModel, async (event, slug: unknown) => {
        assertTrustedIpc(event);
        if (!modelVault) throw new Error("The secure model vault is unavailable.");
        return modelVault.installModel(String(slug));
    });
    ipcMain.handle(desktopIpc.listInstalledModels, async (event) => {
        assertTrustedIpc(event);
        if (!modelVault) throw new Error("The secure model vault is unavailable.");
        return modelVault.listInstalledModels();
    });
}

app.whenReady().then(async () => {
    try {
        Menu.setApplicationMenu(null);
        configureSession();
        modelVault = new ModelVault({
            userDataPath: app.getPath("userData"),
            marketplaceOrigin: MARKETPLACE_ORIGIN,
            session: session.defaultSession,
            onStatus: sendStatus,
        });
        await modelVault.initialize();
        registerIpc();
        await createWindow();
    } catch (error) {
        dialog.showErrorBox(
            "Helios secure startup failed",
            error instanceof Error ? error.message : "The desktop security boundary could not be initialized.",
        );
        app.quit();
    }
});

app.on("web-contents-created", (_event, contents) => hardenWebContents(contents));
app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
});
