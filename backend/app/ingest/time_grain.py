"""Calendar axis for a temporal chart series: the date a value names, the periods it
spans, and the SQL that dates a landed row's field.

A landed payload's date field is source text, and every source writes it in a shape of its
own.  An ISO 8601 date or date-time names the date AS WRITTEN — an offset is display detail,
and the day a reader of the chart means is the one printed in the text — while the OData V2
wire form ``/Date(ms)/`` names its UTC date.  Anything else names none, and that includes
the placeholders business systems write where there is no date (1900-01-01, 9999-12-31):
such a value belongs to no period, so the caller counts it separately rather than letting a
chart silently lose rows.

Dates are bounded to MIN_YEAR..MAX_YEAR, which keeps the period arithmetic below finite
without a caller-supplied span: one series can never walk more than three centuries.

The SQL twin (``named_date_sql``) applies the same shapes, ranges and bounds in the
database, so a landed row is dated as its text names it without the payload leaving the
warehouse.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone

GRAINS: tuple[str, ...] = ("day", "week", "month", "quarter", "year")

# The most points one series draws: the finest grain whose period count stays inside this
# wins, and when not even year does, the answer is year anyway (a long axis, not a clipped one).
MAX_PERIODS = 31

MIN_YEAR = 1901
MAX_YEAR = 2199

# The open ends of every period: a bound the caller leaves open spans to here, so a
# requested window always names a finite axis.
FIRST_DAY = date(MIN_YEAR, 1, 1)
LAST_DAY = date(MAX_YEAR, 12, 31)

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

# Both patterns match the WHOLE value, so a date with anything else attached to it — a V2
# payload followed by a note, a timestamp run into the next field — names nothing.  A time
# and its offset are matched shape by shape, not from a pool of date-shaped characters,
# and their ranges are checked below, so only a real time carries a date-time's day.
_ISO_DATE = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})"
    r"(?:[Tt ]([0-9]{2})(?::?([0-9]{2})(?::?([0-9]{2})(?:\.[0-9]+)?)?)?"
    r"([Zz]|[+-][0-9]{2}:?[0-9]{2})?)?\Z"
)
_V2_DATE = re.compile(r"/Date\(\s*(-?[0-9]{1,17})(?:[+-][0-9]{4})?\s*\)/\Z")

# The codepoints str.strip() removes — the SQL twin strips the same text before it matches.
_STRIP_CODEPOINTS = (
    0x09,
    0x0A,
    0x0B,
    0x0C,
    0x0D,
    0x1C,
    0x1D,
    0x1E,
    0x1F,
    0x20,
    0x85,
    0xA0,
    0x1680,
    0x2000,
    0x2001,
    0x2002,
    0x2003,
    0x2004,
    0x2005,
    0x2006,
    0x2007,
    0x2008,
    0x2009,
    0x200A,
    0x2028,
    0x2029,
    0x202F,
    0x205F,
    0x3000,
)

# The SQL twins of the two patterns above, for the database's regex engine.  The ISO twin
# folds the clock checks into the shape — the hour, minute and second, and the offset's
# hour and minute, are matched in range — so one match answers both the shape and the ranges.
_WS_CLASS = (
    "["
    + "".join("\\" + chr(c) if chr(c) in "\\^-]" else chr(c) for c in _STRIP_CODEPOINTS)
    + "]"
)
_STRIP_RE = f"^{_WS_CLASS}+|{_WS_CLASS}+$"
_ISO_SQL_RE = (
    r"^[0-9]{4}-[0-9]{2}-[0-9]{2}"
    r"(?:[Tt ](?:[01][0-9]|2[0-3])"
    r"(?::?[0-5][0-9](?::?[0-5][0-9](?:\.[0-9]+)?)?)?"
    r"(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):?[0-5][0-9])?)?"
    r"\Z"
)
_V2_SQL_RE = (
    r"^/Date\("
    + _WS_CLASS
    + r"*(-?[0-9]{1,17})(?:[+-][0-9]{4})?"
    + _WS_CLASS
    + r"*\)/\Z"
)
_V2_MS_SQL_RE = r"^/Date\(" + _WS_CLASS + r"*(-?[0-9]{1,17})"

# The V2 millisecond range whose UTC day falls in MIN_YEAR..MAX_YEAR — the same range the
# epoch addition in named_date can hold, in integer milliseconds.
_V2_MIN_MS = (
    date(MIN_YEAR, 1, 1).toordinal() - date(1970, 1, 1).toordinal()
) * 86_400_000
_V2_MAX_MS = (
    date(MAX_YEAR, 12, 31).toordinal() - date(1970, 1, 1).toordinal() + 1
) * 86_400_000 - 1


def named_date(value: object) -> date | None:
    """The calendar date *value* names, or None when it names none.

    Accepts an ISO 8601 date or date-time (the date as written, whatever offset it carries),
    the OData V2 ``/Date(ms)/`` form (its UTC date), and a ``date``/``datetime`` object.
    """
    if isinstance(value, datetime):
        candidate: date | None = value.date()
    elif isinstance(value, date):
        candidate = value
    elif isinstance(value, str):
        candidate = _date_from_text(value)
    else:
        candidate = None
    if candidate is None or not MIN_YEAR <= candidate.year <= MAX_YEAR:
        return None
    return candidate


def named_moment(text) -> str | None:
    """The date *text* names, as ``2026-05-04``, with its time when it names one.

    A time other than midnight follows the date as ``HH:MM``: the time as
    written for an ISO date-time (seconds dropped, an offset not converted),
    or the UTC time of an OData V2 ``/Date(ms)/`` value.  A midnight time,
    and a date with no time, answer with the date alone.  Returns None when
    the text names no date, as ``named_date`` decides it.
    """
    if isinstance(text, datetime):
        if not MIN_YEAR <= text.year <= MAX_YEAR:
            return None
        if text.hour or text.minute:
            return f"{text.date().isoformat()} {text.hour:02d}:{text.minute:02d}"
        return text.date().isoformat()
    if isinstance(text, date):
        if not MIN_YEAR <= text.year <= MAX_YEAR:
            return None
        return text.isoformat()
    if not isinstance(text, str):
        return None
    stripped = text.strip()
    iso = _ISO_DATE.fullmatch(stripped)
    if iso:
        if not _clock_is_valid(iso):
            return None
        try:
            day = date(int(iso.group(1)), int(iso.group(2)), int(iso.group(3)))
        except ValueError:
            return None
        if not MIN_YEAR <= day.year <= MAX_YEAR:
            return None
        hour, minute = (int(group) if group else 0 for group in iso.group(4, 5))
        if hour or minute:
            return f"{day.isoformat()} {hour:02d}:{minute:02d}"
        return day.isoformat()
    v2 = _V2_DATE.fullmatch(stripped)
    if v2:
        try:
            moment = _EPOCH + timedelta(milliseconds=int(v2.group(1)))
        except (OverflowError, OSError, ValueError):
            return None
        if not MIN_YEAR <= moment.year <= MAX_YEAR:
            return None
        if moment.hour or moment.minute:
            return f"{moment.date().isoformat()} {moment.hour:02d}:{moment.minute:02d}"
        return moment.date().isoformat()
    return None


def _date_from_text(text: str) -> date | None:
    text = text.strip()
    iso = _ISO_DATE.fullmatch(text)
    if iso:
        if not _clock_is_valid(iso):
            return None
        try:
            return date(int(iso.group(1)), int(iso.group(2)), int(iso.group(3)))
        except ValueError:  # 2026-02-30, 2026-13-01: shaped like a date, is not one
            return None
    v2 = _V2_DATE.fullmatch(text)
    if v2:
        try:
            return (_EPOCH + timedelta(milliseconds=int(v2.group(1)))).date()
        except (OverflowError, OSError, ValueError):
            return None
    return None


def _clock_is_valid(match: re.Match[str]) -> bool:
    """Whether the time and the offset *match* names are within their ISO 8601 ranges."""
    hour, minute, second = (int(g) if g else 0 for g in match.group(4, 5, 6))
    offset = match.group(7)
    offset_hour = 0
    offset_minute = 0
    if offset and offset not in ("Z", "z"):
        digits = offset[1:].replace(":", "")
        offset_hour, offset_minute = int(digits[:2]), int(digits[2:])
    return (
        hour <= 23
        and minute <= 59
        and second <= 59
        and offset_hour <= 23
        and offset_minute <= 59
    )


@dataclass(frozen=True)
class Period:
    """A requested span over one date field: the field to date by, and its ends.

    An end left as None is open: ``bounds()`` spans it to the calendar's edge, so the
    window is always finite and the axis always has both ends.
    """

    field: str
    first: date | None = None
    last: date | None = None

    def bounds(self) -> tuple[date, date]:
        """(first, last) with each open end spanned to the calendar's edge."""
        return (self.first or FIRST_DAY, self.last or LAST_DAY)

    def holds(self, value: object) -> bool:
        """Whether *value* names a date inside the window (both ends inclusive)."""
        day = named_date(value)
        if day is None:
            return False
        first, last = self.bounds()
        return first <= day <= last

    def previous(self) -> Period | None:
        """The window of this one's length directly before it, or None when there is none.

        Its span is the days this window covers, ending the day before this one
        starts.  A window with an open end has no span to measure, and a window whose
        predecessor would start before the calendar's floor is the first one: it has none.
        """
        if self.first is None or self.last is None:
            return None
        span_days = (self.last - self.first).days + 1
        prev_last = self.first - timedelta(days=1)
        prev_first = prev_last - timedelta(days=span_days - 1)
        if prev_first < FIRST_DAY:
            return None
        return Period(self.field, prev_first, prev_last)


