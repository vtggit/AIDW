"""Cursor-ingest orchestration, split enqueue ⊥ execute (doc §1 API⊥worker).

``create_pending_run`` validates and enqueues — by default a ``pending`` runs row (no egress —
safe for the API in worker mode), or with ``claimed=True`` a ``running`` row with ``started_at``
equal to ``created_at`` (the in-API executor claims its own row at insert); ``execute_run``
atomically claims (pending→running) and executes: bootstrap
a delta_cursor on first run, on the field ``change_date_field`` picks (a strict last-change
date, or a looser date under ``INGEST_CHANGE_FIELD=any-date``; kind
``timestamp``; datasets with no such field ingest full pages each run — the op-log unique
key keeps that idempotent), checking the stored position on every run — a ``timestamp``
delta_cursor whose field is not the field the rule picks today is deleted and the run
starts as a first one, while a cursor of another kind or one without a field stays — then
build the watermark page URL (``ge`` filter — rows sharing the
watermark are re-read, and the business-key upsert keeps that duplicate-free; ``$orderby`` is
the date field, where there is one, then the business-key fields, each ascending, so a tie
group keeps one stable order across pages), then fetch + apply page by page through the fixture-tested
mapper/filters/cursor modules: every page is fetched through the egress module (destination
policy and credentials apply to each page). One request is the run's first page address or a
``$skip`` page, plus the pages its links add: the page's ``@odata.nextLink`` is the
continuation when present, else the V2 answer's ``d.__next``; a link that is present but not a
string fails the run naming the field, and a link is resolved against the URL of the page that
served it (a full link stays as it is, a relative one becomes a full one), so a link off the
endpoint's origin fails the run before that page is requested. A page counts as FULL when it
holds ``_PAGE_SIZE`` entries or more, or brings the entries its request has served — over all
of its pages, counted before any run-cap truncation so a capped page never shifts the offset
or reads as not full — to exactly ``_PAGE_SIZE``; a FULL page with no link does NOT end the
run — the run requests the next page itself: the run's first page URL with ``$skip`` = the
entries the server has SERVED so far in this run (same ``$filter``, ``$orderby`` and
``$top``), and every ``$skip`` request starts that per-request count again at 0, including the
one that resumes after the cap cut a page; links that go on past ``$top`` are followed to the
end of the set, with no further request after it. The run continues until it has read
``INGEST_MAX_ROWS_PER_RUN`` rows (read from the environment at call time) or a not-FULL page
carries no link; at the cap, when rows are left, it stops only if it has read no keyed row
whose date field names no day and the watermark it would record is later than
the one it started from (no starting watermark counts as earlier than any) — otherwise it
keeps reading whole pages past the cap, when the cap cut its page resuming at the first row
it did not read (the run's first page URL with ``$skip`` at the entries served before that
row, a pending link not followed then, it would skip the rest of the page), until the
watermark can advance or the set ends, so ``rows_read`` counts every row read and may exceed
the cap; a page the server repeats —
its entries, as served and before any cap truncation, equal to those of the previous page —
fails the run before that page is stored (it does not honour ``$skip``, or its link repeats),
so does a ``$skip`` request answered with the same first page as the request before it (with
entries — the source does not honour ``$skip``), and a FULL page with no dict row fails it
rather than spin. The watermark advances only once, after every page of the run has been
stored — to the last fully exhausted cursor value, never to or past a tie group cut by the row
cap or by a full final page (a run that stops at the cap with a full last page, as served, is
a cut, exactly as when a link remains); a keyed row whose date field is missing, null or
empty, or whose value names no day for ``time_grain.named_date`` — a placeholder such as
``0001-01-01`` or ``9999-12-31``, or any value ``named_date`` cannot read — counts as a row
without a date, so the run records no watermark and the next run asks
without a ``$filter``; a run
counts as capped when the cap cut the last page of the set, but the watermark still judges
the cut by a full page or a link, so the next run goes on from the last date read; a run that
fails part-way leaves the watermark unchanged. It then finalizes the run,
and on success fires the §6 automatic
pass: profile + re-score this source's suggestions. ``start_run`` composes both for the interim
in-API executor; the worker (``app.worker``) calls the same ``execute_run`` — identical rows
either way, so nothing is thrown away when execution moves out of the API. Fetch is factored
out so tests substitute a fixture without the network.
"""

import json
import logging
import os
import urllib.error
import urllib.parse
from datetime import datetime, timezone
from uuid import uuid4

from app.db.connection import get_cursor
from app.egress import EgressError
from app.egress.http import (
    EgressStatusError,
    _effective_origin,
    fetch_bytes,
    for_source,
    resolve_fetch_timeout,
)
from app.governance.safe_error import safe_error_detail
from app.ingest.change_date import change_date_field
from app.ingest.cursor import _acceptable, _later, apply_rows
from app.ingest.filters import build_page_url
from app.ingest.mapper import business_key, extract_entries, normalize_cursor_value
from app.ingest.time_grain import named_date
from app.profiling.service import profile_source
from app.repositories.runs_postgres_repository import RunPostgresRepository

