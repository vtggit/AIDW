"""Value forms for the OData v4 feed surface.

Pure, dependency-free helper that gives a stored payload value the form a
property of a declared ``Edm.*`` type carries in an OData v4 JSON answer.
:func:`wire_value` is the feed's single gate between the free-form JSONB
payloads and what a client reads: a value the type has a form for is
returned in that form, and a value the type has no form for becomes
``None`` — the one form every type carries.

Forms by type family:

* the integer types (``Edm.Byte``, ``Edm.SByte``, ``Edm.Int16``,
  ``Edm.Int32``, ``Edm.Int64``) carry a whole JSON number — also when the
  source writes it as a text or as a whole floating number — with every
  digit it has, and only inside the type's range;
* ``Edm.Decimal``, ``Edm.Double`` and ``Edm.Single`` carry a JSON number
  as it is, and a text that writes a number: a whole number of up to 38
  digits in full, any other as the nearest double;
* ``Edm.DateTimeOffset`` carries an ISO 8601 text with an offset — the V2
  ``/Date(<milliseconds>)/`` form counts from the Unix epoch in UTC and
  is emitted with ``Z`` (a display offset the form may carry is dropped,
  the count is never shifted), an ISO 8601 text without an offset names a
  UTC instant, and a text that names an offset keeps it;
* ``Edm.Date`` carries the day of those same texts;
* ``Edm.TimeOfDay`` carries the time since midnight as ``HH:MM:SS`` — the
  ISO 8601 duration V2 writes it in and a ``HH:MM`` or ``HH:MM:SS``
  reading — and a day or more has no form;
* ``Edm.Boolean`` carries true and false, also when the source writes
  them as the texts ``"true"`` and ``"false"``;
* ``Edm.String`` carries a text as it is and any other value as its JSON
  text, with letters outside ASCII as they are;
* every other type carries a text as it is, and nothing else.
"""

from __future__ import annotations

import json
import math
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

# The value range of each Edm integer type.
_INT_RANGES: dict[str, tuple[int, int]] = {
    "Edm.SByte": (-(2**7), 2**7 - 1),
    "Edm.Byte": (0, 255),
    "Edm.Int16": (-(2**15), 2**15 - 1),
    "Edm.Int32": (-(2**31), 2**31 - 1),
    "Edm.Int64": (-(2**63), 2**63 - 1),
}

# The Edm types that carry a JSON number.
_REAL_TYPES = frozenset({"Edm.Decimal", "Edm.Double", "Edm.Single"})

# A whole number a text writes with at most this many digits keeps every
# digit in the answer; beyond it the answer carries the nearest double.
_MAX_FULL_DIGITS = 38

# The largest time since midnight a TimeOfDay can carry, in microseconds.
_MICROSECONDS_PER_DAY = 86400 * 10**6

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

# The V2 date form. The millisecond count is a UTC epoch value; a display
# offset the source may append after it is dropped, since it is not a
# shift to apply.
_V2_DATE_RE = re.compile(r"^/Date\((-?\d+)(?:[+-]\d{4})?\)/$")

# The ISO 8601 duration V2 writes a time since midnight in: hours, minutes
# and whole or fractional seconds, each part optional.
_DURATION_RE = re.compile(r"^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$")

# A clock reading of one or two digits per part, the seconds part optional
# and whole or fractional.
_CLOCK_RE = re.compile(r"^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.\d+)?)?$")


def wire_value(value: object, edm_type: str) -> object:
    """Return ``value`` in the form a property of ``edm_type`` has in an
    OData v4 JSON answer.

    ``None`` stays ``None``. A value the type has no form for also becomes
    ``None`` — whatever the value is, the answer only ever carries forms
    of the declared type or null.
    """
    if value is None:
        return None
    try:
        return _wire_value(value, edm_type)
    except Exception:  # noqa: BLE001 - no form means null, never an error
        return None


def _wire_value(value: object, edm_type: str) -> object:
    """Dispatch ``value`` to the form of its declared type family."""
    if edm_type in _INT_RANGES:
        return _wire_integer(value, _INT_RANGES[edm_type])
    if edm_type in _REAL_TYPES:
        return _wire_real(value)
    if edm_type == "Edm.DateTimeOffset":
        parsed = _parse_datetime(value)
        return _render_datetime_offset(parsed) if parsed is not None else None
    if edm_type == "Edm.Date":
        parsed = _parse_datetime(value)
        if parsed is None:
            return None
        return f"{parsed.year:04d}-{parsed.month:02d}-{parsed.day:02d}"
    if edm_type == "Edm.TimeOfDay":
        return _wire_time_of_day(value)
    if edm_type == "Edm.Boolean":
        return _wire_boolean(value)
    if edm_type == "Edm.String":
        return _wire_string(value)
    # Every other type: a text stays, and anything else has no form.
    if isinstance(value, str):
        return value
    return None


