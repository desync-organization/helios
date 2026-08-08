import { constants as fsConstants } from "node:fs";
import {
    lstat,
    mkdir,
    open,
    readdir,
    readFile,
    realpath,
    stat,
} from "node:fs/promises";
import path from "node:path";

const MAX_TOOL_ARGUMENT_CHARS = 512 * 1024;
const MAX_WORKSPACE_FILE_BYTES = 256 * 1024;
const MAX_DIRECTORY_ENTRIES = 200;
const MAX_RELATIVE_PATH_CHARS = 512;

export type WorkspaceToolCall = {
    id: string;
    type: "function";
    function: {
        name: string;
        arguments: string;
    };
};

export const workspaceToolDefinitions = [
    {
        type: "function",
        function: {
            name: "create_directory",
            description: "Create a directory inside the private local Helios workspace.",
            parameters: {
                type: "object",
                properties: {
                    path: {
                        type: "string",
                        description: "Directory path relative to the workspace root.",
                    },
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
            description: "Create or replace a UTF-8 text file inside the private local Helios workspace.",
            parameters: {
                type: "object",
                properties: {
                    path: {
                        type: "string",
                        description: "File path relative to the workspace root.",
                    },
                    content: {
                        type: "string",
                        description: "Complete UTF-8 file content.",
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
            name: "read_file",
            description: "Read a UTF-8 text file from the private local Helios workspace.",
            parameters: {
                type: "object",
                properties: {
                    path: {
                        type: "string",
                        description: "File path relative to the workspace root.",
                    },
                },
                required: ["path"],
                additionalProperties: false,
            },
        },
    },
    {
        type: "function",
        function: {
            name: "list_directory",
            description: "List files and directories inside the private local Helios workspace.",
            parameters: {
                type: "object",
                properties: {
                    path: {
                        type: "string",
                        description: "Directory path relative to the workspace root. Use '.' for the root.",
                    },
                },
                required: ["path"],
                additionalProperties: false,
            },
        },
    },
] as const;

type ToolArguments = Record<string, unknown>;

function parseArguments(rawArguments: string): ToolArguments {
    if (rawArguments.length > MAX_TOOL_ARGUMENT_CHARS) throw new Error("Workspace tool arguments are too large.");
    const value = JSON.parse(rawArguments) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Workspace tool arguments must be an object.");
    }
    return value as ToolArguments;
}

function requiredString(argumentsObject: ToolArguments, key: string): string {
    const value = argumentsObject[key];
    if (typeof value !== "string") throw new Error(`Workspace tool argument '${key}' must be a string.`);
    return value;
}

export class LocalWorkspaceTools {
    private readonly rootPath: string;

    constructor(rootPath: string) {
        this.rootPath = path.resolve(rootPath);
    }

    async execute(toolCall: WorkspaceToolCall): Promise<string> {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(toolCall.id)) throw new Error("Invalid workspace tool-call identifier.");
        const argumentsObject = parseArguments(toolCall.function.arguments);
        switch (toolCall.function.name) {
            case "create_directory":
                return this.createDirectory(requiredString(argumentsObject, "path"));
            case "write_file":
                return this.writeTextFile(
                    requiredString(argumentsObject, "path"),
                    requiredString(argumentsObject, "content"),
                );
            case "read_file":
                return this.readTextFile(requiredString(argumentsObject, "path"));
            case "list_directory":
                return this.listDirectory(requiredString(argumentsObject, "path"));
            default:
                throw new Error("Hermes requested an unsupported workspace tool.");
        }
    }

    private resolveRelativePath(rawPath: string, allowRoot = false): {
        absolutePath: string;
        relativePath: string;
    } {
        const value = rawPath.trim();
        if (
            value.length === 0
            || value.length > MAX_RELATIVE_PATH_CHARS
            || value.includes("\0")
            || path.isAbsolute(value)
        ) {
            throw new Error("Workspace paths must be short, relative paths.");
        }
        const absolutePath = path.resolve(this.rootPath, value);
        const relativePath = path.relative(this.rootPath, absolutePath);
        if (
            relativePath === ".."
            || relativePath.startsWith(`..${path.sep}`)
            || path.isAbsolute(relativePath)
            || (!allowRoot && relativePath.length === 0)
        ) {
            throw new Error("Workspace path traversal is blocked.");
        }
        return {
            absolutePath,
            relativePath: relativePath || ".",
        };
    }

    private async assertNoSymlinkComponents(targetPath: string): Promise<void> {
        const relativePath = path.relative(this.rootPath, targetPath);
        let cursor = this.rootPath;
        for (const segment of relativePath.split(path.sep).filter(Boolean)) {
            cursor = path.join(cursor, segment);
            try {
                const details = await lstat(cursor);
                if (details.isSymbolicLink()) throw new Error("Symbolic links are blocked in the Helios workspace.");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
                throw error;
            }
        }
    }

    private async assertResolvedInsideWorkspace(targetPath: string): Promise<void> {
        const resolvedRootPath = await realpath(this.rootPath);
        const resolvedPath = await realpath(targetPath);
        const relativePath = path.relative(resolvedRootPath, resolvedPath);
        if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
            throw new Error("Resolved workspace path escaped the local boundary.");
        }
    }

    private async createDirectory(rawPath: string): Promise<string> {
        const target = this.resolveRelativePath(rawPath);
        await this.assertNoSymlinkComponents(target.absolutePath);
        await mkdir(target.absolutePath, { recursive: true, mode: 0o700 });
        await this.assertResolvedInsideWorkspace(target.absolutePath);
        return JSON.stringify({
            ok: true,
            action: "created_directory",
            path: target.relativePath,
            workspace: this.rootPath,
        });
    }

    private async writeTextFile(rawPath: string, content: string): Promise<string> {
        if (Buffer.byteLength(content, "utf8") > MAX_WORKSPACE_FILE_BYTES) {
            throw new Error("Workspace files are limited to 256 KB per tool call.");
        }
        const target = this.resolveRelativePath(rawPath);
        const parentPath = path.dirname(target.absolutePath);
        await this.assertNoSymlinkComponents(parentPath);
        await mkdir(parentPath, { recursive: true, mode: 0o700 });
        await this.assertResolvedInsideWorkspace(parentPath);
        try {
            const existing = await lstat(target.absolutePath);
            if (existing.isSymbolicLink()) throw new Error("Symbolic-link writes are blocked.");
            if (existing.isDirectory()) throw new Error("A directory already exists at the requested file path.");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const handle = await open(
            target.absolutePath,
            fsConstants.O_WRONLY
                | fsConstants.O_CREAT
                | fsConstants.O_TRUNC
                | fsConstants.O_NOFOLLOW,
            0o600,
        );
        try {
            await handle.writeFile(content, "utf8");
            await handle.sync();
        } finally {
            await handle.close();
        }
        return JSON.stringify({
            ok: true,
            action: "wrote_file",
            path: target.relativePath,
            bytes: Buffer.byteLength(content, "utf8"),
            workspace: this.rootPath,
        });
    }

    private async readTextFile(rawPath: string): Promise<string> {
        const target = this.resolveRelativePath(rawPath);
        await this.assertNoSymlinkComponents(target.absolutePath);
        const details = await stat(target.absolutePath);
        if (!details.isFile()) throw new Error("The requested workspace path is not a file.");
        if (details.size > MAX_WORKSPACE_FILE_BYTES) throw new Error("Workspace file is too large to read safely.");
        await this.assertResolvedInsideWorkspace(target.absolutePath);
        return JSON.stringify({
            ok: true,
            action: "read_file",
            path: target.relativePath,
            content: await readFile(target.absolutePath, "utf8"),
        });
    }

    private async listDirectory(rawPath: string): Promise<string> {
        const target = this.resolveRelativePath(rawPath, true);
        await this.assertNoSymlinkComponents(target.absolutePath);
        await this.assertResolvedInsideWorkspace(target.absolutePath);
        const entries = await readdir(target.absolutePath, { withFileTypes: true });
        return JSON.stringify({
            ok: true,
            action: "listed_directory",
            path: target.relativePath,
            entries: entries
                .slice(0, MAX_DIRECTORY_ENTRIES)
                .map((entry) => ({
                    name: entry.name,
                    type: entry.isDirectory()
                        ? "directory"
                        : entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "other",
                })),
            truncated: entries.length > MAX_DIRECTORY_ENTRIES,
        });
    }
}
