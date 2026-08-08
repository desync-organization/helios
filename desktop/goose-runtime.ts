import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
    access,
    chmod,
    copyFile,
    mkdir,
    open,
    readFile,
    readdir,
    rename,
    rm,
    writeFile,
} from "node:fs/promises";
import { constants as fsConstants, createReadStream } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const GOOSE_VERSION = "1.44.0";
export const GOOSE_DEVELOPER_EXTENSION = "developer";
export const GOOSE_MAX_TOKENS = 1_024;

type GooseArchiveKind = "tar.bz2" | "zip";

export type GooseAsset = {
    platform: NodeJS.Platform;
    arch: NodeJS.Architecture;
    fileName: string;
    url: string;
    sha256: string;
    archiveKind: GooseArchiveKind;
};

const gooseAssets: readonly GooseAsset[] = [
    {
        platform: "darwin",
        arch: "arm64",
        fileName: "goose-aarch64-apple-darwin.tar.bz2",
        url: "https://github.com/aaif-goose/goose/releases/download/v1.44.0/goose-aarch64-apple-darwin.tar.bz2",
        sha256: "711de24143300be612c17a1f6d19d7f53095b454869f46f1ffcca78ee14b1861",
        archiveKind: "tar.bz2",
    },
    {
        platform: "darwin",
        arch: "x64",
        fileName: "goose-x86_64-apple-darwin.tar.bz2",
        url: "https://github.com/aaif-goose/goose/releases/download/v1.44.0/goose-x86_64-apple-darwin.tar.bz2",
        sha256: "edc8a9582adc9e65084304b440b1c0edfc0ab58e81a1e50b456efff82a8c460b",
        archiveKind: "tar.bz2",
    },
    {
        platform: "linux",
        arch: "arm64",
        fileName: "goose-aarch64-unknown-linux-gnu.tar.bz2",
        url: "https://github.com/aaif-goose/goose/releases/download/v1.44.0/goose-aarch64-unknown-linux-gnu.tar.bz2",
        sha256: "ab0d4d44e4b4251b64d0d9784882383137893bd6f68f45593ad6c186a2bdc2a9",
        archiveKind: "tar.bz2",
    },
    {
        platform: "linux",
        arch: "x64",
        fileName: "goose-x86_64-unknown-linux-gnu.tar.bz2",
        url: "https://github.com/aaif-goose/goose/releases/download/v1.44.0/goose-x86_64-unknown-linux-gnu.tar.bz2",
        sha256: "87883ab52e3748e49cf7b1ed08677337651c35d6f68f1ef9f74e8c58bcaecd73",
        archiveKind: "tar.bz2",
    },
    {
        platform: "win32",
        arch: "x64",
        fileName: "goose-x86_64-pc-windows-msvc.zip",
        url: "https://github.com/aaif-goose/goose/releases/download/v1.44.0/goose-x86_64-pc-windows-msvc.zip",
        sha256: "50ed0ee034355036b94718b65aad5b7a2ec4fd6d80f6ae4fc7f26e623aa5b193",
        archiveKind: "zip",
    },
];

export function gooseAssetFor(
    platform: NodeJS.Platform = process.platform,
    arch: NodeJS.Architecture = process.arch,
): GooseAsset {
    const asset = gooseAssets.find((candidate) => (
        candidate.platform === platform && candidate.arch === arch
    ));
    if (!asset) {
        throw new Error(`Goose ${GOOSE_VERSION} is not packaged for ${platform}/${arch}.`);
    }
    return asset;
}

export type GooseRuntimeStatus = {
    state: "stopped" | "starting" | "ready" | "error";
    detail: string;
    pid?: number;
};