def _wire_integer(value: object, bounds: tuple[int, int]) -> int | None:
    """The whole number a value writes, within the type's range — else None.

    A JSON number, a text that writes one (``"9007199254740993"``,
    ``"5.0"``) and a whole floating number all carry it as a JSON integer
    with every digit; a fraction or a value outside the range has no form.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        number = value
    elif isinstance(value, float):
        if not value.is_integer():
            return None
        number = int(value)
    elif isinstance(value, str):
        text_number = _decimal_text(value)
        if text_number is None:
            return None
        if not _is_whole(text_number):
            return None
        if not (bounds[0] <= text_number <= bounds[1]):
            return None
        number = int(text_number)
    else:
        return None
    if bounds[0] <= number <= bounds[1]:
        return number
    return None


def _wire_real(value: object) -> int | float | None:
    """The number a value writes for Decimal/Double/Single — else None.

    A JSON number is returned unchanged. A text that writes a number
    becomes it: a whole number of up to 38 digits in full, any other as
    the nearest double; a text that writes no number, or one that no
    double holds, has no form.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    if not isinstance(value, str):
        return None
    text_number = _decimal_text(value)
    if text_number is None:
        return None
    if _is_whole(text_number) and (
        text_number == 0 or text_number.adjusted() + 1 <= _MAX_FULL_DIGITS
    ):
        return int(text_number)
    return _nearest_double(text_number)


def _is_whole(number: Decimal) -> bool:
    """Whether a decimal is a whole number, read off its digits, never its size."""
    digits_tuple = number.as_tuple()
    if digits_tuple.exponent >= 0:
        return True
    fractional = -digits_tuple.exponent
    if fractional >= len(digits_tuple.digits):
        return all(zero == 0 for zero in digits_tuple.digits)
    return all(zero == 0 for zero in digits_tuple.digits[digits_tuple.exponent :])


def _decimal_text(text: str) -> Decimal | None:
    """The number a text writes — ``None`` when it writes no number."""
    try:
        number = Decimal(text)
    except (InvalidOperation, ValueError, OverflowError, TypeError):
        return None
    if not number.is_finite():
        return None
    return number


def _nearest_double(number: Decimal) -> float | None:
    """The double nearest to ``number`` — ``None`` when no double holds it."""
    try:
        result = float(number)
    except (OverflowError, ValueError):
        return None
    if not math.isfinite(result):
        return None
    return result


def _parse_datetime(value: object) -> datetime | None:
    """The instant a text names — ``None`` when it names none.

    The V2 ``/Date(<milliseconds>)/`` form counts from the Unix epoch in
    UTC; ISO 8601 texts without an offset name a UTC instant.
    """
    if not isinstance(value, str):
        return None
    match = _V2_DATE_RE.match(value)
    if match is not None:
        try:
            return _EPOCH + timedelta(milliseconds=int(match.group(1)))
        except OverflowError:
            return None
    try:
        parsed = datetime.fromisoformat(value)
    except (ValueError, TypeError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _render_datetime_offset(parsed: datetime) -> str:
    """The ISO 8601 text with an offset: ``Z`` for UTC, the named offset otherwise."""
    base = _datetime_base(parsed)
    if parsed.utcoffset() == timedelta(0):
        return base + "Z"
    offset = int(parsed.utcoffset().total_seconds())
    sign = "+" if offset >= 0 else "-"
    offset = abs(offset)
    hours, remainder = divmod(offset, 3600)
    minutes, seconds = divmod(remainder, 60)
    if seconds:
        return f"{base}{sign}{hours:02d}:{minutes:02d}:{seconds:02d}"
    return f"{base}{sign}{hours:02d}:{minutes:02d}"


def _datetime_base(parsed: datetime) -> str:
    """The date-and-time part, with a fraction of a second trimmed of zeros."""
    text = (
        f"{parsed.year:04d}-{parsed.month:02d}-{parsed.day:02d}"
        f"T{parsed.hour:02d}:{parsed.minute:02d}:{parsed.second:02d}"
    )
    if parsed.microsecond:
        text += "." + f"{parsed.microsecond:06d}".rstrip("0")
    return text


def _wire_time_of_day(value: object) -> str | None:
    """The time since midnight a text writes, as ``HH:MM:SS`` — else None.

    Accepts the ISO 8601 duration V2 writes (``PT13H20M05S``) and a clock
    reading of ``HH:MM`` or ``HH:MM:SS``. A day or more has no form.
    """
    if not isinstance(value, str):
        return None
    match = _DURATION_RE.match(value)
    if match is not None:
        hours = int(match.group(1) or 0)
        minutes = int(match.group(2) or 0)
        ratio = Decimal(match.group(3) or "0").as_integer_ratio()
        microseconds = (hours * 3600 + minutes * 60) * 10**6 + (
            ratio[0] * 10**6 // ratio[1]
        )
    else:
        match = _CLOCK_RE.match(value)
        if match is None:
            return None
        hours = int(match.group(1))
        minutes = int(match.group(2))
        seconds_text = match.group(3) or "0"
        if "." in seconds_text:
            whole_text, fraction_text = seconds_text.split(".", 1)
            fraction = int((fraction_text + "000000")[:6])
        else:
            whole_text, fraction = seconds_text, 0
        microseconds = (
            hours * 3600 + minutes * 60 + int(whole_text)
        ) * 10**6 + fraction
    if not 0 <= microseconds < _MICROSECONDS_PER_DAY:
        return None
    hours, remainder = divmod(microseconds, 3600 * 10**6)
    minutes, remainder = divmod(remainder, 60 * 10**6)
    seconds, fraction = divmod(remainder, 10**6)
    text = f"{hours:02d}:{minutes:02d}:{seconds:02d}"
    if fraction:
        text += "." + f"{fraction:06d}".rstrip("0")
    return text


def _wire_boolean(value: object) -> bool | None:
    """True and false, also when written as the texts ``"true"``/``"false"``."""
    if isinstance(value, bool):
        return value
    if value == "true":
        return True
    if value == "false":
        return False
    return None


def _wire_string(value: object) -> str | None:
    """A text as it is; any other value as its JSON text, ASCII and beyond alike."""
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False)
    except (TypeError, ValueError):
        return None
