"""Issue #894 — freeform proof: discovery records its run.

Proves, in a single node, against the test database, that discover_source records a
discovery_runs row for every attempt:

* first discovery: 200 with a discovery_run_id; the run reads back from discovery_runs as
  succeeded/manual with the source id, and every dataset and every field of the source
  carries the run in both first_seen_run_id and last_seen_run_id;
* second discovery: a different run id, also succeeded; first_seen_run_id stays at the
  first run while last_seen_run_id moves to the second on every dataset and field;
* GET /api/discovery-runs as an admin lists both runs;
* a failed discovery (the fetch stub raising DiscoveryError) answers 422, leaves the
  source's runs at two succeeded and one failed, and leaves the datasets' last_seen_run_id
  at the second run.
"""

from app.discovery.service import DiscoveryError
from tests.test_issue664_freeform import _RICH_EDMX, _make_odata_source


def _stub_fetch(monkeypatch, fail: bool = False):
    def _fetch(url, timeout=30):
        if fail:
            raise DiscoveryError("source endpoint unreachable")
        return _RICH_EDMX

    monkeypatch.setattr("app.discovery.service._fetch_metadata", _fetch)


def _runs_for(client, admin_headers, source_id):
    return [
        r
        for r in client.get("/api/discovery-runs", headers=admin_headers).json()
        if r["source_id"] == source_id
    ]


def _datasets_for(client, admin_headers, source_id):
    return [
        d
        for d in client.get("/api/datasets", headers=admin_headers).json()
        if d.get("source_id") == source_id
    ]


def _fields_for(client, admin_headers, source_id):
    ds_ids = {d["id"] for d in _datasets_for(client, admin_headers, source_id)}
    return [
        f
        for f in client.get("/api/discovered-fields", headers=admin_headers).json()
        if f.get("dataset_id") in ds_ids
    ]


def test_issue894_freeform(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    _stub_fetch(monkeypatch)
    sid = _make_odata_source(client, admin_headers, "iss894-src")

    # First discovery: the run is recorded and every row it creates is stamped with it.
    r = client.post(f"/api/sources/{sid}/discover", headers=admin_headers)
    assert r.status_code == 200, r.text
    run1 = r.json()["discovery_run_id"]
    assert run1
    run = client.get(f"/api/discovery-runs/{run1}", headers=admin_headers).json()
    assert run["status"] == "succeeded"
    assert run["trigger"] == "manual"
    assert run["source_id"] == sid
    assert run["name"] == "discovery of iss894-src"
    # the stubbed EDMX holds one entity set with five fields
    datasets = _datasets_for(client, admin_headers, sid)
    assert len(datasets) == 1
    for d in datasets:
        assert d["first_seen_run_id"] == run1 and d["last_seen_run_id"] == run1
    fields = _fields_for(client, admin_headers, sid)
    assert len(fields) == 5
    for f in fields:
        assert f["first_seen_run_id"] == run1 and f["last_seen_run_id"] == run1

    # Second discovery: a different run, also succeeded; first_seen stays at the first
    # run, last_seen moves to the second.
    r = client.post(f"/api/sources/{sid}/discover", headers=admin_headers)
    assert r.status_code == 200, r.text
    run2 = r.json()["discovery_run_id"]
    assert run2 and run2 != run1
    assert (
        client.get(f"/api/discovery-runs/{run2}", headers=admin_headers).json()[
            "status"
        ]
        == "succeeded"
    )
    for d in _datasets_for(client, admin_headers, sid):
        assert d["first_seen_run_id"] == run1 and d["last_seen_run_id"] == run2
    for f in _fields_for(client, admin_headers, sid):
        assert f["first_seen_run_id"] == run1 and f["last_seen_run_id"] == run2

    # The admin list shows both runs for the source.
    listed = _runs_for(client, admin_headers, sid)
    assert sorted(x["id"] for x in listed) == sorted([run1, run2])
    assert all(x["status"] == "succeeded" for x in listed)

    # A failed discovery: 422 with the fetch error, the run marked failed, and no
    # dataset or field row touched.
    _stub_fetch(monkeypatch, fail=True)
    r = client.post(f"/api/sources/{sid}/discover", headers=admin_headers)
    assert r.status_code == 422
    assert r.json()["detail"] == "source endpoint unreachable"
    listed = _runs_for(client, admin_headers, sid)
    assert sorted(x["status"] for x in listed) == ["failed", "succeeded", "succeeded"]
    for d in _datasets_for(client, admin_headers, sid):
        assert d["last_seen_run_id"] == run2
    for f in _fields_for(client, admin_headers, sid):
        assert f["last_seen_run_id"] == run2
