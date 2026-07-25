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
                        description: "Optional expected SHA-256 of the existing file. Use only for replacing a known version.",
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
                        description: "Optional expected SHA-256 of the complete existing file.",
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
            name: "run_command",
            description: [
                "Run a bounded, non-interactive shell command in the selected project.",
                "Normal project checks run directly; policy requests approval only for risky or sensitive actions.",
                "For verification, prefer the project's declared test, lint, build, or static-check command.",
                "Never launch a GUI application or interactive terminal program.",
            ].join(" "),
            parameters: {
                type: "object",
                properties: {
                    command: { type: "string", description: "Shell command to run in the project root." },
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
            case "run_command":
                return this.runCommand(argumentsObject, options);
            default:
                throw new Error("Hermes requested an unsupported agent tool.");
        }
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
        this.assertProjectRootIdentity();
        const command = requiredString(argumentsObject, "command").trim();
        if (command.length === 0 || command.length > 16_384 || command.includes("\0")) {
            throw new Error("Command length is invalid.");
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
            this.projectRoot,
            {
                signal: options.signal,
                timeoutMs,
                onOutput: options.onCommandOutput,
            },
        );
        return JSON.stringify({
            ok: result.exitCode === 0 && !result.timedOut && !result.truncated,
            action: "ran_command",
            command,
            cwd: this.projectRoot,
            risk,
            ...result,
        });
    }
}

export { LocalAgentTools as ProjectAgentTools };