logger = logging.getLogger(__name__)

_PAGE_SIZE = 500

_MAX_ROWS_ENV = "INGEST_MAX_ROWS_PER_RUN"
_DEFAULT_MAX_ROWS_PER_RUN = 50000


class IngestError(Exception):
    """An ingest precondition failed (no dataset, no endpoint, no key fields, ...)."""


class PipelineDisabled(IngestError):
    """The pipeline's admin switch is off: no new run may be enqueued until it is enabled."""


def _fetch_timeout_for(connection: dict) -> int | None:
    """The connection's fetch timeout: None when ``timeout_seconds`` is NULL,
    else the stored value validated against 1-600. Raises IngestError
    naming the ``timeout_seconds`` field for a stored value out of range."""
    stored = connection.get("timeout_seconds")
    if stored is None:
        return None
    try:
        return resolve_fetch_timeout(stored)
    except ValueError as exc:
        raise IngestError(str(exc)) from exc


def _fetch_page(url: str, timeout: int = 30) -> bytes:
    """Fetch a raw data page. Factored out so tests can substitute a fixture without the network."""
    return fetch_bytes(url, timeout=timeout)


def _is_http_400(exc: Exception) -> bool:
    """True when *exc* carries an HTTP 400 answer — an ``EgressStatusError`` or any
    other error carrying a ``status`` of 400, a raw ``HTTPError`` with code 400, or a
    message written as an HTTP 400 answer."""
    if isinstance(exc, EgressStatusError):
        return exc.status == 400
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code == 400
    if getattr(exc, "status", None) == 400:
        return True
    message = str(exc)
    return message.startswith("HTTP 400") or message.startswith("HTTP Error 400")


def _max_rows_per_run() -> int:
    """The run's row cap, read from the environment at call time (a change takes effect on the
    next run without a restart). A non-integer or non-positive value falls back to the default
    rather than failing the run."""
    raw = os.environ.get(_MAX_ROWS_ENV)
    if raw is None:
        return _DEFAULT_MAX_ROWS_PER_RUN
    try:
        limit = int(raw)
    except ValueError:
        return _DEFAULT_MAX_ROWS_PER_RUN
    return limit if limit > 0 else _DEFAULT_MAX_ROWS_PER_RUN


def _page_next_link(raw: bytes, page_url: str) -> str | None:
    """The continuation link of the page served at ``page_url``, or None when this page ends
    the set: the page's ``@odata.nextLink`` when present, else the V2 answer's ``d.__next`` —
    an absent or empty link answers None. A link present but not a string is hostile payload:
    fail loud (the run lands status=failed and the watermark stays put) rather than guess at a
    URL, naming the field. The answer is resolved against the URL of the page that served the
    link — a full link stays as it is, a relative one becomes a full one — so the caller's
    origin check judges the address that will actually be fetched."""
    data = json.loads(raw)
    if not isinstance(data, dict):
        return None
    if "@odata.nextLink" in data:
        field, link = "@odata.nextLink", data["@odata.nextLink"]
    else:
        d = data.get("d")
        if not isinstance(d, dict) or "__next" not in d:
            return None
        field, link = "__next", d["__next"]
    if link is None:
        return None
    if not isinstance(link, str):
        raise IngestError(f"{field} is not a string")
    link = link.strip()
    if not link:
        return None
    return urllib.parse.urljoin(page_url, link)


def _check_next_link(endpoint: str, next_link: str) -> None:
    """Fail the run, BEFORE the page is requested, when a nextLink leaves the connection
    endpoint's origin — its scheme, host, and effective port must all match (default ports
    normalized, like the egress origin checks). The destination policy and the credential were
    resolved for the endpoint, not for an arbitrary host the payload may point at."""
    source = _effective_origin(endpoint)
    if source is None:
        raise IngestError(
            "connection endpoint is not a fetchable http(s) URL — cannot validate nextLink"
        )
    target = _effective_origin(next_link)
    if target is None:
        raise IngestError("nextLink is not a fetchable http(s) URL")
    if source[0] != target[0]:
        raise IngestError(
            f"nextLink scheme differs from connection endpoint: "
            f"'{target[0]}' != '{source[0]}'"
        )
    if source[1] != target[1]:
        raise IngestError(
            f"nextLink host differs from connection endpoint: "
            f"'{target[1]}' != '{source[1]}'"
        )
    if source[2] != target[2]:
        raise IngestError(
            f"nextLink port differs from connection endpoint: "
            f"{target[2]} != {source[2]}"
        )


