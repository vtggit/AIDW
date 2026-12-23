"""Proof for issue #1214 — a tile field read through a dataset link."""

import uuid
from datetime import date

import psycopg2
import pytest

from app.db.connection import get_cursor
from app.governance.hashing import subject_key_hash
from app.ingest.landing import LinkedField, aggregate_time_series, upsert_payloads
from app.ingest.time_grain import Period
from tests.test_dashboard_item_data import _enable_data
from tests.test_issue885_freeform import _alembic

PEPPER = "1214-pepper"


def _rid():
    return uuid.uuid4().hex


def _exec(sql, params=None):
    with get_cursor() as cur:
        cur.execute(sql, params)


def _make_dataset(name):
    dataset_id = _rid()
    _exec("INSERT INTO datasets (id, name) VALUES (%s, %s)", (dataset_id, name))
    return dataset_id


def _make_field(dataset_id, name, data_type, is_key, position):
    field_id = _rid()
    _exec(
        "INSERT INTO discovered_fields (id, name, data_type, dataset_id, "
        "is_key, field_position) VALUES (%s, %s, %s, %s, %s, %s)",
        (field_id, name, data_type, dataset_id, is_key, position),
    )
    return field_id


def _make_link(name, dataset_id, linked_dataset_id, fields, linked_fields):
    link_id = _rid()
    _exec(
        "INSERT INTO dataset_links (id, name, dataset_id, linked_dataset_id, "
        "fields, linked_fields) VALUES (%s, %s, %s, %s, %s, %s)",
        (link_id, name, dataset_id, linked_dataset_id, fields, linked_fields),
    )
    return link_id


def _make_item(name, item_type, aggregation):
    item_id = _rid()
    _exec(
        "INSERT INTO dashboard_items (id, name, title, item_type, aggregation) "
        "VALUES (%s, %s, %s, %s, %s)",
        (item_id, name, name, item_type, aggregation),
    )
    return item_id


def _add_field(item_id, field_id, role, link_id=None):
    _exec(
        "INSERT INTO dashboard_item_fields (id, name, dashboard_item_id, "
        "discovered_field_id, field_role, link_id) "
        "VALUES (%s, %s, %s, %s, %s, %s)",
        (_rid(), _rid(), item_id, field_id, role, link_id),
    )


def _load(dataset_id, keyed_rows):
    with get_cursor() as cur:
        upsert_payloads(
            cur,
            dataset_id,
            [{"business_key": key, "payload": payload} for key, payload in keyed_rows],
        )


def _data(client, headers, item_id, params=None):
    return client.get(
        f"/api/dashboard-items/{item_id}/data", headers=headers, params=params
    )


def _flag(dataset_id, field_id, status):
    flag_id = _rid()
    _exec(
        "INSERT INTO pii_flags (id, name, dataset_id, discovered_field_id, "
        "category, status, detection_tier) "
        "VALUES (%s, 'flag', %s, %s, 'other', %s, 'schema')",
        (flag_id, dataset_id, field_id, status),
    )
    return flag_id


def _link_id_exists(link_id):
    with get_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM dataset_links WHERE id = %s", (link_id,))
        return cur.fetchone()["n"] == 1


def _dataset_exists(dataset_id):
    with get_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM datasets WHERE id = %s", (dataset_id,))
        return cur.fetchone()["n"] == 1


def _has_link_column():
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM information_schema.columns "
            "WHERE table_schema = current_schema() "
            "AND table_name = 'dashboard_item_fields' AND column_name = 'link_id'"
        )
        return cur.fetchone()["n"] == 1


_ORDERS = [
    {
        "OrderID": 1,
        "CustomerID": 1,
        "Amount": "100",
        "OrderDate": "2026-01-10",
        "Currency": "EUR",
    },
    {
        "OrderID": 2,
        "CustomerID": 1,
        "Amount": "50",
        "OrderDate": "2026-01-20",
        "Currency": "EUR",
    },
    {
        "OrderID": 3,
        "CustomerID": 2,
        "Amount": "30",
        "OrderDate": "2026-02-05",
        "Currency": "USD",
    },
    {
        "OrderID": 4,
        "CustomerID": 999,
        "Amount": "20",
        "OrderDate": "2026-02-10",
        "Currency": "USD",
    },
    {
        "OrderID": 5,
        "Amount": "10",
        "OrderDate": "2026-02-15",
        "Currency": "GBP",
    },
    {
        "OrderID": 6,
        "CustomerID": 3,
        "Amount": "30",
        "OrderDate": "2026-03-01",
        "Currency": "EUR",
    },
]

