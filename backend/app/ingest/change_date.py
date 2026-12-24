"""Pick the field a load goes by.

Only a last-change date is safe to go by. A business date — an order date, a
price-change date, a next-update date, a creation date — is fixed when the
record is made or scheduled, so edits made after it would be skipped by a
filter that only asks for later values. A last-change date moves whenever the
record changes, so a load that asks from the last value it saw can re-read
every changed record and skip the rest. The name rule is therefore strict:
the whole name, once lower-cased and stripped of anything but letters and
digits, must be helper words around exactly one change word. A looser
substring test would let ``PriceChangeDate`` or ``CreatedAt`` stand in for a
change date and lose edits.

``change_date_field`` returns the first field that satisfies the rule, or
``None`` when none does. ``INGEST_CHANGE_FIELD`` is read at call time: with
``any-date`` a dataset without a change date falls back to a looser pick (a
field whose name contains ``modified``, then ``updated``, then ``changed``,
then ``created``, then the first date field), so callers that only need any
date can still go on from one. Any other value, including a missing or
unknown one, means the default ``change-date`` behaviour.

``is_change_date(field)`` reports whether a single field satisfies the
strict rule on its own: not a key, a type that holds a day, and a name of
helper words around exactly one change word.
"""

import os

_CHANGE_WORDS = (
    "modification",
    "modified",
    "modify",
    "mod",
    "updated",
    "update",
    "upd",
    "changed",
    "change",
    "edited",
    "written",
    "write",
)
_BEFORE_WORDS = (
    "last",
    "date",
    "time",
    "system",
    "sys",
    "record",
    "row",
    "local",
)
_AFTER_WORDS = (
    "date",
    "dat",
    "time",
    "tim",
    "stamp",
    "utc",
    "gmt",
    "offset",
    "on",
    "at",
)
_NAME_MARKERS = ("modstamp", "lastmod", "mod", "upd", "chang")
_FALLBACK_MARKERS = ("modified", "updated", "changed", "created")
_ENV_VAR = "INGEST_CHANGE_FIELD"


def _name_text(field: dict) -> str:
    name = field.get("name")
    return name if isinstance(name, str) else ""


def _normalized_name(field: dict) -> str:
    return "".join(ch for ch in _name_text(field).lower() if ch.isalnum())


def _holds_a_day(field: dict) -> bool:
    data_type = field.get("data_type")
    if not isinstance(data_type, str):
        return False
    lowered = data_type.lower()
    return "date" in lowered or "timestamp" in lowered


def _eligible(field: object) -> bool:
    return isinstance(field, dict) and not field.get("is_key") and _holds_a_day(field)


def _is_change_name(normalized: str) -> bool:
    if not normalized:
        return False
    stack = [(0, False)]
    seen: set[tuple[int, bool]] = set()
    while stack:
        position, seen_change = stack.pop()
        if (position, seen_change) in seen:
            continue
        seen.add((position, seen_change))
        if position == len(normalized):
            if seen_change:
                return True
            continue
        if not seen_change:
            for word in _BEFORE_WORDS:
                if normalized.startswith(word, position):
                    stack.append((position + len(word), False))
            for word in _CHANGE_WORDS:
                if normalized.startswith(word, position):
                    stack.append((position + len(word), True))
        else:
            for word in _AFTER_WORDS:
                if normalized.startswith(word, position):
                    stack.append((position + len(word), True))
    return False


def _has_a_time(field: dict) -> bool:
    data_type = field.get("data_type")
    if isinstance(data_type, str) and "offset" in data_type.lower():
        return True
    normalized = _normalized_name(field)
    return "time" in normalized or "stamp" in normalized


def _marker_rank(field: dict) -> int:
    normalized = _normalized_name(field)
    for rank, marker in enumerate(_NAME_MARKERS):
        if marker in normalized:
            return rank
    return len(_NAME_MARKERS)


def _strict_pick(fields: list) -> dict | None:
    candidates = [
        (index, field)
        for index, field in enumerate(fields)
        if _eligible(field) and _is_change_name(_normalized_name(field))
    ]
    if not candidates:
        return None
    candidates.sort(
        key=lambda pair: (
            0 if _has_a_time(pair[1]) else 1,
            _marker_rank(pair[1]),
            pair[0],
        )
    )
    return candidates[0][1]


def is_change_date(field) -> bool:
    """Whether *field* meets the strict change-date rule on its own."""
    if not isinstance(field, dict):
        return False
    return _eligible(field) and _is_change_name(_normalized_name(field))


def _fallback_pick(fields: list) -> dict | None:
    eligible = [field for field in fields if _eligible(field)]
    for marker in _FALLBACK_MARKERS:
        for field in eligible:
            if marker in _name_text(field).lower():
                return field
    return eligible[0] if eligible else None


def change_date_field(fields) -> dict | None:
    """The field loads go by for *fields*, or ``None`` when no field qualifies.

    A field qualifies only when it is not a key, its type holds a day, and
    its name is helper words around a single change word. Among qualifying
    fields a time-holding one goes first (its type contains ``offset`` or
    its name contains ``time`` or ``stamp``), then the name markers
    ``modstamp``, ``lastmod``, ``mod``, ``upd``, ``chang`` in that order,
    then the order of the fields. With ``INGEST_CHANGE_FIELD`` set to
    ``any-date`` (read at call time) a dataset without such a field falls
    back as described in the module docstring; any other value uses the
    strict rule alone.
    """
    if not fields:
        return None
    try:
        field_list = list(fields)
    except TypeError:
        return None
    picked = _strict_pick(field_list)
    if picked is not None:
        return picked
    if os.environ.get(_ENV_VAR) == "any-date":
        return _fallback_pick(field_list)
    return None
