"""Diff two localharness protocol fingerprints (see fingerprint_proto.py).

Exit code 0 = identical, 1 = additive changes only, 2 = breaking changes
(removed/renumbered/retyped messages, fields or enum values).

Also importable: `from diff_fingerprint import diff, load`.
"""

from __future__ import annotations

import json
import sys


def load(path: str) -> dict:
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def diff(old: dict, new: dict) -> tuple[list[str], list[str]]:
    breaking: list[str] = []
    additive: list[str] = []
    old_messages = old["contract"]["messages"]
    new_messages = new["contract"]["messages"]

    for name in sorted(set(old_messages) - set(new_messages)):
        breaking.append(f"message removed: {name}")
    for name in sorted(set(new_messages) - set(old_messages)):
        additive.append(f"message added: {name} ({len(new_messages[name]['fields'])} fields)")
    for name in sorted(set(old_messages) & set(new_messages)):
        old_fields = {field["name"]: field for field in old_messages[name]["fields"]}
        new_fields = {field["name"]: field for field in new_messages[name]["fields"]}
        for field_name in sorted(set(old_fields) - set(new_fields)):
            breaking.append(f"field removed: {name}.{field_name}")
        for field_name in sorted(set(new_fields) - set(old_fields)):
            additive.append(f"field added: {name}.{field_name} (#{new_fields[field_name]['n']})")
        for field_name in sorted(set(old_fields) & set(new_fields)):
            before, after = old_fields[field_name], new_fields[field_name]
            if (
                before["n"] != after["n"]
                or before["type"] != after["type"]
                or before["repeated"] != after["repeated"]
                or before["message"] != after["message"]
            ):
                breaking.append(
                    f"field changed: {name}.{field_name} {before['n']}/{before['type']}/{before['message']}"
                    f" -> {after['n']}/{after['type']}/{after['message']}"
                )

    old_enums = old["contract"]["enums"]
    new_enums = new["contract"]["enums"]
    for name in sorted(set(old_enums) - set(new_enums)):
        breaking.append(f"enum removed: {name}")
    for name in sorted(set(new_enums) - set(old_enums)):
        additive.append(f"enum added: {name}")
    for name in sorted(set(old_enums) & set(new_enums)):
        before_values = dict(map(tuple, old_enums[name]))
        after_values = dict(map(tuple, new_enums[name]))
        for value in sorted(set(before_values) - set(after_values)):
            breaking.append(f"enum value removed: {name}.{value}")
        for value in sorted(set(after_values) - set(before_values)):
            additive.append(f"enum value added: {name}.{value}")
        for value in sorted(set(before_values) & set(after_values)):
            if before_values[value] != after_values[value]:
                breaking.append(f"enum value renumbered: {name}.{value} {before_values[value]} -> {after_values[value]}")
    return breaking, additive


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print("usage: python diff_fingerprint.py <baseline.json> <current.json>")
        return 3
    old, new = load(argv[1]), load(argv[2])
    breaking, additive = diff(old, new)
    print(f"{old['package']} {old['version']} ({old['sha256'][:12]}) -> {new['version']} ({new['sha256'][:12]})")
    print(f"messages {old['message_count']} -> {new['message_count']}, enums {old['enum_count']} -> {new['enum_count']}")
    print(f"breaking: {len(breaking)}   additive: {len(additive)}")
    for line in breaking:
        print(f"  BREAKING {line}")
    for line in additive[:40]:
        print(f"  + {line}")
    if len(additive) > 40:
        print(f"  ... {len(additive) - 40} more additive changes")
    return 2 if breaking else (1 if additive else 0)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
