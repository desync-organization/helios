import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
    access,
    appendFile,
    chmod,
    copyFile,
    mkdir,
    open,
    readdir,
    readFile,
    rename,
    rm,
    stat,
    statfs,
    writeFile,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type {
    DesktopModel,
    DesktopModelState,
    DesktopModelStatus,
    HermesMessage,
    HermesMode,
    HermesRequest,
    HermesStreamEvent,
    RuntimeLogEvent,
    RuntimeService,
    RuntimeSnapshot,
} from "./contracts.js";
import {
    getLocalModelDefinition,
    localModelRegistry,
    type LocalModelDefinition,
} from "./model-registry.js";
import {
    LocalWorkspaceTools,
    workspaceToolDefinitions,
    type WorkspaceToolCall,
} from "./workspace-tools.js";

const DOWNLOAD_SAFETY_MARGIN_BYTES = 512 * 1024 ** 2;
const DOWNLOAD_PROGRESS_INTERVAL_MS = 250;
const DOWNLOAD_MAX_ATTEMPTS = 4;
const MODEL_START_TIMEOUT_MS = 120_000;
const MODEL_STOP_TIMEOUT_MS = 5_000;
const MAX_PROMPT_CHARS = 32_768;
const MAX_HISTORY_MESSAGES = 24;
const MAX_HISTORY_MESSAGE_CHARS = 8_192;

type RuntimeOptions = {
    appDataPath: string;
    onModelStatus: (status: DesktopModelStatus) => void;
    onSnapshot: (snapshot: RuntimeSnapshot) => void;
    onHermesEvent: (event: HermesStreamEvent) => void;
    onLog: (event: RuntimeLogEvent) => void;
};

type MutableModelStatus = {
    state: DesktopModelState;
    progress: number;
    message: string;
    error?: string;
};

type ManagedServer = {
    modelId: string;
    port: number;
    apiToken: string;
    tokenPath: string;
    process: ChildProcess;
    state: "starting" | "ready" | "error";
};

type ChatCompletionChunk = {
    choices?: Array<{
        delta?: {
            content?: string;
            reasoning_content?: string;
        };
    }>;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
    };
};

type LlamaMessage = {
    role: "system" | "user" | "assistant" | "tool";
    content: string | null;
    tool_calls?: WorkspaceToolCall[];
    tool_call_id?: string;
    name?: string;
};

type ToolPlanningResponse = {
    choices?: Array<{
        message?: {
            role?: "assistant";
            content?: string | null;
            tool_calls?: WorkspaceToolCall[];
        };
    }>;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
    };
};

type InstalledModelManifest = {
    version: number;
    modelId: string;
    fileName: string;
    sizeBytes: number;
    sha256: string;
    executionLocation: string;
};

const hermesPrompts: Record<HermesMode, string> = {
    maintain: [
        "You are Hermes running entirely on the user's computer through the Helios runtime.",
        "Act as a careful maintainer-on-duty: classify the request, state a short plan, identify evidence,",
        "and propose the smallest safe repository action. Never claim a tool ran unless the runtime",
        "provided its result. Never invent GitHub state or external completion. When local workspace",
        "tools are provided and the user asks for a file or directory action, call the tools instead of",
        "merely describing the action. Report the exact result and local workspace path.",
    ].join(" "),
    build: [
        "You are Hermes running entirely on the user's computer through the Helios runtime.",
        "Act as a software-engineering agency. Turn the request into requirements, non-goals, a compact",
        "implementation plan, and production-quality code guidance. Prefer the repository's existing",
        "stack and explicitly mark decisions that require human approval. When local workspace tools",
        "are provided, use them for requested file and directory work, then report only verified results.",
    ].join(" "),
    security_audit: [
        "You are Hermes running entirely on the user's computer through the Helios runtime.",
        "Perform defensive, repository-scoped security analysis only. Separate evidence from inference,",
        "redact suspected secrets, avoid exploit instructions, and recommend verifiable remediation.",
    ].join(" "),
    chat: [
        "You are Hermes, a concise local-first software-engineering assistant powered by Helios.",
        "Everything in this conversation stays on the user's machine. Be explicit about uncertainty and",
        "never pretend that unexecuted commands, tests, or external actions succeeded. Use provided local",
        "workspace tools when the user requests file or directory work.",
    ].join(" "),
};

function safeModelId(value: string): string {
    if (!/^[a-z0-9-]{1,64}$/.test(value)) throw new Error("Invalid model identifier.");
    return value;
}

function safeRequest(request: HermesRequest): HermesRequest {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.requestId)) throw new Error("Invalid request identifier.");
    const model = getLocalModelDefinition(safeModelId(request.modelId));
    if (model.role === "embedding") throw new Error("Embedding models cannot produce chat responses.");
    if (!(request.mode in hermesPrompts)) throw new Error("Invalid Hermes operating mode.");
    const prompt = String(request.prompt).trim();
    if (prompt.length === 0 || prompt.length > MAX_PROMPT_CHARS) throw new Error("Prompt length is invalid.");
    if (!Array.isArray(request.history) || request.history.length > MAX_HISTORY_MESSAGES) {
        throw new Error("Conversation history is too large.");
    }
    const history: HermesMessage[] = request.history.map((message) => {
        if (message.role !== "user" && message.role !== "assistant") throw new Error("Invalid conversation role.");
        const content = String(message.content);
        if (content.length === 0 || content.length > MAX_HISTORY_MESSAGE_CHARS) {
            throw new Error("Conversation message length is invalid.");
        }
        return { role: message.role, content };
    });
    return { ...request, prompt, history };
}

function isTrustedModelUrl(rawUrl: string): boolean {
    try {
        const url = new URL(rawUrl);
        if (url.protocol !== "https:") return false;
        return url.hostname === "huggingface.co"
            || url.hostname.endsWith(".huggingface.co")
            || url.hostname === "hf.co"
            || url.hostname.endsWith(".hf.co");
    } catch {
        return false;
    }
}

function isRetryableDownloadError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return [
        "fetch failed",
        "terminated",
        "ECONN",
        "ETIMEDOUT",
        "Model download failed (5",
        "Model download was truncated",
    ].some((fragment) => error.message.includes(fragment));
}

