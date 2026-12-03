import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from helios.contracts import CanonicalEvent
from helios.security.redaction import redact

from .grants import ToolGrantPolicy


ToolHandler = Callable[[dict[str, Any]], Awaitable[Any]]
EventEmitter = Callable[[str, dict[str, Any]], Awaitable[CanonicalEvent]]


@dataclass(frozen=True, slots=True)
class ToolSpec:
    name: str
    description: str
    parameters: dict[str, Any]
    handler: ToolHandler
    timeout: float = 60.0
    idempotent: bool = False


@dataclass(slots=True)
class ToolResult:
    tool: str
    ok: bool
    value: Any = None
    error: str | None = None
    duration_ms: float = 0.0


class ToolArgumentError(ValueError):
    pass


@dataclass(slots=True)
class _SchemaNode:
    types: frozenset[str]
    required: tuple[str, ...] = ()
    properties: dict[str, "_SchemaNode"] = field(default_factory=dict)
    enum: tuple[Any, ...] | None = None
    items: "_SchemaNode | None" = None
    min_length: int | None = None
    max_length: int | None = None
    minimum: float | None = None
    maximum: float | None = None


_JSON_TYPES: dict[str, tuple[type, ...]] = {
    "string": (str,),
    "integer": (int,),
    "number": (int, float),
    "boolean": (bool,),
    "array": (list,),
    "object": (dict,),
    "null": (type(None),),
}


def _parse_schema(schema: dict[str, Any]) -> _SchemaNode:
    types = frozenset(schema.get("type", "object").split("|")) if isinstance(schema.get("type", "object"), str) else frozenset()
    node = _SchemaNode(types=types or frozenset({"object"}))
    node.required = tuple(schema.get("required", ()))
    node.properties = {key: _parse_schema(value) for key, value in schema.get("properties", {}).items()}
    if "enum" in schema:
        node.enum = tuple(schema["enum"])
    node.min_length = schema.get("minLength")
    node.max_length = schema.get("maxLength")
    node.minimum = schema.get("minimum")
    node.maximum = schema.get("maximum")
    if "items" in schema:
        node.items = _parse_schema(schema["items"])
    return node


def _validate(node: _SchemaNode, value: Any, path: str) -> None:
    expected = [expected for name, expected in _JSON_TYPES.items() if name in node.types]
    if expected and not isinstance(value, tuple(expected)):
        raise ToolArgumentError(f"{path}: expected {' or '.join(sorted(node.types))}")
    if isinstance(value, bool) and "boolean" not in node.types and ("integer" in node.types or "number" in node.types):
        raise ToolArgumentError(f"{path}: expected {' or '.join(sorted(node.types))}")
    if node.enum is not None and value not in node.enum:
        raise ToolArgumentError(f"{path}: value not in allowed enum")
    if isinstance(value, str):
        if node.min_length is not None and len(value) < node.min_length:
            raise ToolArgumentError(f"{path}: shorter than minLength {node.min_length}")
        if node.max_length is not None and len(value) > node.max_length:
            raise ToolArgumentError(f"{path}: longer than maxLength {node.max_length}")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if node.minimum is not None and value < node.minimum:
            raise ToolArgumentError(f"{path}: below minimum {node.minimum}")
        if node.maximum is not None and value > node.maximum:
            raise ToolArgumentError(f"{path}: above maximum {node.maximum}")
    if isinstance(value, dict):
        for key in node.required:
            if key not in value:
                raise ToolArgumentError(f"{path}: missing required property '{key}'")
        for key, child in node.properties.items():
            if key in value:
                _validate(child, value[key], f"{path}.{key}")
        for key in value:
            if node.properties and key not in node.properties:
                raise ToolArgumentError(f"{path}: unexpected property '{key}'")
    if isinstance(value, list) and node.items is not None:
        for index, item in enumerate(value):
            _validate(node.items, item, f"{path}[{index}]")


class ToolRegistry:
    def __init__(self, *, on_event: EventEmitter | None = None) -> None:
        self._tools: dict[str, ToolSpec] = {}
        self._schemas: dict[str, _SchemaNode] = {}
        self.on_event = on_event

    def register(self, spec: ToolSpec) -> None:
        if spec.name in self._tools:
            raise ValueError(f"tool already registered: {spec.name}")
        if "object" not in (spec.parameters.get("type", "object")):
            raise ValueError(f"tool parameters must be an object schema: {spec.name}")
        self._tools[spec.name] = spec
        self._schemas[spec.name] = _parse_schema(spec.parameters)

    def has(self, name: str) -> bool:
        return name in self._tools

    def names(self) -> list[str]:
        return sorted(self._tools)

    def catalog(self) -> list[dict[str, Any]]:
        return [{"name": spec.name, "description": spec.description, "parameters": spec.parameters}
                for spec in (self._tools[name] for name in sorted(self._tools))]

    def unknown_grants(self, grants) -> list[str]:
        return sorted({name for name in grants if name not in self._tools})

    def validate_arguments(self, name: str, arguments: dict[str, Any]) -> None:
        if name not in self._tools:
            raise ToolArgumentError(f"unknown tool: {name}")
        if not isinstance(arguments, dict):
            raise ToolArgumentError("tool arguments must be an object")
        _validate(self._schemas[name], arguments, name)

    def with_emitter(self, on_event: EventEmitter) -> "ToolRegistry":
        bound = ToolRegistry(on_event=on_event)
        bound._tools = self._tools
        bound._schemas = self._schemas
        return bound

    async def execute(self, name: str, arguments: dict[str, Any], *,
                      grants: ToolGrantPolicy | frozenset[str] | set[str]) -> ToolResult:
        policy = grants if isinstance(grants, ToolGrantPolicy) else ToolGrantPolicy(frozenset(grants))
        policy.require([name])
        if name not in self._tools:
            raise ToolArgumentError(f"unknown tool: {name}")
        spec = self._tools[name]
        self.validate_arguments(name, arguments)
        redacted_arguments = redact({"arguments": arguments})["arguments"]
        await self._emit("tool_invoked", {"tool": name, "arguments": redacted_arguments})
        started = time.perf_counter()
        try:
            value = await asyncio.wait_for(spec.handler(arguments), timeout=spec.timeout)
            result = ToolResult(tool=name, ok=True, value=value,
                                duration_ms=(time.perf_counter() - started) * 1000)
        except Exception as exc:
            result = ToolResult(tool=name, ok=False, error=str(exc)[:500],
                                duration_ms=(time.perf_counter() - started) * 1000)
        await self._emit("tool_result", {
            "tool": name,
            "status": "ok" if result.ok else "error",
            "durationMs": result.duration_ms,
            "error": result.error,
        })
        return result

    async def _emit(self, event_type: str, payload: dict[str, Any]) -> None:
        if self.on_event is None:
            return
        await self.on_event(event_type, payload)


__all__ = ["ToolArgumentError", "ToolHandler", "ToolRegistry", "ToolResult", "ToolSpec"]