def strip_text_sql(field_expr: str) -> tuple[str, list[str]]:
    """(expression, params): the text *field_expr* yields, stripped as named_date strips it.

    *field_expr* is a SQL expression yielding the field's text or NULL; the returned
    expression is its leading and trailing whitespace removed, the same characters
    ``named_date`` strips before it matches.
    """
    return f"REGEXP_REPLACE({field_expr}, %s, '', 'g')", [_STRIP_RE]


def named_date_sql() -> tuple[str, list[str]]:
    """(expression, params): the date the stripped text in column ``s`` names.

    The SQL twin of ``named_date`` for a landed row's field: the same ISO and V2 shapes,
    the same clock, calendar and MIN_YEAR..MAX_YEAR checks, so the answer is the date
    ``named_date`` would name for the text.  The caller supplies the field's stripped
    text as column ``s`` (see ``strip_text_sql``); a NULL or unrecognised text answers
    NULL.  The expression and its params are for psycopg2 queries.
    """
    expression = f"""
CASE
  WHEN s IS NULL THEN NULL
  WHEN s ~ %s THEN
    CASE
      WHEN (substring(s FROM 1 FOR 4))::int BETWEEN {MIN_YEAR} AND {MAX_YEAR}
       AND (substring(s FROM 6 FOR 2))::int BETWEEN 1 AND 12
       AND (substring(s FROM 9 FOR 2))::int BETWEEN 1
           AND 31 - (CASE (substring(s FROM 6 FOR 2))::int
                      WHEN 2 THEN CASE WHEN (substring(s FROM 1 FOR 4))::int %% 4 = 0
                                        AND (substring(s FROM 1 FOR 4))::int %% 100 <> 0
                                   OR (substring(s FROM 1 FOR 4))::int %% 400 = 0
                                  THEN 2 ELSE 3 END
                      WHEN 4 THEN 1 WHEN 6 THEN 1 WHEN 9 THEN 1 WHEN 11 THEN 1
                      ELSE 0 END)
      THEN make_date((substring(s FROM 1 FOR 4))::int,
                     (substring(s FROM 6 FOR 2))::int,
                     (substring(s FROM 9 FOR 2))::int)
      ELSE NULL
    END
  WHEN s ~ %s THEN
    CASE
      WHEN (substring(s FROM %s))::bigint BETWEEN {_V2_MIN_MS} AND {_V2_MAX_MS}
      THEN ((TIMESTAMPTZ '1970-01-01 00:00:00+00'
             + (substring(s FROM %s))::bigint * INTERVAL '1 millisecond')
            AT TIME ZONE 'UTC')::date
      ELSE NULL
    END
  ELSE NULL
END"""
    return expression, [_ISO_SQL_RE, _V2_SQL_RE, _V2_MS_SQL_RE, _V2_MS_SQL_RE]


