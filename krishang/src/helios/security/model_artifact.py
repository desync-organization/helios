from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path


SAFE_FORMATS = {"gguf", "safetensors", "onnx"}
EXECUTABLE_MAGICS = (b"MZ", b"\x7fELF", b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf")
SECRET_PATTERN = re.compile(rb"(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{30,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----)")


@dataclass(frozen=True)
class ArtifactCheck:
    name: str
    passed: bool
    evidence: str


@dataclass(frozen=True)
class ArtifactScanReport:
    sha256: str
    byte_size: int
    checks: tuple[ArtifactCheck, ...]

    @property
    def releasable(self) -> bool:
        return all(check.passed for check in self.checks)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _format_check(path: Path, declared_format: str) -> ArtifactCheck:
    normalized = declared_format.lower()
    if normalized not in SAFE_FORMATS:
        return ArtifactCheck("safe_format", False, "format is not allowlisted")
    with path.open("rb") as handle:
        prefix = handle.read(16)
    if any(prefix.startswith(magic) for magic in EXECUTABLE_MAGICS):
        return ArtifactCheck("safe_format", False, "native executable header detected")
    if normalized == "gguf" and prefix[:4] != b"GGUF":
        return ArtifactCheck("safe_format", False, "GGUF magic is missing")
    if normalized == "safetensors":
        if len(prefix) < 8:
            return ArtifactCheck("safe_format", False, "SafeTensors header is truncated")
        header_size = int.from_bytes(prefix[:8], "little")
        if header_size <= 2 or header_size > min(path.stat().st_size - 8, 100 * 1024 * 1024):
            return ArtifactCheck("safe_format", False, "SafeTensors header length is invalid")
        with path.open("rb") as handle:
            handle.seek(8)
            try:
                header = json.loads(handle.read(header_size))
            except (UnicodeDecodeError, json.JSONDecodeError):
                return ArtifactCheck("safe_format", False, "SafeTensors header JSON is invalid")
        if not isinstance(header, dict):
            return ArtifactCheck("safe_format", False, "SafeTensors header is not an object")
    return ArtifactCheck("safe_format", True, normalized)


def _stream_pattern_check(path: Path) -> ArtifactCheck:
    overlap = b""
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(4 * 1024 * 1024), b""):
            window = overlap + chunk
            if SECRET_PATTERN.search(window):
                return ArtifactCheck("secret_scan", False, "credential-like byte pattern detected")
            overlap = window[-128:]
    return ArtifactCheck("secret_scan", True, "no credential patterns detected")


def _external_scan(path: Path, executable: str, arguments: list[str]) -> ArtifactCheck:
    resolved = shutil.which(executable)
    if not resolved:
        return ArtifactCheck(executable, False, "required scanner is unavailable; fail closed")
    result = subprocess.run(
        [resolved, *arguments, str(path)],
        check=False,
        capture_output=True,
        text=True,
        timeout=900,
        env={"PATH": str(Path(resolved).parent), "LANG": "C", "LC_ALL": "C"},
    )
    evidence_hash = hashlib.sha256((result.stdout + result.stderr).encode()).hexdigest()
    return ArtifactCheck(executable, result.returncode == 0, f"exit={result.returncode};output_sha256={evidence_hash}")


def scan_model_artifact(path: Path, declared_format: str, yara_rules: Path) -> ArtifactScanReport:
    if path.is_symlink():
        raise ValueError("artifact must be a regular non-symlink file")
    resolved = path.resolve(strict=True)
    if not resolved.is_file():
        raise ValueError("artifact must be a regular non-symlink file")
    if not yara_rules.resolve(strict=True).is_file():
        raise ValueError("reviewed YARA rules are required")
    checks = (
        _format_check(resolved, declared_format),
        _stream_pattern_check(resolved),
        _external_scan(resolved, "clamscan", ["--no-summary", "--infected"]),
        _external_scan(resolved, "yara", ["-w", str(yara_rules.resolve())]),
    )
    return ArtifactScanReport(sha256=_sha256(resolved), byte_size=resolved.stat().st_size, checks=checks)