_CUSTOMERS = [
    {"CustomerID": 1, "Region": "North", "Currency": "EUR"},
    {"CustomerID": 2, "Region": "South", "Currency": "USD"},
    {"CustomerID": 3, "Region": "", "Currency": "EUR"},
    {"CustomerID": 4, "Region": "North", "Currency": "GBP"},
]

_LINES = [
    {
        "OrderID": 10,
        "LineID": 2,
        "Amount": "100",
        "LineDate": "2026-01-01",
    },
    {
        "OrderID": 10,
        "LineID": 3,
        "Amount": "50",
        "LineDate": "2026-01-15",
    },
    {
        "OrderID": 11,
        "LineID": 1,
        "Amount": "30",
        "LineDate": "2026-01-25",
    },
    {
        "OrderID": 12,
        "LineID": 9,
        "Amount": "20",
        "LineDate": "2026-02-01",
    },
    {
        "OrderID": 10,
        "LineID": 99,
        "Amount": "10",
        "LineDate": "2026-02-05",
    },
]

_SHIPMENTS = [
    {
        "OrderID": 10,
        "LineID": 2,
        "ShipDate": "2026-01-05",
        "Destination": "X",
    },
    {
        "OrderID": 10,
        "LineID": 3,
        "ShipDate": "2026-01-20",
        "Destination": "Y",
    },
    {
        "OrderID": 11,
        "LineID": 1,
        "ShipDate": "2026-02-10",
        "Destination": "Z",
    },
]

_DECOY = [
    {"CustomerID": 1, "Region": "Decoy", "Currency": "JPY"},
    {"CustomerID": 2, "Region": "Decoy", "Currency": "JPY"},
    {"CustomerID": 3, "Region": "Decoy", "Currency": "JPY"},
]


