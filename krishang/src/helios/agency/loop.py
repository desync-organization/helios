import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from helios.tools.registry import ToolRegistry, ToolResult


@dataclass(slots=True)
class LoopDecision:
    tool: str | None = None
    arguments: dict[str, Any] = field(default_factory=dict)
    result: dict[str, Any] | None = None

    @property
    def finish(self) -> bool:
        return self.tool is None


LoopPolicy = Callable[[dict[str, Any], list[dict[str, Any]]], Awaitable[LoopDecision]]


class AgentLoopBudgetExceeded(RuntimeError):
    pass


@dataclass(slots=True)
class LoopOutcome:
    result: dict[str, Any]
    transcript: list[dict[str, Any]]
    iterations: int
    tool_calls: int
    failed_calls: int
    duration_ms: float


def finish(result: dict[str, Any] | None = None) -> LoopDecision:
    return LoopDecision(result=result or {})


def call(tool: str, arguments: dict[str, Any] | None = None) -> LoopDecision:
    return LoopDecision(tool=tool, arguments=dict(arguments or {}))


class AgentLoop:
    def __init__(self, tools: ToolRegistry, *, grants: frozenset[str] | set[str],
                 policy: LoopPolicy, max_iterations: int = 8) -> None:
        self.tools = tools
        self.grants = frozenset(grants)
        self.policy = policy
        self.max_iterations = max_iterations

    def catalog(self) -> list[dict[str, Any]]:
        return [spec for spec in self.tools.catalog() if spec["name"] in self.grants]

    async def run(self, objective: str, *, max_iterations: int | None = None,
                  deadline_seconds: float | None = None) -> LoopOutcome:
        iterations_allowed = max_iterations or self.max_iterations
        started = time.perf_counter()
        transcript: list[dict[str, Any]] = []
        state: dict[str, Any] = {"objective": objective}
        tool_calls = 0
        failed_calls = 0
        iterations = 0
        while iterations < iterations_allowed:
            iterations += 1
            decision = await self.policy(state, transcript)
            if decision.finish:
                return LoopOutcome(result=decision.result or {}, transcript=transcript,
                                    iterations=iterations, tool_calls=tool_calls, failed_calls=failed_calls,
                                    duration_ms=(time.perf_counter() - started) * 1000)
            outcome: ToolResult = await self.tools.execute(decision.tool, decision.arguments, grants=self.grants)
            tool_calls += 1
            if not outcome.ok:
                failed_calls += 1
            entry = {"iteration": iterations, "tool": decision.tool, "arguments": decision.arguments,
                     "ok": outcome.ok, "value": outcome.value, "error": outcome.error,
                     "durationMs": outcome.duration_ms}
            transcript.append(entry)
            state["lastTool"] = decision.tool
            state["lastValue"] = outcome.value
            if deadline_seconds and (time.perf_counter() - started) > deadline_seconds:
                raise AgentLoopBudgetExceeded("agent loop exceeded its deadline")
        raise AgentLoopBudgetExceeded(f"agent loop exceeded {iterations_allowed} iterations")


async def deterministic_policy(state: dict[str, Any], transcript: list[dict[str, Any]]) -> LoopDecision:
    return finish({"status": "no-op", "note": "deterministic mode performs no tool calls"})


__all__ = ["AgentLoop", "AgentLoopBudgetExceeded", "LoopDecision", "LoopOutcome", "LoopPolicy",
           "call", "deterministic_policy", "finish"]
