import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
    constants as fsConstants,
    lstatSync,
    realpathSync,
    statSync,
} from "node:fs";
import {
    chmod,
    lstat,
    mkdir,
    open,
    readFile,
    readdir,
    realpath,
    rename,
    rm,
    stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentToolName } from "./contracts.js";

const MAX_ARGUMENT_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_PATH_CHARS = 1024;
const MAX_DIRECTORY_ENTRIES = 2_000;
const MAX_SEARCH_FILES = 20_000;
const MAX_SEARCH_RESULTS = 1_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;
const DEV_SERVER_START_TIMEOUT_MS = 30_000;
const DEV_SERVER_OUTPUT_BYTES = 64 * 1024;
const PROCESS_STOP_GRACE_MS = 750;
const SEARCH_IGNORED_DIRECTORIES = new Set([
    ".git",
    ".next",
    "dist",
    "node_modules",
    "release",
]);

export type AgentToolCall = {
    id: string;
    type: "function";
    function: {
        name: AgentToolName;
        arguments: string;
    };
};

export type AgentCommandRisk = {
    level: "medium" | "high";
    requiresApproval: boolean;
    sensitive: boolean;
    reasons: string[];
};

export type AgentToolExecutionOptions = {
    signal?: AbortSignal;
    onCommandOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
    hostAccess?: boolean;
};

type ToolArguments = Record<string, unknown>;

type CapturedProcessResult = {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    timedOut: boolean;
    durationMs: number;
};

type ResolvedProjectPath = {
    absolutePath: string;
    relativePath: string;
};

type ProjectRootIdentity = {
    canonicalPath: string;
    device: bigint;
    inode: bigint;
};

type ManagedProjectServer = {
    script: string;
    command: string;
    process: ChildProcess | null;
    pid: number;
    url: string | null;
};

function processIsAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}

function isLocalDevelopmentUrl(rawUrl: string): boolean {
    try {
        const url = new URL(rawUrl);
        return ["http:", "https:"].includes(url.protocol)
            && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
            && Boolean(url.port);
    } catch {
        return false;
    }
}

async function probeLocalDevelopmentUrl(rawUrl: string): Promise<boolean> {
    if (!isLocalDevelopmentUrl(rawUrl)) return false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1_500);
    try {
        const response = await fetch(rawUrl, {
            method: "GET",
            redirect: "manual",
            signal: controller.signal,
        });
        await response.body?.cancel();
        return true;
    } catch {
        return false;
    } finally {
        clearTimeout(timeout);
    }
}