def test_issue1214_freeform(client, user_headers, monkeypatch):
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", PEPPER)
    orders = _make_dataset("Orders")
    customers = _make_dataset("Customers")
    lines = _make_dataset("Lines")
    shipments = _make_dataset("Shipments")
    decoy = _make_dataset("Decoy")

    _make_field(orders, "OrderID", "Edm.Int32", True, 0)
    f_order_customer = _make_field(orders, "CustomerID", "Edm.Int32", False, 1)
    f_amount = _make_field(orders, "Amount", "Edm.Decimal", False, 2)
    _make_field(orders, "OrderDate", "Edm.DateTimeOffset", False, 3)
    _make_field(orders, "Currency", "Edm.String", False, 4)

    f_customer_id = _make_field(customers, "CustomerID", "Edm.Int32", True, 0)
    f_region = _make_field(customers, "Region", "Edm.String", False, 1)
    _make_field(customers, "Currency", "Edm.String", False, 2)

    _make_field(lines, "LineID", "Edm.Int32", False, 0)
    _make_field(lines, "OrderID", "Edm.Int32", False, 1)
    f_line_amount = _make_field(lines, "Amount", "Edm.Decimal", False, 2)
    _make_field(lines, "LineDate", "Edm.DateTimeOffset", False, 3)

    _make_field(shipments, "OrderID", "Edm.Int32", True, 0)
    _make_field(shipments, "LineID", "Edm.Int32", True, 1)
    f_ship_date = _make_field(shipments, "ShipDate", "Edm.DateTimeOffset", False, 2)
    _make_field(shipments, "Destination", "Edm.String", False, 3)

    _make_field(decoy, "CustomerID", "Edm.Int32", True, 0)
    _make_field(decoy, "Region", "Edm.String", False, 1)
    _make_field(decoy, "Currency", "Edm.String", False, 2)

    link_customer = _make_link(
        "Customer", orders, customers, ["CustomerID"], ["CustomerID"]
    )
    link_bad = _make_link(
        "DecoyCustomer", orders, decoy, ["CustomerID"], ["CustomerID"]
    )
    # The link gives the shipments' key in the key's order, OrderID then LineID,
    # which is not the order of the line's own fields.
    link_shipment = _make_link(
        "Shipment",
        lines,
        shipments,
        ["OrderID", "LineID"],
        ["OrderID", "LineID"],
    )

    def load_orders():
        _load(
            orders,
            [(str(row["OrderID"]), row) for row in _ORDERS],
        )

    def load_customers():
        _load(
            customers,
            [(str(row["CustomerID"]), row) for row in _CUSTOMERS],
        )

    load_orders()
    load_customers()
    _load(
        lines,
        [(f"{row['OrderID']}|{row['LineID']}", row) for row in _LINES],
    )
    _load(
        shipments,
        [(f"{row['OrderID']}|{row['LineID']}", row) for row in _SHIPMENTS],
    )
    _load(
        decoy,
        [(str(row["CustomerID"]), row) for row in _DECOY],
    )

    item_sum_region = _make_item("sum-region", "bar", "sum")
    _add_field(item_sum_region, f_region, "dimension", link_customer)
    _add_field(item_sum_region, f_amount, "measure")

    item_count_region = _make_item("count-region", "bar", "count")
    _add_field(item_count_region, f_region, "dimension", link_customer)

    item_avg_region = _make_item("avg-region", "bar", "avg")
    _add_field(item_avg_region, f_region, "dimension", link_customer)
    _add_field(item_avg_region, f_amount, "measure")

    item_sum_customer = _make_item("sum-customer", "bar", "sum")
    _add_field(item_sum_customer, f_order_customer, "dimension")
    _add_field(item_sum_customer, f_amount, "measure")

    # The customer's own currency field, with the same name as the order's.
    with get_cursor() as cur:
        cur.execute(
            "SELECT id FROM discovered_fields WHERE dataset_id = %s AND name = 'Currency'",
            (customers,),
        )
        f_customer_currency = cur.fetchone()["id"]
    item_sum_customer_currency = _make_item("sum-customer-currency", "bar", "sum")
    _add_field(
        item_sum_customer_currency, f_customer_currency, "dimension", link_customer
    )
    _add_field(item_sum_customer_currency, f_amount, "measure")

    item_sum_ship_date = _make_item("sum-ship-date", "line", "sum")
    _add_field(item_sum_ship_date, f_ship_date, "temporal", link_shipment)
    _add_field(item_sum_ship_date, f_line_amount, "measure")

    item_bad_link = _make_item("bad-link", "bar", "sum")
    _add_field(item_bad_link, f_region, "dimension", link_bad)
    _add_field(item_bad_link, f_amount, "measure")

    item_no_link = _make_item("no-link", "bar", "sum")
    _add_field(item_no_link, f_region, "dimension")
    _add_field(item_no_link, f_amount, "measure")

    _enable_data(monkeypatch)

    body = _data(client, user_headers, item_sum_region).json()
    assert body["source"] == "landed"
    assert body["total_rows"] == 6
    assert body["series"] == [
        {"label": "North", "value": 150.0},
        {"label": "(blank)", "value": 60.0},
        {"label": "South", "value": 30.0},
    ]
    assert body["linked"] == {
        "name": "Customer",
        "dataset": "Customers",
        "unlinked_rows": 2,
    }
    assert body["currencies"] == [
        {"currency": "EUR", "value": 180.0, "rows": 3},
        {"currency": "USD", "value": 50.0, "rows": 2},
        {"currency": "GBP", "value": 10.0, "rows": 1},
    ]

    body = _data(client, user_headers, item_count_region).json()
    assert body["series"] == [
        {"label": "(blank)", "value": 3},
        {"label": "North", "value": 2},
        {"label": "South", "value": 1},
    ]
    assert body["linked"] == {
        "name": "Customer",
        "dataset": "Customers",
        "unlinked_rows": 2,
    }

    body = _data(client, user_headers, item_avg_region).json()
    assert body["series"] == [
        {"label": "North", "value": 75.0},
        {"label": "South", "value": 30.0},
        {"label": "(blank)", "value": 20.0},
    ]
    assert body["linked"]["unlinked_rows"] == 2

    body = _data(
        client,
        user_headers,
        item_sum_region,
        params={"from": "2026-01-01", "to": "2026-01-31"},
    ).json()
    assert body["series"] == [{"label": "North", "value": 150.0}]
    assert body["total_rows"] == 2
    assert body["linked"]["unlinked_rows"] == 0
    assert body["period"] == {
        "field": "OrderDate",
        "from": "2026-01-01",
        "to": "2026-01-31",
    }

    body = _data(client, user_headers, item_sum_customer).json()
    assert body["series"] == [
        {"label": "1", "value": 150.0},
        {"label": "2", "value": 30.0},
        {"label": "3", "value": 30.0},
        {"label": "999", "value": 20.0},
        {"label": "(blank)", "value": 10.0},
    ]
    assert "linked" not in body

    body = _data(client, user_headers, item_sum_customer_currency).json()
    assert body["series"] == [
        {"label": "EUR", "value": 180.0},
        {"label": "(blank)", "value": 30.0},
        {"label": "USD", "value": 30.0},
    ]
    assert body["linked"] == {
        "name": "Customer",
        "dataset": "Customers",
        "unlinked_rows": 2,
    }
    assert body["currencies"] == [
        {"currency": "EUR", "value": 180.0, "rows": 3},
        {"currency": "USD", "value": 50.0, "rows": 2},
        {"currency": "GBP", "value": 10.0, "rows": 1},
    ]

    body = _data(client, user_headers, item_sum_ship_date).json()
    assert body["grain"] == "week"
    assert body["undated_rows"] == 2
    assert body["total_rows"] == 5
    assert body["series"] == [
        {"label": "2026-01-05", "value": 100.0},
        {"label": "2026-01-12", "value": 0.0},
        {"label": "2026-01-19", "value": 50.0},
        {"label": "2026-01-26", "value": 0.0},
        {"label": "2026-02-02", "value": 0.0},
        {"label": "2026-02-09", "value": 30.0},
    ]
    assert body["linked"] == {
        "name": "Shipment",
        "dataset": "Shipments",
        "unlinked_rows": 2,
    }

    body = _data(
        client,
        user_headers,
        item_sum_ship_date,
        params={"from": "2026-01-05", "to": "2026-01-20"},
    ).json()
    assert body["grain"] == "day"
    assert body["undated_rows"] == 0
    assert body["total_rows"] == 2
    assert body["linked"]["unlinked_rows"] == 0
    assert body["period"] == {
        "field": "ShipDate",
        "from": "2026-01-05",
        "to": "2026-01-20",
    }
    assert len(body["series"]) == 16
    assert body["series"][0] == {"label": "2026-01-05", "value": 100.0}
    assert body["series"][-1] == {"label": "2026-01-20", "value": 50.0}

    with get_cursor() as cur:
        result = aggregate_time_series(
            cur,
            lines,
            LinkedField("ShipDate", shipments, ("OrderID", "LineID")),
            "sum",
            "Amount",
            period=Period("LineDate", date(2026, 1, 1), date(2026, 1, 20)),
        )
    assert result["total_rows"] == 2
    assert result["undated_rows"] == 0
    assert result["unlinked_rows"] == 0
    assert result["grain"] == "day"
    assert result["series"][4] == ["2026-01-05", 100.0]
    assert result["series"][-1] == ["2026-01-20", 50.0]

    _flag(customers, f_region, "confirmed")
    refused = _data(client, user_headers, item_sum_region)
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"] == (
        "withheld: field(s) Region carry an active PII flag"
    )
    _exec("DELETE FROM pii_flags WHERE discovered_field_id = %s", (f_region,))

    _flag(customers, f_customer_id, "confirmed")
    ok = _data(client, user_headers, item_sum_region)
    assert ok.status_code == 200, ok.text
    assert ok.json()["series"][0] == {"label": "North", "value": 150.0}
    _exec("DELETE FROM pii_flags WHERE discovered_field_id = %s", (f_customer_id,))

    _exec(
        "INSERT INTO suppression_entries (id, name, key_hash, dataset_id) "
        "VALUES (%s, 'suppr', %s, %s)",
        (_rid(), subject_key_hash(customers, "1"), customers),
    )
    body = _data(client, user_headers, item_sum_region).json()
    assert body["series"] == [
        {"label": "(blank)", "value": 210.0},
        {"label": "South", "value": 30.0},
    ]
    assert body["linked"]["unlinked_rows"] == 4
    assert body["total_rows"] == 6
    _exec("DELETE FROM suppression_entries WHERE dataset_id = %s", (customers,))

    for item_id in (item_bad_link, item_no_link):
        refused = _data(client, user_headers, item_id)
        assert refused.status_code == 422, refused.text
        assert refused.json()["detail"] == "item fields span multiple datasets"

    _exec("DELETE FROM ingested_payloads WHERE dataset_id = %s", (orders,))
    refused = _data(client, user_headers, item_sum_region)
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"] == (
        "Orders has no loaded rows yet, and grouping by the Region "
        "of Customers needs them"
    )
    load_orders()

    _exec("DELETE FROM ingested_payloads WHERE dataset_id = %s", (customers,))
    refused = _data(client, user_headers, item_sum_region)
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"] == (
        "Customers has no loaded rows yet, and grouping by the Region "
        "of Customers needs them"
    )
    load_customers()

    _exec(
        "DELETE FROM ingested_payloads WHERE dataset_id IN (%s, %s)",
        (orders, customers),
    )
    refused = _data(client, user_headers, item_sum_region)
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"] == (
        "Orders has no loaded rows yet, and grouping by the Region "
        "of Customers needs them"
    )
    load_orders()
    load_customers()

    with pytest.raises(psycopg2.Error):
        _exec("DELETE FROM dataset_links WHERE id = %s", (link_customer,))
    assert _link_id_exists(link_customer)
    with pytest.raises(psycopg2.Error):
        _exec("DELETE FROM datasets WHERE id = %s", (orders,))
    assert _dataset_exists(orders)
    with pytest.raises(psycopg2.Error):
        _exec("DELETE FROM datasets WHERE id = %s", (customers,))
    assert _dataset_exists(customers)

    assert _has_link_column()
    try:
        _alembic("downgrade", "0122_dataset_links")
        assert not _has_link_column()
    finally:
        _alembic("upgrade", "head")
    assert _has_link_column()