function requestsWorkspaceAction(prompt: string): boolean {
    return /\b(create|make|write|read|list|inspect|open|save|scaffold)\b[\s\S]{0,80}\b(file|folder|directory|project|workspace)\b/i.test(prompt)
        || /\b(file|folder|directory|project|workspace)\b[\s\S]{0,80}\b(create|make|write|read|list|inspect|open|save|scaffold)\b/i.test(prompt);
}

export function extractTextToolCalls(content: string | null | undefined): WorkspaceToolCall[] {
    if (!content || content.length > 512 * 1024) return [];
    const calls: WorkspaceToolCall[] = [];
    const appendCall = (rawCall: string): boolean => {
        try {
            const parsed = JSON.parse(rawCall.trim()) as {
                name?: unknown;
                arguments?: unknown;
            };
            if (
                typeof parsed.name !== "string"
                || !parsed.arguments
                || (typeof parsed.arguments !== "object" && typeof parsed.arguments !== "string")
            ) {
                return false;
            }
            calls.push({
                id: `call_text_${calls.length + 1}`,
                type: "function",
                function: {
                    name: parsed.name,
                    arguments: typeof parsed.arguments === "string"
                        ? parsed.arguments
                        : JSON.stringify(parsed.arguments),
                },
            });
            return true;
        } catch {
            return false;
        }
    };
    const pattern = /<(function_call|tool_call)>\s*([\s\S]*?)\s*<\/\1>/gi;
    for (const match of content.matchAll(pattern)) {
        const body = match[2];
        if (body) appendCall(body);
    }
    if (calls.length > 0) return calls;
    const rawJsonStart = /\{\s*"name"\s*:/g.exec(content)?.index;
    if (rawJsonStart !== undefined) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let index = rawJsonStart; index < content.length; index += 1) {
            const character = content[index];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (character === "\\") {
                    escaped = true;
                } else if (character === "\"") {
                    inString = false;
                }
                continue;
            }
            if (character === "\"") {
                inString = true;
            } else if (character === "{") {
                depth += 1;
            } else if (character === "}") {
                depth -= 1;
                if (depth === 0) {
                    appendCall(content.slice(rawJsonStart, index + 1));
                    break;
                }
            }
        }
    }
    if (calls.length > 0) return calls;
    const fencedJsonPattern = /```(?:json)?\s*([\s\S]*?)```/gi;
    for (const match of content.matchAll(fencedJsonPattern)) {
        const body = match[1];
        if (body && appendCall(body)) break;
    }
    return calls;
}

export function inferDeterministicWorkspaceToolCall(prompt: string): WorkspaceToolCall[] {
    const fileWrite = prompt.match(
        /\b(?:create|make|write)\s+(?:the\s+)?file\s+["'`]?([a-zA-Z0-9][a-zA-Z0-9._/-]{0,511})["'`]?\s+[\s\S]*?\bcontent\s*:\s*([\s\S]+?)(?:\.\s*Actually\b|$)/i,
    );
    if (fileWrite?.[1] && fileWrite[2]) {
        return [{
            id: "call_intent_write_file",
            type: "function",
            function: {
                name: "write_file",
                arguments: JSON.stringify({
                    path: fileWrite[1],
                    content: fileWrite[2].trim(),
                }),
            },
        }];
    }
    if (!/\b(create|make)\b/i.test(prompt) || !/\b(folder|directory|project)\b/i.test(prompt)) return [];
    const namedDirectory = prompt.match(/\b(?:called|named)\s+["'`]?([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})/i)?.[1];
    if (!namedDirectory) return [];
    return [{
        id: "call_intent_create_directory",
        type: "function",
        function: {
            name: "create_directory",
            arguments: JSON.stringify({ path: namedDirectory }),
        },
    }];
}

export function summarizeWorkspaceToolResult(rawResult: string): string {
    try {
        const result = JSON.parse(rawResult) as {
            ok?: boolean;
            action?: string;
            path?: string;
            workspace?: string;
            bytes?: number;
            content?: string;
            entries?: Array<{ name?: string; type?: string }>;
            error?: string;
        };
        if (!result.ok) return `Workspace action blocked: ${result.error ?? "unknown error"}`;
        if (result.action === "created_directory") {
            return `Created directory \`${result.path}\` in \`${result.workspace}\`.`;
        }
        if (result.action === "wrote_file") {
            return `Wrote \`${result.path}\` (${result.bytes ?? 0} bytes) in \`${result.workspace}\`.`;
        }
        if (result.action === "read_file") {
            return `Read \`${result.path}\`:\n\n${result.content ?? ""}`;
        }
        if (result.action === "listed_directory") {
            const entries = result.entries?.map((entry) => `${entry.name} (${entry.type})`).join(", ") ?? "";
            return `Listed \`${result.path}\`: ${entries || "empty"}.`;
        }
    } catch {
        // Fall through to a bounded generic result.
    }
    return `Workspace tool result: ${rawResult.slice(0, 1_000)}`;
}

async function executablePath(): Promise<string | null> {
    const candidates = [
        "/opt/homebrew/bin/llama-server",
        "/usr/local/bin/llama-server",
        "/usr/bin/llama-server",
        ...String(process.env.PATH ?? "")
            .split(path.delimiter)
            .filter(Boolean)
            .map((directory) => path.join(directory, "llama-server")),
    ];
    for (const candidate of [...new Set(candidates)]) {
        try {
            await access(candidate, fsConstants.X_OK);
            return candidate;
        } catch {
            // Continue through the fixed, local executable search path.
        }
    }
    return null;
}

async function freeLoopbackPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
                server.close();
                reject(new Error("Failed to reserve a loopback port."));
                return;
            }
            const { port } = address;
            server.close((error) => error ? reject(error) : resolve(port));
        });
    });
}

