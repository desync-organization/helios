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
    type OpenDialogOptions,
    type WebContents,
} from "electron";
import {
    type AgentAccessMode,
    type AgentApprovalDecision,
    desktopIpc,
    type DesktopModelStatus,
    type HermesRequest,
    type HermesStreamEvent,
    type RuntimeLogEvent,
    type RuntimeSnapshot,
} from "./contracts.js";
import { LocalHeliosRuntime } from "./local-runtime.js";

let mainWindow: BrowserWindow | null = null;
let localRuntime: LocalHeliosRuntime | null = null;
let quitAfterShutdown = false;
const ownsSingleInstanceLock = app.requestSingleInstanceLock();

app.enableSandbox();

if (!ownsSingleInstanceLock) app.quit();

function sendToRenderer(channel: string, value: unknown): void {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
    mainWindow.webContents.send(channel, value);
}

function assertTrustedIpc(event: IpcMainInvokeEvent): void {
    const senderFrame = event.senderFrame;
    if (
        !mainWindow
        || mainWindow.isDestroyed()
        || !senderFrame
        || senderFrame.top !== senderFrame
        || event.sender !== mainWindow.webContents
        || !senderFrame.url.startsWith("file://")
        || senderFrame.url !== mainWindow.webContents.getURL()
    ) {
        throw new Error("Desktop request rejected: untrusted local renderer.");
    }
}

function requireRuntime(): LocalHeliosRuntime {
    if (!localRuntime) throw new Error("The local Helios runtime is unavailable.");
    return localRuntime;
}

function configureSession(): void {
    const electronSession = session.defaultSession;
    electronSession.setPermissionCheckHandler(() => false);
    electronSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    electronSession.on("will-download", (event) => event.preventDefault());
}

function hardenWebContents(webContents: WebContents): void {
    webContents.on("will-attach-webview", (event) => event.preventDefault());
    webContents.on("will-navigate", (event) => event.preventDefault());
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
}

function registerIpc(): void {
    ipcMain.handle(desktopIpc.getRuntimeSnapshot, async (event) => {
        assertTrustedIpc(event);
        return requireRuntime().snapshot();
    });
    ipcMain.handle(desktopIpc.getConversation, async (event) => {
        assertTrustedIpc(event);
        return requireRuntime().getConversation();
    });
    ipcMain.handle(desktopIpc.clearConversation, async (event) => {
        assertTrustedIpc(event);
        return requireRuntime().clearConversation();
    });
    ipcMain.handle(desktopIpc.downloadModel, async (event, modelId: unknown) => {
        assertTrustedIpc(event);
        return requireRuntime().downloadModel(String(modelId));
    });
    ipcMain.handle(desktopIpc.importOllamaModel, async (event, modelId: unknown) => {
        assertTrustedIpc(event);
        return requireRuntime().importOllamaModel(String(modelId));
    });
    ipcMain.handle(desktopIpc.startModel, async (event, modelId: unknown) => {
        assertTrustedIpc(event);
        return requireRuntime().startModel(String(modelId));
    });
    ipcMain.handle(desktopIpc.startAllServices, async (event) => {
        assertTrustedIpc(event);
        return requireRuntime().startAllServices();
    });
    ipcMain.handle(desktopIpc.stopModel, async (event) => {
        assertTrustedIpc(event);
        return requireRuntime().stopModel();
    });
    ipcMain.handle(desktopIpc.runHermes, async (event, request: unknown) => {
        assertTrustedIpc(event);
        await requireRuntime().runHermes(request as HermesRequest);
    });
    ipcMain.handle(desktopIpc.cancelHermes, async (event, requestId: unknown) => {
        assertTrustedIpc(event);
        requireRuntime().cancelHermes(String(requestId));
    });
    ipcMain.handle(desktopIpc.chooseProjectFolder, async (event) => {
        assertTrustedIpc(event);
        const options: OpenDialogOptions = {
            title: "Choose a project for Hermes",
            buttonLabel: "Open project",
            properties: ["openDirectory"],
        };
        const selection = mainWindow
            ? await dialog.showOpenDialog(mainWindow, options)
            : await dialog.showOpenDialog(options);
        if (selection.canceled || !selection.filePaths[0]) return requireRuntime().snapshot();
        return requireRuntime().setProjectPath(selection.filePaths[0]);
    });
    ipcMain.handle(desktopIpc.setAccessMode, async (event, mode: unknown) => {
        assertTrustedIpc(event);
        const requestedMode = String(mode) as AgentAccessMode;
        if (requestedMode === "full") {
            const confirmation = mainWindow
                ? await dialog.showMessageBox(mainWindow, {
                    type: "warning",
                    buttons: ["Cancel", "Enable Full Access"],
                    defaultId: 0,
                    cancelId: 0,
                    title: "Enable Full Access?",
                    message: "Hermes will execute commands as your signed-in computer user without per-command approval.",
                    detail: "This includes files outside the selected project, your inherited environment and credentials, desktop applications, network access, destructive changes, and external publishing. Operating-system protections still apply. The setting remains active until you change it.",
                    noLink: true,
                })
                : { response: 0 };
            if (confirmation.response !== 1) return requireRuntime().snapshot();
        }
        return requireRuntime().setAccessMode(requestedMode);
    });
    ipcMain.handle(
        desktopIpc.resolveApproval,
        async (event, approvalId: unknown, decision: unknown) => {
            assertTrustedIpc(event);
            requireRuntime().resolveApproval(
                String(approvalId),
                String(decision) as AgentApprovalDecision,
            );
        },
    );
    ipcMain.handle(desktopIpc.openModelsFolder, async (event) => {
        assertTrustedIpc(event);
        const error = await shell.openPath(requireRuntime().getModelsPath());
        if (error) throw new Error(error);
    });
    ipcMain.handle(desktopIpc.openWorkspaceFolder, async (event) => {
        assertTrustedIpc(event);
        const error = await shell.openPath(requireRuntime().getWorkspacePath());
        if (error) throw new Error(error);
    });
}