def _max_of(values: list[str], cursor_kind: str | None) -> str:
    """The greatest of *values* under the kind-aware ordering (cursor._later)."""
    best = values[0]
    for value in values[1:]:
        if _later(value, best, cursor_kind):
            best = value
    return best


def _run_watermark(
    page_values: list[list[str]],
    current: str | None,
    cursor_kind: str | None,
    capped: bool,
    last_page_full: bool,
) -> str | None:
    """The run's watermark after ALL of its pages have been stored — the advance lands once, at
    the end of the run, so a run that fails part-way leaves the watermark unchanged. An
    exhausted set whose last page was not full means every read row is fully ingested: the
    watermark is the greatest value read. When the run stopped on a CUT final page — the row cap
    hit with a nextLink still pending, or a FULL page (a full page may have cut its max value's
    tie group at the $top boundary) — the last page's greatest value may be a partially read tie
    group: the watermark then advances only to the last fully exhausted timestamp, the greatest
    read value strictly below that cut, never to or past it (the at-or-after filter re-reads the
    cut group next run; upserts keep it duplicate-free). When the cut page yielded no admissible
    cursor value at all, the cut value is unknown (a keyless or unnormalizable row at the cut
    may share the last read row's value, whose tie group then continues past the cut), so no tie
    group can be proven fully exhausted — the watermark is left unchanged rather than risk
    landing on or past a partially read value. Never regresses a later watermark; a run with no
    admissible values leaves it unchanged."""
    all_values = [v for values in page_values for v in values]
    if not all_values:
        return current
    if capped or last_page_full:
        if not page_values[-1]:
            # the cut page yielded no admissible cursor values — the cut value is unknown (a
            # keyless row at the cut may share the value of the last read row, whose tie group
            # then continues past the cut), so nothing is provably exhausted
            return current
        cut = _max_of(page_values[-1], cursor_kind)
        candidates = [v for v in all_values if _later(cut, v, cursor_kind)]
        if not candidates:
            # every read value sits at the cut — the tie group continues past the cut and no
            # lower value was read, so the watermark cannot advance
            logger.warning(
                "run stopped on a cut page tied at cursor value %r with no lower value read "
                "— watermark cannot advance (the tie group continues past the cut)",
                cut,
            )
            return current
        candidate = _max_of(candidates, cursor_kind)
    else:
        candidate = _max_of(all_values, cursor_kind)
    return (
        candidate
        if (current is None or _later(candidate, current, cursor_kind))
        else current
    )


def _load_context(pipeline_id: str) -> dict:
    """Load and validate everything one run needs. A field whose last_seen_run_id is set
    and differs from its dataset's (when the dataset has one) is stale — the latest
    discovery of that dataset did not find it — and is left out; fields with no
    last_seen_run_id count, as do all fields of a dataset with none. Raises LookupError
    for an unknown pipeline and IngestError for a pipeline that is not ingestable yet.
    """
    with get_cursor() as cur:
        cur.execute("SELECT * FROM pipelines WHERE id = %s", (pipeline_id,))
        pipeline = cur.fetchone()
        if pipeline is None:
            raise LookupError("pipeline not found")
        pipeline = dict(pipeline)
        if not pipeline.get("dataset_id"):
            raise IngestError("pipeline has no dataset_id to ingest")
        cur.execute("SELECT * FROM datasets WHERE id = %s", (pipeline["dataset_id"],))
        dataset = cur.fetchone()
        if dataset is None:
            raise IngestError("pipeline's dataset no longer exists")
        dataset = dict(dataset)
        if not dataset.get("source_id"):
            raise IngestError("dataset has no source_id")
        cur.execute(
            "SELECT * FROM source_connections WHERE source_id = %s ORDER BY created_at LIMIT 1",
            (dataset["source_id"],),
        )
        connection = cur.fetchone()
        cur.execute(
            "SELECT * FROM discovered_fields WHERE dataset_id = %s "
            "ORDER BY field_position NULLS LAST, name",
            (dataset["id"],),
        )
        fields = [dict(r) for r in cur.fetchall()]
        dataset_last_seen = dataset.get("last_seen_run_id")
        if dataset_last_seen is not None:
            fields = [
                f
                for f in fields
                if f.get("last_seen_run_id") is None
                or f.get("last_seen_run_id") == dataset_last_seen
            ]
        cur.execute(
            "SELECT * FROM delta_cursors WHERE pipeline_id = %s ORDER BY created_at LIMIT 1",
            (pipeline_id,),
        )
        cursor_row = cur.fetchone()

    if connection is None or not (connection.get("endpoint") or "").strip():
        raise IngestError("source has no source_connections endpoint to ingest from")
    key_fields = [f for f in fields if f.get("is_key")]
    if not key_fields:
        raise IngestError("dataset has no key fields to derive business keys from")
    return {
        "pipeline": pipeline,
        "dataset": dataset,
        "connection": dict(connection),
        "fetch_timeout": _fetch_timeout_for(connection),
        "fields": fields,
        "key_fields": key_fields,
        "cursor_row": dict(cursor_row) if cursor_row else None,
    }


