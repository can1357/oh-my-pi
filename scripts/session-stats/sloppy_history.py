"""Read-only recognition of the column-zero sloppy edit format in saved calls."""

import json
import re

_START = re.compile(r"(?:[ \t]*\r?\n)*@@:(?:begin(?=\r?\n|\Z)|open(?= |\r?\n|\Z))")
# Use the same verb buckets as historical transcripts for cross-version comparisons.
_ACTIONS = {
    "@@:rep": "Replace",
    "@@:repn": "ReplaceN",
    "@@:before": "Insert Before",
    "@@:after": "Insert After",
}


def is_colon_sloppy(inp: str) -> bool:
    return _START.match(inp) is not None


def _has_path(raw: str) -> bool:
    raw = raw.strip()
    if raw.startswith('"'):
        try:
            path = json.loads(raw)
        except ValueError:
            return False
        return isinstance(path, str) and bool(path)
    return bool(raw) and raw.rsplit(None, 1)[-1].lower() != "all"


def colon_sloppy_verbs(inp: str) -> list[str]:
    verbs: list[str] = []
    in_file = finding = False
    for raw in inp.split("\n"):
        row = raw.removesuffix("\r")
        if row == "@@:end":
            break
        if row.startswith("@@:open ") or row == "@@:open":
            in_file = _has_path(row[8:])
            finding = False
        elif row == "@@:find":
            finding = in_file
        elif row == "@@:begin":
            finding = False
        elif finding and (verb := _ACTIONS.get(row)) is not None:
            verbs.append(verb)
            finding = False
    return verbs