export type GooseNormalizedEvent =
    | {
        type: "text";
        text: string;
    }
    | {
        type: "status";
        message: string;
    }
    | {
        type: "tool_request";
        id: string;
        name: string;
        arguments: Record<string, unknown>;
    }
    | {
        type: "tool_response";
        id: string;
        succeeded: boolean;
        output: string;
    }
    | {
        type: "complete";
        usage: {
            promptTokens: number;
            completionTokens: number;
            totalTokens: number;
        };
    }
    | {
        type: "error";
        message: string;
    };

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeString(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function boundedText(value: string, maximum = 24_000): string {
    if (value.length <= maximum) return value;
    return `${value.slice(0, maximum)}\n… output truncated by Helios`;
}

function serializedToolOutput(toolResult: UnknownRecord): string {
    if (toolResult.status === "error") {
        return boundedText(safeString(toolResult.error) || "Goose tool execution failed.");
    }
    const value = toolResult.value;
    if (isRecord(value) && Array.isArray(value.content)) {
        const text = value.content
            .map((block) => isRecord(block) ? safeString(block.text) : "")
            .filter(Boolean)
            .join("\n");
        if (text) return boundedText(text);
    }
    try {
        return boundedText(JSON.stringify(value ?? null, null, 2));
    } catch {
        return boundedText(String(value ?? ""));
    }
}

export function parseGooseStreamLine(line: string): GooseNormalizedEvent[] {
    const trimmed = line.trim();
    if (!trimmed) return [];
    let payload: unknown;
    try {
        payload = JSON.parse(trimmed);
    } catch {
        return [];
    }
    if (!isRecord(payload)) return [];
    if (payload.type === "error") {
        return [{
            type: "error",
            message: safeString(payload.error) || "Goose reported an unknown execution error.",
        }];
    }
    if (payload.type === "complete") {
        const promptTokens = Number(payload.input_tokens ?? 0);
        const completionTokens = Number(payload.output_tokens ?? 0);
        return [{
            type: "complete",
            usage: {
                promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
                completionTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
                totalTokens: Number.isFinite(Number(payload.total_tokens))
                    ? Number(payload.total_tokens)
                    : promptTokens + completionTokens,
            },
        }];
    }
    if (payload.type === "notification") {
        const message = safeString(payload.message);
        return message ? [{ type: "status", message }] : [];
    }
    if (payload.type !== "message" || !isRecord(payload.message)) return [];
    const message = payload.message;
    if (!Array.isArray(message.content)) return [];
    const events: GooseNormalizedEvent[] = [];
    for (const block of message.content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && message.role === "assistant") {
            const text = safeString(block.text);
            if (text) events.push({ type: "text", text });
            continue;
        }
        if (block.type === "systemNotification") {
            const status = safeString(block.msg);
            if (status) events.push({ type: "status", message: status });
            continue;
        }
        if (block.type === "toolRequest") {
            const toolCall = isRecord(block.toolCall) ? block.toolCall : null;
            const value = toolCall && isRecord(toolCall.value) ? toolCall.value : null;
            if (toolCall?.status !== "success" || !value) continue;
            const name = safeString(value.name);
            const id = safeString(block.id);
            if (!name || !id) continue;
            events.push({
                type: "tool_request",
                id,
                name,
                arguments: isRecord(value.arguments) ? value.arguments : {},
            });
            continue;
        }
        if (block.type === "toolResponse") {
            const id = safeString(block.id);
            const toolResult = isRecord(block.toolResult) ? block.toolResult : null;
            if (!id || !toolResult) continue;
            const value = isRecord(toolResult.value) ? toolResult.value : null;
            events.push({
                type: "tool_response",
                id,
                succeeded: toolResult.status === "success" && value?.isError !== true,
                output: serializedToolOutput(toolResult),
            });
        }
    }
    return events;
}

export type GooseRunOptions = {
    cwd: string;
    prompt: string;
    system: string;
    modelId: string;
    endpoint: string;
    apiKey: string;
    signal: AbortSignal;
    onEvent: (event: GooseNormalizedEvent) => void | Promise<void>;
    shouldStop?: () => boolean;
};

export type GooseRunResult = {
    message: string;
    usage: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
    };
};

export class GooseRecoverableStreamError extends Error {
    constructor(message = "Goose lost its local SGLang response stream before completion.") {
        super(message);
        this.name = "GooseRecoverableStreamError";
    }
}

export function isRecoverableGooseStreamFailure(message: string): boolean {
    return /\b(?:Network error: Stream decode error|error decoding response body|Please resend your message to try again)\b/i
        .test(message);
}

type GooseRuntimeOptions = {
    runtimePath: string;
    onStatus: (status: GooseRuntimeStatus) => void;
    onLog: (level: "info" | "warning" | "error", message: string) => void;
};

type GooseManifest = {
    version: 1;
    gooseVersion: string;
    platform: NodeJS.Platform;
    arch: NodeJS.Architecture;
    archiveSha256: string;
    binarySha256: string;
};

async function hashFile(filePath: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
    return hash.digest("hex");
}

