"""Proof for issue #1216 — chart grouping through a dataset link."""

import uuid

from app.db.connection import get_cursor
from app.ingest.landing import upsert_payloads


def _rid():
    return uuid.uuid4().hex


def _exec(sql, params=None):
    with get_cursor() as cur:
        cur.execute(sql, params)


def _make_dataset(name, run_id):
    dataset_id = _rid()
    _exec(
        "INSERT INTO datasets (id, name, last_seen_run_id, created_at, updated_at) "
        "VALUES (%s, %s, %s, NOW(), NOW())",
        (dataset_id, name, run_id),
    )
    return dataset_id


def _make_field(dataset_id, name, data_type, is_key, position):
    field_id = _rid()
    _exec(
        "INSERT INTO discovered_fields (id, name, data_type, dataset_id, "
        "is_key, field_position) VALUES (%s, %s, %s, %s, %s, %s)",
        (field_id, name, data_type, dataset_id, is_key, position),
    )
    return field_id


def _make_link(name, dataset_id, linked_dataset_id, fields, linked_fields, run_id):
    link_id = _rid()
    _exec(
        "INSERT INTO dataset_links (id, name, dataset_id, linked_dataset_id, "
        "fields, linked_fields, first_seen_run_id, last_seen_run_id) "
        "VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
        (
            link_id,
            name,
            dataset_id,
            linked_dataset_id,
            fields,
            linked_fields,
            run_id,
            run_id,
        ),
    )
    return link_id


def _make_item(name, item_type, aggregation, source_suggestion_id=None):
    item_id = _rid()
    _exec(
        "INSERT INTO dashboard_items (id, name, title, item_type, aggregation, "
        "source_suggestion_id) VALUES (%s, %s, %s, %s, %s, %s)",
        (item_id, name, name, item_type, aggregation, source_suggestion_id),
    )
    return item_id


def _add_field(item_id, field_id, role, link_id=None):
    _exec(
        "INSERT INTO dashboard_item_fields (id, name, dashboard_item_id, "
        "discovered_field_id, field_role, link_id) "
        "VALUES (%s, %s, %s, %s, %s, %s)",
        (_rid(), f"{role}:{field_id}", item_id, field_id, role, link_id),
    )


def _load(dataset_id, keyed_rows):
    with get_cursor() as cur:
        upsert_payloads(
            cur,
            dataset_id,
            [{"business_key": key, "payload": payload} for key, payload in keyed_rows],
        )


