"""Issue #1192 freeform proof — the landed chart answer's last_load, one test.

Real Postgres; the ingest page fetch is replaced by a stub source serving two rows a
page, and every order carries a freight of 10. Three tiles of one dataset —
"Total Freight" (a single figure), "Freight by ShipCountry" (bars), "Freight over
OrderDate" (a line) — give the same last_load after each step:

* with nothing loaded, the answer is the live sample's and has no last_load;
* with one row and no finished run, last_load is null; it stays null with a pending
  and a running run;
* a load that fails on its second page: failed, not capped, the run's own
  finished_at, and a total of 30;
* a later load of another dataset changes nothing;
* the dataset's second pipeline reads all five rows: succeeded, not capped, and a
  total of 60;
* with INGEST_MAX_ROWS_PER_RUN at 4, a load of nine rows is told as capped;
* the next load, without the cap, is not, and the total is 100.
"""

import json
import urllib.parse

from app.db.connection import get_cursor
from app.ingest.landing import upsert_payloads
from app.repositories.runs_postgres_repository import RunPostgresRepository
from tests.test_dashboard_item_data import (
    _accept,
    _data,
    _dataset_id,
    _discover,
    _make_odata_source,
)

ENDPOINT = "https://svc.example/odata"
OTHER_ENDPOINT = "https://svc2.example/odata"
HOST = "svc.example"
OTHER_HOST = "svc2.example"
_PAGE_SIZE = 2


def _row(order_id):
    # every order carries the same freight, so a tile's total counts its landed rows
    return {
        "OrderID": order_id,
        "OrderDate": f"1998-05-{order_id + 1:02d}T00:00:00Z",
        "Freight": 10,
        "ShipCountry": ["USA", "UK", "France"][order_id % 3],
        "CustomerID": 100 + order_id,
    }


class _StubSource:
    """A source that serves, per host, its armed rows two at a time, paging by the
    request's $skip. Armed with a broken second page it answers the $skip=2 page with
    a non-string @odata.nextLink: that page's rows are stored first, then the run
    fails on the link."""

    def __init__(self):
        self.by_host = {}
        self.fetches = 0
        self._break_second_page = False

    def arm(self, host, rows, break_second_page=False):
        self.by_host[host] = [dict(r) for r in rows]
        self._break_second_page = break_second_page
        self.fetches = 0

    def fetch(self, url, timeout=30):
        self.fetches += 1
        parsed = urllib.parse.urlparse(url)
        rows = self.by_host[parsed.netloc]
        skip = int(urllib.parse.parse_qs(parsed.query).get("$skip", ["0"])[0])
        body = {"value": rows[skip : skip + _PAGE_SIZE]}
        if self._break_second_page and skip == _PAGE_SIZE:
            body["@odata.nextLink"] = 7  # not a string: the run fails on this page
        return json.dumps(body).encode()