async function delay(milliseconds: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function writeJsonAtomically(targetPath: string, value: unknown): Promise<void> {
    const temporaryPath = `${targetPath}.${randomBytes(8).toString("hex")}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, targetPath);
}

export class LocalHeliosRuntime {
    private readonly appDataPath: string;
    private readonly modelsPath: string;
    private readonly workspacePath: string;
    private readonly runtimePath: string;
    private readonly runsPath: string;
    private readonly onModelStatus: RuntimeOptions["onModelStatus"];
    private readonly onSnapshot: RuntimeOptions["onSnapshot"];
    private readonly onHermesEvent: RuntimeOptions["onHermesEvent"];
    private readonly onLog: RuntimeOptions["onLog"];
    private readonly modelStatuses = new Map<string, MutableModelStatus>();
    private readonly downloads = new Map<string, Promise<RuntimeSnapshot>>();
    private readonly downloadControllers = new Map<string, AbortController>();
    private readonly activeRequests = new Map<string, AbortController>();
    private readonly workspaceTools: LocalWorkspaceTools;
    private llamaServerPath: string | null = null;
    private chatServer: ManagedServer | null = null;
    private embeddingServer: ManagedServer | null = null;
    private initialized = false;

    constructor(options: RuntimeOptions) {
        this.appDataPath = options.appDataPath;
        this.modelsPath = path.join(this.appDataPath, "models");
        this.workspacePath = path.join(this.appDataPath, "workspace");
        this.runtimePath = path.join(this.appDataPath, "runtime");
        this.runsPath = path.join(this.workspacePath, "runs.jsonl");
        this.workspaceTools = new LocalWorkspaceTools(this.workspacePath);
        this.onModelStatus = options.onModelStatus;
        this.onSnapshot = options.onSnapshot;
        this.onHermesEvent = options.onHermesEvent;
        this.onLog = options.onLog;
        for (const model of localModelRegistry) {
            this.modelStatuses.set(model.id, {
                state: "missing",
                progress: 0,
                message: "Not installed",
            });
        }
    }

    async initialize(): Promise<RuntimeSnapshot> {
        await Promise.all([
            mkdir(this.modelsPath, { recursive: true, mode: 0o700 }),
            mkdir(this.workspacePath, { recursive: true, mode: 0o700 }),
            mkdir(this.runtimePath, { recursive: true, mode: 0o700 }),
        ]);
        await Promise.all([
            chmod(this.modelsPath, 0o700),
            chmod(this.workspacePath, 0o700),
            chmod(this.runtimePath, 0o700),
        ]);
        await this.removeStaleRuntimeTokens();
        this.llamaServerPath = await executablePath();
        this.initialized = true;
        this.log(
            "desktop",
            "info",
            this.llamaServerPath
                ? `Local llama.cpp runtime found at ${this.llamaServerPath}.`
                : "llama-server was not found. Install llama.cpp before starting inference.",
        );
        await this.refreshInstalledStates();
        return this.emitSnapshot();
    }

    async snapshot(): Promise<RuntimeSnapshot> {
        this.assertInitialized();
        await this.refreshInstalledStates();
        return this.buildSnapshot();
    }

    async downloadModel(rawModelId: string): Promise<RuntimeSnapshot> {
        this.assertInitialized();
        const modelId = safeModelId(rawModelId);
        const existing = this.downloads.get(modelId);
        if (existing) return existing;
        const controller = new AbortController();
        this.downloadControllers.set(modelId, controller);
        const task = this.performDownloadWithRetries(getLocalModelDefinition(modelId), controller.signal)
            .finally(() => {
                this.downloads.delete(modelId);
                this.downloadControllers.delete(modelId);
            });
        this.downloads.set(modelId, task);
        return task;
    }

    async importOllamaModel(rawModelId: string): Promise<RuntimeSnapshot> {
        this.assertInitialized();
        const model = getLocalModelDefinition(safeModelId(rawModelId));
        if (this.downloads.has(model.id)) throw new Error(`${model.name} is already downloading.`);
        const artifact = model.acceptedLocalArtifacts?.find((candidate) => candidate.source === "ollama");
        if (!artifact) throw new Error(`${model.name} has no approved Ollama import.`);
        const manifestPath = path.join(homedir(), ".ollama", "models", "manifests", artifact.manifestPath);
        const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
            layers?: Array<{ mediaType?: string; digest?: string; size?: number }>;
        };
        const layer = manifest.layers?.find((candidate) => candidate.mediaType === "application/vnd.ollama.image.model");
        if (
            !layer
            || layer.digest !== `sha256:${artifact.sha256}`
            || layer.size !== artifact.sizeBytes
        ) {
            throw new Error("The installed Ollama model does not match the approved local artifact.");
        }
        const sourcePath = path.join(
            homedir(),
            ".ollama",
            "models",
            "blobs",
            `sha256-${artifact.sha256}`,
        );
        const sourceStat = await stat(sourcePath);
        if (!sourceStat.isFile() || sourceStat.size !== artifact.sizeBytes) {
            throw new Error("The installed Ollama model file is missing or has an unexpected size.");
        }
        this.setModelStatus(model.id, {
            state: "verifying",
            progress: 99,
            message: "Verifying the existing Ollama GGUF",
        });
        try {
            const digest = await this.hashFile(sourcePath);
            if (digest !== artifact.sha256) throw new Error("The installed Ollama model failed SHA-256 verification.");
            const targetPath = this.modelFilePath(model);
            const temporaryPath = `${targetPath}.import`;
            await rm(temporaryPath, { force: true });
            await copyFile(sourcePath, temporaryPath, fsConstants.COPYFILE_FICLONE);
            await chmod(temporaryPath, 0o600);
            await rename(temporaryPath, targetPath);
            await writeJsonAtomically(this.modelManifestPath(model), {
                version: 1,
                modelId: model.id,
                repository: model.repository,
                fileName: model.fileName,
                sizeBytes: artifact.sizeBytes,
                sha256: artifact.sha256,
                source: "ollama",
                verifiedAt: new Date().toISOString(),
                executionLocation: "local",
            });
            this.setModelStatus(model.id, {
                state: "installed",
                progress: 100,
                message: "Verified and imported from Ollama",
            });
            this.log("models", "info", `${model.name} was verified and imported from local Ollama storage.`);
            return this.emitSnapshot();
        } catch (error) {
            const message = error instanceof Error ? error.message : "Local model import failed.";
            this.setModelStatus(model.id, {
                state: "error",
                progress: 0,
                message,
                error: message,
            });
            throw error;
        }
    }

    async startModel(rawModelId: string): Promise<RuntimeSnapshot> {
        this.assertInitialized();
        if (!this.llamaServerPath) throw new Error("llama-server is not installed or executable.");
        const model = getLocalModelDefinition(safeModelId(rawModelId));
        const modelPath = this.modelFilePath(model);
        await access(modelPath, fsConstants.R_OK).catch(() => {
            throw new Error(`${model.name} is not installed.`);
        });
        if (model.role === "embedding") {
            if (this.embeddingServer?.modelId !== model.id || this.embeddingServer.state !== "ready") {
                await this.verifyInstalledModel(model);
                await this.stopManagedServer(this.embeddingServer);
                this.embeddingServer = await this.spawnServer(model, true);
            }
        } else if (this.chatServer?.modelId !== model.id || this.chatServer.state !== "ready") {
            await this.verifyInstalledModel(model);
            await this.stopManagedServer(this.chatServer);
            this.chatServer = await this.spawnServer(model, false);
        }
        await this.refreshInstalledStates();
        return this.emitSnapshot();
    }

    async startAllServices(): Promise<RuntimeSnapshot> {
        this.assertInitialized();
        if (!this.llamaServerPath) throw new Error("llama-server is not installed or executable.");
        await this.refreshInstalledStates();
        const installed = await this.models();
        const preferredChat = installed.find((model) => model.id === "hermes-triage-4b" && model.state !== "missing")
            ?? installed.find((model) => model.id === "hermes-coder-7b" && model.state !== "missing")
            ?? installed.find((model) => model.id === "hermes-web-1b" && model.state !== "missing")
            ?? installed.find((model) => model.role !== "embedding" && model.state !== "missing");
        if (!preferredChat) throw new Error("Download at least one chat model before starting the runtime.");
        await this.startModel(preferredChat.id);
        const embedding = installed.find((model) => model.role === "embedding" && model.state !== "missing");
        if (embedding) await this.startModel(embedding.id);
        this.log("hermes", "info", "Hermes agency and local control plane are ready.");
        return this.emitSnapshot();
    }

    async stopModel(): Promise<RuntimeSnapshot> {
        this.assertInitialized();
        const chat = this.chatServer;
        this.chatServer = null;
        await this.stopManagedServer(chat);
        await this.refreshInstalledStates();
        return this.emitSnapshot();
    }

    async runHermes(input: HermesRequest): Promise<void> {
        this.assertInitialized();
        const request = safeRequest(input);
        const controller = new AbortController();
        if (this.activeRequests.has(request.requestId)) throw new Error("That Hermes request is already running.");
        this.activeRequests.set(request.requestId, controller);
        const startedAt = Date.now();
        try {
            if (this.chatServer?.modelId !== request.modelId || this.chatServer.state !== "ready") {
                this.emitHermes({
                    requestId: request.requestId,
                    type: "status",
                    message: "Loading the selected local model",
                    modelId: request.modelId,
                });
                await this.startModel(request.modelId);
            }
            const server = this.chatServer;
            if (!server || server.state !== "ready") throw new Error("The local chat model is unavailable.");
            const model = getLocalModelDefinition(request.modelId);
            this.emitHermes({
                requestId: request.requestId,
                type: "status",
                message: "Hermes is reasoning locally",
                modelId: request.modelId,
            });
            this.log("hermes", "info", `Started ${request.mode} request on ${request.modelId}.`);
            const baseMessages: LlamaMessage[] = [
                { role: "system", content: hermesPrompts[request.mode] },
                ...request.history.map((message) => ({ role: message.role, content: message.content })),
                { role: "user", content: request.prompt },
            ];
            if (requestsWorkspaceAction(request.prompt)) {
                const toolTurn = await this.prepareWorkspaceToolTurn(
                    server,
                    request,
                    model,
                    baseMessages,
                    controller.signal,
                );
                const usage = {
                    ...toolTurn.usage,
                    elapsedMs: Date.now() - startedAt,
                };
                await appendFile(this.runsPath, `${JSON.stringify({
                    timestamp: new Date().toISOString(),
                    requestId: request.requestId,
                    mode: request.mode,
                    modelId: request.modelId,
                    promptChars: request.prompt.length,
                    responseChars: toolTurn.message.length,
                    usage,
                    toolCalls: toolTurn.toolCalls,
                    executionLocation: "local",
                })}\n`, { encoding: "utf8", mode: 0o600 });
                this.emitHermes({
                    requestId: request.requestId,
                    type: "done",
                    message: toolTurn.message,
                    modelId: request.modelId,
                    usage,
                });
                this.log("hermes", "info", `Completed ${request.requestId} locally in ${usage.elapsedMs} ms.`);
                return;
            }
            const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
                method: "POST",
                signal: controller.signal,
                headers: {
                    "Authorization": `Bearer ${server.apiToken}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: request.modelId,
                    stream: true,
                    stream_options: { include_usage: true },
                    temperature: request.mode === "security_audit" ? 0.2 : 0.45,
                    top_p: 0.9,
                    max_tokens: 2_048,
                    messages: baseMessages,
                }),
            });
            if (!response.ok || !response.body) {
                const detail = await response.text().catch(() => "");
                throw new Error(`Local inference failed (${response.status})${detail ? `: ${detail.slice(0, 240)}` : "."}`);
            }
            const result = await this.consumeCompletionStream(response, request, startedAt, controller.signal);
            await appendFile(this.runsPath, `${JSON.stringify({
                timestamp: new Date().toISOString(),
                requestId: request.requestId,
                mode: request.mode,
                modelId: request.modelId,
                promptChars: request.prompt.length,
                responseChars: result.message.length,
                usage: result.usage,
                toolCalls: 0,
                executionLocation: "local",
            })}\n`, { encoding: "utf8", mode: 0o600 });
            this.emitHermes({
                requestId: request.requestId,
                type: "done",
                message: result.message,
                modelId: request.modelId,
                usage: result.usage,
            });
            this.log("hermes", "info", `Completed ${request.requestId} locally in ${result.usage.elapsedMs} ms.`);
        } catch (error) {
            const message = controller.signal.aborted
                ? "Local inference was cancelled."
                : error instanceof Error ? error.message : "Local inference failed.";
            this.emitHermes({
                requestId: request.requestId,
                type: "error",
                message,
                modelId: request.modelId,
            });
            this.log("hermes", controller.signal.aborted ? "warning" : "error", message);
        } finally {
            this.activeRequests.delete(request.requestId);
        }
    }

    cancelHermes(requestId: string): void {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) throw new Error("Invalid request identifier.");
        this.activeRequests.get(requestId)?.abort();
    }

    async shutdown(): Promise<void> {
        for (const controller of this.activeRequests.values()) controller.abort();
        for (const controller of this.downloadControllers.values()) controller.abort();
        this.activeRequests.clear();
        this.downloadControllers.clear();
        const chat = this.chatServer;
        const embedding = this.embeddingServer;
        this.chatServer = null;
        this.embeddingServer = null;
        await Promise.all([
            this.stopManagedServer(chat),
            this.stopManagedServer(embedding),
        ]);
    }

    getModelsPath(): string {
        return this.modelsPath;
    }

    getWorkspacePath(): string {
        return this.workspacePath;
    }

    private assertInitialized(): void {
        if (!this.initialized) throw new Error("The local Helios runtime is not initialized.");
    }

    private modelFilePath(model: LocalModelDefinition): string {
        return path.join(this.modelsPath, model.fileName);
    }

    private async removeStaleRuntimeTokens(): Promise<void> {
        const entries = await readdir(this.runtimePath, { withFileTypes: true });
        await Promise.all(entries
            .filter((entry) => entry.isFile() && /^(chat|embedding)-\d+\.token$/.test(entry.name))
            .map((entry) => rm(path.join(this.runtimePath, entry.name), { force: true })));
    }

    private modelManifestPath(model: LocalModelDefinition): string {
        return path.join(this.modelsPath, `${model.id}.json`);
    }

    private acceptedArtifacts(model: LocalModelDefinition): Array<{ sizeBytes: number; sha256: string }> {
        return [
            { sizeBytes: model.sizeBytes, sha256: model.sha256 },
            ...(model.acceptedLocalArtifacts ?? []).map((artifact) => ({
                sizeBytes: artifact.sizeBytes,
                sha256: artifact.sha256,
            })),
        ];
    }

    private async readInstalledManifest(model: LocalModelDefinition): Promise<InstalledModelManifest> {
        const manifest = JSON.parse(
            await readFile(this.modelManifestPath(model), "utf8"),
        ) as Partial<InstalledModelManifest>;
        const artifactIsApproved = this.acceptedArtifacts(model).some((artifact) => (
            artifact.sizeBytes === manifest.sizeBytes
            && artifact.sha256 === manifest.sha256
        ));
        if (
            manifest.version !== 1
            || manifest.modelId !== model.id
            || manifest.fileName !== model.fileName
            || manifest.executionLocation !== "local"
            || !artifactIsApproved
        ) {
            throw new Error("Installed model manifest does not match an approved artifact.");
        }
        return manifest as InstalledModelManifest;
    }

    private async verifyInstalledModel(model: LocalModelDefinition): Promise<void> {
        this.setModelStatus(model.id, {
            state: "verifying",
            progress: 99,
            message: "Rechecking model integrity before launch",
        });
        try {
            const manifest = await this.readInstalledManifest(model);
            const details = await stat(this.modelFilePath(model));
            if (!details.isFile() || details.size !== manifest.sizeBytes) {
                throw new Error("Installed model size does not match its verified manifest.");
            }
            const digest = await this.hashFile(this.modelFilePath(model));
            if (digest !== manifest.sha256) {
                throw new Error("Installed model failed its pre-launch SHA-256 check.");
            }
            this.log("models", "info", `${model.name} passed its pre-launch integrity check.`);
        } catch (error) {
            const message = error instanceof Error ? error.message : "Installed model verification failed.";
            this.setModelStatus(model.id, {
                state: "error",
                progress: 0,
                message,
                error: message,
            });
            throw error;
        }
    }

    private async refreshInstalledStates(): Promise<void> {
        await Promise.all(localModelRegistry.map(async (model) => {
            const current = this.modelStatuses.get(model.id);
            if (current?.state === "downloading" || current?.state === "verifying" || current?.state === "loading") return;
            let details: Awaited<ReturnType<typeof stat>>;
            try {
                details = await stat(this.modelFilePath(model));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                this.modelStatuses.set(model.id, {
                    state: "missing",
                    progress: 0,
                    message: "Not installed",
                });
                return;
            }
            try {
                const manifest = await this.readInstalledManifest(model);
                if (!details.isFile() || details.size !== manifest.sizeBytes) {
                    this.modelStatuses.set(model.id, {
                        state: "error",
                        progress: 0,
                        message: "Installed file has an unexpected size",
                        error: "Model integrity metadata does not match the pinned release.",
                    });
                    return;
                }
                const active = this.chatServer?.modelId === model.id && this.chatServer.state === "ready"
                    || this.embeddingServer?.modelId === model.id && this.embeddingServer.state === "ready";
                this.modelStatuses.set(model.id, {
                    state: active ? "running" : "installed",
                    progress: 100,
                    message: active ? "Running locally" : "Verified and installed",
                });
            } catch (error) {
                const message = error instanceof Error ? error.message : "Model integrity metadata is invalid.";
                this.modelStatuses.set(model.id, {
                    state: "error",
                    progress: 0,
                    message: "Installed model needs verification",
                    error: message,
                });
            }
        }));
    }

    private async models(): Promise<DesktopModel[]> {
        return Promise.all(localModelRegistry.map(async (model) => {
            const status = this.modelStatuses.get(model.id) ?? {
                state: "missing" as const,
                progress: 0,
                message: "Not installed",
            };
            let installedBytes = 0;
            try {
                installedBytes = (await stat(this.modelFilePath(model))).size;
            } catch {
                // Missing models report zero installed bytes.
            }
            return {
                id: model.id,
                name: model.name,
                family: model.family,
                role: model.role,
                repository: model.repository,
                fileName: model.fileName,
                sha256: model.sha256,
                sizeBytes: model.sizeBytes,
                ramGb: model.ramGb,
                contextTokens: model.contextTokens,
                capabilities: [...model.capabilities],
                license: model.license,
                state: status.state,
                progress: status.progress,
                installedBytes,
                active: status.state === "running",
                localImportAvailable: await this.canImportOllama(model),
                ...(status.error ? { error: status.error } : {}),
            };
        }));
    }

    private async buildSnapshot(): Promise<RuntimeSnapshot> {
        const services: RuntimeService[] = [
            {
                id: "desktop",
                name: "Electron security boundary",
                state: "ready",
                detail: "Sandboxed local renderer · context isolation on",
            },
            {
                id: "control-plane",
                name: "Local control plane",
                state: "ready",
                detail: "File-backed run ledger · no Convex",
            },
            {
                id: "hermes",
                name: "Hermes agency",
                state: "ready",
                detail: "Maintain · Build · Security audit · Chat",
            },
            {
                id: "policy",
                name: "Policy and data boundary",
                state: "ready",
                detail: "Renderer has no network access",
            },
            {
                id: "model-server",
                name: "llama.cpp chat server",
                state: this.chatServer?.state ?? "stopped",
                detail: this.chatServer
                    ? `${this.chatServer.modelId} · 127.0.0.1:${this.chatServer.port}`
                    : this.llamaServerPath ? "Installed · waiting for a model" : "llama-server not found",
                ...(this.chatServer?.process.pid ? { pid: this.chatServer.process.pid } : {}),
            },
            {
                id: "embedding-index",
                name: "Semantic index",
                state: this.embeddingServer?.state ?? "stopped",
                detail: this.embeddingServer
                    ? `${this.embeddingServer.modelId} · 127.0.0.1:${this.embeddingServer.port}`
                    : "Starts when Semantic Scout is installed",
                ...(this.embeddingServer?.process.pid ? { pid: this.embeddingServer.process.pid } : {}),
            },
        ];
        return {
            localOnly: true,
            appDataPath: this.appDataPath,
            modelsPath: this.modelsPath,
            workspacePath: this.workspacePath,
            llamaServerPath: this.llamaServerPath,
            activeModelId: this.chatServer?.state === "ready" ? this.chatServer.modelId : null,
            services,
            models: await this.models(),
        };
    }

    private async emitSnapshot(): Promise<RuntimeSnapshot> {
        const snapshot = await this.buildSnapshot();
        this.onSnapshot(snapshot);
        return snapshot;
    }

    private setModelStatus(modelId: string, status: MutableModelStatus): void {
        this.modelStatuses.set(modelId, status);
        this.onModelStatus({
            id: modelId,
            state: status.state,
            progress: status.progress,
            message: status.message,
        });
        void this.emitSnapshot();
    }

    private async performDownload(model: LocalModelDefinition, signal: AbortSignal): Promise<RuntimeSnapshot> {
        if (!isTrustedModelUrl(model.sourceUrl)) throw new Error("The pinned model source is not trusted.");
        const targetPath = this.modelFilePath(model);
        const temporaryPath = `${targetPath}.part`;
        let received = 0;
        try {
            const partial = await stat(temporaryPath);
            if (partial.isFile() && partial.size > 0 && partial.size < model.sizeBytes) {
                received = partial.size;
            } else {
                await rm(temporaryPath, { force: true });
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        this.setModelStatus(model.id, {
            state: "downloading",
            progress: Math.floor((received / model.sizeBytes) * 98),
            message: received > 0 ? "Resuming verified partial download" : `Connecting to ${model.repository}`,
        });
        this.log(
            "models",
            "info",
            `${received > 0 ? "Resuming" : "Downloading"} ${model.name} at byte ${received} of ${model.sizeBytes}.`,
        );
        const response = await fetch(model.sourceUrl, {
            method: "GET",
            redirect: "follow",
            signal,
            headers: received > 0 ? { "Range": `bytes=${received}-` } : {},
        });
        if (!response.ok || !response.body) throw new Error(`Model download failed (${response.status}).`);
        if (!isTrustedModelUrl(response.url)) throw new Error("The model source redirected to an untrusted host.");
        const contentLength = Number(response.headers.get("content-length") ?? 0);
        if (received > 0 && response.status === 200) {
            await rm(temporaryPath, { force: true });
            received = 0;
        } else if (received > 0) {
            const contentRange = response.headers.get("content-range") ?? "";
            const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
            if (
                response.status !== 206
                || !match
                || Number(match[1]) !== received
                || Number(match[3]) !== model.sizeBytes
            ) {
                throw new Error("The model source rejected a safe partial-download resume.");
            }
        }
        if (
            !Number.isSafeInteger(contentLength)
            || contentLength !== model.sizeBytes - received
        ) {
            throw new Error("The model source returned an unexpected content length.");
        }
        const filesystem = await statfs(this.modelsPath);
        if (filesystem.bavail * filesystem.bsize < model.sizeBytes - received + DOWNLOAD_SAFETY_MARGIN_BYTES) {
            throw new Error("Not enough free disk space for this model and the safety margin.");
        }
        const reader = response.body.getReader();
        const hash = createHash("sha256");
        if (received > 0) await this.hashFileInto(temporaryPath, hash);
        const handle = await open(temporaryPath, received > 0 ? "r+" : "wx", 0o600);
        let lastProgressAt = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (received + value.byteLength > model.sizeBytes) throw new Error("Model download exceeded its pinned size.");
                hash.update(value);
                let offset = 0;
                while (offset < value.byteLength) {
                    const result = await handle.write(value, offset, value.byteLength - offset, received + offset);
                    if (result.bytesWritten === 0) throw new Error("Model download write made no progress.");
                    offset += result.bytesWritten;
                }
                received += value.byteLength;
                const now = Date.now();
                if (now - lastProgressAt >= DOWNLOAD_PROGRESS_INTERVAL_MS || received === model.sizeBytes) {
                    lastProgressAt = now;
                    this.setModelStatus(model.id, {
                        state: "downloading",
                        progress: Math.min(98, Math.floor((received / model.sizeBytes) * 98)),
                        message: `${(received / 1024 ** 3).toFixed(2)} / ${(model.sizeBytes / 1024 ** 3).toFixed(2)} GB`,
                    });
                }
            }
            if (received !== model.sizeBytes) throw new Error("Model download was truncated.");
            await handle.sync();
        } catch (error) {
            this.setModelStatus(model.id, {
                state: "error",
                progress: Math.floor((received / model.sizeBytes) * 98),
                message: signal.aborted
                    ? "Download paused; the verified partial file was preserved"
                    : error instanceof Error ? error.message : "Model download failed",
                error: error instanceof Error ? error.message : "Model download failed",
            });
            throw error;
        } finally {
            await reader.cancel().catch(() => undefined);
            await handle.close();
        }
        this.setModelStatus(model.id, {
            state: "verifying",
            progress: 99,
            message: "Checking pinned SHA-256",
        });
        try {
            const digest = hash.digest("hex");
            if (digest !== model.sha256) {
                await rm(temporaryPath, { force: true });
                throw new Error("Model SHA-256 verification failed.");
            }
            await chmod(temporaryPath, 0o600);
            await rename(temporaryPath, targetPath);
            await writeJsonAtomically(this.modelManifestPath(model), {
                version: 1,
                modelId: model.id,
                repository: model.repository,
                fileName: model.fileName,
                sizeBytes: model.sizeBytes,
                sha256: model.sha256,
                verifiedAt: new Date().toISOString(),
                executionLocation: "local",
            });
            this.setModelStatus(model.id, {
                state: "installed",
                progress: 100,
                message: "Verified and installed",
            });
            this.log("models", "info", `${model.name} passed SHA-256 verification.`);
            return this.emitSnapshot();
        } catch (error) {
            const message = error instanceof Error ? error.message : "Model verification failed.";
            this.setModelStatus(model.id, {
                state: "error",
                progress: 0,
                message,
                error: message,
            });
            throw error;
        }
    }

    private async performDownloadWithRetries(
        model: LocalModelDefinition,
        signal: AbortSignal,
    ): Promise<RuntimeSnapshot> {
        let lastError: unknown;
        for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt += 1) {
            try {
                return await this.performDownload(model, signal);
            } catch (error) {
                lastError = error;
                if (signal.aborted || !isRetryableDownloadError(error) || attempt === DOWNLOAD_MAX_ATTEMPTS) {
                    throw error;
                }
                this.log(
                    "models",
                    "warning",
                    `${model.name} download was interrupted; retrying from the preserved partial file (${attempt + 1}/${DOWNLOAD_MAX_ATTEMPTS}).`,
                );
                this.setModelStatus(model.id, {
                    state: "downloading",
                    progress: this.modelStatuses.get(model.id)?.progress ?? 0,
                    message: `Connection interrupted · retrying ${attempt + 1}/${DOWNLOAD_MAX_ATTEMPTS}`,
                });
                await delay(attempt * 1_000);
            }
        }
        throw lastError instanceof Error ? lastError : new Error("Model download failed.");
    }

    private async canImportOllama(model: LocalModelDefinition): Promise<boolean> {
        const artifact = model.acceptedLocalArtifacts?.find((candidate) => candidate.source === "ollama");
        if (!artifact) return false;
        try {
            const manifestPath = path.join(homedir(), ".ollama", "models", "manifests", artifact.manifestPath);
            const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
                layers?: Array<{ mediaType?: string; digest?: string; size?: number }>;
            };
            return Boolean(manifest.layers?.some((layer) => (
                layer.mediaType === "application/vnd.ollama.image.model"
                && layer.digest === `sha256:${artifact.sha256}`
                && layer.size === artifact.sizeBytes
            )));
        } catch {
            return false;
        }
    }

    private async hashFile(filePath: string): Promise<string> {
        const hash = createHash("sha256");
        await this.hashFileInto(filePath, hash);
        return hash.digest("hex");
    }

    private async hashFileInto(filePath: string, hash: ReturnType<typeof createHash>): Promise<void> {
        for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
    }

    private async prepareWorkspaceToolTurn(
        server: ManagedServer,
        request: HermesRequest,
        model: LocalModelDefinition,
        messages: LlamaMessage[],
        signal: AbortSignal,
    ): Promise<{
        message: string;
        toolCalls: number;
        usage: {
            promptTokens: number;
            completionTokens: number;
            totalTokens: number;
        };
    }> {
        if (model.role !== "coder" && model.role !== "planner") {
            throw new Error("Workspace actions require Hermes Coder or Hermes Triage.");
        }
        this.emitHermes({
            requestId: request.requestId,
            type: "status",
            message: "Hermes is selecting bounded local workspace tools",
            modelId: request.modelId,
        });
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
            method: "POST",
            signal,
            headers: {
                "Authorization": `Bearer ${server.apiToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                model: request.modelId,
                stream: false,
                temperature: 0.1,
                max_tokens: 128,
                messages,
                tools: workspaceToolDefinitions,
                tool_choice: "required",
                parallel_tool_calls: true,
            }),
        });
        if (!response.ok) {
            const detail = await response.text().catch(() => "");
            throw new Error(`Local workspace planning failed (${response.status})${detail ? `: ${detail.slice(0, 240)}` : "."}`);
        }
        const payload = await response.json() as ToolPlanningResponse;
        const assistantMessage = payload.choices?.[0]?.message;
        const structuredToolCalls = assistantMessage?.tool_calls;
        const parsedToolCalls = Array.isArray(structuredToolCalls) && structuredToolCalls.length > 0
            ? structuredToolCalls
            : extractTextToolCalls(assistantMessage?.content);
        const toolCalls = parsedToolCalls.length > 0
            ? parsedToolCalls
            : inferDeterministicWorkspaceToolCall(request.prompt);
        if (toolCalls.length === 0) {
            throw new Error("Hermes did not select a local workspace tool for that action.");
        }
        if (toolCalls.length > 8) throw new Error("Hermes requested too many workspace actions at once.");
        const validatedCalls = toolCalls.map((toolCall) => {
            if (
                !toolCall
                || toolCall.type !== "function"
                || typeof toolCall.id !== "string"
                || typeof toolCall.function?.name !== "string"
                || typeof toolCall.function.arguments !== "string"
            ) {
                throw new Error("Hermes returned an invalid workspace tool call.");
            }
            return toolCall;
        });
        this.emitHermes({
            requestId: request.requestId,
            type: "status",
            message: `Executing ${validatedCalls.length} bounded local workspace action${validatedCalls.length === 1 ? "" : "s"}`,
            modelId: request.modelId,
        });
        const toolResults: string[] = [];
        for (const toolCall of validatedCalls) {
            let content: string;
            try {
                content = await this.workspaceTools.execute(toolCall);
                this.log("hermes", "info", `Executed local workspace tool ${toolCall.function.name}.`);
            } catch (error) {
                const message = error instanceof Error ? error.message : "Workspace action failed.";
                content = JSON.stringify({ ok: false, error: message });
                this.log("security", "warning", `Blocked workspace tool ${toolCall.function.name}: ${message}`);
            }
            toolResults.push(content);
        }
        return {
            message: toolResults.map(summarizeWorkspaceToolResult).join("\n"),
            toolCalls: validatedCalls.length,
            usage: {
                promptTokens: Number(payload.usage?.prompt_tokens ?? 0),
                completionTokens: Number(payload.usage?.completion_tokens ?? 0),
                totalTokens: Number(payload.usage?.total_tokens ?? 0),
            },
        };
    }

    private async spawnServer(model: LocalModelDefinition, embedding: boolean): Promise<ManagedServer> {
        if (!this.llamaServerPath) throw new Error("llama-server is unavailable.");
        const port = await freeLoopbackPort();
        const apiToken = randomBytes(32).toString("hex");
        const tokenPath = path.join(this.runtimePath, `${embedding ? "embedding" : "chat"}-${port}.token`);
        await writeFile(tokenPath, `${apiToken}\n`, { encoding: "utf8", mode: 0o600 });
        this.setModelStatus(model.id, {
            state: "loading",
            progress: 100,
            message: "Loading into unified memory",
        });
        const args = [
            "--model",
            this.modelFilePath(model),
            "--alias",
            model.id,
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--ctx-size",
            String(model.contextTokens),
            "--threads",
            "8",
            "--n-gpu-layers",
            "all",
            "--flash-attn",
            "on",
            "--metrics",
            "--no-ui",
            "--jinja",
            "--api-key-file",
            tokenPath,
            ...(embedding ? ["--embedding", "--pooling", "cls"] : []),
        ];
        const child = spawn(this.llamaServerPath, args, {
            cwd: this.runtimePath,
            env: {
                NODE_ENV: "production",
                PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
                TMPDIR: this.runtimePath,
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        const server: ManagedServer = {
            modelId: model.id,
            port,
            apiToken,
            tokenPath,
            process: child,
            state: "starting",
        };
        const label = embedding ? "embedding" : "chat";
        child.stdout?.on("data", (chunk: Buffer) => this.captureServerOutput(label, chunk));
        child.stderr?.on("data", (chunk: Buffer) => this.captureServerOutput(label, chunk));
        child.once("exit", (code, signal) => {
            void rm(tokenPath, { force: true });
            if (server.state !== "error" && code !== 0 && signal !== "SIGTERM") {
                server.state = "error";
                this.log("llama.cpp", "error", `${label} server exited (${code ?? signal ?? "unknown"}).`);
            }
            void this.emitSnapshot();
        });
        child.once("error", (error) => {
            server.state = "error";
            this.log("llama.cpp", "error", error.message);
        });
        await this.waitForServer(server).catch(async (error) => {
            server.state = "error";
            await this.stopManagedServer(server);
            this.setModelStatus(model.id, {
                state: "error",
                progress: 100,
                message: error instanceof Error ? error.message : "Model server failed to start",
                error: error instanceof Error ? error.message : "Model server failed to start",
            });
            throw error;
        });
        server.state = "ready";
        this.setModelStatus(model.id, {
            state: "running",
            progress: 100,
            message: `Running on 127.0.0.1:${port}`,
        });
        this.log("llama.cpp", "info", `${model.name} is ready on a private loopback port.`);
        return server;
    }

    private captureServerOutput(label: string, chunk: Buffer): void {
        const lines = chunk.toString("utf8")
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(-4);
        for (const line of lines) {
            const sanitized = line
                .replace(/[a-f0-9]{64}/gi, "[redacted-token]")
                .slice(0, 500);
            this.log("llama.cpp", "info", `${label}: ${sanitized}`);
        }
    }

    private async waitForServer(server: ManagedServer): Promise<void> {
        const startedAt = Date.now();
        while (Date.now() - startedAt < MODEL_START_TIMEOUT_MS) {
            if (server.process.exitCode !== null || server.state === "error") {
                throw new Error("llama.cpp exited before becoming ready.");
            }
            try {
                const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
                    headers: { "Authorization": `Bearer ${server.apiToken}` },
                    signal: AbortSignal.timeout(1_500),
                });
                if (response.ok) return;
            } catch {
                // Model loading can take tens of seconds; poll the private health endpoint.
            }
            await delay(300);
        }
        throw new Error("llama.cpp did not become ready before the startup deadline.");
    }

    private async stopManagedServer(server: ManagedServer | null): Promise<void> {
        if (!server) return;
        await rm(server.tokenPath, { force: true });
        if (server.process.exitCode !== null) return;
        server.process.kill("SIGTERM");
        const exited = await Promise.race([
            new Promise<boolean>((resolve) => server.process.once("exit", () => resolve(true))),
            delay(MODEL_STOP_TIMEOUT_MS).then(() => false),
        ]);
        if (!exited && server.process.exitCode === null) server.process.kill("SIGKILL");
    }

    private async consumeCompletionStream(
        response: Response,
        request: HermesRequest,
        startedAt: number,
        signal: AbortSignal,
    ): Promise<{
        message: string;
        usage: {
            promptTokens: number;
            completionTokens: number;
            totalTokens: number;
            elapsedMs: number;
        };
    }> {
        if (!response.body) throw new Error("Local inference returned no response stream.");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let message = "";
        let promptTokens = 0;
        let completionTokens = 0;
        let totalTokens = 0;
        try {
            while (true) {
                if (signal.aborted) throw new DOMException("Aborted", "AbortError");
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() ?? "";
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith("data:")) continue;
                    const data = trimmed.slice(5).trim();
                    if (!data || data === "[DONE]") continue;
                    const chunk = JSON.parse(data) as ChatCompletionChunk;
                    const token = chunk.choices?.[0]?.delta?.content
                        ?? chunk.choices?.[0]?.delta?.reasoning_content
                        ?? "";
                    if (token) {
                        message += token;
                        this.emitHermes({
                            requestId: request.requestId,
                            type: "token",
                            token,
                            modelId: request.modelId,
                        });
                    }
                    if (chunk.usage) {
                        promptTokens = Number(chunk.usage.prompt_tokens ?? promptTokens);
                        completionTokens = Number(chunk.usage.completion_tokens ?? completionTokens);
                        totalTokens = Number(chunk.usage.total_tokens ?? totalTokens);
                    }
                }
            }
        } finally {
            await reader.cancel().catch(() => undefined);
        }
        if (!message.trim()) throw new Error("The local model returned an empty response.");
        return {
            message,
            usage: {
                promptTokens,
                completionTokens,
                totalTokens: totalTokens || promptTokens + completionTokens,
                elapsedMs: Date.now() - startedAt,
            },
        };
    }

    private emitHermes(event: HermesStreamEvent): void {
        this.onHermesEvent(event);
    }

    private log(
        source: RuntimeLogEvent["source"],
        level: RuntimeLogEvent["level"],
        message: string,
    ): void {
        this.onLog({
            timestamp: new Date().toISOString(),
            source,
            level,
            message,
        });
    }
}
