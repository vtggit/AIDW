"""Proof for issue #1164 — freeform chart editing on a dashboard tile.

One test against the test database, run as an admin and a plain user: the
chart definition names the tile's dataset (the one its fields belong to, else
the dataset of the suggestion it came from) and lists the dataset's fields in
field order with their kind and PII standing; the change rewrites the tile's
field rows, item type and aggregation, refusing an unknown aggregation, a
count with a measure, a sum or average without one, a measure that is also the
grouping, a non-number measure, a field outside the dataset or carrying an
active PII flag, a blank title, and a fieldless change on a tile that would
then find no data.  A pie stays a pie for another grouping, a date grouping
makes a line, the rest make bars, a non-admin and a signed-out caller are
refused without a change, and the tile's suggestion stays accepted.
"""

import uuid

from tests.test_dashboard_item_data import (
    _accept,
    _data,
    _dataset_id,
    _discover,
    _enable_data,
    _field_id,
)


def test_issue1164_freeform(client, admin_headers, user_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)
    order_id = _field_id(ds, "OrderID")
    order_date = _field_id(ds, "OrderDate")
    freight = _field_id(ds, "Freight")
    ship_country = _field_id(ds, "ShipCountry")
    customer_id = _field_id(ds, "CustomerID")
    _enable_data(monkeypatch)

    item = _accept(client, admin_headers, sid, "Total Freight")
    item_id = item["id"]
    suggestion_id = item["source_suggestion_id"]

    def chart(headers=admin_headers):
        r = client.get(f"/api/dashboard-items/{item_id}/chart", headers=headers)
        assert r.status_code == 200, r.text
        return r.json()

    def tile():
        r = client.get(f"/api/dashboard-items/{item_id}", headers=admin_headers)
        assert r.status_code == 200, r.text
        return r.json()

    def change(body, headers=admin_headers):
        return client.put(
            f"/api/dashboard-items/{item_id}/chart", json=body, headers=headers
        )

    def tile_fields():
        rows = client.get("/api/dashboard-item-fields", headers=admin_headers).json()
        return {
            (f["field_role"], f["discovered_field_id"]): f["name"]
            for f in rows
            if f["dashboard_item_id"] == item_id
        }

    # ------------------------------------------------------------------ as accepted
    c = chart(user_headers)
    assert c["item_id"] == item_id
    assert c["item_type"] == "kpi" and c["aggregation"] == "sum"
    assert c["dataset"] == {"id": ds, "name": "Orders"}
    assert c["measure_field_id"] == freight
    assert c["group_by_field_id"] is None
    assert [(f["id"], f["data_type"], f["kind"]) for f in c["fields"]] == [
        (order_id, "Edm.Int32", "number"),
        (order_date, "Edm.DateTimeOffset", "date"),
        (freight, "Edm.Decimal", "number"),
        (ship_country, "Edm.String", "text"),
        (customer_id, "Edm.Int32", "number"),
    ]
    assert [f["is_key"] for f in c["fields"]] == [True, False, False, False, False]
    # discovery flags every key field, and OrderID is the only key
    assert [f["withheld"] for f in c["fields"]] == [True, False, False, False, False]

    # ------------------------------------------- average freight by country, retitled
    r = change(
        {
            "aggregation": "avg",
            "measure_field_id": freight,
            "group_by_field_id": ship_country,
            "title": " Average freight by country ",
        }
    )
    assert r.status_code == 200, r.text
    t = r.json()
    assert t["id"] == item_id
    assert t["item_type"] == "bar" and t["aggregation"] == "avg"
    assert t["title"] == "Average freight by country"
    assert t["source_suggestion_id"] == suggestion_id
    assert t["dashboard_id"] == item["dashboard_id"]
    assert t["position"] == item["position"]
    assert tile_fields() == {
        ("measure", freight): f"measure:{freight}",
        ("dimension", ship_country): f"dimension:{ship_country}",
    }
    assert chart()["measure_field_id"] == freight
    assert chart()["group_by_field_id"] == ship_country
    body = _data(client, user_headers, item_id)
    assert body.status_code == 200, body.text
    assert body.json()["series"] == [
        {"label": "France", "value": 15.0},
        {"label": "USA", "value": 14.5},
        {"label": "UK", "value": 14.0},
    ]

    # ------------------------------------------------------------ orders over time
    r = change({"aggregation": "count", "group_by_field_id": order_date})
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "line" and r.json()["aggregation"] == "count"
    assert r.json()["title"] == "Average freight by country"
    assert tile_fields() == {("temporal", order_date): f"temporal:{order_date}"}
    body = _data(client, admin_headers, item_id)
    assert body.status_code == 200, body.text
    assert sum(p["value"] for p in body.json()["series"]) == 10

    # ------------------------------------------------- every order as one figure
    r = change({"aggregation": "count", "title": "Orders"})
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "kpi"
    assert tile_fields() == {}
    c = chart()
    assert c["measure_field_id"] is None and c["group_by_field_id"] is None
    # fieldless now: the dataset still resolves through the suggestion
    assert c["dataset"] == {"id": ds, "name": "Orders"}
    body = _data(client, admin_headers, item_id)
    assert body.status_code == 200, body.text
    assert body.json()["series"] == [{"label": "Orders", "value": 10}]

    # ------------------------------------------ a pie, through the plain tile update
    r = client.put(
        f"/api/dashboard-items/{item_id}",
        json={"item_type": "pie"},
        headers=admin_headers,
    )
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "pie"
    for grouping in (ship_country, customer_id):
        r = change({"aggregation": "count", "group_by_field_id": grouping})
        assert r.status_code == 200, r.text
        assert r.json()["item_type"] == "pie"
        assert tile_fields() == {("dimension", grouping): f"dimension:{grouping}"}
    r = change({"aggregation": "count", "group_by_field_id": order_date})
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "line"
    r = change({"aggregation": "count", "group_by_field_id": ship_country})
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "bar"

    # ---------------------------------------------------------------- refused changes
    other_ds = client.post(
        "/api/datasets", json={"name": "Elsewhere"}, headers=admin_headers
    ).json()["id"]
    other_field = client.post(
        "/api/discovered-fields",
        json={
            "name": "ElsewhereValue",
            "dataset_id": other_ds,
            "data_type": "Edm.Int32",
        },
        headers=admin_headers,
    ).json()["id"]
    unknown_field = str(uuid.uuid4())

    def unchanged():
        c = chart()
        assert c["item_type"] == "bar" and c["aggregation"] == "count"
        assert c["measure_field_id"] is None
        assert c["group_by_field_id"] == ship_country
        assert c["dataset"] == {"id": ds, "name": "Orders"}
        assert tile()["title"] == "Orders"
        assert tile_fields() == {
            ("dimension", ship_country): f"dimension:{ship_country}"
        }

    refusals = [
        ({"aggregation": "median"}, "aggregation must be count, sum or avg"),
        ({"aggregation": "sum"}, "sum needs a measure field"),
        (
            {"aggregation": "avg", "group_by_field_id": ship_country},
            "avg needs a measure field",
        ),
        (
            {"aggregation": "count", "measure_field_id": freight},
            "count takes no measure field",
        ),
        (
            {"aggregation": "sum", "measure_field_id": ship_country},
            "'ShipCountry' is not a number field",
        ),
        (
            {"aggregation": "sum", "measure_field_id": order_date},
            "'OrderDate' is not a number field",
        ),
        (
            {
                "aggregation": "sum",
                "measure_field_id": freight,
                "group_by_field_id": freight,
            },
            "the grouping field cannot be the measure field",
        ),
        (
            {"aggregation": "sum", "measure_field_id": unknown_field},
            f"field '{unknown_field}' is not a field of this tile's dataset",
        ),
        (
            {"aggregation": "sum", "measure_field_id": other_field},
            f"field '{other_field}' is not a field of this tile's dataset",
        ),
        (
            {"aggregation": "count", "group_by_field_id": other_field},
            f"field '{other_field}' is not a field of this tile's dataset",
        ),
        (
            {
                "aggregation": "count",
                "group_by_field_id": ship_country,
                "title": "   ",
            },
            "title cannot be blank",
        ),
    ]
    for body, detail in refusals:
        r = change(body)
        assert r.status_code == 422, (body, r.text)
        assert r.json()["detail"] == detail, (body, r.text)
        unchanged()

    # ------------------------------------------------------------------- PII flags
    for name, field in (("pii-ship", ship_country), ("pii-cust", customer_id)):
        r = client.post(
            "/api/pii-flags",
            json={
                "name": name,
                "dataset_id": ds,
                "discovered_field_id": field,
                "status": "flagged",
            },
            headers=admin_headers,
        )
        assert r.status_code == 201, r.text

    c = chart()
    assert [f["withheld"] for f in c["fields"]] == [
        True,
        False,
        False,
        True,
        True,
    ]
    r = _data(client, admin_headers, item_id)
    assert r.status_code == 422, r.text
    assert "ShipCountry" in r.json()["detail"]

    r = change({"aggregation": "count", "group_by_field_id": ship_country})
    assert r.status_code == 422, r.text
    assert r.json()["detail"] == "'ShipCountry' carries an active PII flag"
    r = change({"aggregation": "sum", "measure_field_id": customer_id})
    assert r.status_code == 422, r.text
    assert r.json()["detail"] == "'CustomerID' carries an active PII flag"
    unchanged()

    r = change({"aggregation": "count", "group_by_field_id": order_date})
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "line"
    body = _data(client, admin_headers, item_id)
    assert body.status_code == 200, body.text
    assert sum(p["value"] for p in body.json()["series"]) == 10

    # --------------------------------------------------------------------- who may
    r = change({"aggregation": "count", "title": "no"}, headers=user_headers)
    assert r.status_code == 403, r.text
    r = client.put(
        f"/api/dashboard-items/{item_id}",
        json={"item_type": "pie"},
        headers=user_headers,
    )
    assert r.status_code == 403, r.text
    c = chart()
    assert c["item_type"] == "line" and c["aggregation"] == "count"
    assert c["group_by_field_id"] == order_date
    assert tile()["title"] == "Orders"
    assert tile_fields() == {("temporal", order_date): f"temporal:{order_date}"}

    assert client.get(f"/api/dashboard-items/{item_id}/chart").status_code in (
        401,
        403,
    )
    r = client.put(
        f"/api/dashboard-items/{item_id}/chart", json={"aggregation": "count"}
    )
    assert r.status_code in (401, 403), r.text

    missing = "no-such-tile"
    r = client.get(f"/api/dashboard-items/{missing}/chart", headers=admin_headers)
    assert r.status_code == 404, r.text
    assert r.json()["detail"] == f"DashboardItem '{missing}' not found."
    r = client.put(
        f"/api/dashboard-items/{missing}/chart",
        json={"aggregation": "count"},
        headers=admin_headers,
    )
    assert r.status_code == 404, r.text
    assert r.json()["detail"] == f"DashboardItem '{missing}' not found."

    # ------------------------------------------- a tile that came from no suggestion
    plain = client.post(
        "/api/dashboard-items", json={"name": "plain tile"}, headers=admin_headers
    ).json()
    plain_id = plain["id"]

    r = client.get(f"/api/dashboard-items/{plain_id}/chart", headers=admin_headers)
    assert r.status_code == 422, r.text
    assert (
        r.json()["detail"]
        == "item has no fields or source suggestion to resolve a dataset"
    )
    r = client.put(
        f"/api/dashboard-items/{plain_id}/chart",
        json={"aggregation": "count"},
        headers=admin_headers,
    )
    assert r.status_code == 422, r.text
    assert (
        r.json()["detail"]
        == "item has no fields or source suggestion to resolve a dataset"
    )

    r = client.post(
        "/api/dashboard-item-fields",
        json={
            "name": f"measure:{freight}",
            "dashboard_item_id": plain_id,
            "discovered_field_id": freight,
            "field_role": "measure",
        },
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text

    r = client.get(f"/api/dashboard-items/{plain_id}/chart", headers=admin_headers)
    assert r.status_code == 200, r.text
    c = r.json()
    assert c["dataset"] == {"id": ds, "name": "Orders"}
    assert c["measure_field_id"] == freight
    assert c["group_by_field_id"] is None

    def plain_fields():
        rows = client.get("/api/dashboard-item-fields", headers=admin_headers).json()
        return {
            (f["field_role"], f["discovered_field_id"]): f["name"]
            for f in rows
            if f["dashboard_item_id"] == plain_id
        }

    r = client.put(
        f"/api/dashboard-items/{plain_id}/chart",
        json={"aggregation": "count"},
        headers=admin_headers,
    )
    assert r.status_code == 422, r.text
    assert r.json()["detail"] == (
        "this tile did not come from a suggestion of its dataset, "
        "so it needs a measure or a grouping field"
    )
    assert plain_fields() == {("measure", freight): f"measure:{freight}"}

    r = client.put(
        f"/api/dashboard-items/{plain_id}/chart",
        json={"aggregation": "count", "group_by_field_id": order_date},
        headers=admin_headers,
    )
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "line"

    # -------------------------------------------------------- the changed tile
    assert tile()["source_suggestion_id"] == suggestion_id
    r = client.get(f"/api/suggestions/{suggestion_id}", headers=admin_headers)
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "accepted"