def test_issue1192_freeform(client, admin_headers, monkeypatch):
    stub = _StubSource()
    one_row = json.dumps({"value": [_row(0)]}).encode()
    monkeypatch.setattr("app.ingest.service._PAGE_SIZE", _PAGE_SIZE)
    monkeypatch.setattr("app.ingest.service._fetch_page", stub.fetch)
    monkeypatch.setattr("app.dashboard.data_service._fetch_rows", lambda url: one_row)
    monkeypatch.setattr("app.profiling.service._fetch_rows", lambda url: one_row)
    monkeypatch.setattr("app.api.dashboard_items.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.delenv("INGEST_MAX_ROWS_PER_RUN", raising=False)

    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)
    kpi = _accept(client, admin_headers, sid, "Total Freight")
    bars = _accept(client, admin_headers, sid, "Freight by ShipCountry")
    line = _accept(client, admin_headers, sid, "Freight over OrderDate")
    p1 = client.post(
        "/api/pipelines",
        json={"name": "pipe-one", "dataset_id": ds},
        headers=admin_headers,
    ).json()["id"]

    def fetch_tiles():
        bodies = []
        for tile in (kpi, bars, line):
            r = _data(client, admin_headers, tile["id"])
            assert r.status_code == 200, r.text
            bodies.append(r.json())
        return bodies

    def last_load(bodies):
        """The one last_load the three tiles must all agree on."""
        values = {json.dumps(b["last_load"], sort_keys=True) for b in bodies}
        assert len(values) == 1
        return json.loads(next(iter(values)))

    # --- nothing loaded: the live sample answers, with no last_load ------------
    bodies = fetch_tiles()
    for body in bodies:
        assert "last_load" not in body  # the live sample's answer has no such key
    assert bodies[0]["series"] == [{"label": "Total Freight", "value": 10.0}]
    assert bodies[0]["sample_size"] == 1

    # --- one row, no finished run: last_load is null ----------------------------
    with get_cursor() as cur:
        upsert_payloads(cur, ds, [{"business_key": "0", "payload": _row(0)}])
    bodies = fetch_tiles()
    for body in bodies:
        assert body["source"] == "landed"
    assert last_load(bodies) is None

    # --- a pending and a running run are not finished: still null --------------
    repo = RunPostgresRepository()
    repo.create(
        {
            "name": "pending-run",
            "pipeline_id": p1,
            "status": "pending",
            "trigger": "manual",
        }
    )
    repo.create(
        {
            "name": "running-run",
            "pipeline_id": p1,
            "status": "running",
            "trigger": "manual",
        }
    )
    assert last_load(fetch_tiles()) is None

    # --- a load that fails on its second page: failed, not capped, total 30 ----
    stub.arm(HOST, [_row(0), _row(1), _row(2)], break_second_page=True)
    r = client.post(f"/api/pipelines/{p1}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    failed_run = r.json()
    assert failed_run["status"] == "failed" and failed_run["capped"] is False
    assert stub.fetches == 2  # it failed on its second page

    bodies = fetch_tiles()
    assert last_load(bodies) == {
        "status": "failed",
        "capped": False,
        "finished_at": failed_run["finished_at"],  # the run's own, verbatim
    }
    assert bodies[0]["series"] == [{"label": "Total Freight", "value": 30.0}]

    # --- a later load of another dataset changes nothing ------------------------
    sid2 = _make_odata_source(client, admin_headers, endpoint=OTHER_ENDPOINT)
    client.post(f"/api/sources/{sid2}/discover", headers=admin_headers)
    ds2 = _dataset_id(sid2)
    p_other = client.post(
        "/api/pipelines",
        json={"name": "pipe-other", "dataset_id": ds2},
        headers=admin_headers,
    ).json()["id"]
    stub.arm(OTHER_HOST, [_row(0)])
    r = client.post(f"/api/pipelines/{p_other}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    assert r.json()["status"] == "succeeded"

    bodies = fetch_tiles()
    assert last_load(bodies) == {
        "status": "failed",
        "capped": False,
        "finished_at": failed_run["finished_at"],
    }
    assert bodies[0]["series"] == [{"label": "Total Freight", "value": 30.0}]

    # --- the dataset's second pipeline reads all five rows: total 60 -----------
    p2 = client.post(
        "/api/pipelines",
        json={"name": "pipe-two", "dataset_id": ds},
        headers=admin_headers,
    ).json()["id"]
    stub.arm(HOST, [_row(0), _row(2), _row(3), _row(4), _row(5)])
    r = client.post(f"/api/pipelines/{p2}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    run6 = r.json()
    assert run6["status"] == "succeeded" and run6["capped"] is False
    assert run6["rows_read"] == 5  # all five rows

    bodies = fetch_tiles()
    assert last_load(bodies) == {
        "status": "succeeded",
        "capped": False,
        "finished_at": run6["finished_at"],
    }
    assert bodies[0]["series"] == [{"label": "Total Freight", "value": 60.0}]

    # --- the cap at four: a load of nine rows is told as capped ----------------
    monkeypatch.setenv("INGEST_MAX_ROWS_PER_RUN", "4")
    stub.arm(HOST, [_row(i) for i in (6, 7, 8, 9, 0, 1, 2, 3, 4)])
    r = client.post(f"/api/pipelines/{p2}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    run7 = r.json()
    assert run7["status"] == "succeeded" and run7["capped"] is True

    bodies = fetch_tiles()
    assert last_load(bodies) == {
        "status": "succeeded",
        "capped": True,
        "finished_at": run7["finished_at"],
    }

    # --- the next load, without the cap: not capped, total 100 ------------------
    monkeypatch.delenv("INGEST_MAX_ROWS_PER_RUN")
    stub.arm(HOST, [_row(i) for i in (6, 7, 8, 9, 0, 1, 2, 3, 4)])
    r = client.post(f"/api/pipelines/{p2}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    run8 = r.json()
    assert run8["status"] == "succeeded" and run8["capped"] is False

    bodies = fetch_tiles()
    assert last_load(bodies) == {
        "status": "succeeded",
        "capped": False,
        "finished_at": run8["finished_at"],
    }
    assert bodies[0]["series"] == [{"label": "Total Freight", "value": 100.0}]
