"""Canonical fingerprint of the google-antigravity localharness protobuf contract.

Drift canary for the pi-agy-bridge upgrade path: the SDK's harness protocol is
the public, versioned description of the same Go harness family behind `agy`. A
release that adds, removes or renumbers messages/fields shows up as a diff
against compat/baselines/sdk-<version>.json.

This tool itself has to survive protobuf API drift (protobuf 7 renamed and
removed descriptor attributes twice while this was written), so every descriptor
attribute is read with getattr and a fallback, and an unexpected API raises one
clear message instead of a traceback.

Usage: python fingerprint_proto.py [out.json]
Prints a one-line JSON summary; writes the full contract to out.json when given.
"""

from __future__ import annotations

import hashlib
import importlib.metadata as md
import json
import sys
import warnings

warnings.filterwarnings("ignore")

try:
    from google.antigravity.proto import localharness_pb2 as pb
except Exception as exc:  # pragma: no cover - environment problem, not drift
    print(json.dumps({"error": f"cannot import google.antigravity.proto.localharness_pb2: {exc}"}))
    raise SystemExit(3)


def _is_repeated(field) -> bool:
    """protobuf >= 7 exposes is_repeated; older versions use label == 3."""
    if hasattr(field, "is_repeated"):
        return bool(field.is_repeated)
    return getattr(field, "label", 0) == 3


def _nested_enums(message) -> dict:
    enums = getattr(message, "enum_types_by_name", None)
    if enums is None:
        enums = getattr(message, "enums_by_name", {})
    return {name: [value.name for value in enum.values] for name, enum in enums.items()}


def describe(descriptor) -> dict:
    messages = {}
    for name, message in sorted(descriptor.message_types_by_name.items()):
        messages[name] = {
            "fields": [
                {
                    "n": field.number,
                    "name": field.name,
                    "type": field.type,
                    "repeated": _is_repeated(field),
                    "message": getattr(getattr(field, "message_type", None), "name", None),
                    "enum": getattr(getattr(field, "enum_type", None), "name", None),
                }
                for field in sorted(message.fields, key=lambda f: f.number)
            ],
            "oneofs": {oneof.name: [f.name for f in oneof.fields] for oneof in message.oneofs},
            "nested_enums": _nested_enums(message),
        }
    enums = {name: [(value.name, value.number) for value in enum.values] for name, enum in sorted(descriptor.enum_types_by_name.items())}
    return {"messages": messages, "enums": enums}


def main() -> int:
    try:
        body = describe(pb.DESCRIPTOR)
    except Exception as exc:  # pragma: no cover - the canary must not crash
        print(json.dumps({"error": f"protobuf descriptor API changed, update fingerprint_proto.py: {exc}"}))
        return 3
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"))
    out = {
        "package": "google-antigravity",
        "version": md.version("google-antigravity"),
        "protobuf_runtime": md.version("protobuf"),
        "proto_file": getattr(pb.DESCRIPTOR, "name", "unknown.proto"),
        "message_count": len(body["messages"]),
        "enum_count": len(body["enums"]),
        "sha256": hashlib.sha256(canonical.encode("utf-8")).hexdigest(),
        "contract": body,
    }
    target = sys.argv[1] if len(sys.argv) > 1 else None
    text = json.dumps(out, indent=1, sort_keys=True)
    if target:
        with open(target, "w", encoding="utf-8") as handle:
            handle.write(text)
    print(json.dumps({key: out[key] for key in ("package", "version", "protobuf_runtime", "message_count", "enum_count", "sha256")}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
