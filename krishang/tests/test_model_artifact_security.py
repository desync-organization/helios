from pathlib import Path

import pytest

from helios.security.model_artifact import scan_model_artifact


def test_executable_disguised_as_gguf_is_rejected(tmp_path: Path):
    artifact = tmp_path / "model.gguf"
    artifact.write_bytes(b"MZ" + b"\0" * 64)
    rules = tmp_path / "model.yar"
    rules.write_text('rule noop { condition: false }', encoding="utf-8")
    report = scan_model_artifact(artifact, "gguf", rules)
    assert not report.releasable
    assert next(check for check in report.checks if check.name == "safe_format").passed is False


def test_pickle_backed_format_is_not_allowlisted(tmp_path: Path):
    artifact = tmp_path / "model.bin"
    artifact.write_bytes(b"not-a-safe-model")
    rules = tmp_path / "model.yar"
    rules.write_text('rule noop { condition: false }', encoding="utf-8")
    report = scan_model_artifact(artifact, "pickle", rules)
    assert not report.releasable


def test_symlink_artifact_is_rejected(tmp_path: Path):
    target = tmp_path / "target.gguf"
    target.write_bytes(b"GGUF" + b"\0" * 64)
    link = tmp_path / "link.gguf"
    link.symlink_to(target)
    rules = tmp_path / "model.yar"
    rules.write_text('rule noop { condition: false }', encoding="utf-8")
    with pytest.raises(ValueError, match="non-symlink"):
        scan_model_artifact(link, "gguf", rules)