def _stale_timestamp_cursor(cursor_row: dict, fields: list[dict]) -> bool:
    """Whether a stored ``timestamp`` position has stopped being the field loads go by.

    A cursor of another kind, or one without a field, is never stale. A
    ``timestamp`` cursor is stale when the rule picks a different field today
    — including picking none — so the run drops it and starts as a first run.
    """
    kind = cursor_row.get("cursor_kind")
    if not isinstance(kind, str) or kind.lower() != "timestamp":
        return False
    if not cursor_row.get("cursor_field_id") or not cursor_row.get("id"):
        return False
    picked = change_date_field(fields)
    picked_id = picked.get("id") if isinstance(picked, dict) else None
    return cursor_row.get("cursor_field_id") != picked_id


def _bootstrap_cursor(cur, pipeline: dict, fields: list[dict], now) -> dict | None:
    """First run of a pipeline with no delta_cursor: pick the cursor field with
    ``change_date_field`` (kind ``timestamp``). Returns None when the rule picks
    no field — the pipeline then full-page-ingests each run."""
    field = change_date_field(fields)
    if field is None:
        return None
    row = {
        "id": str(uuid4()),
        "name": f"cursor:{pipeline['name']}"[:255],
        "pipeline_id": pipeline["id"],
        "cursor_field_id": field["id"],
        "cursor_kind": "timestamp",
        "cursor_value": None,
    }
    cur.execute(
        "INSERT INTO delta_cursors (id, name, pipeline_id, cursor_field_id, cursor_kind, "
        "cursor_value, created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
        (
            row["id"],
            row["name"],
            row["pipeline_id"],
            row["cursor_field_id"],
            row["cursor_kind"],
            row["cursor_value"],
            now,
            now,
        ),
    )
    return row