def grain_for(first: date, last: date) -> str:
    """The finest grain that covers first..last in at most ``MAX_PERIODS`` periods.

    When not even year fits, it is year: a long axis is drawn, not clipped.
    """
    for grain in GRAINS:
        if len(period_starts(first, last, grain)) <= MAX_PERIODS:
            return grain
    return GRAINS[-1]


def period_start(value: date, grain: str) -> date:
    """The first day of the *grain* period holding *value*; a week starts on Monday."""
    if grain == "day":
        return value
    if grain == "week":
        return value - timedelta(days=value.weekday())
    if grain == "month":
        return date(value.year, value.month, 1)
    if grain == "quarter":
        return date(value.year, (value.month - 1) // 3 * 3 + 1, 1)
    if grain == "year":
        return date(value.year, 1, 1)
    raise ValueError(f"Unsupported grain: {grain}")


def period_starts(first: date, last: date, grain: str) -> list[date]:
    """Every period start from the one holding *first* to the one holding *last*, in order."""
    if last < first:
        raise ValueError("last date precedes the first")
    starts: list[date] = []
    current = period_start(first, grain)
    while current <= last:
        starts.append(current)
        current = _next_start(current, grain)
    return starts


def _next_start(start: date, grain: str) -> date:
    if grain == "day":
        return start + timedelta(days=1)
    if grain == "week":
        return start + timedelta(days=7)
    months = {"month": 1, "quarter": 3, "year": 12}[grain]
    year, month = divmod(start.year * 12 + start.month - 1 + months, 12)
    return date(year, month + 1, 1)


def label(start: date, grain: str) -> str:
    """The axis label of the period that starts on *start*.

    A day is its ISO date; a week is its Monday; then ``2026-11``, ``2026-Q4``, ``2026``.
    """
    if grain in ("day", "week"):
        return start.isoformat()
    if grain == "month":
        return f"{start.year}-{start.month:02d}"
    if grain == "quarter":
        return f"{start.year}-Q{(start.month - 1) // 3 + 1}"
    if grain == "year":
        return str(start.year)
    raise ValueError(f"Unsupported grain: {grain}")


def points(
    samples: Sequence[tuple[date | None, float | None]],
    agg: str,
    period: Period | None = None,
) -> tuple[list[list[object]], str | None, int]:
    """Fold ``(date, number)`` samples into ``[[label, value], …]``, the grain, the undated count.

    One point per period in time order, gaps included: a period without a sample is 0 for
    count and sum, and an average needs a number, so a period carrying none is None.  Its
    value is the sum of the period's numbers over how many there are.  Samples that name no
    date are counted in the returned total and appear in no point.  With a *period*, the
    axis spans the window's ends (not the sample's) so empty leading and trailing periods
    still draw; no sample in the window draws no point.
    """
    if agg not in ("count", "sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    dated = [(d, n) for d, n in samples if d is not None]
    undated_rows = len(samples) - len(dated)
    if not dated:
        return [], None, undated_rows

    first = (period and period.first) or min(d for d, _ in dated)
    last = (period and period.last) or max(d for d, _ in dated)
    grain = grain_for(first, last)

    totals: dict[date, float] = {}
    counts: dict[date, int] = {}
    for day, number in dated:
        key = period_start(day, grain)
        if agg == "count":
            counts[key] = counts.get(key, 0) + 1
        elif number is not None:
            totals[key] = totals.get(key, 0.0) + number
            counts[key] = counts.get(key, 0) + 1

    built: list[list[object]] = []
    for start in period_starts(first, last, grain):
        if agg == "count":
            value: object = counts.get(start, 0)
        elif agg == "sum":
            value = round(totals.get(start, 0.0), 4)
        else:
            held = counts.get(start, 0)
            value = round(totals[start] / held, 4) if held else None
        built.append([label(start, grain), value])
    return built, grain, undated_rows


def day_series(
    days: Sequence[tuple[date, int, float, int]],
    agg: str,
    period: Period | None = None,
) -> tuple[list[list[object]], str | None]:
    """Fold per-day figures into ``[[label, value], …]`` and the grain.

    Each entry is ``(day, rows, number sum, number count)`` for one day — the figures
    the database sums where the rows live.  One point per period in time order, gaps
    included: a period without a day is 0 for count and sum.  An average is the mean of
    the rows that hold a number in its days — their numbers summed over how many there
    are, not the mean of the days' means — and a period holding no number is None.  With a
    *period*, the axis spans the window's ends (not the days') so empty leading and
    trailing periods still draw; no day in the window draws no point.
    """
    if agg not in ("count", "sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    if not days:
        return [], None

    first = (period and period.first) or min(day for day, *_ in days)
    last = (period and period.last) or max(day for day, *_ in days)
    grain = grain_for(first, last)

    rows_by: dict[date, int] = {}
    sum_by: dict[date, float] = {}
    held_by: dict[date, int] = {}
    for day, rows, num_sum, num_count in days:
        key = period_start(day, grain)
        rows_by[key] = rows_by.get(key, 0) + rows
        sum_by[key] = sum_by.get(key, 0.0) + num_sum
        held_by[key] = held_by.get(key, 0) + num_count

    built: list[list[object]] = []
    for start in period_starts(first, last, grain):
        if agg == "count":
            value: object = rows_by.get(start, 0)
        elif agg == "sum":
            value = round(sum_by.get(start, 0.0), 4)
        else:
            held = held_by.get(start, 0)
            value = round(sum_by[start] / held, 4) if held else None
        built.append([label(start, grain), value])
    return built, grain
