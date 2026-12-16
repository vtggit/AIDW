"""Free-form proof for issue 1144, end to end against the test database:

- dashboard and tile names/titles are refused past 255 characters,
- a source-connection endpoint must be an http/https web address,
- a value that fits no column (SQLSTATE 22001) answers 422, not 503.
"""

DASH_255 = "d" * 255
DASH_256 = "d" * 256
TITLE_255 = "t" * 255
TITLE_256 = "t" * 256
NAME_256 = "n" * 256
LONG_ENDPOINT = "https://svc.example/" + "a" * (262 - len("https://svc.example/"))
assert len(LONG_ENDPOINT) == 262


def _names_field(response, field):
    """True if the 422 body's errors list names the field."""
    errors = response.json().get("errors") or []
    return any(error.get("field") == field for error in errors)


def test_issue1144_freeform(client, admin_headers):
    # --- Dashboards: 255 is the ceiling, 256 is refused -------------------
    r = client.post("/api/dashboards", json={"name": DASH_256}, headers=admin_headers)
    assert r.status_code == 422, r.text
    assert _names_field(r, "body.name")

    r = client.post("/api/dashboards", json={"name": DASH_255}, headers=admin_headers)
    assert r.status_code == 201, r.text
    dashboard_id = r.json()["id"]

    r = client.put(
        f"/api/dashboards/{dashboard_id}",
        json={"name": DASH_256},
        headers=admin_headers,
    )
    assert r.status_code == 422, r.text
    assert _names_field(r, "body.name")
    got = client.get(f"/api/dashboards/{dashboard_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["name"] == DASH_255

    # --- Tiles: name and title share the same ceiling ---------------------
    r = client.post(
        "/api/dashboard-items",
        json={"name": "tile", "title": TITLE_256},
        headers=admin_headers,
    )
    assert r.status_code == 422, r.text
    assert _names_field(r, "body.title")

    r = client.post(
        "/api/dashboard-items",
        json={"name": NAME_256, "title": "tile"},
        headers=admin_headers,
    )
    assert r.status_code == 422, r.text
    assert _names_field(r, "body.name")

    r = client.post(
        "/api/dashboard-items",
        json={"name": "tile", "title": TITLE_255, "dashboard_id": dashboard_id},
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    item_id = r.json()["id"]

    r = client.put(
        f"/api/dashboard-items/{item_id}",
        json={"title": TITLE_256},
        headers=admin_headers,
    )
    assert r.status_code == 422, r.text
    assert _names_field(r, "body.title")
    r = client.put(
        f"/api/dashboard-items/{item_id}",
        json={"name": NAME_256},
        headers=admin_headers,
    )
    assert r.status_code == 422, r.text
    assert _names_field(r, "body.name")
    got = client.get(f"/api/dashboard-items/{item_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["title"] == TITLE_255
    assert got.json()["name"] == "tile"

    # --- Endpoints: only http/https web addresses with a host --------------
    r = client.post("/api/sources", json={"name": "svc"}, headers=admin_headers)
    assert r.status_code == 201, r.text
    source_id = r.json()["id"]

    for endpoint in (
        "svc.example/odata",
        "ftp://svc.example/odata",
        "https://",
        "/odata",
        "",
        "https://svc example/odata",
        "https://svc\texample/odata",
        LONG_ENDPOINT,
    ):
        r = client.post(
            "/api/source-connections",
            json={"name": "conn", "source_id": source_id, "endpoint": endpoint},
            headers=admin_headers,
        )
        assert r.status_code == 422, (endpoint, r.text)
        assert _names_field(r, "body.endpoint"), (endpoint, r.text)

    first_endpoint = None
    for endpoint in ("https://svc.example/odata", "http://localhost:8080/odata/"):
        r = client.post(
            "/api/source-connections",
            json={"name": "conn", "source_id": source_id, "endpoint": endpoint},
            headers=admin_headers,
        )
        assert r.status_code == 201, (endpoint, r.text)
        got = client.get(
            f"/api/source-connections/{r.json()['id']}", headers=admin_headers
        )
        assert got.status_code == 200, got.text
        assert got.json()["endpoint"] == endpoint
        if first_endpoint is None:
            first_endpoint = got.json()

    # No endpoint at all: left out, or sent as null, stays unset.
    for body in (
        {"name": "conn", "source_id": source_id},
        {"name": "conn", "source_id": source_id, "endpoint": None},
    ):
        r = client.post("/api/source-connections", json=body, headers=admin_headers)
        assert r.status_code == 201, r.text
        got = client.get(
            f"/api/source-connections/{r.json()['id']}", headers=admin_headers
        )
        assert got.status_code == 200, got.text
        assert got.json()["endpoint"] is None

    r = client.put(
        f"/api/source-connections/{first_endpoint['id']}",
        json={"endpoint": "svc.example/odata"},
        headers=admin_headers,
    )
    assert r.status_code == 422, r.text
    assert _names_field(r, "body.endpoint")
    got = client.get(
        f"/api/source-connections/{first_endpoint['id']}", headers=admin_headers
    )
    assert got.status_code == 200, got.text
    assert got.json()["endpoint"] == "https://svc.example/odata"

    # --- The database handler: a 256-char source name hits varchar(255) ----
    r = client.post("/api/sources", json={"name": "s" * 256}, headers=admin_headers)
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail.startswith("Invalid value:")
    assert "too long" in detail
    assert "unavailable" not in detail.lower()
