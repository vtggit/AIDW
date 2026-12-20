"""OData v4 feed surface.

Exposes the discovered datasets as an OData v4 service: a service document at
the service root, a CSDL 4.0 EDMX metadata document at ``/$metadata``, and an
entity-set read at ``/{entity_set}`` that renders the ingested payloads for a
dataset as OData v4 entity instances.

This module performs no credential handling of its own — every route depends
on :func:`app.feed.auth.require_feed_credential`, and no Basic / X-Api-Key
parsing happens here.  Naming is delegated to :mod:`app.feed.naming`, and the
database is read only through :func:`app.db.connection.get_cursor`.  Every
response carries the ``OData-Version: 4.0`` header.

Field identifiers are ordered by ``discovered_fields.field_position`` (then
``name``) and, when two or more fields sanitize to the same OData identifier,
disambiguated deterministically by appending a numeric suffix in that order
(the first keeps the base identifier, the second gets ``<base>2``, the third
``<base>3``, ...). A candidate that is already taken by an earlier field —
whether as a base or as a generated suffix — is skipped, so the emitted
identifiers are always globally unique. The same mapping is shared by
``$metadata`` generation and the entity render, so the CSDL stays schema-valid
(at most one ``<Property>`` per identifier) and no field's data is silently
shadowed in entity payloads or ``$filter``/``$orderby``.
"""

# parity: backend-only consumed by Excel and BI clients over OData v4, never a browser screen

import os
from datetime import datetime, timezone
from decimal import Decimal
from urllib.parse import quote

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response

from app.config import FEED_EXTERNAL_BASE_URL, FEED_TRUST_FORWARDED_HEADERS
from app.db.connection import get_cursor
from app.feed.auth import require_feed_credential
from app.feed.filter_eval import FilterPropertyError, evaluate
from app.feed.filter_parse import FilterSyntaxError, parse_filter
from app.feed.naming import edm_type_for, entity_set_names, odata_identifier
from app.feed.wire import wire_value

router = APIRouter(prefix="/api/feed/v4", tags=["feed-odata"])

_ODATA_VERSION = "4.0"

# System query options the entity-set read understands. Anything else that
# starts with ``$`` is rejected with 501.
_SUPPORTED_QUERY_OPTIONS = {"$top", "$skip", "$count", "$select", "$orderby", "$filter"}

_NUMERIC_EDM_TYPES = {
    "Edm.Int16",
    "Edm.Int32",
    "Edm.Int64",
    "Edm.Byte",
    "Edm.SByte",
    "Edm.Decimal",
    "Edm.Double",
    "Edm.Single",
}
_DATE_EDM_TYPES = {"Edm.DateTimeOffset", "Edm.Date"}


def _odata_headers() -> dict[str, str]:
    """Headers every feed response must carry."""
    return {"OData-Version": _ODATA_VERSION}


def _odata_error(status: int, message: str) -> JSONResponse:
    """Build the standard OData error response body and headers."""
    return JSONResponse(
        status_code=status,
        content={"error": {"code": str(status), "message": message}},
        headers=_odata_headers(),
    )


def _first_forwarded_proto_is_https(header: str | None) -> bool:
    """True when the first value of an X-Forwarded-Proto header is https.

    Proxies append the schemes they saw, comma-separated, so the first entry
    is the client's; it may differ in case.
    """
    if header is None:
        return False
    return header.split(",", 1)[0].lower() == "https"


def _external_base_url(request: Request) -> str:
    """Compute the external base URL for feed responses.

    Priority:
    1. ``FEED_EXTERNAL_BASE_URL`` setting (when non-empty).
    2. ``X-Forwarded-Proto`` + ``X-Forwarded-Host`` headers (when
       ``FEED_TRUST_FORWARDED_HEADERS`` is true and both are present).
    3. ``str(request.base_url)`` — with the scheme upgraded to ``https``
       when the first value of ``X-Forwarded-Proto`` is ``https``, in any
       case and also with more values after a comma; the host and port of
       ``base_url`` stay untouched, and any other first value changes
       nothing. A trusted TLS terminator prepends the client's real scheme
       to the header, so this is where an http inbound scheme becomes https
       in the feed's links. The header needs no trust setting of its own:
       it can only turn http into https, never the other way round, and
       only in the answer to the request that carries it.
    """
    if FEED_EXTERNAL_BASE_URL:
        return FEED_EXTERNAL_BASE_URL.rstrip("/")
    if FEED_TRUST_FORWARDED_HEADERS:
        proto = request.headers.get("x-forwarded-proto")
        host = request.headers.get("x-forwarded-host")
        if proto and host:
            return f"{proto}://{host}"
    base_url = request.base_url
    if _first_forwarded_proto_is_https(request.headers.get("x-forwarded-proto")):
        base_url = base_url.replace(scheme="https")
    return str(base_url).rstrip("/")


