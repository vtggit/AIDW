"""Issue #1219 freeform proof — ordering by keys alone without a date field, and
reading past the row cap when no watermark can be recorded. One test, real Postgres,
with a stub source that honours ``$filter``, ``$orderby``, ``$skip`` and ``$top``;
``_PAGE_SIZE`` is 3 and ``INGEST_MAX_ROWS_PER_RUN`` is 4 throughout.
"""

import json
import random
import re
import urllib.parse

ENDPOINT = "https://svc.example/odata"


class _Source:
    """A stub source over a mutable row list. Requests without an ``$orderby``
    come back in a different order each time; undated rows sort first or last
    as ``undated_first`` sets when the date field is ordered."""

    def __init__(self, rows, undated_first=True):
        self.rows = list(rows)
        self.undated_first = undated_first
        self.calls = []
        self.served = []

    def reset(self):
        self.calls = []
        self.served = []

    def fetch(self, url, timeout=None):
        self.calls.append(url)
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        top = int(query.get("$top", ["3"])[0])
        skip = int(query.get("$skip", ["0"])[0])
        rows = list(self.rows)
        if "$filter" in query:
            match = re.search(r"(\w+) gt (\S+) or \1 eq \S+", query["$filter"][0])
            if match:
                field, floor = match.group(1), match.group(2)
                rows = [
                    row
                    for row in rows
                    if isinstance(row.get(field), str) and row[field] >= floor
                ]
        if "$orderby" in query:
            specs = []
            for part in query["$orderby"][0].split(","):
                name, _, direction = part.strip().partition(" ")
                specs.append((name, direction or "asc"))
            for field, direction in reversed(specs):
                if field == "ModifiedAt":
                    undated = [row for row in rows if row.get(field) in (None, "")]
                    dated = [row for row in rows if row.get(field) not in (None, "")]
                    dated.sort(
                        key=lambda row: row[field],
                        reverse=direction == "desc",
                    )
                    rows = undated + dated if self.undated_first else dated + undated
                else:
                    rows.sort(
                        key=lambda row: row.get(field),
                        reverse=direction == "desc",
                    )
        else:
            random.Random(1000 + len(self.calls)).shuffle(rows)
        page = rows[skip : skip + top]
        self.served.append(len(page))
        return json.dumps({"value": page}).encode()