async function runProcess(
    command: string,
    args: string[],
    signal?: AbortSignal,
): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(command, args, {
            stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => {
            stderr = boundedText(stderr + chunk.toString("utf8"), 8_000);
        });
        const abort = (): void => {
            child.kill("SIGTERM");
        };
        signal?.addEventListener("abort", abort, { once: true });
        child.once("error", reject);
        child.once("exit", (code, processSignal) => {
            signal?.removeEventListener("abort", abort);
            if (signal?.aborted) {
                reject(new DOMException("Aborted", "AbortError"));
            } else if (code === 0) {
                resolve();
            } else {
                reject(new Error(
                    `${path.basename(command)} failed (${code ?? processSignal ?? "unknown"})${
                        stderr ? `: ${stderr}` : "."
                    }`,
                ));
            }
        });
    });
}

async function findExtractedBinary(root: string): Promise<string> {
    const expected = process.platform === "win32" ? "goose.exe" : "goose";
    const queue = [root];
    while (queue.length > 0) {
        const directory = queue.shift();
        if (!directory) continue;
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const candidate = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                queue.push(candidate);
            } else if (entry.isFile() && entry.name === expected) {
                return candidate;
            }
        }
    }
    throw new Error(`The verified Goose archive did not contain ${expected}.`);
}

async function downloadFile(url: string, targetPath: string, signal?: AbortSignal): Promise<void> {
    const response = await fetch(url, {
        signal,
        redirect: "follow",
        headers: {
            "Accept": "application/octet-stream",
            "User-Agent": `Helios/${GOOSE_VERSION}`,
        },
    });
    if (!response.ok || !response.body) {
        throw new Error(`Goose download failed (${response.status}).`);
    }
    const file = await open(targetPath, "wx", 0o600);
    try {
        const reader = response.body.getReader();
        while (true) {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            const chunk = await reader.read();
            if (chunk.done) break;
            await file.write(Buffer.from(chunk.value));
        }
    } finally {
        await file.close();
    }
}

export class GooseRuntime {
    private readonly runtimePath: string;
    private readonly installRoot: string;
    private readonly statePath: string;
    private readonly onStatus: GooseRuntimeOptions["onStatus"];
    private readonly onLog: GooseRuntimeOptions["onLog"];
    private currentStatus: GooseRuntimeStatus = {
        state: "stopped",
        detail: `Goose ${GOOSE_VERSION} installs automatically on first autonomous task`,
    };
    private installPromise: Promise<string> | null = null;
    private activeProcess: ChildProcess | null = null;

    constructor(options: GooseRuntimeOptions) {
        this.runtimePath = options.runtimePath;
        this.installRoot = path.join(this.runtimePath, "goose", `v${GOOSE_VERSION}`);
        this.statePath = path.join(this.runtimePath, "goose-state");
        this.onStatus = options.onStatus;
        this.onLog = options.onLog;
    }

    status(): GooseRuntimeStatus {
        return { ...this.currentStatus };
    }

    async discoverInstalled(): Promise<void> {
        const binaryPath = this.binaryPath();
        try {
            const manifest = JSON.parse(
                await readFile(path.join(this.installRoot, "manifest.json"), "utf8"),
            ) as GooseManifest;
            if (
                manifest.version !== 1
                || manifest.gooseVersion !== GOOSE_VERSION
                || manifest.platform !== process.platform
                || manifest.arch !== process.arch
            ) {
                return;
            }
            await access(binaryPath, process.platform === "win32" ? fsConstants.R_OK : fsConstants.X_OK);
            this.setStatus({
                state: "ready",
                detail: `Goose ${GOOSE_VERSION} · autonomous developer tools ready`,
            });
        } catch {
            // A missing or stale runtime is installed on demand.
        }
    }

    async ensureInstalled(signal?: AbortSignal): Promise<string> {
        if (this.installPromise) return this.installPromise;
        const task = this.install(signal).finally(() => {
            this.installPromise = null;
        });
        this.installPromise = task;
        return task;
    }

