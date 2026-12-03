"""Timestamp inputs that must parse as ISO-8601 with a UTC offset."""

from datetime import datetime
from typing import Annotated

from pydantic import AfterValidator

_EXAMPLE = "2026-12-03T10:00:00+00:00"


def aware_iso(value: str | None) -> str | None:
    """Return the value in its parsed ISO-8601 form.

    The value must parse and carry a UTC offset; anything else raises
    ValueError naming the expected shape.
    """
    if value is None:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        raise ValueError(
            f"{value!r} is not an ISO-8601 timestamp with a UTC offset; "
            f"use a value like {_EXAMPLE}"
        ) from None
    if parsed.utcoffset() is None:
        raise ValueError(f"{value!r} has no UTC offset; use a value like {_EXAMPLE}")
    return parsed.isoformat()


AwareTimestamp = Annotated[str | None, AfterValidator(aware_iso)]