def test_issue1216_freeform(client, admin_headers, user_headers):
    run_id = _rid()
    _exec(
        "INSERT INTO discovery_runs (id, name, created_at, updated_at) "
        "VALUES (%s, %s, NOW(), NOW())",
        (run_id, run_id),
    )

    customers = _make_dataset("Customers", run_id)
    orders = _make_dataset("Orders", run_id)
    suppliers = _make_dataset("Suppliers", run_id)

    f_customer_id = _make_field(customers, "CustomerID", "Edm.Int32", True, 0)
    f_region = _make_field(customers, "Region", "Edm.String", False, 1)
    f_contact = _make_field(customers, "Contact", "Edm.String", False, 2)
    f_joined = _make_field(customers, "JoinedDate", "Edm.DateTimeOffset", False, 3)
    f_customer_currency = _make_field(customers, "Currency", "Edm.String", False, 4)

    _make_field(orders, "OrderID", "Edm.Int32", True, 0)
    _make_field(orders, "CustomerID", "Edm.Int32", False, 1)
    _make_field(orders, "SupplierID", "Edm.Int32", False, 2)
    f_amount = _make_field(orders, "Amount", "Edm.Decimal", False, 3)
    _make_field(orders, "OrderDate", "Edm.DateTimeOffset", False, 4)
    f_order_currency = _make_field(orders, "Currency", "Edm.String", False, 5)

    _make_field(suppliers, "SupplierID", "Edm.Int32", True, 0)
    f_supplier_name = _make_field(suppliers, "Name", "Edm.String", False, 1)
    _make_field(suppliers, "CustomerID", "Edm.Int32", False, 2)

    link_customer = _make_link(
        "customer", orders, customers, ["CustomerID"], ["CustomerID"], run_id
    )
    link_supplier = _make_link(
        "Supplier", orders, suppliers, ["SupplierID"], ["SupplierID"], run_id
    )
    link_customers_own = _make_link(
        "Order", customers, orders, ["CustomerID"], ["CustomerID"], run_id
    )
    link_supplier_customer = _make_link(
        "Customer", suppliers, customers, ["CustomerID"], ["CustomerID"], run_id
    )

    _load(
        customers,
        [
            (
                "1",
                {
                    "CustomerID": 1,
                    "Region": "North",
                    "Contact": "a@example.test",
                    "JoinedDate": "2026-01-05",
                    "Currency": "EUR",
                },
            ),
            (
                "2",
                {
                    "CustomerID": 2,
                    "Region": "South",
                    "Contact": "b@example.test",
                    "JoinedDate": "2026-02-10",
                    "Currency": "USD",
                },
            ),
            (
                "3",
                {
                    "CustomerID": 3,
                    "Region": "North",
                    "Contact": "c@example.test",
                    "JoinedDate": "2026-01-20",
                    "Currency": "EUR",
                },
            ),
        ],
    )
    _load(
        orders,
        [
            (
                "1",
                {
                    "OrderID": 1,
                    "CustomerID": 1,
                    "SupplierID": 1,
                    "Amount": "100",
                    "OrderDate": "2026-01-10",
                    "Currency": "EUR",
                },
            ),
            (
                "2",
                {
                    "OrderID": 2,
                    "CustomerID": 1,
                    "SupplierID": 1,
                    "Amount": "50",
                    "OrderDate": "2026-01-20",
                    "Currency": "EUR",
                },
            ),
            (
                "3",
                {
                    "OrderID": 3,
                    "CustomerID": 2,
                    "SupplierID": 2,
                    "Amount": "30",
                    "OrderDate": "2026-02-05",
                    "Currency": "USD",
                },
            ),
            (
                "4",
                {
                    "OrderID": 4,
                    "CustomerID": 999,
                    "SupplierID": 2,
                    "Amount": "20",
                    "OrderDate": "2026-02-10",
                    "Currency": "USD",
                },
            ),
            (
                "5",
                {
                    "OrderID": 5,
                    "CustomerID": 3,
                    "SupplierID": 1,
                    "Amount": "30",
                    "OrderDate": "2026-03-01",
                    "Currency": "EUR",
                },
            ),
        ],
    )
    # Suppliers deliberately have no loaded rows.

    _exec(
        "INSERT INTO pii_flags (id, name, dataset_id, discovered_field_id, "
        "category, status, detection_tier) "
        "VALUES (%s, 'contact-flag', %s, %s, 'contact', 'flagged', 'schema')",
        (_rid(), customers, f_contact),
    )

    suggestion_id = _rid()
    _exec(
        "INSERT INTO suggestions (id, name, dataset_id, title, item_type, aggregation) "
        "VALUES (%s, %s, %s, %s, %s, %s)",
        (suggestion_id, "Count of orders", orders, "Count of orders", "kpi", "count"),
    )
    item_id = _make_item(
        "Count of orders", "kpi", "count", source_suggestion_id=suggestion_id
    )
    supplier_item_id = _make_item("Suppliers by name", "bar", "count")
    _add_field(supplier_item_id, f_supplier_name, "dimension")

    def chart(item, headers):
        resp = client.get(f"/api/dashboard-items/{item}/chart", headers=headers)
        assert resp.status_code == 200, resp.text
        return resp.json()

    def change(item, body, headers=admin_headers):
        return client.put(
            f"/api/dashboard-items/{item}/chart", json=body, headers=headers
        )

    def tile(item):
        resp = client.get(f"/api/dashboard-items/{item}", headers=admin_headers)
        assert resp.status_code == 200, resp.text
        return resp.json()

    def snapshot(item):
        body = chart(item, admin_headers)
        return (
            body["item_type"],
            body["aggregation"],
            body["measure_field_id"],
            body["group_by_field_id"],
            body["group_by_link_id"],
            tile(item)["title"],
        )

    # A user reads the chart of a count of orders.
    body = chart(item_id, user_headers)
    assert body["dataset"] == {"id": orders, "name": "Orders"}
    assert body["measure_field_id"] is None
    assert body["group_by_field_id"] is None
    assert body["group_by_link_id"] is None
    assert [link["name"] for link in body["links"]] == ["customer", "Supplier"]
    for link in body["links"]:
        assert set(link) == {"id", "name", "dataset", "through", "loaded", "fields"}
        assert set(link["dataset"]) == {"id", "name"}
        for field in link["fields"]:
            assert set(field) == {
                "id",
                "name",
                "data_type",
                "kind",
                "is_key",
                "withheld",
            }
    customer_link = body["links"][0]
    assert customer_link["id"] == link_customer
    assert customer_link["dataset"] == {"id": customers, "name": "Customers"}
    assert customer_link["through"] == ["CustomerID"]
    assert customer_link["loaded"] is True
    assert [
        (
            field["id"],
            field["name"],
            field["data_type"],
            field["kind"],
            field["is_key"],
            field["withheld"],
        )
        for field in customer_link["fields"]
    ] == [
        (f_customer_id, "CustomerID", "Edm.Int32", "number", True, False),
        (f_region, "Region", "Edm.String", "text", False, False),
        (f_contact, "Contact", "Edm.String", "text", False, True),
        (f_joined, "JoinedDate", "Edm.DateTimeOffset", "date", False, False),
        (f_customer_currency, "Currency", "Edm.String", "text", False, False),
    ]
    supplier_link = body["links"][1]
    assert supplier_link["id"] == link_supplier
    assert supplier_link["dataset"] == {"id": suppliers, "name": "Suppliers"}
    assert supplier_link["through"] == ["SupplierID"]
    assert supplier_link["loaded"] is False
    assert [field["name"] for field in supplier_link["fields"]] == [
        "SupplierID",
        "Name",
        "CustomerID",
    ]

    # A suppliers tile has a link to the customers that is not loaded.
    supplier_body = chart(supplier_item_id, user_headers)
    assert supplier_body["dataset"] == {"id": suppliers, "name": "Suppliers"}
    assert [link["name"] for link in supplier_body["links"]] == ["Customer"]
    assert supplier_body["links"][0]["id"] == link_supplier_customer
    assert supplier_body["links"][0]["dataset"] == {
        "id": customers,
        "name": "Customers",
    }
    assert supplier_body["links"][0]["loaded"] is False
    assert len(supplier_body["links"][0]["fields"]) == 5

    # The change is admin-only; reads without a token are refused too.
    assert (
        change(
            item_id,
            {
                "aggregation": "sum",
                "measure_field_id": f_amount,
                "group_by_field_id": f_region,
                "group_by_link_id": link_customer,
            },
            headers=user_headers,
        ).status_code
        == 403
    )
    assert client.get(f"/api/dashboard-items/{item_id}/chart").status_code in (
        401,
        403,
    )
    assert client.put(
        f"/api/dashboard-items/{item_id}/chart",
        json={"aggregation": "count"},
    ).status_code in (401, 403)

    # Group the sum of the amount by the customer's region.
    resp = change(
        item_id,
        {
            "aggregation": "sum",
            "measure_field_id": f_amount,
            "group_by_field_id": f_region,
            "group_by_link_id": link_customer,
            "title": "Amount by customer region",
        },
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["item_type"] == "bar"
    assert resp.json()["aggregation"] == "sum"
    body = chart(item_id, user_headers)
    assert body["group_by_field_id"] == f_region
    assert body["group_by_link_id"] == link_customer
    data = client.get(f"/api/dashboard-items/{item_id}/data", headers=user_headers)
    assert data.status_code == 200, data.text
    series = {point["label"]: point["value"] for point in data.json()["series"]}
    assert series["North"] == 180.0
    assert series["South"] == 30.0

    # Then by the customer's date: a line, whose data has a grain.
    resp = change(
        item_id,
        {
            "aggregation": "sum",
            "measure_field_id": f_amount,
            "group_by_field_id": f_joined,
            "group_by_link_id": link_customer,
            "title": "Amount by customer date",
        },
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["item_type"] == "line"
    body = chart(item_id, user_headers)
    assert body["group_by_field_id"] == f_joined
    assert body["group_by_link_id"] == link_customer
    data = client.get(f"/api/dashboard-items/{item_id}/data", headers=user_headers)
    assert data.status_code == 200, data.text
    assert data.json()["grain"]
    assert data.json()["series"]

    # Refusals: each with its text, and the chart unchanged.
    before = snapshot(item_id)
    unknown_link = str(uuid.uuid4())
    nul_link = "bad\x00link"
    refusals = [
        (
            {"aggregation": "count", "group_by_link_id": link_customer},
            "a link needs a grouping field",
        ),
        (
            {
                "aggregation": "sum",
                "measure_field_id": f_amount,
                "group_by_field_id": f_region,
                "group_by_link_id": unknown_link,
            },
            f"link '{unknown_link}' is not a link of this tile's dataset",
        ),
        (
            {
                "aggregation": "sum",
                "measure_field_id": f_amount,
                "group_by_field_id": f_region,
                "group_by_link_id": nul_link,
            },
            f"link '{nul_link}' is not a link of this tile's dataset",
        ),
        (
            {
                "aggregation": "sum",
                "measure_field_id": f_amount,
                "group_by_field_id": f_region,
                "group_by_link_id": link_customers_own,
            },
            f"link '{link_customers_own}' is not a link of this tile's dataset",
        ),
        (
            {"aggregation": "count", "group_by_field_id": f_region},
            f"field '{f_region}' is not a field of this tile's dataset",
        ),
        (
            {
                "aggregation": "count",
                "group_by_field_id": f_amount,
                "group_by_link_id": link_customer,
            },
            f"field '{f_amount}' is not a field of 'Customers'",
        ),
        (
            {
                "aggregation": "sum",
                "measure_field_id": f_region,
                "group_by_field_id": f_joined,
                "group_by_link_id": link_customer,
            },
            f"field '{f_region}' is not a field of this tile's dataset",
        ),
        (
            {
                "aggregation": "count",
                "group_by_field_id": f_contact,
                "group_by_link_id": link_customer,
            },
            "'Contact' carries an active PII flag",
        ),
    ]
    for change_body, detail in refusals:
        resp = change(item_id, change_body)
        assert resp.status_code == 422, (change_body, resp.text)
        assert resp.json()["detail"] == detail, (change_body, resp.text)
        assert snapshot(item_id) == before

    # The orders' next discovery no longer finds "customer".
    next_run = _rid()
    _exec(
        "INSERT INTO discovery_runs (id, name, created_at, updated_at) "
        "VALUES (%s, %s, NOW(), NOW())",
        (next_run, next_run),
    )
    _exec(
        "UPDATE datasets SET last_seen_run_id = %s WHERE id = %s",
        (next_run, orders),
    )
    _exec(
        "UPDATE dataset_links SET last_seen_run_id = %s WHERE id = %s",
        (next_run, link_supplier),
    )

    # Stale-link divergence, asserted as intentional: the dataset's own
    # links endpoint answers only what the last discovery found, while
    # the tile's chart still offers the link it already goes by.
    dataset_links = client.get(f"/api/datasets/{orders}/links", headers=user_headers)
    assert dataset_links.status_code == 200, dataset_links.text
    assert [link["name"] for link in dataset_links.json()] == ["Supplier"]
    assert [link["id"] for link in dataset_links.json()] == [link_supplier]
    body = chart(item_id, user_headers)
    assert [link["name"] for link in body["links"]] == ["customer", "Supplier"]
    assert body["group_by_link_id"] == link_customer

    # The tile that goes by the stale link still has it, and can be retitled.
    resp = change(
        item_id,
        {
            "aggregation": "sum",
            "measure_field_id": f_amount,
            "group_by_field_id": f_joined,
            "group_by_link_id": link_customer,
            "title": "Amount by customer date (renamed)",
        },
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["item_type"] == "line"
    assert resp.json()["title"] == "Amount by customer date (renamed)"
    assert chart(item_id, user_headers)["group_by_link_id"] == link_customer

    # Another orders tile is offered "Supplier" only, and is refused
    # the other link.
    other_item_id = _make_item("Orders by currency", "bar", "count")
    _add_field(other_item_id, f_order_currency, "dimension")
    assert [link["name"] for link in chart(other_item_id, user_headers)["links"]] == [
        "Supplier"
    ]
    other_before = snapshot(other_item_id)
    resp = change(
        other_item_id,
        {
            "aggregation": "sum",
            "measure_field_id": f_amount,
            "group_by_field_id": f_region,
            "group_by_link_id": link_customer,
        },
    )
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"] == (
        f"link '{link_customer}' is not a link of this tile's dataset"
    )
    assert snapshot(other_item_id) == other_before

    # A hand-made tile that only counts orders by region is named when
    # either dataset is to be removed, and listed under both.
    hand_item_id = _make_item("aaa hand count by region", "bar", "count")
    _add_field(hand_item_id, f_region, "dimension", link_id=link_customer)
    for dataset_id in (orders, customers):
        resp = client.delete(f"/api/datasets/{dataset_id}", headers=admin_headers)
        assert resp.status_code == 409, resp.text
        assert "aaa hand count by region" in resp.json()["detail"]

    overview = client.get("/api/datasets/overview", headers=user_headers)
    assert overview.status_code == 200, overview.text
    by_id = {entry["id"]: entry for entry in overview.json()}
    assert hand_item_id in {tile["id"] for tile in by_id[orders]["tiles"]}
    assert hand_item_id in {tile["id"] for tile in by_id[customers]["tiles"]}

    # Grouped by a field of its own again, it has no link, and the
    # customers no longer list it.
    resp = change(
        hand_item_id,
        {"aggregation": "count", "group_by_field_id": f_order_currency},
    )
    assert resp.status_code == 200, resp.text
    assert chart(hand_item_id, user_headers)["group_by_link_id"] is None
    overview = client.get("/api/datasets/overview", headers=user_headers)
    assert overview.status_code == 200, overview.text
    by_id = {entry["id"]: entry for entry in overview.json()}
    assert hand_item_id in {tile["id"] for tile in by_id[orders]["tiles"]}
    assert hand_item_id not in {tile["id"] for tile in by_id[customers]["tiles"]}

    # A dataset and its link that no discovery has seen (no run): the link
    # is not listed, and a tile of that dataset is offered no link.
    unseen = _make_dataset("Unseen", None)
    _make_field(unseen, "CustomerID", "Edm.String", True, 0)
    _make_link("customer", unseen, customers, ["CustomerID"], ["CustomerID"], None)
    resp = client.get(f"/api/datasets/{unseen}/links", headers=user_headers)
    assert resp.status_code == 200, resp.text
    assert resp.json() == []
    unseen_suggestion_id = _rid()
    _exec(
        "INSERT INTO suggestions (id, name, dataset_id, title, item_type, aggregation) "
        "VALUES (%s, %s, %s, %s, %s, %s)",
        (unseen_suggestion_id, "Unseen", unseen, "Unseen", "kpi", "count"),
    )
    unseen_item_id = _make_item(
        "Unseen", "kpi", "count", source_suggestion_id=unseen_suggestion_id
    )
    assert chart(unseen_item_id, user_headers)["links"] == []
