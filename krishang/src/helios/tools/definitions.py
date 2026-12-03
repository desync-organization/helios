from pathlib import Path
from typing import Any

from helios.workspace.commands import CommandResult, SafeCommandRunner
from helios.workspace.repositories import safe_join

from .registry import ToolSpec


_READER_COMMANDS = {"npm", "pnpm", "yarn", "bun"}
_TEST_COMMANDS = {"pytest", "bun", "npm", "pnpm", "yarn", "cargo", "go", "make"}
_SCANNERS = {"bandit", "gitleaks", "npm", "pip-audit", "semgrep", "trivy"}


def _read_file(root: Path) -> Any:
    async def handler(arguments: dict[str, Any]) -> dict[str, Any]:
        path = safe_join(root, str(arguments["path"]))
        if not path.is_file():
            raise FileNotFoundError(str(arguments["path"]))
        stat = path.stat()
        limit = int(arguments.get("maxBytes", 256_000))
        if stat.st_size > limit:
            raise ValueError("file exceeds read limit")
        return {"path": str(arguments["path"]), "size": stat.st_size, "content": path.read_text(encoding="utf-8", errors="replace")}
    return handler


def _list_directory(root: Path) -> Any:
    async def handler(arguments: dict[str, Any]) -> dict[str, Any]:
        directory = safe_join(root, str(arguments.get("path", ".")))
        if not directory.is_dir():
            raise FileNotFoundError(str(arguments.get("path", ".")))
        entries = sorted(item.name + ("/" if item.is_dir() else "") for item in directory.iterdir())
        max_entries = int(arguments.get("maxEntries", 200))
        return {"path": str(arguments.get("path", ".")), "entries": entries[:max_entries], "truncated": len(entries) > max_entries}
    return handler


def _write_file(root: Path) -> Any:
    async def handler(arguments: dict[str, Any]) -> dict[str, Any]:
        path = safe_join(root, str(arguments["path"]))
        path.parent.mkdir(parents=True, exist_ok=True)
        content = str(arguments["content"])
        path.write_text(content, encoding="utf-8")
        return {"path": str(arguments["path"]), "bytes": len(content.encode("utf-8"))}
    return handler


def _run_command(root: Path, allowed: set[str], default_timeout: float) -> Any:
    async def handler(arguments: dict[str, Any]) -> CommandResult:
        argv = [str(item) for item in arguments["argv"]]
        runner = SafeCommandRunner(root, allowed)
        return await runner.run(argv, cwd=str(arguments.get("cwd", ".")),
                                timeout=float(arguments.get("timeout", default_timeout)))
    return handler


def _research(proxy_url: str) -> Any:
    from .research import proxied_research

    async def handler(arguments: dict[str, Any]) -> list[dict[str, Any]]:
        if not proxy_url:
            raise ValueError("research proxy is not configured: set HELIOS_RESEARCH_PROXY_URL")
        return await proxied_research(proxy_url, str(arguments["query"]), [str(item) for item in arguments.get("policyIds", [])])
    return handler


def _scanner(root: Path) -> Any:
    async def handler(arguments: dict[str, Any]) -> CommandResult:
        argv = [str(item) for item in arguments["argv"]]
        runner = SafeCommandRunner(root, _SCANNERS)
        return await runner.run(argv, timeout=float(arguments.get("timeout", 120)))
    return handler


def builtin_tool_specs(workspace_root: Path, *, research_proxy_url: str | None = None) -> list[ToolSpec]:
    specs = [
        ToolSpec(
            name="repo:read",
            description="Read one file from the task repository namespace.",
            parameters={"type": "object", "properties": {
                "path": {"type": "string", "minLength": 1},
                "maxBytes": {"type": "integer", "minimum": 1},
            }, "required": ["path"]},
            handler=_read_file(workspace_root),
            timeout=15.0,
        ),
        ToolSpec(
            name="repo:list",
            description="List entries of one directory in the task repository namespace.",
            parameters={"type": "object", "properties": {
                "path": {"type": "string"},
                "maxEntries": {"type": "integer", "minimum": 1},
            }},
            handler=_list_directory(workspace_root),
            timeout=10.0,
        ),
        ToolSpec(
            name="workspace:write",
            description="Write or replace one file inside the task workspace namespace.",
            parameters={"type": "object", "properties": {
                "path": {"type": "string", "minLength": 1},
                "content": {"type": "string"},
            }, "required": ["path", "content"]},
            handler=_write_file(workspace_root),
            timeout=15.0,
            idempotent=True,
        ),
        ToolSpec(
            name="command:test",
            description="Run an allowlisted test or build command inside the task workspace.",
            parameters={"type": "object", "properties": {
                "argv": {"type": "array", "items": {"type": "string"}, "minLength": 1},
                "cwd": {"type": "string"},
                "timeout": {"type": "number", "minimum": 1},
            }, "required": ["argv"]},
            handler=_run_command(workspace_root, _TEST_COMMANDS, 180.0),
            timeout=190.0,
        ),
        ToolSpec(
            name="command:cargo",
            description="Run an allowlisted cargo command inside the task workspace.",
            parameters={"type": "object", "properties": {
                "argv": {"type": "array", "items": {"type": "string"}, "minLength": 1},
                "cwd": {"type": "string"},
                "timeout": {"type": "number", "minimum": 1},
            }, "required": ["argv"]},
            handler=_run_command(workspace_root, {"cargo"}, 240.0),
            timeout=250.0,
        ),
        ToolSpec(
            name="scanner:local",
            description="Run an allowlisted local security scanner inside the task workspace.",
            parameters={"type": "object", "properties": {
                "argv": {"type": "array", "items": {"type": "string"}, "minLength": 1},
                "timeout": {"type": "number", "minimum": 1},
            }, "required": ["argv"]},
            handler=_scanner(workspace_root),
            timeout=130.0,
        ),
    ]
    specs.append(ToolSpec(
        name="research:proxy",
        description="Retrieve advisory research evidence through the consent-aware proxy.",
        parameters={"type": "object", "properties": {
            "query": {"type": "string", "minLength": 1},
            "policyIds": {"type": "array", "items": {"type": "string"}},
        }, "required": ["query"]},
        handler=_research(research_proxy_url or ""),
        timeout=20.0,
    ))
    return specs


__all__ = ["builtin_tool_specs"]
