"""Field-flow test — triggered_by round-trips through the sequence_runs API."""


def test_sequence_runs_text_round_trips(client, admin_headers):
    body = {"name": "test"}
    body["triggered_by"] = "manual"
    created = client.post("/api/sequence-runs", json=body, headers=admin_headers)
    assert created.status_code == 201, created.text
    _id = created.json()["id"]
    listing = client.get("/api/sequence-runs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    row = next((r for r in listing.json() if r.get("id") == _id), None)
    assert row is not None, "created record not found in list"
    assert row.get("triggered_by") == "manual"