def _load_datasets() -> list[dict]:
    """Return the datasets rows the feed exposes, in stable order."""
    with get_cursor() as cur:
        cur.execute("SELECT id, name, created_at FROM datasets ORDER BY id")
        rows = cur.fetchall()
    return [dict(row) for row in rows]


def _load_fields(dataset_id: str) -> list[dict]:
    """Return the discovered fields for a single dataset.

    Ordered by ``field_position`` (NULLs last) then ``name`` — the canonical
    order the feed advertises and disambiguates field identifiers in.
    The rows carry ``id`` and ``is_key`` for the PII masking of the
    entity-set read: ``id`` selects which fields are masked and ``is_key``
    decides whether a masked key field pseudonymizes the business key.
    """
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name, data_type, is_key FROM discovered_fields "
            "WHERE dataset_id = %s "
            "ORDER BY field_position NULLS LAST, name",
            (dataset_id,),
        )
        rows = cur.fetchall()
    return [dict(row) for row in rows]


def _pii_flagged_field_ids(dataset_id: str) -> set[str]:
    """Return the field ids of a dataset carrying an active PII flag.

    A flag is active when its status is ``flagged`` or ``confirmed`` — the
    same rule the dashboard series data and the profiler withhold on.
    """
    with get_cursor() as cur:
        cur.execute(
            "SELECT DISTINCT discovered_field_id FROM pii_flags "
            "WHERE dataset_id = %s AND status IN ('flagged', 'confirmed') "
            "AND discovered_field_id IS NOT NULL",
            (dataset_id,),
        )
        rows = cur.fetchall()
    return {row["discovered_field_id"] for row in rows}


def _load_payloads(dataset_id: str, pseudonymize_key: bool = False) -> list[dict]:
    """Return the ingested payloads for a dataset, ordered by business_key.

    With ``pseudonymize_key`` the rows are ordered by their id instead and
    the id is selected so the render can stand in for the business key.
    """
    with get_cursor() as cur:
        if pseudonymize_key:
            cur.execute(
                "SELECT id, business_key, payload FROM ingested_payloads "
                "WHERE dataset_id = %s ORDER BY id",
                (dataset_id,),
            )
        else:
            cur.execute(
                "SELECT business_key, payload FROM ingested_payloads "
                "WHERE dataset_id = %s ORDER BY business_key",
                (dataset_id,),
            )
        rows = cur.fetchall()
    return [dict(row) for row in rows]


