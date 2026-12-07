"""SDK contract canary for pi-agy-bridge.

The google-antigravity SDK is the open, versioned description of the harness
protocol family behind `agy` (see the plan's evidence/env-and-sdk.md). It ships
about one release a week and one breaking proto change a month, so the upgrade
path fingerprints `localharness.proto` and diffs it against a committed
baseline:  compat/baselines/sdk-<version>.json.

Modes (stdlib only; the fingerprint itself runs in the pinned uv project):
  default    fingerprint the installed google-antigravity and diff it against
             the matching baseline (nearest older baseline if the exact one is
             missing)
  --latest   ask PyPI for the newest release; when it is newer than every
             recorded baseline, fingerprint it in an ephemeral uv env
             (`uv run --no-project --python 3.13 --with google-antigravity==<v>`)
             and diff that
  --record   write compat/baselines/sdk-<installed version>.json

Exit codes match the agy drift probe: 0 identical, 1 additive only (or no
baseline yet), 2 breaking protocol changes, 3 the canary could not run.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
PKG_ROOT = SCRIPT_DIR.parents[1]
BASELINE_DIR = PKG_ROOT / "compat" / "baselines"
FINGERPRINT = SCRIPT_DIR / "fingerprint_proto.py"
PYPI_JSON = "https://pypi.org/pypi/google-antigravity/json"
EPHEMERAL_PYTHON = "3.13"

# The re-record command, printed verbatim in every hint. Do NOT swap this for
# `npm run compat:sdk -- --record`: PowerShell consumes the first `--`, so that
# form silently runs a plain check and records nothing (UPGRADING.md §1). The
# direct `uv run` form works in every shell.
RECORD_HINT = "uv run --project compat/sdk-canary python compat/sdk-canary/canary.py --record"

sys.path.insert(0, str(SCRIPT_DIR))
from diff_fingerprint import diff as diff_contracts  # noqa: E402


class CanaryError(RuntimeError):
    """One failed canary step, message already user-facing."""


def version_key(text: str) -> tuple[int, int, int, int]:
    """Lenient numeric key: 1.10.0 > 1.9.0, prereleases sort below releases."""
    base = text.strip().lstrip("v").split("+")[0]
    core, _, prerelease = base.partition("-")
    pieces = [int(piece) if piece.isdigit() else 0 for piece in core.split(".")]
    while len(pieces) < 3:
        pieces.append(0)
    return (pieces[0], pieces[1], pieces[2], 0 if prerelease else 1)


def baseline_version(path: Path) -> str:
    match = re.fullmatch(r"sdk-(.+)\.json", path.name)
    return match.group(1) if match else ""


def baseline_files() -> list[Path]:
    if not BASELINE_DIR.is_dir():
        return []
    return sorted(path for path in BASELINE_DIR.glob("sdk-*.json") if baseline_version(path))


def find_baseline(version: str) -> tuple[Path | None, bool]:
    exact = BASELINE_DIR / f"sdk-{version}.json"
    if exact.is_file():
        return exact, True
    older = [(version_key(baseline_version(path)), path) for path in baseline_files() if version_key(baseline_version(path)) < version_key(version)]
    if not older:
        return None, False
    return max(older)[1], False


def pinned_version() -> str | None:
    try:
        text = (SCRIPT_DIR / "pyproject.toml").read_text(encoding="utf-8")
    except OSError:
        return None
    match = re.search(r'google-antigravity==([0-9][0-9A-Za-z.\-]*)', text)
    return match.group(1) if match else None


def last_json_line(stdout: str) -> dict:
    for line in reversed(stdout.strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            return json.loads(line)
    raise CanaryError("the fingerprint script printed no JSON summary")


def run_fingerprint(python_cmd: list[str], out_path: Path, cwd: Path | None = None, timeout: int = 900) -> tuple[dict, dict]:
    cmd = [*python_cmd, str(FINGERPRINT), str(out_path)]
    proc = subprocess.run(cmd, cwd=str(cwd) if cwd else None, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    if proc.returncode != 0:
        detail = (proc.stdout + proc.stderr).strip().splitlines()
        raise CanaryError(f"fingerprint failed (exit {proc.returncode}): {detail[-1] if detail else 'no output'}")
    summary = last_json_line(proc.stdout)
    if "error" in summary:
        raise CanaryError(str(summary["error"]))
    try:
        fresh = json.loads(out_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise CanaryError(f"cannot read the fresh fingerprint: {exc}") from exc
    return summary, fresh


def fingerprint_ephemeral(version: str, out_path: Path) -> tuple[dict, dict]:
    tmpdir = Path(tempfile.mkdtemp(prefix="pi-agy-sdk-canary-"))
    env = dict(os.environ, UV_LINK_MODE="copy")
    env.pop("VIRTUAL_ENV", None)
    cmd = [
        "uv",
        "run",
        "--no-project",
        "--python",
        EPHEMERAL_PYTHON,
        "--with",
        f"google-antigravity=={version}",
        "python",
        str(FINGERPRINT),
        str(out_path),
    ]
    try:
        proc = subprocess.run(cmd, cwd=str(tmpdir), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
        if proc.returncode != 0:
            detail = (proc.stdout + proc.stderr).strip().splitlines()
            raise CanaryError(f"uv could not fingerprint {version} (exit {proc.returncode}): {detail[-1] if detail else 'no output'}")
        summary = last_json_line(proc.stdout)
        if "error" in summary:
            raise CanaryError(str(summary["error"]))
        return summary, json.loads(out_path.read_text(encoding="utf-8"))
    except subprocess.TimeoutExpired as exc:
        raise CanaryError(f"fingerprinting {version} timed out after {exc.timeout}s") from exc
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def pypi_latest(timeout: int = 25) -> str:
    request = urllib.request.Request(PYPI_JSON, headers={"User-Agent": "pi-agy-sdk-canary/0.1 (+pi-agy-bridge upgrade path)"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed https URL
            payload = json.load(response)
    except Exception as exc:  # noqa: BLE001 - network shape varies; one message is enough
        raise CanaryError(f"PyPI lookup failed: {exc}") from exc
    version = (payload.get("info") or {}).get("version")
    if not isinstance(version, str) or version == "":
        raise CanaryError("PyPI answered without info.version")
    return version


def print_verdict(old: dict, new: dict, breaking: list[str], additive: list[str], baseline_path: Path) -> int:
    print(f"baseline {baseline_path.name}: {old['package']} {old['version']} ({old['sha256'][:12]})")
    print(f"compared {new['package']} {new['version']} ({new['sha256'][:12]})")
    print(f"  messages {old['message_count']} -> {new['message_count']}, enums {old['enum_count']} -> {new['enum_count']}")
    if not breaking and not additive:
        print("verdict: identical - no SDK contract drift.")
        return 0
    print(f"  breaking: {len(breaking)}   additive: {len(additive)}")
    for line in breaking[:20]:
        print(f"    BREAKING {line}")
    if len(breaking) > 20:
        print(f"    ... {len(breaking) - 20} more breaking changes")
    for line in additive[:12]:
        print(f"    + {line}")
    if len(additive) > 12:
        print(f"    ... {len(additive) - 12} more additive changes")
    if breaking:
        print("verdict: BREAKING - read the SDK release notes, adjust the adapter/canary, re-record after review.")
        return 2
    print(f"verdict: additive only - review, then re-record the baseline ({RECORD_HINT}).")
    return 1


def check_installed() -> int:
    with tempfile.TemporaryDirectory(prefix="pi-agy-sdk-canary-") as tmp:
        out_path = Path(tmp) / "current.json"
        summary, fresh = run_fingerprint([sys.executable], out_path)
    print(f"google-antigravity installed: {summary['version']} (protobuf {summary['protobuf_runtime']}, {summary['message_count']} messages, {summary['enum_count']} enums)")
    pin = pinned_version()
    if pin and pin != summary["version"]:
        print(f"warning: pyproject.toml pins {pin} but {summary['version']} is installed; run `uv lock` in compat/sdk-canary.")
    path, exact = find_baseline(summary["version"])
    if path is None:
        print(f"no baseline for google-antigravity {summary['version']}.")
        print(f"  record it once: {RECORD_HINT}")
        return 1
    old = json.loads(path.read_text(encoding="utf-8"))
    breaking, additive = diff_contracts(old, fresh)
    if not exact:
        print(f"(no exact baseline for {summary['version']}; compared with the nearest older one)")
    return print_verdict(old, fresh, breaking, additive, path)


def check_latest() -> int:
    newest = pypi_latest()
    print(f"PyPI google-antigravity newest: {newest}")
    recorded = sorted(((version_key(baseline_version(path)), baseline_version(path)) for path in baseline_files()), reverse=True)
    newest_baseline = recorded[0][1] if recorded else None
    if newest_baseline is not None and version_key(newest) <= version_key(newest_baseline):
        print(f"no newer release than the recorded baseline {newest_baseline} - nothing to fingerprint.")
        print("verdict: identical - no SDK contract drift to check.")
        return 0
    if newest_baseline is None:
        print(f"no baseline recorded yet; run {RECORD_HINT} first (pinned version).")
        return 1
    print(f"fingerprinting {newest} in an ephemeral uv env (uv run --no-project --python {EPHEMERAL_PYTHON} --with google-antigravity=={newest}) ...")
    with tempfile.TemporaryDirectory(prefix="pi-agy-sdk-canary-") as tmp:
        out_path = Path(tmp) / "latest.json"
        summary, fresh = fingerprint_ephemeral(newest, out_path)
    path, exact = find_baseline(summary["version"])
    if path is None:
        print(f"no baseline older than {summary['version']} - record {newest_baseline} first.")
        return 1
    old = json.loads(path.read_text(encoding="utf-8"))
    breaking, additive = diff_contracts(old, fresh)
    if not exact:
        print(f"(no exact baseline for {summary['version']}; compared with the nearest older one)")
    return print_verdict(old, fresh, breaking, additive, path)


def record() -> int:
    with tempfile.TemporaryDirectory(prefix="pi-agy-sdk-canary-") as tmp:
        out_path = Path(tmp) / "current.json"
        summary, _fresh = run_fingerprint([sys.executable], out_path)
        BASELINE_DIR.mkdir(parents=True, exist_ok=True)
        target = BASELINE_DIR / f"sdk-{summary['version']}.json"
        shutil.copyfile(out_path, target)
    print(f"recorded {target}")
    print(f"  {summary['package']} {summary['version']}: {summary['message_count']} messages, {summary['enum_count']} enums, sha256 {summary['sha256'][:12]}")
    print(f"  update compat/matrix.json -> sdk.tested with {summary['version']} once the diff is reviewed.")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        prog="canary.py",
        description="google-antigravity contract canary for pi-agy-bridge (exit 0 identical, 1 additive, 2 breaking, 3 could not run).",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--record", action="store_true", help="write compat/baselines/sdk-<installed version>.json")
    mode.add_argument("--latest", action="store_true", help="fingerprint the newest PyPI release when it is newer than every baseline")
    args = parser.parse_args(argv)
    try:
        if args.record:
            return record()
        if args.latest:
            return check_latest()
        return check_installed()
    except CanaryError as exc:
        print(f"canary: {exc}")
        return 3
    except Exception as exc:  # noqa: BLE001 - last resort, never a traceback in CI
        print(f"canary: unexpected failure: {exc}")
        return 3


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