def create_pending_run(
    pipeline_id: str, trigger: str = "manual", claimed: bool = False
) -> dict:
    """Validate the pipeline's preconditions and enqueue ONE run (no egress happens here — the
    API can call this in worker mode). Raises LookupError (unknown pipeline) / IngestError
    (bad preconditions) BEFORE any run row exists; a pipeline whose admin switch is off raises
    PipelineDisabled before any other precondition is looked at — a pipeline that is off and
    broken counts as off — and a NULL switch reads as on (a pipeline has it until somebody
    switches it). The switch is never consulted once a run exists: execute_run does not look
    at it, so a run that already waits is still executed when its pipeline is switched off
    meanwhile. By default the row is ``pending`` with no
    ``started_at``; if the caller dies before claiming, it stays visible as ``pending`` residue
    — it is NOT auto-reaped (a down worker's backlog must survive a restart); an admin can
    delete it. With ``claimed=True`` the row is inserted ``running`` with ``started_at`` equal
    to ``created_at`` (the caller owns execution); a crash leaving such a row behind is failed
    by the stale-run reaper, like any running row.
    """
    # Postgres text cannot store NUL, so an id containing NUL bytes can never
    # match a row — but psycopg2 refuses to quote such a parameter (ValueError,
    # which would surface as a 500). Answer LookupError like any other unknown id.
    if isinstance(pipeline_id, str) and "\x00" in pipeline_id:
        raise LookupError("pipeline not found")
    with get_cursor() as cur:
        cur.execute("SELECT is_enabled FROM pipelines WHERE id = %s", (pipeline_id,))
        switch = cur.fetchone()
    if switch is None:
        raise LookupError("pipeline not found")
    if switch["is_enabled"] is False:  # NULL is on: nobody switched this pipeline yet
        raise PipelineDisabled("this pipeline is disabled; enable it to load it")
    ctx = _load_context(pipeline_id)
    now = datetime.now(timezone.utc)
    run_id = str(uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO runs (id, name, pipeline_id, status, trigger, "
            "created_at, updated_at, started_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
            (
                run_id,
                f"ingest:{ctx['pipeline']['name']}"[:255],
                pipeline_id,
                "running" if claimed else "pending",
                trigger,
                now,
                now,
                now if claimed else None,
            ),
        )
    return RunPostgresRepository().get_by_id(run_id)


def execute_run(run_id: str, claimed: bool = False) -> dict | None:
    """Claim (pending→running, atomic — exactly one executor wins) and execute one run; pass
    ``claimed=True`` when the caller already flipped the row (the worker's SKIP LOCKED claim).
    Returns None when the run was not claimable (unknown id, or another executor got it).
    ANY failure after the claim (context drift, fetch, parse, watermark rendering, the apply
    transaction itself) is recorded ON the run (status=failed, error_detail) rather than
    raised — a committed 'running' row must never be left behind."""
    # Postgres text cannot store NUL, so a run id containing NUL bytes can never
    # match a row — but psycopg2 refuses to quote such a parameter (ValueError,
    # which would surface as a 500). Answer like any other unknown id: not claimable.
    if isinstance(run_id, str) and "\x00" in run_id:
        return None
    now = datetime.now(timezone.utc)
    with get_cursor() as cur:
        if claimed:
            cur.execute(
                "SELECT pipeline_id FROM runs WHERE id = %s AND status = 'running'",
                (run_id,),
            )
        else:
            cur.execute(
                "UPDATE runs SET status = 'running', started_at = %s, updated_at = %s "
                "WHERE id = %s AND status = 'pending' RETURNING pipeline_id",
                (now, now, run_id),
            )
        row = cur.fetchone()
    if row is None:
        return None

    repo = RunPostgresRepository()
    try:
        if not row["pipeline_id"]:
            raise IngestError("run has no pipeline_id (pipeline deleted after enqueue)")
        ctx = _load_context(row["pipeline_id"])
    except Exception as exc:
        # at execute time the run row already exists, so EVERYTHING — context drift (pipeline/
        # dataset/endpoint/key-fields gone since enqueue) AND unexpected errors (db blips,
        # timeouts) — lands ON the run instead of raising; a narrower catch here would leave a
        # committed 'running' row stuck when _load_context itself fails
        return _finalize_failed(repo, run_id, exc)

    pipeline, dataset = ctx["pipeline"], ctx["dataset"]
    cursor_row = ctx["cursor_row"]
    try:
        if cursor_row is not None and _stale_timestamp_cursor(
            cursor_row, ctx["fields"]
        ):
            with get_cursor() as cur:
                cur.execute(
                    "DELETE FROM delta_cursors WHERE id = %s",
                    (cursor_row["id"],),
                )
            cursor_row = None
        if cursor_row is None:
            with get_cursor() as cur:
                cursor_row = _bootstrap_cursor(cur, pipeline, ctx["fields"], now)
    except Exception as exc:
        return _finalize_failed(repo, run_id, exc)

    fields_by_id = {f["id"]: f for f in ctx["fields"]}
    cursor_field_name = None
    cursor_type = None
    cursor_kind = None
    watermark = None
    if cursor_row is not None:
        cursor_field = fields_by_id.get(cursor_row.get("cursor_field_id"))
        if cursor_field is not None:
            cursor_field_name = cursor_field["name"]
            cursor_type = cursor_field.get("data_type")
            cursor_kind = cursor_row.get("cursor_kind")
            watermark = cursor_row.get("cursor_value")
        else:
            # the cursor field was deleted (FK SET NULL) or points outside this dataset —
            # degrade to an unfiltered page and DO NOT touch the stored cursor row
            logger.warning(
                "delta_cursor %s has no resolvable cursor field — ingesting unfiltered",
                cursor_row["id"],
            )

    try:
        key_names = [f["name"] for f in ctx["key_fields"]]
        url = build_page_url(
            ctx["connection"]["endpoint"],
            dataset["name"],
            _PAGE_SIZE,
            ctx["connection"].get("protocol_version"),
            cursor_field_name,
            watermark,
            cursor_kind,
            key_names,
            cursor_type=cursor_type,
        )
        max_rows = _max_rows_per_run()
        rows_read = rows_written = skipped_no_key = rows_suppressed = 0
        inserts = updates = 0
        page_values: list[list[str]] = []
        capped = False
        reported_capped = False
        has_undated_keyed_row = False
        last_page_full = False
        skip_offset = 0
        request_served = 0
        prev_request_first: list | None = None
        request_is_skip = False
        is_request_head = True
        past_cap = False
        prev_entries: list | None = None
        is_first_request = True

        def _skip_url(skip: int) -> str:
            # the run's first page URL continued with $skip = the entries the server has
            # served so far in this run (same $filter, $orderby, $top)
            return build_page_url(
                ctx["connection"]["endpoint"],
                dataset["name"],
                _PAGE_SIZE,
                ctx["connection"].get("protocol_version"),
                cursor_field_name,
                watermark,
                cursor_kind,
                key_names,
                skip=skip,
                cursor_type=cursor_type,
            )

        def _next_skip_request(skip: int) -> str:
            # the next request is the run's first page URL with $skip — every $skip request
            # starts the per-request served count again at 0, the resume after the cap cut a
            # page included
            nonlocal request_served, request_is_skip, is_request_head
            request_served = 0
            request_is_skip = True
            is_request_head = True
            return _skip_url(skip)

        while True:
            try:
                with for_source(dataset["source_id"]):
                    raw = (
                        _fetch_page(url)
                        if ctx["fetch_timeout"] is None
                        else _fetch_page(url, timeout=ctx["fetch_timeout"])
                    )
            except Exception as exc:
                if is_first_request and _is_http_400(exc):
                    named = (
                        [cursor_field_name] if cursor_field_name else []
                    ) + key_names
                    raise IngestError(
                        "HTTP 400 — Bad Request (the request named "
                        + ", ".join(named)
                        + ": discover the source again if it renamed one)"
                    ) from exc
                raise
            is_first_request = False
            entries = extract_entries(raw)
            if is_request_head:
                # the head of a $skip request answered with the same first page as the
                # request before it (with entries): the source does not honour $skip —
                # fail before the page is stored, the same message a repeated page gives
                if request_is_skip and entries and prev_request_first == entries:
                    raise IngestError(
                        "the source served the same page again — it does not honour $skip "
                        "or its @odata.nextLink repeats"
                    )
                prev_request_first = entries
                is_request_head = False
            # a non-empty page identical to the one served on the previous request means
            # the source advances neither on $skip nor on its nextLink — applying it would
            # duplicate rows and paging would loop forever, so fail before it is stored
            if prev_entries is not None and entries and entries == prev_entries:
                raise IngestError(
                    "the source served the same page again — it does not honour $skip "
                    "or its @odata.nextLink repeats"
                )
            prev_entries = entries
            # the cap bounds rows READ: entries beyond the remaining budget are never read, so
            # they count for nothing; the served count, the page-full test, the no-dict-row
            # guard and the $skip offset below all count the entries the server SERVED (before
            # this run-cap truncation) — a capped page must never shift the $skip offset, read
            # as not full, or fail the no-dict-row guard (a junk (non-dict) entry still
            # occupied a $top slot); the offset accumulates EVERY page served so far in this
            # run, linked pages included, because the $skip URL is the run's first page URL
            # — the start of the same ordered stream the request's links continued — while
            # request_served counts the entries THIS request has served over all of its pages
            # and starts at 0 for every request the run builds itself
            served = len(entries)
            served_rows = [r for r in entries if isinstance(r, dict)]
            skip_offset += served
            request_served += served
            remaining = max_rows - rows_read
            cut_short = False
            if not past_cap and remaining < served:
                entries = entries[:remaining]
                cut_short = True
            rows = [r for r in entries if isinstance(r, dict)]
            # a page counts as full when it holds _PAGE_SIZE entries or more, or brings the
            # entries its request has served (over all of its pages) to exactly _PAGE_SIZE
            page_full = served >= _PAGE_SIZE or (
                served > 0 and request_served == _PAGE_SIZE
            )
            last_page_full = page_full
            with get_cursor() as cur:
                result = apply_rows(
                    cur,
                    run_id,
                    dataset["id"],
                    rows,
                    key_names,
                    cursor_field_name,
                    watermark,
                    cursor_kind,
                    now=now,
                    page_full=page_full,
                )
                # heartbeat: touch the run row in the page's own transaction, so a
                # multi-page run cannot age past the stale-run reaper's cutoff mid-flight
                cur.execute(
                    "UPDATE runs SET updated_at = %s WHERE id = %s AND status = 'running'",
                    (datetime.now(timezone.utc), run_id),
                )
            rows_read += result["rows_read"]
            rows_written += result["rows_written"]
            skipped_no_key += result["skipped_no_key"]
            rows_suppressed += result["rows_suppressed"]
            inserts += result["inserts"]
            updates += result["updates"]
            if cursor_field_name is not None:
                # mirror apply_rows' candidacy exactly: a keyless row never advances the
                # watermark, a suppressed (erased-subject) row still counts
                values: list[str] = []
                for row in rows:
                    if business_key(row, key_names) is None:
                        continue
                    raw_date = row.get(cursor_field_name)
                    if raw_date is None or (
                        isinstance(raw_date, str) and raw_date == ""
                    ):
                        has_undated_keyed_row = True
                        continue
                    if (
                        isinstance(cursor_kind, str)
                        and cursor_kind.lower() == "timestamp"
                        and named_date(raw_date) is None
                    ):
                        # a value that names no day — a placeholder, or one
                        # named_date cannot read at all — counts as no date
                        has_undated_keyed_row = True
                        continue
                    value = normalize_cursor_value(row.get(cursor_field_name))
                    if value is not None and _acceptable(value, cursor_kind):
                        values.append(value)
                page_values.append(values)
            next_link = _page_next_link(raw, url)
            if rows_read >= max_rows:
                # the cap was reached: rows may remain when a FULL final page (as served)
                # may have cut its max value's tie group at the $top boundary, a pending
                # nextLink always means more rows to come, or the cap cut this page short.
                # The watermark judges the cut by a full page or a link; the run is
                # reported as capped also when the cap cut the last page of the set.
                capped = page_full or next_link is not None
                reported_capped = capped or cut_short
                if not (capped or cut_short):
                    # the cap landed exactly where the set ends — a not-full page with no
                    # nextLink that the cap did not cut: nothing remains, stop as before
                    break
                # the watermark the run would record stopping on this cut
                stop_watermark = _run_watermark(
                    page_values, watermark, cursor_kind, capped, page_full
                )
                # Stop only when no keyed row lacked a date and the watermark would
                # advance past the one the run started from (no starting watermark
                # counts as earlier than any). Otherwise keep reading whole pages past
                # the cap: the next run would start where this one did.
                advances = stop_watermark is not None and _later(
                    stop_watermark, watermark, cursor_kind
                )
                if not has_undated_keyed_row and advances:
                    break
                if not past_cap:
                    past_cap = True
                    logger.warning(
                        "run %s hit its row cap where stopping would not advance the "
                        "watermark — the next run would start where this one did — "
                        "keeping whole pages past the cap until the watermark can "
                        "advance or the set ends",
                        run_id,
                    )
                if cut_short:
                    # the cap cut this page: the next request starts at the first row the
                    # run did not read — the run's first page URL with $skip = the entries
                    # the server served before that row (a pending link is not followed
                    # then, it would skip the rest of this page)
                    resume_skip = skip_offset - served + remaining
                    skip_offset = resume_skip
                    url = _next_skip_request(resume_skip)
                elif next_link is not None:
                    # a server link takes precedence over our own $skip
                    # continuation
                    _check_next_link(ctx["connection"]["endpoint"], next_link)
                    url = next_link
                else:
                    url = _next_skip_request(skip_offset)
                continue
            if next_link is None and not page_full:
                # a not-full page with no nextLink ends the set
                break
            if not served_rows:
                # a page that, as SERVED, holds NO dict row at all: following it — via the
                # server's nextLink or our own $skip — would spin forever; fail loud (the
                # watermark stays put, the run is visible). Judged on the entries the server
                # SERVED, not the cap-truncated slice: a slice left with only non-dict
                # entries is a budget matter (the run keeps paging and stops at the cap),
                # not a page without dict rows
                if next_link is not None:
                    raise IngestError(
                        "page without ingestable rows still carries @odata.nextLink — "
                        "stopping to avoid a paging loop"
                    )
                raise IngestError(
                    "page without ingestable rows is full with no @odata.nextLink — "
                    "stopping to avoid a paging loop"
                )
            if next_link is not None:
                # a server link takes precedence over our own $skip continuation
                _check_next_link(ctx["connection"]["endpoint"], next_link)
                url = next_link
            else:
                # a FULL page with no link does not end the set — request the next page
                # ourselves: the run's first page URL with $skip = the entries the server has
                # served so far in this run (same $filter, $orderby, $top)
                url = _next_skip_request(skip_offset)
        # the watermark advance lands ONCE, after every page of the run has been stored — a
        # run that failed part-way (caught below) never reaches this point, so its watermark
        # is left unchanged
        if rows_read > 0 and skipped_no_key == rows_read:
            raise IngestError(
                "no row has a value for every key field ("
                + ", ".join(key_names)
                + "): discover the source again if it renamed one"
            )
        new_watermark = _run_watermark(
            page_values, watermark, cursor_kind, capped, last_page_full
        )
        if has_undated_keyed_row:
            # a keyed row without a date leaves no place to go on from: record no
            # position, so the next run asks without a $filter
            new_watermark = None
        finished = datetime.now(timezone.utc)
        with get_cursor() as cur:
            cur.execute(
                "UPDATE runs SET status = %s, rows_read = %s, rows_written = %s, "
                "rows_suppressed = %s, "
                "capped = %s, rows_skipped_no_key = %s, "
                "finished_at = %s, updated_at = %s WHERE id = %s AND status = 'running'",
                (
                    "succeeded",
                    rows_read,
                    rows_written,
                    rows_suppressed,
                    reported_capped,
                    skipped_no_key,
                    finished,
                    finished,
                    run_id,
                ),
            )
            if cur.rowcount == 0:
                # status guard: if the reaper (or an admin) finalized this run while we
                # executed, the terminal state wins — a zombie executor must not resurrect a
                # reaped row, and its watermark advance must not land either (the op-log rows
                # it wrote are idempotent upserts and stay, which is safe)
                logger.warning(
                    "run %s was finalized externally while executing — discarding this "
                    "executor's bookkeeping (op-log upserts already applied, idempotent)",
                    run_id,
                )
                return _run_body(
                    repo,
                    run_id,
                    inserts=inserts,
                    updates=updates,
                    skipped_no_key=skipped_no_key,
                )
            if cursor_row is not None and cursor_field_name is not None:
                cur.execute(
                    "UPDATE delta_cursors SET cursor_value = %s, last_run_id = %s, "
                    "updated_at = %s WHERE id = %s",
                    (new_watermark, run_id, finished, cursor_row["id"]),
                )
    except Exception as exc:
        # any failure after the claim — context drift, fetch, parse, nextLink validation,
        # watermark rendering, or an apply transaction (rolled back by get_cursor) — must
        # land ON the run, never leave it stuck at status='running'; the watermark advance
        # happens only in the final bookkeeping, so a failed run leaves it unchanged
        return _finalize_failed(repo, run_id, exc)

    # §6 automatic trigger: on ingest-run success, a profile + re-score pass. Best-effort — a
    # profiling failure must not fail an already-succeeded ingest run.
    profile = None
    profile_error = None
    try:
        profile = profile_source(dataset["source_id"], dataset_ids=[dataset["id"]])
    except Exception as exc:
        logger.exception(
            "post-ingest profiling failed for source %s", dataset["source_id"]
        )
        profile_error = _error_detail(exc)

    body = _run_body(
        repo,
        run_id,
        inserts=inserts,
        updates=updates,
        skipped_no_key=skipped_no_key,
        cursor_value=new_watermark,
    )
    if profile is not None:
        body["profile"] = profile
    if profile_error is not None:
        body["profile_error"] = profile_error
    return body


def _run_body(repo, run_id: str, **extras) -> dict:
    """The run row spread with executor extras. A row deleted externally mid-flight (the
    deletion flavor of external finalization) yields a stub instead of a None-spread crash.
    """
    row = repo.get_by_id(run_id)
    if row is None:
        logger.warning("run %s was deleted externally while executing", run_id)
        row = {"id": run_id, "status": "deleted"}
    return {**row, **extras}


# The failure classes whose message is safe to store verbatim on the run row: the
# service's own errors (IngestError, egress EgressError and its subclasses — message
# text authored by this codebase, carrying no data), plus OS transport failures
# (OSError and its subclasses — "connection refused", "connection reset by peer",
# timeouts: fixed OS wording, no data) and internal runtime failures (RuntimeError —
# this codebase's own failure text, a db blip in context loading). EVERY other class
# — a ValueError built from payload data, a database error with its DETAIL/HINT lines,
# any other foreign exception — degrades to the message-free fixed-shape
# safe_error_detail, so its message and any value in it never land on the run row.
_MESSAGE_SAFE_EXCEPTIONS = (IngestError, EgressError, OSError, RuntimeError)


def _error_detail(exc: Exception) -> str:
    """The error text stored on the run (a failed run's error_detail, a succeeded run's
    profile_error): an own error — an IngestError, or an egress EgressError (or a subclass
    of it) — keeps its message, cut to 1,024 characters, as before; so do OS transport
    failures (the OSError family) and internal runtime failures (RuntimeError), whose
    messages are fixed OS/library wording naming no data. EVERY other exception degrades
    to the fixed-shape, message-free safe_error_detail (the class name, plus the SQLSTATE
    code for a database error), so a foreign exception's message — its DETAIL/HINT lines
    and any value in them — never lands on the run row. The full exception is still
    written to the server log at the failure site."""
    if isinstance(exc, _MESSAGE_SAFE_EXCEPTIONS):
        try:
            return str(exc)[:1024]
        except Exception:
            # an exception whose message cannot even be rendered must not block the run's
            # finalization — degrade to the message-free fixed shape
            return safe_error_detail(exc)
    return safe_error_detail(exc)


def _finalize_failed(repo, run_id: str, exc: Exception) -> dict:
    """Record a post-claim failure ON the run and return the failed run body. Status-guarded:
    a row already finalized externally (reaper, admin) keeps its terminal state."""
    logger.exception("ingest run %s failed", run_id)
    finished = datetime.now(timezone.utc)
    with get_cursor() as cur:
        cur.execute(
            "UPDATE runs SET status = %s, error_detail = %s, finished_at = %s, "
            "updated_at = %s WHERE id = %s AND status = 'running'",
            ("failed", _error_detail(exc), finished, finished, run_id),
        )
    return _run_body(repo, run_id, inserts=0, updates=0, skipped_no_key=0)


def start_run(pipeline_id: str, trigger: str = "manual") -> dict:
    """Enqueue + execute synchronously — the interim in-API executor path, contract unchanged:
    LookupError/IngestError raise BEFORE any run row exists; every later failure lands ON the
    run. The row is created already ``running`` (``create_pending_run(..., claimed=True)``) and
    executed with ``execute_run(run_id, claimed=True)`` — the executor claims its own row at
    insert, so a worker never finds this path's row pending. The worker path calls the same
    execute_run against rows it claimed itself."""
    pending = create_pending_run(pipeline_id, trigger, claimed=True)
    body = execute_run(pending["id"], claimed=True)
    if (
        body is None
    ):  # the row stopped being running between insert and execute — report it as it stands
        return _run_body(RunPostgresRepository(), pending["id"])
    return body