async function createWindow(): Promise<void> {
    const rendererPath = app.isPackaged
        ? path.join(process.resourcesPath, "app.asar.unpacked", "dist-electron", "renderer", "index.html")
        : path.join(__dirname, "renderer", "index.html");
    mainWindow = new BrowserWindow({
        width: 1480,
        height: 960,
        minWidth: 1100,
        minHeight: 720,
        show: false,
        backgroundColor: "#050505",
        title: "Helios — Local Hermes Runtime",
        titleBarStyle: "hiddenInset",
        trafficLightPosition: { x: 16, y: 16 },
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
    mainWindow.webContents.once("did-finish-load", () => {
        void localRuntime?.snapshot().then((snapshot) => {
            sendToRenderer(desktopIpc.runtimeSnapshot, snapshot);
        });
    });
    mainWindow.on("closed", () => {
        mainWindow = null;
    });
    await mainWindow.loadFile(rendererPath);
}

if (ownsSingleInstanceLock) void app.whenReady().then(async () => {
    try {
        Menu.setApplicationMenu(null);
        configureSession();
        localRuntime = new LocalHeliosRuntime({
            appDataPath: app.getPath("userData"),
            onModelStatus: (status: DesktopModelStatus) => sendToRenderer(desktopIpc.modelStatus, status),
            onSnapshot: (snapshot: RuntimeSnapshot) => sendToRenderer(desktopIpc.runtimeSnapshot, snapshot),
            onHermesEvent: (event: HermesStreamEvent) => sendToRenderer(desktopIpc.hermesEvent, event),
            onLog: (event: RuntimeLogEvent) => sendToRenderer(desktopIpc.runtimeLog, event),
        });
        registerIpc();
        await localRuntime.initialize();
        await createWindow();
    } catch (error) {
        dialog.showErrorBox(
            "Helios local startup failed",
            error instanceof Error ? error.message : "The desktop runtime could not be initialized.",
        );
        app.quit();
    }
});

app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
});

app.on("web-contents-created", (_event, contents) => hardenWebContents(contents));
app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
});
app.on("before-quit", (event) => {
    if (quitAfterShutdown || !localRuntime) return;
    event.preventDefault();
    void localRuntime.shutdown().finally(() => {
        quitAfterShutdown = true;
        app.quit();
    });
});