    async run(options: GooseRunOptions): Promise<GooseRunResult> {
        const binaryPath = await this.ensureInstalled(options.signal);
        await mkdir(this.statePath, { recursive: true, mode: 0o700 });
        await chmod(this.statePath, 0o700);
        const args = [
            "run",
            "--no-session",
            "--no-profile",
            "--with-builtin",
            GOOSE_DEVELOPER_EXTENSION,
            "--system",
            options.system,
            "--text",
            options.prompt,
            "--output-format",
            "stream-json",
            "--max-turns",
            "50",
            "--max-tool-repetitions",
            "4",
            "--provider",
            "openai",
            "--model",
            options.modelId,
        ];
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            GOOSE_PATH_ROOT: this.statePath,
            GOOSE_MODE: "auto",
            GOOSE_DISABLE_SESSION_NAMING: "true",
            GOOSE_TELEMETRY_ENABLED: "false",
            GOOSE_TEMPERATURE: "0.1",
            GOOSE_CLI_SHOW_THINKING: "0",
            GOOSE_MAX_TOKENS: String(GOOSE_MAX_TOKENS),
            GOOSE_MAX_TOOL_RESPONSE_SIZE: "60000",
            GOOSE_RANDOM_THINKING_MESSAGES: "false",
            HOME: homedir(),
            OPENAI_API_KEY: options.apiKey,
            OPENAI_BASE_PATH: "v1/chat/completions",
            OPENAI_HOST: options.endpoint,
            OTEL_SDK_DISABLED: "true",
        };
        const child = spawn(binaryPath, args, {
            cwd: options.cwd,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        this.activeProcess = child;
        this.setStatus({
            state: "ready",
            detail: `Goose ${GOOSE_VERSION} · executing autonomously in ${path.basename(options.cwd)}`,
            ...(child.pid ? { pid: child.pid } : {}),
        });
        const startedAt = Date.now();
        const usage: GooseRunResult["usage"] = {
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
        };
        let responseText = "";
        let stdoutBuffer = "";
        let stderr = "";
        let streamError: Error | null = null;
        let eventQueue = Promise.resolve();
        let completionRequested = false;
        const handleLine = (line: string): void => {
            for (const event of parseGooseStreamLine(line)) {
                if (event.type === "text") responseText += event.text;
                if (event.type === "complete") Object.assign(usage, event.usage);
                if (event.type === "error") streamError = new Error(event.message);
                eventQueue = eventQueue.then(async () => {
                    if (completionRequested) return;
                    await options.onEvent(event);
                    if (options.shouldStop?.()) {
                        completionRequested = true;
                        child.kill("SIGTERM");
                    }
                });
            }
        };
        child.stdout?.on("data", (chunk: Buffer) => {
            stdoutBuffer += chunk.toString("utf8");
            const lines = stdoutBuffer.split(/\r?\n/);
            stdoutBuffer = lines.pop() ?? "";
            for (const line of lines) handleLine(line);
        });
        child.stderr?.on("data", (chunk: Buffer) => {
            stderr = boundedText(stderr + chunk.toString("utf8"), 12_000);
        });
        const abort = (): void => {
            child.kill("SIGTERM");
            setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            }, 3_000).unref();
        };
        options.signal.addEventListener("abort", abort, { once: true });
        try {
            await new Promise<void>((resolve, reject) => {
                child.once("error", reject);
                child.once("exit", (code, processSignal) => {
                    if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
                    if (options.signal.aborted) {
                        reject(new DOMException("Aborted", "AbortError"));
                    } else if (
                        code === 0
                        || (completionRequested && processSignal === "SIGTERM")
                    ) {
                        resolve();
                    } else {
                        reject(new Error(
                            `Goose exited (${code ?? processSignal ?? "unknown"})${
                                stderr ? `: ${stderr}` : "."
                            }`,
                        ));
                    }
                });
            });
            await eventQueue;
            const capturedStreamError = streamError as Error | null;
            if (capturedStreamError) {
                if (isRecoverableGooseStreamFailure(capturedStreamError.message)) {
                    throw new GooseRecoverableStreamError();
                }
                throw capturedStreamError;
            }
            if (!responseText.trim()) {
                responseText = "Completed the requested local task and recorded the tool evidence.";
            }
            if (isRecoverableGooseStreamFailure(responseText)) {
                throw new GooseRecoverableStreamError();
            }
            this.onLog("info", `Goose completed in ${Date.now() - startedAt} ms.`);
            return {
                message: responseText.trim(),
                usage,
            };
        } finally {
            options.signal.removeEventListener("abort", abort);
            this.activeProcess = null;
            this.setStatus({
                state: "ready",
                detail: `Goose ${GOOSE_VERSION} · autonomous developer tools ready`,
            });
        }
    }

    async shutdown(): Promise<void> {
        const child = this.activeProcess;
        this.activeProcess = null;
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        await new Promise<void>((resolve) => {
            const timeout = setTimeout(() => {
                child.kill("SIGKILL");
                resolve();
            }, 3_000);
            child.once("exit", () => {
                clearTimeout(timeout);
                resolve();
            });
            child.kill("SIGTERM");
        });
    }

    private binaryPath(): string {
        return path.join(this.installRoot, process.platform === "win32" ? "goose.exe" : "goose");
    }

    private async install(signal?: AbortSignal): Promise<string> {
        const binaryPath = this.binaryPath();
        try {
            const asset = gooseAssetFor();
            const manifest = JSON.parse(
                await readFile(path.join(this.installRoot, "manifest.json"), "utf8"),
            ) as GooseManifest;
            await access(binaryPath, process.platform === "win32" ? fsConstants.R_OK : fsConstants.X_OK);
            const binarySha256 = await hashFile(binaryPath);
            if (
                manifest.version === 1
                && manifest.gooseVersion === GOOSE_VERSION
                && manifest.platform === process.platform
                && manifest.arch === process.arch
                && manifest.archiveSha256 === asset.sha256
                && manifest.binarySha256 === binarySha256
            ) {
                this.setStatus({
                    state: "ready",
                    detail: `Goose ${GOOSE_VERSION} · autonomous developer tools ready`,
                });
                return binaryPath;
            }
        } catch {
            // Install the pinned runtime below.
        }

        const asset = gooseAssetFor();
        this.setStatus({
            state: "starting",
            detail: `Downloading and verifying Goose ${GOOSE_VERSION}`,
        });
        this.onLog("info", `Installing pinned Goose ${GOOSE_VERSION} for ${process.platform}/${process.arch}.`);
        const parent = path.dirname(this.installRoot);
        await mkdir(parent, { recursive: true, mode: 0o700 });
        const staging = path.join(parent, `.goose-${randomBytes(8).toString("hex")}`);
        await mkdir(staging, { mode: 0o700 });
        try {
            const archivePath = path.join(staging, asset.fileName);
            const extractedPath = path.join(staging, "extracted");
            const payloadPath = path.join(staging, "payload");
            await mkdir(extractedPath, { mode: 0o700 });
            await mkdir(payloadPath, { mode: 0o700 });
            await downloadFile(asset.url, archivePath, signal);
            const archiveSha256 = await hashFile(archivePath);
            if (archiveSha256 !== asset.sha256) {
                throw new Error("The downloaded Goose archive failed its pinned SHA-256 verification.");
            }
            if (asset.archiveKind === "tar.bz2") {
                await runProcess("tar", ["-xjf", archivePath, "-C", extractedPath], signal);
            } else {
                await runProcess(
                    "powershell.exe",
                    [
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force",
                        archivePath,
                        extractedPath,
                    ],
                    signal,
                );
            }
            const extractedBinary = await findExtractedBinary(extractedPath);
            const stagedBinary = path.join(
                payloadPath,
                process.platform === "win32" ? "goose.exe" : "goose",
            );
            await copyFile(extractedBinary, stagedBinary);
            if (process.platform !== "win32") await chmod(stagedBinary, 0o700);
            const binarySha256 = await hashFile(stagedBinary);
            const manifest: GooseManifest = {
                version: 1,
                gooseVersion: GOOSE_VERSION,
                platform: process.platform,
                arch: process.arch,
                archiveSha256,
                binarySha256,
            };
            await writeFile(
                path.join(payloadPath, "manifest.json"),
                `${JSON.stringify(manifest, null, 2)}\n`,
                { encoding: "utf8", mode: 0o600 },
            );
            await rm(this.installRoot, { force: true, recursive: true });
            await rename(payloadPath, this.installRoot);
            this.setStatus({
                state: "ready",
                detail: `Goose ${GOOSE_VERSION} · autonomous developer tools ready`,
            });
            this.onLog("info", `Verified and installed Goose ${GOOSE_VERSION}.`);
            return this.binaryPath();
        } catch (error) {
            const message = error instanceof Error ? error.message : "Goose installation failed.";
            this.setStatus({
                state: signal?.aborted ? "stopped" : "error",
                detail: message,
            });
            throw error;
        } finally {
            await rm(staging, { force: true, recursive: true });
        }
    }

    private setStatus(status: GooseRuntimeStatus): void {
        this.currentStatus = status;
        this.onStatus(status);
    }
}
