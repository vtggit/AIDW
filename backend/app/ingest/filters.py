"""OData page-URL builder for cursor ingest.

Pure string construction, no network: given the connection endpoint, the entity set, and an
optional (cursor field, watermark, kind), build the ``$top``/``$orderby``/``$filter`` page URL.
Literal style is kind- and protocol-aware: numerics are validated bare literals, V2 timestamps use
the ``datetime'...'`` literal form, or ``datetimeoffset'...'`` when the cursor field's type is
``DateTimeOffset``, V4 timestamps are bare ISO-8601, and string literals are single-quoted with
embedded quotes doubled (the OData escape). Parameter values are percent-encoded, and a literal
``&`` in a watermark (hostile payload) stays encoded — an unencoded ``&`` would split the query
string into a stray parameter and break the page URL.
"""

import math
import re
import urllib.parse
from datetime import datetime, timezone

# Sub-delims safe to leave raw inside a query string. ``&`` (and ``;``) are deliberately NOT in
# the set: they separate query parameters, so a literal ``&`` in a filter value must be
# percent-encoded or it would break the page URL into a stray parameter.
_QUERY_SAFE = "$=,()'"

_OFFSET_SUFFIX = re.compile(r"[+-]\d{2}(?::?\d{2})?$")


def _is_datetimeoffset(data_type: str | None) -> bool:
    return bool(data_type) and (
        data_type.strip().rsplit(".", 1)[-1].lower() == "datetimeoffset"
    )


def _has_offset(watermark: str) -> bool:
    if watermark.endswith(("Z", "z")):
        return True
    if "T" not in watermark and " " not in watermark:
        return False
    return bool(_OFFSET_SUFFIX.search(watermark))


def _filter_literal(
    watermark: str,
    cursor_kind: str | None,
    protocol_version: str | None,
    data_type: str | None = None,
) -> str:
    kind = (cursor_kind or "string").lower()
    if kind == "numeric":
        # fail loud on anything that isn't a finite number — no injection, no 'gt inf' literals
        if not math.isfinite(float(watermark)):
            raise ValueError(f"non-finite numeric watermark: {watermark!r}")
        return watermark
    if kind == "timestamp":
        is_v2 = (protocol_version or "").upper().startswith("V2")
        is_datetimeoffset = is_v2 and _is_datetimeoffset(data_type)
        if watermark.lstrip("-").isdigit():
            # a normalized V2 /Date(ms)/ watermark: render the V2 literal of its UTC
            # ISO projection, with a ``Z`` for a DateTimeOffset field
            try:
                iso = datetime.fromtimestamp(
                    int(watermark) / 1000, tz=timezone.utc
                ).strftime("%Y-%m-%dT%H:%M:%S")
            except (ValueError, OverflowError, OSError) as exc:
                raise ValueError(
                    f"timestamp watermark out of datetime range: {watermark!r}"
                ) from exc
            if is_datetimeoffset:
                return f"datetimeoffset'{iso}Z'"
            return f"datetime'{iso}'"
        if is_datetimeoffset:
            if _has_offset(watermark):
                return f"datetimeoffset'{watermark}'"
            return f"datetimeoffset'{watermark}Z'"
        if is_v2:
            return f"datetime'{watermark.rstrip('Z')}'"
        return watermark
    escaped = watermark.replace("'", "''")
    return f"'{escaped}'"


def build_page_url(
    endpoint: str,
    entity_set: str,
    top: int,
    protocol_version: str | None = None,
    cursor_field: str | None = None,
    watermark: str | None = None,
    cursor_kind: str | None = None,
    key_fields: list[str] | None = None,
    skip: int | None = None,
    cursor_type: str | None = None,
) -> str:
    """Build the data-page URL for one ingest fetch. With no cursor field the page is a plain
    ``$top`` sample of the set; with a cursor field the page is ordered by it ascending — the
    business-key fields following it (``$orderby=<cursor> asc,<key1> asc,...``) so rows sharing
    a cursor value keep one stable order across ``$skip`` pages — and, once a watermark exists,
    filtered to rows at-or-after the watermark. Without a cursor field the page is ordered by
    the business-key fields alone (``$orderby=<key1> asc,...``), and with neither a cursor
    field nor key fields there is no ``$orderby``; a ``$filter`` still needs a cursor field.
    That at-or-after (``ge``) comparison is rendered
    as ``field gt X or field eq X`` — OData comparison operators bind tighter than ``or``, so it
    selects exactly the rows ``ge X`` would: rows sharing the watermark value are re-read rather
    than skipped. Safe because records upsert by business key, so the re-read adds no duplicates
    while a tie group at the watermark can never be lost to the filter. ``skip``, when given,
    appends ``$skip=<n>`` — the client-side continuation of a FULL page that carried no
    ``@odata.nextLink``. A V2 timestamp watermark is rendered as ``datetime'...'``, or as
    ``datetimeoffset'...'`` when ``cursor_type`` names a ``DateTimeOffset`` field; V4 timestamp
    watermarks stay bare ISO-8601."""
    base = endpoint.rstrip("/")
    parts = [f"$top={int(top)}", "$format=json"]
    order = []
    if cursor_field:
        order.append(f"{cursor_field} asc")
    for key_field in key_fields or []:
        order.append(f"{key_field} asc")
    if order:
        parts.append(
            "$orderby=" + urllib.parse.quote(",".join(order), safe=_QUERY_SAFE)
        )
    if cursor_field and watermark is not None and watermark != "":
        literal = _filter_literal(
            watermark, cursor_kind, protocol_version, data_type=cursor_type
        )
        parts.append(
            "$filter="
            + urllib.parse.quote(
                f"{cursor_field} gt {literal} or {cursor_field} eq {literal}",
                safe=_QUERY_SAFE,
            )
        )
    if skip is not None:
        parts.append(f"$skip={int(skip)}")
    return f"{base}/{urllib.parse.quote(entity_set)}?{'&'.join(parts)}"