const highRiskCommandPatterns: Array<{
    pattern: RegExp;
    reason: string;
    sensitive: boolean;
}> = [
    {
        pattern: /(^|[\s;&|])(?:sudo|doas|su|osascript|launchctl|systemctl)(?=$|[\s;&|])/i,
        reason: "requests elevated privileges or changes system state",
        sensitive: true,
    },
    {
        pattern: /(^|[\s;&|])(?:rm|rmdir|unlink|shred|dd|mkfs|diskutil|kill|pkill|killall)(?=$|[\s;&|])/i,
        reason: "can delete data, alter storage, or terminate processes",
        sensitive: true,
    },
    {
        pattern: /\bgit\s+(?:push|clean|reset\s+--hard|branch\s+-D|checkout\s+--)\b/i,
        reason: "can publish changes or destructively rewrite repository state",
        sensitive: true,
    },
    {
        pattern: /\bgit\s+(?:pull|fetch|clone)\b/i,
        reason: "can access a remote and change the local checkout",
        sensitive: false,
    },
    {
        pattern: /(^|[\s;&|])(?:curl|wget|ssh|scp|sftp|nc|ncat|telnet)(?=$|[\s;&|])/i,
        reason: "can access the network or transfer data",
        sensitive: true,
    },
    {
        pattern: /\b(?:npm|pnpm|yarn|bun|pip|pip3|gem|cargo|go)\s+(?:add|install|get|update|upgrade|publish)\b/i,
        reason: "can install software, run package hooks, or publish artifacts",
        sensitive: false,
    },
    {
        pattern: /(^|[\s;&|])(?:python3?|node|ruby|perl|php|bash|dash|fish|sh|zsh)\s+(?:-[a-z]*[ce]|--eval|--command)\b/i,
        reason: "can execute arbitrary interpreter or nested-shell code",
        sensitive: false,
    },
    {
        pattern: /(^|[\s;&|])(?:cp|mv|chmod|chown|chgrp|chflags|ln|truncate|install|tee|open)(?=$|[\s;&|])/i,
        reason: "can alter files, permissions, links, or launch external applications",
        sensitive: false,
    },
    {
        pattern: /(^|[\s;&|])(?:gh|aws|gcloud|az|kubectl|docker|podman|vercel|terraform)(?=$|[\s;&|])/i,
        reason: "can access remote infrastructure, credentials, or system services",
        sensitive: true,
    },
    {
        pattern: /(^|[\s;&|])find\b[\s\S]*\s-delete(?:\s|$)/i,
        reason: "can recursively delete matched files",
        sensitive: true,
    },
    {
        pattern: /(^|[\s;&|])(?:\.\.?\/|~\/|\$HOME\b|\/(?:Applications|Library|System|Users|Volumes|bin|dev|etc|opt|private|sbin|tmp|usr|var)\b)/,
        reason: "references a path outside the selected project boundary",
        sensitive: true,
    },
    {
        pattern: /(?:^|[^<])(?:>>?|<<?)\s*\S/,
        reason: "contains shell redirection that can read or replace files",
        sensitive: false,
    },
    {
        pattern: /(?:&&|\|\||;|\n|\r|\$\(|`)/,
        reason: "contains shell composition or command substitution",
        sensitive: false,
    },
];

export const agentToolDefinitions = [
    {
        type: "function",
        function: {
            name: "list_directory",
            description: "List one directory inside the selected local project.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Project-relative directory path. Use '.' for the root." },
                },
                required: ["path"],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "read_file",
            description: "Read a UTF-8 text file of at most 1 MB inside the selected local project.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Project-relative file path." },
                },
                required: ["path"],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "search_files",
            description: "Search UTF-8 project files for a literal text fragment.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Literal, case-sensitive text to find." },
                    path: { type: "string", description: "Optional project-relative directory or file path." },
                    maxResults: { type: "integer", minimum: 1, maximum: 1000 },
                },
                required: ["query"],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "create_directory",
            description: "Create a directory inside the selected local project.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Project-relative directory path." },
                },
                required: ["path"],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "write_file",
            description: "Atomically create or replace one UTF-8 project file and return SHA-256 evidence.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Project-relative file path." },
                    content: { type: "string", description: "Complete replacement content." },
                    expectedSha256: {
                        type: "string",
                        description: [
                            "Optional exact 64-character lowercase SHA-256 returned by read_file.",
                            "Omit this field when creating a new file or when the exact digest is unknown.",
                        ].join(" "),
                    },
                },
                required: ["path", "content"],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "apply_patch",
            description: "Replace one exact old text occurrence in one project file and return SHA-256 evidence.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "Project-relative file path." },
                    oldText: { type: "string", description: "Exact existing text. It must occur exactly once." },
                    newText: { type: "string", description: "Exact replacement text." },
                    expectedSha256: {
                        type: "string",
                        description: [
                            "Optional exact 64-character lowercase SHA-256 returned by read_file.",
                            "Omit this field when the exact digest is unknown.",
                        ].join(" "),
                    },
                },
                required: ["path", "oldText", "newText"],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "git_status",
            description: "Read concise Git repository status for the selected project.",
            parameters: {
                type: "object",
                properties: {},
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "git_diff",
            description: "Read a bounded Git diff for the selected project.",
            parameters: {
                type: "object",
                properties: {
                    staged: { type: "boolean", description: "Return the staged diff when true." },
                    path: { type: "string", description: "Optional project-relative path filter." },
                },
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "start_dev_server",
            description: [
                "Start one package script declared by the selected project and keep it running under Helios.",
                "Use this only when the user asks to run, start, serve, launch, or preview the existing project.",
                "Prefer dev, then start, serve, or preview according to package.json.",
                "This tool never writes project files and succeeds only after the server reports a local URL.",
            ].join(" "),
            parameters: {
                type: "object",
                properties: {
                    script: {
                        type: "string",
                        description: "Exact script name declared in package.json, such as dev, start, serve, or preview.",
                    },
                },
                required: ["script"],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "run_command",
            description: [
                "Run a bounded shell command on the user's computer.",
                "Ask and Project access run with a sanitized environment in the selected project.",
                "Full Access runs as the signed-in user with their inherited environment and may use any local working directory.",
                "Normal project checks run directly; policy requests approval only for risky or sensitive actions.",
                "For verification, prefer the project's declared test, lint, build, or static-check command.",
                "Commands do not receive an interactive terminal, but Full Access may launch desktop applications.",
            ].join(" "),
            parameters: {
                type: "object",
                properties: {
                    command: { type: "string", description: "Shell command to run." },
                    cwd: {
                        type: "string",
                        description: "Optional working directory. Full Access accepts absolute or project-relative local paths.",
                    },
                    timeoutMs: { type: "integer", minimum: 100, maximum: MAX_COMMAND_TIMEOUT_MS },
                },
                required: ["command"],
                additionalProperties: false,
            },
        },
    },
] as const;

function abortError(): Error {
    const error = new Error("Agent tool execution was cancelled.");
    error.name = "AbortError";
    return error;
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortError();
}

function parseArguments(rawArguments: string): ToolArguments {
    if (Buffer.byteLength(rawArguments, "utf8") > MAX_ARGUMENT_BYTES) {
        throw new Error("Agent tool arguments are limited to 1 MB.");
    }
    let value: unknown;
    try {
        value = JSON.parse(rawArguments) as unknown;
    } catch {
        throw new Error("Agent tool arguments must be valid JSON.");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Agent tool arguments must be an object.");
    }
    return value as ToolArguments;
}

function requiredString(argumentsObject: ToolArguments, key: string): string {
    const value = argumentsObject[key];
    if (typeof value !== "string") throw new Error(`Agent tool argument '${key}' must be a string.`);
    return value;
}

function optionalString(argumentsObject: ToolArguments, key: string): string | undefined {
    const value = argumentsObject[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw new Error(`Agent tool argument '${key}' must be a string.`);
    return value;
}

function optionalBoolean(argumentsObject: ToolArguments, key: string): boolean | undefined {
    const value = argumentsObject[key];
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw new Error(`Agent tool argument '${key}' must be a boolean.`);
    return value;
}

function boundedInteger(
    argumentsObject: ToolArguments,
    key: string,
    defaultValue: number,
    minimum: number,
    maximum: number,
): number {
    const value = argumentsObject[key];
    if (value === undefined) return defaultValue;
    if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
        throw new Error(`Agent tool argument '${key}' must be an integer from ${minimum} to ${maximum}.`);
    }
    return Number(value);
}

function validateExpectedSha256(value: string | undefined): void {
    if (value !== undefined && !/^[a-f0-9]{64}$/.test(value)) {
        throw new Error("Expected SHA-256 must be a lowercase hexadecimal digest.");
    }
}

function hashBuffer(value: Buffer | string): string {
    return createHash("sha256").update(value).digest("hex");
}

function utf8ByteLength(value: string): number {
    return Buffer.byteLength(value, "utf8");
}

function ensureBoundedUtf8(value: string, label: string): void {
    if (utf8ByteLength(value) > MAX_FILE_BYTES) throw new Error(`${label} is limited to 1 MB.`);
}

function isLikelyBinary(value: Buffer): boolean {
    const sampleLength = Math.min(value.length, 8_192);
    for (let index = 0; index < sampleLength; index += 1) {
        if (value[index] === 0) return true;
    }
    return false;
}

function safeEnvironment(): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {
        CI: "1",
        GIT_ASKPASS: "/usr/bin/false",
        GIT_PAGER: "cat",
        GIT_TERMINAL_PROMPT: "0",
        LANG: process.env.LANG ?? "en_US.UTF-8",
        LC_ALL: process.env.LC_ALL ?? process.env.LANG ?? "en_US.UTF-8",
        NODE_ENV: "production",
        NO_COLOR: "1",
        PAGER: "cat",
        PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        SSH_ASKPASS: "/usr/bin/false",
        TERM: "dumb",
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
    };
    if (process.env.HOME) environment.HOME = process.env.HOME;
    if (process.env.LOGNAME) environment.LOGNAME = process.env.LOGNAME;
    if (process.env.USER) environment.USER = process.env.USER;
    return environment;
}

function safeGitEnvironment(projectRoot: string): NodeJS.ProcessEnv {
    return {
        ...safeEnvironment(),
        GIT_CEILING_DIRECTORIES: path.dirname(projectRoot),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_DISCOVERY_ACROSS_FILESYSTEM: "0",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_ATTR_NOSYSTEM: "1",
    };
}

function hardenedGitArguments(projectRoot: string): string[] {
    return [
        "--no-optional-locks",
        "--literal-pathspecs",
        "-c",
        "core.attributesFile=/dev/null",
        "-c",
        "core.excludesFile=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "submodule.recurse=false",
        "-C",
        projectRoot,
    ];
}

function processShell(): { executable: string; args: (command: string) => string[] } {
    if (process.platform === "darwin") {
        return { executable: "/bin/zsh", args: (command) => ["-f", "-c", command] };
    }
    if (process.platform === "win32") {
        return {
            executable: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
            args: (command) => ["/d", "/s", "/c", command],
        };
    }
    return { executable: "/bin/sh", args: (command) => ["-c", command] };
}

function terminateProcessTree(child: ChildProcess, force = false): void {
    if (!child.pid || child.exitCode !== null) return;
    const signal: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
    try {
        if (process.platform === "win32") {
            child.kill(signal);
        } else {
            process.kill(-child.pid, signal);
        }
    } catch {
        child.kill(signal);
    }
}

async function captureProcess(
    executable: string,
    args: string[],
    cwd: string,
    options: {
        signal?: AbortSignal;
        timeoutMs: number;
        allowedExitCodes?: number[];
        onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
        environment?: NodeJS.ProcessEnv;
    },
): Promise<CapturedProcessResult> {
    throwIfAborted(options.signal);
    const startedAt = Date.now();
    const child = spawn(executable, args, {
        cwd,
        detached: process.platform !== "win32",
        env: options.environment ?? safeEnvironment(),
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;

    const append = (stream: "stdout" | "stderr", chunk: Buffer): void => {
        options.onOutput?.(stream, chunk.toString("utf8"));
        const remaining = MAX_OUTPUT_BYTES - totalBytes;
        if (remaining > 0) {
            const accepted = chunk.subarray(0, remaining);
            if (stream === "stdout") {
                stdout = Buffer.concat([stdout, accepted]);
            } else {
                stderr = Buffer.concat([stderr, accepted]);
            }
            totalBytes += accepted.length;
        }
        if (chunk.length > remaining && !truncated) {
            truncated = true;
            terminateProcessTree(child);
            forceTimer = setTimeout(() => terminateProcessTree(child, true), PROCESS_STOP_GRACE_MS);
        }
    };

    child.stdout?.on("data", (chunk: Buffer) => append("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => append("stderr", chunk));

    const timeout = setTimeout(() => {
        timedOut = true;
        terminateProcessTree(child);
        forceTimer = setTimeout(() => terminateProcessTree(child, true), PROCESS_STOP_GRACE_MS);
    }, options.timeoutMs);
    const handleAbort = (): void => {
        terminateProcessTree(child);
        forceTimer = setTimeout(() => terminateProcessTree(child, true), PROCESS_STOP_GRACE_MS);
    };
    options.signal?.addEventListener("abort", handleAbort, { once: true });

    return new Promise<CapturedProcessResult>((resolve, reject) => {
        const cleanup = (): void => {
            clearTimeout(timeout);
            if (forceTimer) clearTimeout(forceTimer);
            options.signal?.removeEventListener("abort", handleAbort);
        };
        const finish = (
            error: Error | null,
            exitCode: number | null,
            signal: NodeJS.Signals | null,
        ): void => {
            if (settled) return;
            settled = true;
            cleanup();
            if (options.signal?.aborted) {
                reject(abortError());
                return;
            }
            if (error) {
                reject(error);
                return;
            }
            const allowedExitCodes = options.allowedExitCodes ?? [0];
            if (exitCode !== null && !allowedExitCodes.includes(exitCode)) {
                resolve({
                    exitCode,
                    signal,
                    stdout: stdout.toString("utf8"),
                    stderr: stderr.toString("utf8"),
                    truncated,
                    timedOut,
                    durationMs: Date.now() - startedAt,
                });
                return;
            }
            resolve({
                exitCode,
                signal,
                stdout: stdout.toString("utf8"),
                stderr: stderr.toString("utf8"),
                truncated,
                timedOut,
                durationMs: Date.now() - startedAt,
            });
        };
        child.once("error", (error) => finish(error, null, null));
        child.once("close", (exitCode, signal) => finish(null, exitCode, signal));
    });
}

export function classifyAgentCommandRisk(command: string): AgentCommandRisk {
    const normalizedCommand = command.replace(/(["'])\1/g, "");
    const matches = highRiskCommandPatterns.filter(({ pattern }) => pattern.test(normalizedCommand));
    const reasons = matches.map(({ reason }) => reason);
    return {
        level: matches.length > 0 ? "high" : "medium",
        requiresApproval: matches.length > 0,
        sensitive: matches.some((match) => match.sensitive),
        reasons: reasons.length > 0
            ? [...new Set(reasons)]
            : ["runs a bounded command in the selected project"],
    };
}

export class LocalAgentTools {
    private readonly projectRoot: string;
    private readonly projectRootIdentity: ProjectRootIdentity;
    private devServer: ManagedProjectServer | null = null;

    constructor(projectRoot: string) {
        this.projectRoot = path.resolve(projectRoot);
        let rootDetails: ReturnType<typeof lstatSync>;
        try {
            rootDetails = lstatSync(this.projectRoot, { bigint: true });
        } catch {
            throw new Error("The selected project root is unavailable.");
        }
        if (rootDetails.isSymbolicLink() || !rootDetails.isDirectory()) {
            throw new Error("The selected project root must be a real directory, not a symbolic link.");
        }
        const canonicalPath = realpathSync(this.projectRoot);
        const canonicalDetails = statSync(canonicalPath, { bigint: true });
        this.projectRootIdentity = {
            canonicalPath,
            device: canonicalDetails.dev,
            inode: canonicalDetails.ino,
        };
    }

    getProjectRoot(): string {
        return this.projectRoot;
    }

    assertProjectAccess(): void {
        this.assertProjectRootIdentity();
    }

    async execute(toolCall: AgentToolCall, options: AgentToolExecutionOptions = {}): Promise<string> {
        throwIfAborted(options.signal);
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(toolCall.id)) {
            throw new Error("Invalid agent tool-call identifier.");
        }
        if (toolCall.type !== "function") throw new Error("Invalid agent tool-call type.");
        const argumentsObject = parseArguments(toolCall.function.arguments);
        switch (toolCall.function.name) {
            case "list_directory":
                return this.listDirectory(requiredString(argumentsObject, "path"), options.signal);
            case "read_file":
                return this.readTextFile(requiredString(argumentsObject, "path"), options.signal);
            case "search_files":
                return this.searchFiles(argumentsObject, options.signal);
            case "create_directory":
                return this.createDirectory(requiredString(argumentsObject, "path"), options.signal);
            case "write_file":
                return this.writeTextFile(argumentsObject, options.signal);
            case "apply_patch":
                return this.applyExactPatch(argumentsObject, options.signal);
            case "git_status":
                return this.gitStatus(options);
            case "git_diff":
                return this.gitDiff(argumentsObject, options);
            case "start_dev_server":
                return this.startDevServer(argumentsObject, options);
            case "run_command":
                return this.runCommand(argumentsObject, options);
            default:
                throw new Error("Hermes requested an unsupported agent tool.");
        }
    }

    async shutdown(): Promise<void> {
        const server = this.devServer;
        this.devServer = null;
        if (!server) return;
        if (!server.process) {
            if (!processIsAlive(server.pid)) return;
            try {
                process.kill(process.platform === "win32" ? server.pid : -server.pid, "SIGINT");
            } catch {
                // The final liveness check below is authoritative.
            }
            const deadline = Date.now() + 2_000;
            while (processIsAlive(server.pid) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
            if (processIsAlive(server.pid)) {
                try {
                    process.kill(process.platform === "win32" ? server.pid : -server.pid, "SIGKILL");
                } catch {
                    // The process may have exited between the liveness check and signal.
                }
            }
            await this.removeStaleAstroServerState(server.pid);
            return;
        }
        const foregroundProcess = server.process;
        if (foregroundProcess.exitCode !== null) return;
        terminateProcessTree(foregroundProcess);
        await new Promise<void>((resolve) => {
            let settled = false;
            const finish = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(forceTimer);
                resolve();
            };
            const forceTimer = setTimeout(() => {
                terminateProcessTree(foregroundProcess, true);
                finish();
            }, PROCESS_STOP_GRACE_MS);
            foregroundProcess.once("close", finish);
        });
    }

    private assertProjectRootIdentity(): void {
        try {
            const rootDetails = lstatSync(this.projectRoot, { bigint: true });
            if (rootDetails.isSymbolicLink() || !rootDetails.isDirectory()) {
                throw new Error("changed");
            }
            const canonicalPath = realpathSync(this.projectRoot);
            const canonicalDetails = statSync(canonicalPath, { bigint: true });
            if (
                canonicalPath !== this.projectRootIdentity.canonicalPath
                || canonicalDetails.dev !== this.projectRootIdentity.device
                || canonicalDetails.ino !== this.projectRootIdentity.inode
            ) {
                throw new Error("changed");
            }
        } catch {
            throw new Error("The selected project root changed after access was granted.");
        }
    }

    private async canonicalProjectRoot(): Promise<string> {
        this.assertProjectRootIdentity();
        return this.projectRootIdentity.canonicalPath;
    }

    private resolveRelativePath(rawPath: string, allowRoot = false): ResolvedProjectPath {
        const value = rawPath.trim();
        if (
            value.length === 0
            || value.length > MAX_PATH_CHARS
            || value.includes("\0")
            || path.isAbsolute(value)
        ) {
            throw new Error("Project paths must be short, relative paths.");
        }
        const absolutePath = path.resolve(this.projectRoot, value);
        const relativePath = path.relative(this.projectRoot, absolutePath);
        if (
            relativePath === ".."
            || relativePath.startsWith(`..${path.sep}`)
            || path.isAbsolute(relativePath)
            || (!allowRoot && relativePath.length === 0)
        ) {
            throw new Error("Project path traversal is blocked.");
        }
        return {
            absolutePath,
            relativePath: relativePath || ".",
        };
    }

    private async assertNoSymlinkComponents(targetPath: string): Promise<void> {
        this.assertProjectRootIdentity();
        const relativePath = path.relative(this.projectRoot, targetPath);
        let cursor = this.projectRoot;
        for (const segment of relativePath.split(path.sep).filter(Boolean)) {
            cursor = path.join(cursor, segment);
            try {
                const details = await lstat(cursor);
                if (details.isSymbolicLink()) throw new Error("Symbolic links are blocked for agent tools.");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
                throw error;
            }
        }
    }

    private async assertResolvedInsideProject(targetPath: string): Promise<void> {
        const canonicalRoot = await this.canonicalProjectRoot();
        const canonicalTarget = await realpath(targetPath);
        const relativePath = path.relative(canonicalRoot, canonicalTarget);
        if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
            throw new Error("Resolved project path escaped the selected root.");
        }
    }

    private async readBoundedFile(target: ResolvedProjectPath, signal?: AbortSignal): Promise<Buffer> {
        throwIfAborted(signal);
        await this.assertNoSymlinkComponents(target.absolutePath);
        const handle = await open(
            target.absolutePath,
            fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
        );
        try {
            const details = await handle.stat();
            if (!details.isFile()) throw new Error("The requested project path is not a file.");
            if (details.size > MAX_FILE_BYTES) throw new Error("Project files are limited to 1 MB per tool call.");
            await this.assertResolvedInsideProject(target.absolutePath);
            throwIfAborted(signal);
            const value = await handle.readFile();
            if (isLikelyBinary(value)) throw new Error("Binary project files cannot be read as text.");
            return value;
        } finally {
            await handle.close();
        }
    }

    private async listDirectory(rawPath: string, signal?: AbortSignal): Promise<string> {
        const target = this.resolveRelativePath(rawPath, true);
        throwIfAborted(signal);
        await this.assertNoSymlinkComponents(target.absolutePath);
        await this.assertResolvedInsideProject(target.absolutePath);
        const entries = await readdir(target.absolutePath, { withFileTypes: true });
        throwIfAborted(signal);
        const visibleEntries = entries
            .slice(0, MAX_DIRECTORY_ENTRIES)
            .map((entry) => ({
                name: entry.name,
                type: entry.isDirectory()
                    ? "directory"
                    : entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "other",
            }));
        return JSON.stringify({
            ok: true,
            action: "listed_directory",
            path: target.relativePath,
            entries: visibleEntries,
            truncated: entries.length > MAX_DIRECTORY_ENTRIES,
        });
    }

    private async readTextFile(rawPath: string, signal?: AbortSignal): Promise<string> {
        const target = this.resolveRelativePath(rawPath);
        const value = await this.readBoundedFile(target, signal);
        return JSON.stringify({
            ok: true,
            action: "read_file",
            path: target.relativePath,
            bytes: value.length,
            sha256: hashBuffer(value),
            content: value.toString("utf8"),
        });
    }

    private async searchFiles(argumentsObject: ToolArguments, signal?: AbortSignal): Promise<string> {
        const query = requiredString(argumentsObject, "query");
        if (query.length === 0 || utf8ByteLength(query) > 4_096) {
            throw new Error("Search query length is invalid.");
        }
        const rawSearchPath = optionalString(argumentsObject, "path") ?? ".";
        const maxResults = boundedInteger(
            argumentsObject,
            "maxResults",
            200,
            1,
            MAX_SEARCH_RESULTS,
        );
        const searchRoot = this.resolveRelativePath(rawSearchPath, true);
        await this.assertNoSymlinkComponents(searchRoot.absolutePath);
        await this.assertResolvedInsideProject(searchRoot.absolutePath);
        const rootDetails = await stat(searchRoot.absolutePath);
        const pending = [searchRoot.absolutePath];
        const matches: Array<{ path: string; line: number; text: string }> = [];
        let scannedFiles = 0;
        let skippedFiles = 0;
        let outputBytes = 0;

        if (rootDetails.isFile()) pending.splice(0, 1, path.dirname(searchRoot.absolutePath));
        while (pending.length > 0 && matches.length < maxResults && scannedFiles < MAX_SEARCH_FILES) {
            throwIfAborted(signal);
            const currentDirectory = pending.pop();
            if (!currentDirectory) break;
            const entries = await readdir(currentDirectory, { withFileTypes: true });
            for (const entry of entries) {
                throwIfAborted(signal);
                const absolutePath = path.join(currentDirectory, entry.name);
                if (entry.isSymbolicLink()) continue;
                if (entry.isDirectory()) {
                    if (!SEARCH_IGNORED_DIRECTORIES.has(entry.name)) pending.push(absolutePath);
                    continue;
                }
                if (!entry.isFile()) continue;
                if (rootDetails.isFile() && absolutePath !== searchRoot.absolutePath) continue;
                scannedFiles += 1;
                let details: Awaited<ReturnType<typeof stat>>;
                try {
                    details = await stat(absolutePath);
                } catch {
                    skippedFiles += 1;
                    continue;
                }
                if (details.size > MAX_FILE_BYTES) {
                    skippedFiles += 1;
                    continue;
                }
                const relativePath = path.relative(this.projectRoot, absolutePath);
                let value: Buffer;
                try {
                    value = await this.readBoundedFile({
                        absolutePath,
                        relativePath,
                    }, signal);
                } catch {
                    skippedFiles += 1;
                    continue;
                }
                const lines = value.toString("utf8").split(/\r?\n/);
                for (let index = 0; index < lines.length; index += 1) {
                    const line = lines[index] ?? "";
                    if (!line.includes(query)) continue;
                    const match = {
                        path: relativePath,
                        line: index + 1,
                        text: line.slice(0, 2_000),
                    };
                    const matchBytes = utf8ByteLength(JSON.stringify(match));
                    if (outputBytes + matchBytes > MAX_OUTPUT_BYTES) {
                        return JSON.stringify({
                            ok: true,
                            action: "searched_files",
                            query,
                            path: searchRoot.relativePath,
                            matches,
                            scannedFiles,
                            skippedFiles,
                            truncated: true,
                        });
                    }
                    matches.push(match);
                    outputBytes += matchBytes;
                    if (matches.length >= maxResults) break;
                }
                if (matches.length >= maxResults || scannedFiles >= MAX_SEARCH_FILES) break;
            }
        }
        return JSON.stringify({
            ok: true,
            action: "searched_files",
            query,
            path: searchRoot.relativePath,
            matches,
            scannedFiles,
            skippedFiles,
            truncated: matches.length >= maxResults || scannedFiles >= MAX_SEARCH_FILES,
        });
    }

    private async createDirectory(rawPath: string, signal?: AbortSignal): Promise<string> {
        const target = this.resolveRelativePath(rawPath);
        throwIfAborted(signal);
        await this.assertNoSymlinkComponents(target.absolutePath);
        const createdPath = await mkdir(target.absolutePath, { recursive: true, mode: 0o700 });
        await this.assertResolvedInsideProject(target.absolutePath);
        throwIfAborted(signal);
        return JSON.stringify({
            ok: true,
            action: "created_directory",
            path: target.relativePath,
            created: createdPath !== undefined,
        });
    }

    private async atomicWrite(
        target: ResolvedProjectPath,
        content: string,
        expectedSha256: string | undefined,
        signal?: AbortSignal,
    ): Promise<{
        beforeSha256: string | null;
        afterSha256: string;
        bytes: number;
        created: boolean;
    }> {
        ensureBoundedUtf8(content, "Project file content");
        validateExpectedSha256(expectedSha256);
        throwIfAborted(signal);
        const parentPath = path.dirname(target.absolutePath);
        await this.assertNoSymlinkComponents(parentPath);
        await mkdir(parentPath, { recursive: true, mode: 0o700 });
        await this.assertResolvedInsideProject(parentPath);
        let beforeSha256: string | null = null;
        let existingMode = 0o600;
        let created = true;
        try {
            const existing = await lstat(target.absolutePath);
            if (existing.isSymbolicLink()) throw new Error("Symbolic-link writes are blocked.");
            if (!existing.isFile()) throw new Error("The requested write target is not a regular file.");
            const before = await this.readBoundedFile(target, signal);
            beforeSha256 = hashBuffer(before);
            existingMode = existing.mode & 0o777;
            created = false;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (expectedSha256 !== undefined && beforeSha256 !== expectedSha256) {
            throw new Error("The project file changed since it was inspected.");
        }
        throwIfAborted(signal);
        const temporaryPath = path.join(
            parentPath,
            `.${path.basename(target.absolutePath)}.${randomBytes(12).toString("hex")}.helios-tmp`,
        );
        const handle = await open(
            temporaryPath,
            fsConstants.O_WRONLY
                | fsConstants.O_CREAT
                | fsConstants.O_EXCL
                | fsConstants.O_NOFOLLOW,
            existingMode,
        );
        try {
            await handle.writeFile(content, "utf8");
            await handle.sync();
        } catch (error) {
            await rm(temporaryPath, { force: true });
            throw error;
        } finally {
            await handle.close();
        }
        try {
            throwIfAborted(signal);
            await this.assertNoSymlinkComponents(parentPath);
            await this.assertResolvedInsideProject(parentPath);
            if (!created) {
                const current = await this.readBoundedFile(target, signal);
                if (hashBuffer(current) !== beforeSha256) {
                    throw new Error("The project file changed before the atomic replacement.");
                }
            } else {
                try {
                    await lstat(target.absolutePath);
                    throw new Error("The project file appeared before the atomic creation.");
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                }
            }
            await rename(temporaryPath, target.absolutePath);
            await chmod(target.absolutePath, existingMode);
        } catch (error) {
            await rm(temporaryPath, { force: true });
            throw error;
        }
        const afterSha256 = hashBuffer(content);
        return {
            beforeSha256,
            afterSha256,
            bytes: utf8ByteLength(content),
            created,
        };
    }

    private async writeTextFile(argumentsObject: ToolArguments, signal?: AbortSignal): Promise<string> {
        const target = this.resolveRelativePath(requiredString(argumentsObject, "path"));
        const content = requiredString(argumentsObject, "content");
        const expectedSha256 = optionalString(argumentsObject, "expectedSha256");
        const evidence = await this.atomicWrite(target, content, expectedSha256, signal);
        return JSON.stringify({
            ok: true,
            action: "wrote_file",
            path: target.relativePath,
            ...evidence,
        });
    }

    private async applyExactPatch(argumentsObject: ToolArguments, signal?: AbortSignal): Promise<string> {
        const target = this.resolveRelativePath(requiredString(argumentsObject, "path"));
        const oldText = requiredString(argumentsObject, "oldText");
        const newText = requiredString(argumentsObject, "newText");
        const expectedSha256 = optionalString(argumentsObject, "expectedSha256");
        if (oldText.length === 0) throw new Error("Patch oldText cannot be empty.");
        ensureBoundedUtf8(oldText, "Patch oldText");
        ensureBoundedUtf8(newText, "Patch newText");
        validateExpectedSha256(expectedSha256);
        const current = await this.readBoundedFile(target, signal);
        const currentText = current.toString("utf8");
        const beforeSha256 = hashBuffer(current);
        if (expectedSha256 !== undefined && beforeSha256 !== expectedSha256) {
            throw new Error("The project file changed since it was inspected.");
        }
        const firstIndex = currentText.indexOf(oldText);
        if (firstIndex < 0) throw new Error("Patch oldText was not found in the project file.");
        if (currentText.indexOf(oldText, firstIndex + oldText.length) >= 0) {
            throw new Error("Patch oldText must identify exactly one occurrence.");
        }
        const updated = `${currentText.slice(0, firstIndex)}${newText}${currentText.slice(firstIndex + oldText.length)}`;
        const evidence = await this.atomicWrite(target, updated, beforeSha256, signal);
        return JSON.stringify({
            ok: true,
            action: "applied_patch",
            path: target.relativePath,
            replacedBytes: utf8ByteLength(oldText),
            insertedBytes: utf8ByteLength(newText),
            ...evidence,
        });
    }

    private async gitStatus(options: AgentToolExecutionOptions): Promise<string> {
        if (!(await this.assertExactGitWorktree(options.signal))) {
            return JSON.stringify({
                ok: true,
                action: "git_status",
                isRepository: false,
                message: "The selected project is not a Git repository.",
                stdout: "",
                stderr: "",
            });
        }
        const result = await captureProcess(
            "/usr/bin/git",
            [
                ...hardenedGitArguments(this.projectRoot),
                "status",
                "--short",
                "--branch",
                "--untracked-files=all",
                "--ignore-submodules=all",
            ],
            this.projectRoot,
            {
                signal: options.signal,
                timeoutMs: 30_000,
                onOutput: options.onCommandOutput,
                environment: safeGitEnvironment(this.projectRoot),
            },
        );
        return JSON.stringify({
            ok: result.exitCode === 0 && !result.timedOut && !result.truncated,
            action: "git_status",
            ...result,
        });
    }

    private async gitDiff(
        argumentsObject: ToolArguments,
        options: AgentToolExecutionOptions,
    ): Promise<string> {
        const staged = optionalBoolean(argumentsObject, "staged") ?? false;
        const rawPath = optionalString(argumentsObject, "path");
        let relativePath: string | undefined;
        if (rawPath !== undefined) {
            const target = this.resolveRelativePath(rawPath, true);
            await this.assertNoSymlinkComponents(target.absolutePath);
            relativePath = target.relativePath;
        }
        if (!(await this.assertExactGitWorktree(options.signal))) {
            return JSON.stringify({
                ok: true,
                action: "git_diff",
                isRepository: false,
                staged,
                ...(relativePath ? { path: relativePath } : {}),
                message: "The selected project is not a Git repository.",
                stdout: "",
                stderr: "",
            });
        }
        const args = [
            ...hardenedGitArguments(this.projectRoot),
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=all",
            ...(staged ? ["--cached"] : []),
        ];
        if (relativePath) args.push("--", relativePath);
        const result = await captureProcess(
            "/usr/bin/git",
            args,
            this.projectRoot,
            {
                signal: options.signal,
                timeoutMs: 30_000,
                onOutput: options.onCommandOutput,
                environment: safeGitEnvironment(this.projectRoot),
            },
        );
        return JSON.stringify({
            ok: result.exitCode === 0 && !result.timedOut && !result.truncated,
            action: "git_diff",
            staged,
            ...(relativePath ? { path: relativePath } : {}),
            ...result,
        });
    }

    private async assertExactGitWorktree(signal?: AbortSignal): Promise<boolean> {
        this.assertProjectRootIdentity();
        const result = await captureProcess(
            "/usr/bin/git",
            [
                ...hardenedGitArguments(this.projectRoot),
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
            ],
            this.projectRoot,
            {
                signal,
                timeoutMs: 10_000,
                environment: safeGitEnvironment(this.projectRoot),
            },
        );
        if (result.timedOut || result.truncated || result.exitCode === null) {
            throw new Error("The selected project is not a valid isolated Git worktree.");
        }
        if (result.exitCode !== 0) {
            try {
                await lstat(path.join(this.projectRoot, ".git"));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
                throw error;
            }
            throw new Error("The selected project is not a valid isolated Git worktree.");
        }
        const lines = result.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        if (lines.length !== 1 || path.isAbsolute(lines[0] ?? "") === false) {
            throw new Error("Git returned an invalid worktree path.");
        }
        let canonicalWorktree: string;
        try {
            canonicalWorktree = await realpath(lines[0] ?? "");
        } catch {
            throw new Error("Git returned an unavailable worktree path.");
        }
        this.assertProjectRootIdentity();
        if (canonicalWorktree !== this.projectRootIdentity.canonicalPath) {
            throw new Error("Git worktree access outside the selected project is blocked.");
        }
        const executableConfiguration = await captureProcess(
            "/usr/bin/git",
            [
                ...hardenedGitArguments(this.projectRoot),
                "config",
                "--includes",
                "--get-regexp",
                "^(filter\\..*\\.(clean|smudge|process)|diff\\..*\\.(command|textconv))$",
            ],
            this.projectRoot,
            {
                signal,
                timeoutMs: 10_000,
                environment: safeGitEnvironment(this.projectRoot),
                allowedExitCodes: [0, 1],
            },
        );
        if (
            executableConfiguration.timedOut
            || executableConfiguration.truncated
            || executableConfiguration.exitCode === null
            || ![0, 1].includes(executableConfiguration.exitCode)
        ) {
            throw new Error("Git executable-configuration validation failed.");
        }
        if (executableConfiguration.exitCode === 0) {
            throw new Error("Executable Git filters and diff drivers are blocked for agent tools.");
        }
        return true;
    }

    private async runCommand(
        argumentsObject: ToolArguments,
        options: AgentToolExecutionOptions,
    ): Promise<string> {
        const hostAccess = options.hostAccess === true;
        const requestedCwd = optionalString(argumentsObject, "cwd")?.trim();
        if (requestedCwd && !hostAccess) {
            throw new Error("A custom command working directory requires Full Access.");
        }
        if (!hostAccess || !requestedCwd) this.assertProjectRootIdentity();
        const command = requiredString(argumentsObject, "command").trim();
        if (command.length === 0 || command.length > 16_384 || command.includes("\0")) {
            throw new Error("Command length is invalid.");
        }
        let commandCwd = this.projectRoot;
        if (requestedCwd) {
            if (requestedCwd.includes("\0") || requestedCwd.length > MAX_PATH_CHARS) {
                throw new Error("Command working directory is invalid.");
            }
            const candidateCwd = path.isAbsolute(requestedCwd)
                ? requestedCwd
                : path.resolve(this.projectRoot, requestedCwd);
            commandCwd = await realpath(candidateCwd);
            const cwdDetails = await stat(commandCwd);
            if (!cwdDetails.isDirectory()) {
                throw new Error("Command working directory must be a local directory.");
            }
        }
        const timeoutMs = boundedInteger(
            argumentsObject,
            "timeoutMs",
            DEFAULT_COMMAND_TIMEOUT_MS,
            100,
            MAX_COMMAND_TIMEOUT_MS,
        );
        const risk = classifyAgentCommandRisk(command);
        const shell = processShell();
        const result = await captureProcess(
            shell.executable,
            shell.args(command),
            commandCwd,
            {
                signal: options.signal,
                timeoutMs,
                onOutput: options.onCommandOutput,
                environment: hostAccess ? { ...process.env } : safeEnvironment(),
            },
        );
        return JSON.stringify({
            ok: result.exitCode === 0 && !result.timedOut && !result.truncated,
            action: "ran_command",
            command,
            cwd: commandCwd,
            scope: hostAccess ? "host" : "project",
            risk,
            ...result,
        });
    }

    private async startDevServer(
        argumentsObject: ToolArguments,
        options: AgentToolExecutionOptions,
    ): Promise<string> {
        this.assertProjectRootIdentity();
        const script = requiredString(argumentsObject, "script").trim();
        if (!/^[a-zA-Z0-9:_-]{1,128}$/.test(script)) {
            throw new Error("Development script names may contain only letters, numbers, colons, underscores, and hyphens.");
        }
        const manifestPath = path.join(this.projectRoot, "package.json");
        await this.assertNoSymlinkComponents(manifestPath);
        await this.assertResolvedInsideProject(manifestPath);
        const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
            scripts?: Record<string, unknown>;
        };
        if (
            !manifest.scripts
            || typeof manifest.scripts !== "object"
            || Array.isArray(manifest.scripts)
            || typeof manifest.scripts[script] !== "string"
        ) {
            throw new Error(`package.json does not declare a '${script}' script.`);
        }
        if (
            this.devServer
            && (
                this.devServer.process
                    ? this.devServer.process.exitCode === null
                    : processIsAlive(this.devServer.pid)
            )
            && this.devServer.script === script
            && this.devServer.url
            && await probeLocalDevelopmentUrl(this.devServer.url)
        ) {
            return JSON.stringify({
                ok: true,
                action: "started_dev_server",
                script,
                command: this.devServer.command,
                cwd: this.projectRoot,
                pid: this.devServer.pid,
                url: this.devServer.url,
                reused: true,
                managed: true,
            });
        }
        await this.shutdown();
        throwIfAborted(options.signal);

        const runner = await this.projectPackageRunner();
        const scriptCommand = manifest.scripts[script] as string;
        let astroServer = /\bastro\s+dev\b/.test(scriptCommand)
            ? await this.existingAstroServer()
            : null;
        if (
            astroServer?.alive
            && await probeLocalDevelopmentUrl(astroServer.url)
        ) {
            return JSON.stringify({
                ok: true,
                action: "started_dev_server",
                script,
                command: `${runner.executable} run ${script}`,
                cwd: this.projectRoot,
                pid: astroServer.pid,
                url: astroServer.url,
                reused: true,
                managed: false,
            });
        }
        let recoveredStaleRuntimeState = false;
        if (astroServer && !astroServer.alive) {
            await this.removeStaleAstroServerState(astroServer.pid);
            astroServer = null;
            recoveredStaleRuntimeState = true;
        }
        const runnerArguments = ["run", script];
        const command = `${runner.executable} ${runnerArguments.join(" ")}`;
        const child = spawn(runner.executable, runnerArguments, {
            cwd: this.projectRoot,
            detached: process.platform !== "win32",
            env: {
                ...safeEnvironment(),
                BROWSER: "none",
                HOST: "127.0.0.1",
                NODE_ENV: "development",
            },
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const server: ManagedProjectServer = {
            script,
            command,
            process: child,
            pid: child.pid ?? 0,
            url: null,
        };
        this.devServer = server;
        let stdout = "";
        let stderr = "";
        const append = (stream: "stdout" | "stderr", chunk: Buffer): void => {
            const text = chunk.toString("utf8");
            options.onCommandOutput?.(stream, text);
            if (stream === "stdout") {
                stdout = `${stdout}${text}`.slice(-DEV_SERVER_OUTPUT_BYTES);
            } else {
                stderr = `${stderr}${text}`.slice(-DEV_SERVER_OUTPUT_BYTES);
            }
        };
        child.stdout?.on("data", (chunk: Buffer) => append("stdout", chunk));
        child.stderr?.on("data", (chunk: Buffer) => append("stderr", chunk));
        try {
            const url = await new Promise<string>((resolve, reject) => {
                let settled = false;
                let timeout: ReturnType<typeof setTimeout> | null = null;
                let readinessTimer: ReturnType<typeof setTimeout> | null = null;
                let reportedUrl: string | null = null;
                const cleanup = (): void => {
                    if (timeout) clearTimeout(timeout);
                    if (readinessTimer) clearTimeout(readinessTimer);
                    options.signal?.removeEventListener("abort", handleAbort);
                    child.stdout?.off("data", detectReadiness);
                    child.stderr?.off("data", detectReadiness);
                    child.off("error", handleError);
                    child.off("close", handleClose);
                };
                const finish = (error: Error | null, readyUrl?: string): void => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (error) {
                        reject(error);
                    } else if (readyUrl) {
                        resolve(readyUrl);
                    }
                };
                const detectReadiness = (chunk: Buffer): void => {
                    const text = chunk.toString("utf8")
                        .replace(/\u001b\[[0-9;]*m/g, "");
                    const match = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}(?:\/[^\s]*)?/i
                        .exec(text);
                    if (!match?.[0]) return;
                    reportedUrl = match[0];
                    if (readinessTimer) clearTimeout(readinessTimer);
                    readinessTimer = setTimeout(() => {
                        void verifyReadiness();
                    }, 750);
                };
                const verifyReadiness = async (): Promise<void> => {
                    const candidateUrl = reportedUrl;
                    if (
                        settled
                        || !candidateUrl
                        || child.exitCode !== null
                    ) {
                        return;
                    }
                    if (
                        await probeLocalDevelopmentUrl(candidateUrl)
                        && child.exitCode === null
                    ) {
                        finish(null, candidateUrl);
                        return;
                    }
                    readinessTimer = setTimeout(() => {
                        void verifyReadiness();
                    }, 250);
                };
                const handleError = (error: Error): void => finish(error);
                const failedExit = (exitCode: number | null): Error => new Error(
                    `The '${script}' development script exited before it reported a local URL${
                        exitCode === null ? "" : ` (exit ${exitCode})`
                    }.${stderr.trim() ? ` ${stderr.trim().slice(-1_000)}` : ""}`,
                );
                const handleClose = (exitCode: number | null): void => {
                    if (
                        exitCode === 0
                        && reportedUrl
                        && /\bastro\s+dev\b/.test(scriptCommand)
                    ) {
                        const candidateUrl = reportedUrl;
                        readinessTimer = setTimeout(() => {
                            void probeLocalDevelopmentUrl(candidateUrl).then((ready) => {
                                finish(ready ? null : failedExit(exitCode), candidateUrl);
                            });
                        }, 250);
                        return;
                    }
                    finish(failedExit(exitCode));
                };
                const handleAbort = (): void => finish(abortError());
                timeout = setTimeout(() => {
                    finish(new Error(
                        `The '${script}' development script did not report a local URL within ${
                            DEV_SERVER_START_TIMEOUT_MS / 1_000
                        } seconds.${stdout.trim() || stderr.trim()
                            ? ` Last output: ${(stdout || stderr).trim().slice(-1_000)}`
                            : ""}`,
                    ));
                }, DEV_SERVER_START_TIMEOUT_MS);
                child.stdout?.on("data", detectReadiness);
                child.stderr?.on("data", detectReadiness);
                child.once("error", handleError);
                child.once("close", handleClose);
                options.signal?.addEventListener("abort", handleAbort, { once: true });
                detectReadiness(Buffer.from(`${stdout}\n${stderr}`));
            });
            server.url = url;
            if (child.exitCode !== null) {
                const backgroundServer = await this.existingAstroServer();
                if (
                    !backgroundServer?.alive
                    || backgroundServer.url !== url
                    || !await probeLocalDevelopmentUrl(url)
                ) {
                    throw new Error("Astro reported a background server, but its daemon did not become reachable.");
                }
                server.process = null;
                server.pid = backgroundServer.pid;
            } else {
                child.once("close", () => {
                    if (this.devServer === server) this.devServer = null;
                });
            }
            return JSON.stringify({
                ok: true,
                action: "started_dev_server",
                script,
                command,
                cwd: this.projectRoot,
                pid: server.pid,
                url,
                reused: false,
                managed: true,
                recoveredStaleRuntimeState,
            });
        } catch (error) {
            if (this.devServer === server) this.devServer = null;
            terminateProcessTree(child);
            throw error;
        }
    }

    private async projectPackageRunner(): Promise<{ executable: string }> {
        const candidates = [
            { lockfile: "bun.lock", executable: "bun" },
            { lockfile: "bun.lockb", executable: "bun" },
            { lockfile: "pnpm-lock.yaml", executable: "pnpm" },
            { lockfile: "yarn.lock", executable: "yarn" },
            { lockfile: "package-lock.json", executable: "npm" },
        ];
        for (const candidate of candidates) {
            try {
                const details = await lstat(path.join(this.projectRoot, candidate.lockfile));
                if (details.isFile() && !details.isSymbolicLink()) {
                    return { executable: candidate.executable };
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
        }
        return { executable: "bun" };
    }

    private async existingAstroServer(): Promise<{
        pid: number;
        url: string;
        alive: boolean;
    } | null> {
        const target = this.resolveRelativePath(".astro/dev.json");
        try {
            const content = await this.readBoundedFile(target);
            const state = JSON.parse(content.toString("utf8")) as {
                pid?: unknown;
                url?: unknown;
            };
            if (
                !Number.isSafeInteger(state.pid)
                || (state.pid as number) <= 0
                || typeof state.url !== "string"
                || !isLocalDevelopmentUrl(state.url)
            ) {
                return null;
            }
            return {
                pid: state.pid as number,
                url: state.url,
                alive: processIsAlive(state.pid as number),
            };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }
    }

    private async removeStaleAstroServerState(expectedPid: number): Promise<void> {
        const target = this.resolveRelativePath(".astro/dev.json");
        try {
            await this.assertNoSymlinkComponents(target.absolutePath);
            const content = await this.readBoundedFile(target);
            const state = JSON.parse(content.toString("utf8")) as { pid?: unknown };
            if (
                state.pid !== expectedPid
                || !Number.isSafeInteger(state.pid)
                || processIsAlive(expectedPid)
            ) {
                return;
            }
            await rm(target.absolutePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
        }
    }
}

export { LocalAgentTools as ProjectAgentTools };