def _make_pipeline(client, admin_headers, tag, dataset_name, fields):
    sid = client.post(
        "/api/sources",
        json={"name": f"iss1219-{tag}", "type": "odata"},
        headers=admin_headers,
    ).json()["id"]
    r = client.post(
        "/api/source-connections",
        json={
            "name": f"conn-{tag}",
            "endpoint": ENDPOINT,
            "protocol_version": "V4",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    did = client.post(
        "/api/datasets",
        json={"name": dataset_name, "source_id": sid},
        headers=admin_headers,
    ).json()["id"]
    for position, (name, data_type, is_key) in enumerate(fields):
        r = client.post(
            "/api/discovered-fields",
            json={
                "name": name,
                "data_type": data_type,
                "is_key": is_key,
                "dataset_id": did,
                "field_position": position,
            },
            headers=admin_headers,
        )
        assert r.status_code == 201, r.text
    pid = client.post(
        "/api/pipelines",
        json={"name": f"iss1219-pipe-{tag}", "dataset_id": did},
        headers=admin_headers,
    ).json()["id"]
    return pid, did


def _run(client, admin_headers, pid):
    r = client.post(f"/api/pipelines/{pid}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    return r.json()


def _cursor_row(client, admin_headers, pid):
    rows = [
        c
        for c in client.get("/api/delta-cursors", headers=admin_headers).json()
        if c["pipeline_id"] == pid
    ]
    return rows[0] if rows else None


def _oplog(client, admin_headers, did):
    return [
        r
        for r in client.get("/api/ingested-records", headers=admin_headers).json()
        if r["dataset_id"] == did
    ]


def _skips(calls):
    return [
        int(
            urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).get("$skip", ["0"])[
                0
            ]
        )
        for url in calls
    ]


def _queries(calls):
    return [urllib.parse.parse_qs(urllib.parse.urlsplit(url).query) for url in calls]


def _dated(order_id, day):
    return {"OrderID": order_id, "ModifiedAt": f"2026-05-{day:02d}T00:00:00Z"}


def _undated(order_id, kind):
    if kind == "missing":
        return {"OrderID": order_id}
    if kind == "null":
        return {"OrderID": order_id, "ModifiedAt": None}
    return {"OrderID": order_id, "ModifiedAt": ""}


def test_issue1219_freeform(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.ingest.service._PAGE_SIZE", 3)
    monkeypatch.setenv("INGEST_MAX_ROWS_PER_RUN", "4")
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows", lambda url: b'{"value": []}'
    )

    # --- no date field: all 10 Lines in one run, ordered by the keys alone ---
    line_fields = [
        ("OrderID", "Edm.Int32", True),
        ("LineNo", "Edm.Int32", True),
        ("Label", "Edm.String", False),
    ]
    line_rows = [
        {"OrderID": oid, "LineNo": ln, "Label": f"L{oid}-{ln}"}
        for oid, ln in [
            (1, 1),
            (1, 2),
            (2, 1),
            (2, 2),
            (3, 1),
            (3, 2),
            (4, 1),
            (4, 2),
            (5, 1),
            (5, 2),
        ]
    ]
    pid, did = _make_pipeline(client, admin_headers, "lines", "Lines", line_fields)
    source = _Source(line_rows)
    monkeypatch.setattr("app.ingest.service._fetch_page", source.fetch)

    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 10 and body["inserts"] == 10
    assert body["capped"] is False
    assert _skips(source.calls) == [0, 3, 4, 7, 10]
    for query in _queries(source.calls):
        assert query.get("$orderby") == ["OrderID asc,LineNo asc"]
        assert "$filter" not in query

    source.reset()
    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 10 and body["updates"] == 10 and body["inserts"] == 0
    assert body["capped"] is False
    assert len(_oplog(client, admin_headers, did)) == 10

    # --- rows without a date: each set is read whole, with no position left ---
    order_fields = [
        ("OrderID", "Edm.Int32", True),
        ("ModifiedAt", "Edm.DateTimeOffset", False),
    ]
    sets = [
        # undated first, then dated
        (
            [_undated(i, "missing") for i in range(1, 9)]
            + [_dated(i, i - 8) for i in range(9, 14)],
            True,
            "missing",
        ),
        # dated first, then undated
        (
            [_dated(1, 1), _dated(2, 2)] + [_undated(i, "null") for i in range(3, 9)],
            False,
            "null",
        ),
        # one empty date
        ([_dated(1, 1), _undated(2, "empty"), _dated(3, 2)], True, "empty"),
        # one row without the field
        (
            [_dated(1, 1), _dated(2, 2), _dated(3, 3), _undated(4, "missing")],
            False,
            "missing",
        ),
    ]
    for index, (rows, undated_first, undated_kind) in enumerate(sets):
        pid, did = _make_pipeline(
            client, admin_headers, f"undated{index}", "Orders", order_fields
        )
        source = _Source(rows, undated_first=undated_first)
        monkeypatch.setattr("app.ingest.service._fetch_page", source.fetch)

        body = _run(client, admin_headers, pid)
        assert body["status"] == "succeeded", body
        assert body["rows_read"] == len(rows) and body["inserts"] == len(rows)
        assert body["capped"] is False
        assert all("$filter" not in query for query in _queries(source.calls))
        cursor = _cursor_row(client, admin_headers, pid)
        assert cursor is not None and cursor["cursor_value"] is None

        # a new undated row added in between is brought by the next run
        source.rows.append(_undated(900 + index, undated_kind))
        source.reset()
        body = _run(client, admin_headers, pid)
        assert body["status"] == "succeeded", body
        assert body["rows_read"] == len(rows) + 1
        assert body["inserts"] == 1 and body["updates"] == len(rows)
        assert body["capped"] is False
        assert all("$filter" not in query for query in _queries(source.calls))
        cursor = _cursor_row(client, admin_headers, pid)
        assert cursor is not None and cursor["cursor_value"] is None
        stored = _oplog(client, admin_headers, did)
        assert len(stored) == len(rows) + 1
        assert str(900 + index) in {r["business_key"] for r in stored}

    # --- five dated rows: the cap cuts the last page, the next run goes on ---
    pid, did = _make_pipeline(client, admin_headers, "dated", "Orders", order_fields)
    source = _Source([_dated(i, i) for i in range(1, 6)])
    monkeypatch.setattr("app.ingest.service._fetch_page", source.fetch)

    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 4 and body["inserts"] == 4
    assert body["capped"] is True
    assert _skips(source.calls) == [0, 3]
    assert source.served == [3, 2]  # the last page was not full
    assert (
        _cursor_row(client, admin_headers, pid)["cursor_value"]
        == "2026-05-04T00:00:00Z"
    )

    source.reset()
    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert "2026-05-04T00:00:00Z" in urllib.parse.unquote(source.calls[0])
    assert body["capped"] is False
    assert body["rows_read"] == 2 and body["inserts"] == 1 and body["updates"] == 1
    stored = _oplog(client, admin_headers, did)
    assert len(stored) == 5
    assert {r["business_key"] for r in stored} == {str(i) for i in range(1, 6)}
    assert (
        _cursor_row(client, admin_headers, pid)["cursor_value"]
        == "2026-05-05T00:00:00Z"
    )