def _xml_escape(value: str) -> str:
    """Escape a value for safe inclusion in XML text/attribute content."""
    return (
        value.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _page_size() -> int:
    """Return the feed page size, read from the environment at call time."""
    raw = os.environ.get("FEED_PAGE_SIZE")
    if raw is None:
        return 1000
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return 1000
    return value if value > 0 else 1000


def _feed_top_max() -> int:
    """Return the feed $top maximum, read from the environment at call time."""
    raw = os.environ.get("FEED_TOP_MAX")
    if raw is None:
        return 5000
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return 5000
    return value if value > 0 else 5000


def _metadata_max_age() -> int:
    """Return the metadata cache max-age, read from the environment at call time."""
    raw = os.environ.get("FEED_METADATA_MAX_AGE")
    if raw is None:
        return 300
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return 300
    return value if value > 0 else 300


def _parse_int_option(value: str) -> int | None:
    """Parse a non-negative integer query option; ``None`` when invalid."""
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed >= 0 else None


def _build_next_link(
    base_url: str,
    set_name: str,
    skip: int,
    top: int | None,
    count: bool,
    select: str | None = None,
    orderby: str | None = None,
    filter_text: str | None = None,
) -> str:
    """Build the ``@odata.nextLink`` for the next page of a set read."""
    parts = [f"{base_url}/api/feed/v4/{set_name}?$skip={skip}"]
    if top is not None:
        parts.append(f"&$top={top}")
    if count:
        parts.append("&$count=true")
    if select is not None:
        parts.append(f"&$select={quote(select, safe=',')}")
    if orderby is not None:
        parts.append(f"&$orderby={quote(orderby, safe=',')}")
    if filter_text is not None:
        parts.append(f"&$filter={quote(filter_text, safe='')}")
    return "".join(parts)


def _field_identifiers(fields: list[dict]) -> list[str]:
    """Return the disambiguated OData identifier for each field, in order.

    ``fields`` must already be in canonical order (``field_position`` then
    ``name``). When two or more fields sanitize to the same OData identifier,
    the first keeps the base identifier and each subsequent one gets a numeric
    suffix (``<base>2``, ``<base>3``, ...). A candidate that is already taken
    by an earlier field — whether as a base or as a generated suffix — is
    skipped, so the emitted identifiers are always globally unique: the CSDL
    carries at most one ``<Property>`` per identifier and no field's data is
    shadowed in the entity render. ``business_key`` is always reserved, so a
    field that sanitizes to the key property's own identifier is
    disambiguated exactly like a field-to-field collision. The mapping is
    deterministic and stable across schema reads, and is shared by
    ``$metadata`` generation and the entity render.
    """
    identifiers: list[str] = []
    # ``business_key`` is reserved: it names the key property every entity
    # carries, so a field that sanitizes to the same identifier takes a
    # numeric suffix instead of shadowing the key in entity payloads, the
    # CSDL and ``$filter``/``$orderby``.
    used: set[str] = {"business_key"}
    for field in fields:
        base = odata_identifier(field["name"])
        candidate = base
        suffix = 1
        while candidate in used:
            suffix += 1
            candidate = f"{base}{suffix}"
        used.add(candidate)
        identifiers.append(candidate)
    return identifiers


def _advertised_properties(
    fields: list[dict], identifiers: list[str]
) -> dict[str, str]:
    """Map each advertised OData property name to its original field name.

    ``business_key`` maps to itself; every declared field maps to its original
    name under its (disambiguated) OData identifier.
    """
    properties: dict[str, str] = {"business_key": "business_key"}
    for field, identifier in zip(fields, identifiers):
        properties[identifier] = field["name"]
    return properties


def _property_edm_type(
    property_name: str, fields: list[dict], identifiers: list[str]
) -> str:
    """Return the Edm type for an advertised property name."""
    if property_name == "business_key":
        return "Edm.String"
    for field, identifier in zip(fields, identifiers):
        if identifier == property_name:
            return edm_type_for(field.get("data_type"))
    return "Edm.String"


def _coerce_sort_value(value, edm_type: str):
    """Coerce a payload value to a sortable value for its Edm type family.

    Returns ``None`` when the value is ``None`` or the conversion fails. For
    ``Edm.Boolean`` the value is returned only when it is a JSON boolean
    (``True``/``False``); any other value — including the strings ``"true"``
    and ``"false"`` — yields ``None`` so it sorts as "no ordering", the same
    rule ``filter_eval`` applies to boolean comparisons.
    """
    if value is None:
        return None
    try:
        if edm_type in _NUMERIC_EDM_TYPES:
            return Decimal(str(value))
        if edm_type in _DATE_EDM_TYPES:
            text = str(value)
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            if "T" not in text:
                text = text + "T00:00:00+00:00"
            parsed = datetime.fromisoformat(text)
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed
        if edm_type == "Edm.Boolean":
            if isinstance(value, bool):
                return value
            return None
        return str(value)
    except (TypeError, ValueError, ArithmeticError):
        return None


def _sort_key(value, edm_type: str):
    """Build the (is_none, coerced) sort key for one property value.

    Kept for parity with the coercion contract; the entity-set read sorts via
    :func:`_sort_entities`, which keeps no-ordering values last in both
    directions rather than relying on a single reversed tuple key.
    """
    coerced = _coerce_sort_value(value, edm_type)
    return (coerced is None, coerced)


def _sort_entities(
    entities: list[dict], order_items, fields: list[dict], identifiers: list[str]
) -> list[dict]:
    """Sort rendered entities by the parsed ``$orderby`` items.

    Rows whose value does not coerce to a sortable value (``None``, or a value
    that fails coercion for its Edm type) always sort LAST, regardless of
    direction — the same "no ordering" rule ``$filter`` applies. Direction is
    applied only to the rows that do carry a sortable value, so a descending
    sort never floats the no-ordering rows to the front.
    """
    ordered = list(entities)
    for property_name, descending in reversed(order_items):
        edm_type = _property_edm_type(property_name, fields, identifiers)

        def _coerce(row, _edm_type=edm_type, _prop=property_name):
            return _coerce_sort_value(row.get(_prop), _edm_type)

        with_value: list[tuple] = []
        without_value: list[dict] = []
        for row in ordered:
            coerced = _coerce(row)
            if coerced is None:
                without_value.append(row)
            else:
                with_value.append((coerced, row))
        with_value.sort(key=lambda pair: pair[0], reverse=descending)
        ordered = [row for _, row in with_value] + without_value
    return ordered


def _parse_select(raw: str, properties: dict[str, str]) -> list[str] | None:
    """Parse a ``$select`` option into an ordered list of property names.

    Returns ``None`` (with the offending item named) when an item is empty or
    not an advertised property.
    """
    selected: list[str] = []
    for item in raw.split(","):
        name = item.strip()
        if not name or name not in properties:
            return None
        selected.append(name)
    return selected


def _parse_orderby(
    raw: str, properties: dict[str, str]
) -> list[tuple[str, bool]] | None:
    """Parse an ``$orderby`` option into ``(property, descending)`` pairs.

    Returns ``None`` (with the offending item named) when an item is empty,
    the property is unknown, the direction is not asc/desc, or there are
    extra tokens.
    """
    items: list[tuple[str, bool]] = []
    for item in raw.split(","):
        tokens = item.split()
        if not tokens:
            return None
        property_name = tokens[0]
        if property_name not in properties:
            return None
        descending = False
        if len(tokens) > 1:
            if len(tokens) > 2:
                return None
            direction = tokens[1].lower()
            if direction not in ("asc", "desc"):
                return None
            descending = direction == "desc"
        items.append((property_name, descending))
    return items


# Largest value a PostgreSQL ``LIMIT``/``OFFSET`` argument may hold (bigint).
_INT8_MAX = 2**63 - 1


def _load_payload_page(
    dataset_id: str,
    skip: int,
    top: int | None,
    page_size: int,
    pseudonymize_key: bool = False,
) -> tuple[list[dict], bool] | None:
    """Fetch one page of a dataset's payloads with a single LIMIT/OFFSET query.

    Unfiltered, unsorted reads never materialise the whole dataset: the page
    holds at most the page capacity — the page size, or ``min(page size,
    $top)`` when ``$top`` is given — rows starting at ``$skip`` in
    ``business_key`` order, and the query asks for one extra (probe) row
    beyond the capacity. The probe row decides the returned ``more_rows``
    flag and is never returned itself. With ``pseudonymize_key`` the page is
    the id-ordered twin of the business-key statement (id selected,
    ``ORDER BY id``) with the same limit and offset parameters, so the key
    property can be pseudonymized to the payload row id.

    A ``$skip`` beyond the largest SQL ``OFFSET`` is served as an empty page
    (``([], False)``) without any query: no table can hold that many rows, so
    no payload sits at such an offset and nothing remains past it — the exact
    body the full-read path would produce, without fetching the dataset.

    Returns ``(page_rows, more_rows)``, or ``None`` only when the probe limit
    itself does not fit in a SQL ``bigint`` (a page size beyond bigint, which
    only an operator can configure) so the caller can fall back to the
    full-read path instead of raising.
    """
    capacity = page_size if top is None else min(page_size, top)
    if skip > _INT8_MAX:
        return [], False
    if capacity + 1 > _INT8_MAX:
        return None
    with get_cursor() as cur:
        if pseudonymize_key:
            cur.execute(
                "SELECT id, business_key, payload FROM ingested_payloads "
                "WHERE dataset_id = %s ORDER BY id "
                "LIMIT %s OFFSET %s",
                (dataset_id, capacity + 1, skip),
            )
        else:
            cur.execute(
                "SELECT business_key, payload FROM ingested_payloads "
                "WHERE dataset_id = %s ORDER BY business_key "
                "LIMIT %s OFFSET %s",
                (dataset_id, capacity + 1, skip),
            )
        rows = [dict(row) for row in cur.fetchall()]
    more_rows = len(rows) > capacity
    return rows[:capacity], more_rows


def _count_dataset_payloads(dataset_id: str) -> int:
    """Return the number of ingested payloads stored for a dataset."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS total FROM ingested_payloads " "WHERE dataset_id = %s",
            (dataset_id,),
        )
        row = cur.fetchone()
    return int(row["total"])


def _render_entities(
    rows: list[dict],
    fields: list[dict],
    identifiers: list[str],
    masked_field_ids: frozenset[str] = frozenset(),
    pseudonymize_key: bool = False,
) -> list[dict]:
    """Render payload rows to their full entity dicts.

    Each row becomes ``business_key`` plus one key per declared field, named
    by its disambiguated OData identifier and valued by the original field
    name in the payload, in the form the field's declared type carries in an
    OData v4 JSON answer (null when the type has no form for it). A field
    whose ``id`` is in ``masked_field_ids`` renders as null, and with
    ``pseudonymize_key`` the ``business_key`` property is the payload row's
    id instead of the business key.
    """
    entities: list[dict] = []
    for row in rows:
        payload = row.get("payload") or {}
        entity: dict = {
            "business_key": (
                row.get("id") if pseudonymize_key else row.get("business_key")
            )
        }
        for field, identifier in zip(fields, identifiers):
            if field.get("id") in masked_field_ids:
                entity[identifier] = None
            else:
                entity[identifier] = wire_value(
                    payload.get(field["name"]),
                    edm_type_for(field.get("data_type")),
                )
        entities.append(entity)
    return entities


def _render_page_response(
    page: list[dict],
    selected: list[str] | None,
    skip: int,
    top: int | None,
    total: int,
    count: bool,
    request: Request,
    entity_set: str,
    select_raw: str | None,
    orderby_raw: str | None,
    filter_raw: str | None,
) -> JSONResponse:
    """Render a page of entity dicts into the entity-set JSON response.

    Shared by the SQL page query (unfiltered/unsorted reads) and the
    full-read path (``$filter``/``$orderby``) so both produce byte-for-byte
    identical bodies: the same ``@odata.context`` (the set alone without
    ``$select``, the set with the selected properties in parentheses in
    ``$select`` order with it), the same ``value`` (including any ``$select``
    projection), the same ``@odata.count`` when requested, and the same
    ``@odata.nextLink`` budgeting — emitted only while rows remain past the
    page and the ``$top`` budget (when present) still has room, and carrying
    the remaining budget plus ``$skip``, ``$count``, ``$select`` and
    ``$orderby`` through to the next page.
    """
    value = []
    for entity in page:
        if selected is None:
            value.append(entity)
        else:
            projected = {}
            for property_name in selected:
                projected[property_name] = entity.get(property_name)
            value.append(projected)

    base_url = _external_base_url(request)
    context = f"{base_url}/api/feed/v4/$metadata#{entity_set}"
    if selected is not None:
        context += f"({','.join(selected)})"
    body: dict = {
        "@odata.context": context,
        "value": value,
    }
    if count:
        body["@odata.count"] = total

    # Emit a nextLink only while the budget is not exhausted and more rows
    # remain. With $top the budget is the remaining total (the request's $top
    # minus the rows this page delivers); without it the budget is unbounded.
    # The link carries the remaining budget as $top.
    if top is not None:
        more_rows = skip + len(page) < total
        budget_left = top - len(page)
        emit_next = more_rows and budget_left > 0
        next_top = budget_left if emit_next else None
    else:
        emit_next = len(page) > 0 and skip + len(page) < total
        next_top = None

    if emit_next:
        body["@odata.nextLink"] = _build_next_link(
            base_url,
            entity_set,
            skip + len(page),
            next_top,
            count,
            select=select_raw,
            orderby=orderby_raw,
            filter_text=filter_raw,
        )

    return JSONResponse(
        content=body,
        media_type="application/json;odata.metadata=minimal",
        headers=_odata_headers(),
    )


@router.get("")
@router.get("/")
def service_document(
    request: Request,
    _credential: dict = Depends(require_feed_credential),
):
    """Return the OData v4 service document.

    One entry per dataset, keyed by the entity-set name produced by
    :func:`entity_set_names`.
    """
    datasets = _load_datasets()
    sets = entity_set_names(datasets)
    base_url = _external_base_url(request)
    value = [
        {"name": set_name, "kind": "EntitySet", "url": set_name} for set_name in sets
    ]
    return JSONResponse(
        content={
            "@odata.context": f"{base_url}/api/feed/v4/$metadata",
            "value": value,
        },
        headers={
            **_odata_headers(),
            "Cache-Control": f"private, max-age={_metadata_max_age()}",
        },
    )


@router.get("/$metadata")
def metadata_document(
    _credential: dict = Depends(require_feed_credential),
):
    """Return the CSDL 4.0 EDMX metadata document as ``application/xml``.

    Field identifiers are emitted in canonical order (``field_position`` then
    ``name``) and disambiguated with numeric suffixes on collision, so the
    document carries at most one ``<Property>`` per identifier.

    The ``EntityContainer`` stands inside the schema, its last child after
    the entity types, not beside the schema under ``edmx:DataServices``: a
    strict reader takes only the schemas out of the data services element and
    skips a container beside them without an error. Its name never collides
    with the schema's other direct children: a dataset called ``Container``
    owns the entity type and set of that name, so the container takes the
    first free ``Container_2``, ``Container_3``, ... while the datasets keep
    their names.
    """
    datasets = _load_datasets()
    sets = entity_set_names(datasets)
    # The direct children of a schema must carry distinct names, and a
    # dataset called "Container" owns the entity type (and set) of that name:
    # the container takes the first free suffixed name instead.
    container_name = "Container"
    suffix = 2
    while container_name in sets:
        container_name = f"Container_{suffix}"
        suffix += 1

    entity_types: list[str] = []
    entity_sets: list[str] = []
    for set_name, dataset_id in sets.items():
        fields = _load_fields(dataset_id)
        identifiers = _field_identifiers(fields)
        properties = [
            '        <Property Name="business_key" Type="Edm.String" Nullable="false"/>'
        ]
        for field, prop_name in zip(fields, identifiers):
            prop_type = edm_type_for(field.get("data_type"))
            properties.append(
                f'        <Property Name="{_xml_escape(prop_name)}" '
                f'Type="{_xml_escape(prop_type)}" Nullable="true"/>'
            )
        entity_types.append(
            '    <EntityType Name="' + _xml_escape(set_name) + '">'
            "\n"
            "      <Key>\n"
            '        <PropertyRef Name="business_key"/>\n'
            "      </Key>\n" + "\n".join(properties) + "\n"
            "    </EntityType>"
        )
        entity_sets.append(
            '    <EntitySet Name="'
            + _xml_escape(set_name)
            + '" EntityType="AIDW.'
            + _xml_escape(set_name)
            + '"/>'
        )

    xml = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<edmx:Edmx xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx" Version="4.0">\n'
        "  <edmx:DataServices>\n"
        '    <Schema xmlns="http://docs.oasis-open.org/odata/ns/edm" Namespace="AIDW">\n'
        + "\n".join(entity_types)
        + "\n"
        + f'    <EntityContainer Name="{_xml_escape(container_name)}">\n'
        + "\n".join(entity_sets)
        + "\n"
        + "    </EntityContainer>\n"
        "    </Schema>\n"
        "  </edmx:DataServices>\n"
        "</edmx:Edmx>\n"
    )
    return Response(
        content=xml,
        media_type="application/xml",
        headers={
            **_odata_headers(),
            "Cache-Control": f"private, max-age={_metadata_max_age()}",
        },
    )


@router.get("/{entity_set}")
def read_entity_set(
    entity_set: str,
    request: Request,
    _credential: dict = Depends(require_feed_credential),
):
    """Return the ingested payloads for a dataset as OData v4 entities.

    The set is resolved through :func:`entity_set_names` over the datasets
    rows. Each ingested payload is rendered with ``business_key`` plus one
    property per declared discovered field (property name is the field's
    disambiguated OData identifier, value looked up by the original field
    name in the JSONB payload and rendered in the form the field's declared
    type carries in an OData v4 JSON answer, null when the type has no form
    for it). ``$filter`` is parsed once per request and applied to each
    rendered entity before ``$orderby``, ``$skip``, ``$top`` and any
    ``$select`` projection; ``$select`` projects to the named properties in
    order; ``$orderby`` sorts the filtered set before paging.

    A credential without ``pii_reader`` receives a masked read: every field
    carrying an active PII flag (status ``flagged`` or ``confirmed``)
    renders as null, and when such a field is a key field the
    ``business_key`` property is the payload row's id — rows then order by
    id — so a filter or a sort on a masked property only ever sees nulls.

    ``$top`` is a cap on the TOTAL rows a client receives across all pages,
    not a per-page size. The nextLink mechanism encodes the remaining budget
    in the ``$top`` it carries, so the ``$top`` in a request is the budget for
    the current page (capped by the page size): the page holds
    ``min(page size, $top)`` rows starting at ``$skip``. ``@odata.nextLink``
    is emitted only while the budget is not exhausted and more rows remain,
    and each emitted link carries ``$top`` equal to the remaining budget
    (the request's ``$top`` minus the rows this page delivers). Once the
    budget is spent no nextLink is emitted.

    Unfiltered, unsorted reads never materialise the whole dataset: they are
    served by a single SQL page query (``LIMIT <capacity + 1> OFFSET $skip``
    with capacity the page size or ``min(page size, $top)``; the extra probe
    row only decides whether a next page exists and is never returned), and
    ``COUNT(*)`` runs only when ``$count=true``. A ``$skip`` beyond the
    largest SQL ``OFFSET`` serves an empty page without fetching any payload
    row (no table can hold that many rows). A ``$filter`` or ``$orderby``
    request keeps the full-read path.
    """
    datasets = _load_datasets()
    sets = entity_set_names(datasets)
    dataset_id = sets.get(entity_set)
    if dataset_id is None:
        return _odata_error(404, f"Entity set '{entity_set}' not found.")

    # Reject any unsupported system query option before doing any work.
    for key in request.query_params:
        if key.startswith("$") and key not in _SUPPORTED_QUERY_OPTIONS:
            return _odata_error(501, f"Query option '{key}' is not supported.")

    page_size = _page_size()

    top_raw = request.query_params.get("$top")
    top: int | None = None
    if top_raw is not None:
        parsed = _parse_int_option(top_raw)
        if parsed is None:
            return _odata_error(
                400, "Query option '$top' must be a non-negative integer."
            )
        top_max = _feed_top_max()
        if parsed > top_max:
            return _odata_error(
                400,
                f"Query option '$top' value {parsed} exceeds the server "
                f"maximum of {top_max}.",
            )
        top = parsed

    skip_raw = request.query_params.get("$skip")
    skip = 0
    if skip_raw is not None:
        parsed = _parse_int_option(skip_raw)
        if parsed is None:
            return _odata_error(
                400, "Query option '$skip' must be a non-negative integer."
            )
        skip = parsed

    count = request.query_params.get("$count", "").lower() == "true"

    fields = _load_fields(dataset_id)

    # A credential without pii_reader must not receive PII-flagged values
    # or the raw business keys: flagged fields render null, and when a key
    # field is flagged the key property is pseudonymized to the payload
    # row id. A missing pii_reader (or a flag-lookup failure) fails closed.
    if _credential.get("pii_reader") is not True:
        masked_field_ids = _pii_flagged_field_ids(dataset_id)
    else:
        masked_field_ids = set()
    pseudonymize_key = any(
        field.get("is_key") and field.get("id") in masked_field_ids for field in fields
    )

    identifiers = _field_identifiers(fields)
    properties = _advertised_properties(fields, identifiers)

    select_raw = request.query_params.get("$select")
    selected: list[str] | None = None
    if select_raw is not None:
        selected = _parse_select(select_raw, properties)
        if selected is None:
            for item in select_raw.split(","):
                name = item.strip()
                if not name or name not in properties:
                    return _odata_error(
                        400,
                        f"Query option '$select' item '{name}' is not an "
                        "advertised property.",
                    )

    orderby_raw = request.query_params.get("$orderby")
    order_items: list[tuple[str, bool]] | None = None
    if orderby_raw is not None:
        order_items = _parse_orderby(orderby_raw, properties)
        if order_items is None:
            for item in orderby_raw.split(","):
                tokens = item.split()
                if not tokens:
                    return _odata_error(
                        400, "Query option '$orderby' contains an empty item."
                    )
                property_name = tokens[0]
                if property_name not in properties:
                    return _odata_error(
                        400,
                        f"Query option '$orderby' item '{property_name}' is "
                        "not an advertised property.",
                    )
                if len(tokens) > 2:
                    return _odata_error(
                        400,
                        f"Query option '$orderby' item '{item}' has extra tokens.",
                    )
                if len(tokens) == 2 and tokens[1].lower() not in ("asc", "desc"):
                    return _odata_error(
                        400,
                        f"Query option '$orderby' item '{item}' has an invalid "
                        "direction.",
                    )

    filter_raw = request.query_params.get("$filter")

    if filter_raw is None and orderby_raw is None:
        page = _load_payload_page(dataset_id, skip, top, page_size, pseudonymize_key)
        if page is not None:
            page_rows, more_rows = page
            # The synthetic total (offset, page rows, probe row) reproduces
            # the full-read path's nextLink semantics; $count=true uses the
            # real COUNT(*) instead.
            total = skip + len(page_rows) + (1 if more_rows else 0)
            if count:
                total = _count_dataset_payloads(dataset_id)
            return _render_page_response(
                _render_entities(
                    page_rows, fields, identifiers, masked_field_ids, pseudonymize_key
                ),
                selected,
                skip,
                top,
                total,
                count,
                request,
                entity_set,
                select_raw,
                orderby_raw,
                filter_raw,
            )
        # The probe limit does not fit a SQL LIMIT (a page size beyond
        # bigint, which only an operator can configure): fall through to the
        # full-read path below, which serves the request exactly as before
        # instead of erroring. A hostile $skip never reaches this —
        # _load_payload_page serves it as an empty page.

    payloads = _load_payloads(dataset_id, pseudonymize_key)

    # Render every landed payload to its full entity dict (business_key plus
    # one key per declared field, named by its disambiguated OData identifier
    # and valued by the original field name in the payload).
    entities = _render_entities(
        payloads, fields, identifiers, masked_field_ids, pseudonymize_key
    )

    # Apply $filter (if any) to each rendered entity BEFORE $orderby, $skip,
    # $top and any $select projection.
    if filter_raw is not None:
        try:
            filter_ast = parse_filter(filter_raw)
        except FilterSyntaxError as exc:
            return _odata_error(400, str(exc))
        types: dict[str, str] = {"business_key": "Edm.String"}
        for field, identifier in zip(fields, identifiers):
            types[identifier] = edm_type_for(field.get("data_type"))
        kept: list[dict] = []
        for entity in entities:
            try:
                if evaluate(filter_ast, entity, types):
                    kept.append(entity)
            except FilterPropertyError as exc:
                return _odata_error(400, str(exc))
        entities = kept

    total = len(entities)

    if order_items:
        entities = _sort_entities(entities, order_items, fields, identifiers)

    # $top is a cap on the TOTAL rows a client receives across all pages. The
    # nextLink mechanism encodes the remaining budget in the $top it carries,
    # so the $top in a request is the budget for THIS page (capped by the page
    # size). The page holds min(page size, $top) rows starting at $skip.
    if top is not None:
        page = entities[skip : skip + min(page_size, top)]
    else:
        page = entities[skip : skip + page_size]

    return _render_page_response(
        page,
        selected,
        skip,
        top,
        total,
        count,
        request,
        entity_set,
        select_raw,
        orderby_raw,
        filter_raw,
    )
