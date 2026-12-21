"""Issue #1193 freeform proof — the measure's currency field, and the figure's
per-currency breakdown, one test.

The names: each money measure that finds the field that says which currency it
is in, and each that finds none, answered by currency_field on field lists.

The figures: seven orders — 100 and 50 USD, 9,000 JPY, 20.5 EUR, 7 with a blank
currency, 3 without one, and one in CHF without an amount — served first by the
live sample, then by the landed rows, as a single figure, as bars by country and
as a line by date: the sum and the mean break down per currency the same way,
and over the first month only the sum holds what the month holds. A count, a sum
of a quantity, bars by the currency field itself, and a dataset without a
currency field carry no such key; with the only yen order's subject erased, yen
is in no entry; with an active personal-data flag on the currency field, the key
is gone.
"""

import json
import uuid

from app.dashboard.currency import currency_field
from app.db.connection import get_cursor
from app.governance.hashing import subject_key_hash
from app.ingest.landing import upsert_payloads

PEPPER = "issue1193-pepper"


def _f(name, data_type="Edm.String"):
    return {"name": name, "data_type": data_type}


_ROWS = [
    {
        "OrderID": 1,
        "OrderDate": "1998-01-15T00:00:00Z",
        "ShipCountry": "USA",
        "Amount": 100,
        "CurrencyCode": "USD",
        "Quantity": 1,
    },
    {
        "OrderID": 2,
        "OrderDate": "1998-01-20T00:00:00Z",
        "ShipCountry": "UK",
        "Amount": 50,
        "CurrencyCode": "USD",
        "Quantity": 2,
    },
    {
        "OrderID": 3,
        "OrderDate": "1998-01-25T00:00:00Z",
        "ShipCountry": "Germany",
        "Amount": 9000,
        "CurrencyCode": "JPY",
        "Quantity": 3,
    },
    {
        "OrderID": 4,
        "OrderDate": "1998-02-10T00:00:00Z",
        "ShipCountry": "France",
        "Amount": 20.5,
        "CurrencyCode": "EUR",
        "Quantity": 4,
    },
    {
        "OrderID": 5,
        "OrderDate": "1998-02-11T00:00:00Z",
        "ShipCountry": "USA",
        "Amount": 7,
        "CurrencyCode": "",
        "Quantity": 5,
    },
    {
        "OrderID": 6,
        "OrderDate": "1998-02-12T00:00:00Z",
        "ShipCountry": "UK",
        "Amount": 3,
        "Quantity": 6,
    },
    {
        "OrderID": 7,
        "OrderDate": "1998-02-13T00:00:00Z",
        "ShipCountry": "Germany",
        "CurrencyCode": "CHF",
        "Quantity": 7,
    },
]

# Most rows first, then by name, with the rows that state no currency last.
_SUM = [
    {"currency": "USD", "value": 150.0, "rows": 2},
    {"currency": None, "value": 10.0, "rows": 2},
    {"currency": "EUR", "value": 20.5, "rows": 1},
    {"currency": "JPY", "value": 9000.0, "rows": 1},
]
_AVG = [
    {"currency": "USD", "value": 75.0, "rows": 2},
    {"currency": None, "value": 5.0, "rows": 2},
    {"currency": "EUR", "value": 20.5, "rows": 1},
    {"currency": "JPY", "value": 9000.0, "rows": 1},
]
# The first month holds the two USD orders and the yen order.
_SUM_JANUARY = [
    {"currency": "USD", "value": 150.0, "rows": 2},
    {"currency": "JPY", "value": 9000.0, "rows": 1},
]


def test_issue1193_freeform(client, admin_headers, monkeypatch):
    # ---- the names: each with the field that is found, each that finds none --
    assert currency_field("Amount", [_f("CurrencyCode")]) == "CurrencyCode"
    assert currency_field("freight", [_f("currency_id")]) == "currency_id"
    assert currency_field("StockValue", [_f("CurrencyIsoCode")]) == "CurrencyIsoCode"
    assert (
        currency_field("OrderTotal", [_f("BaseCurrencyID"), _f("CurrencyID")])
        == "CurrencyID"
    )
    assert (
        currency_field(
            "AmountInCompanyCodeCurrency",
            [_f("TransactionCurrency"), _f("CompanyCodeCurrency")],
        )
        == "CompanyCodeCurrency"
    )
    # the only currency field there is answers even though its owner is not in
    # the measure's name
    assert (
        currency_field("TotalNetAmount", [_f("TransactionCurrency")])
        == "TransactionCurrency"
    )

    assert (
        currency_field(
            "TotalNetAmount", [_f("TransactionCurrency"), _f("CompanyCodeCurrency")]
        )
        is None
    )
    assert (
        currency_field("AccountingCurrencyAmount", [_f("TransactionCurrencyCode")])
        is None
    )
    assert currency_field("AccountingCurrencyAmount", [_f("CurrencyCode")]) is None
    assert currency_field("Quantity", [_f("CurrencyCode")]) is None
    assert currency_field("TotalUnits", [_f("CurrencyCode")]) is None
    assert (
        currency_field(
            "Amount", [_f("CurrencyName"), _f("CurrencyRateType"), _f("Country")]
        )
        is None
    )
    assert currency_field("Amount", [_f("currency_id", "Edm.Int32")]) is None

    # ---- the figures ----------------------------------------------------------
    monkeypatch.setattr("app.api.dashboard_items.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.dashboard.data_service._fetch_rows",
        lambda url: json.dumps({"value": _ROWS}).encode(),
    )

    src, ds = uuid.uuid4().hex, uuid.uuid4().hex
    src2, ds2 = uuid.uuid4().hex, uuid.uuid4().hex
    f_order_id = uuid.uuid4().hex
    f_order_date = uuid.uuid4().hex
    f_country = uuid.uuid4().hex
    f_amount = uuid.uuid4().hex
    f_currency = uuid.uuid4().hex
    f_quantity = uuid.uuid4().hex
    f2_order_id = uuid.uuid4().hex
    f2_amount = uuid.uuid4().hex

    def _item(name, item_type, aggregation, roles):
        item_id = uuid.uuid4().hex
        with get_cursor() as cur:
            cur.execute(
                "INSERT INTO dashboard_items (id, name, item_type, aggregation) "
                "VALUES (%s, %s, %s, %s)",
                (item_id, name, item_type, aggregation),
            )
            for field_id, role in roles:
                cur.execute(
                    "INSERT INTO dashboard_item_fields (id, name, dashboard_item_id, "
                    "discovered_field_id, field_role) VALUES (%s, %s, %s, %s, %s)",
                    (uuid.uuid4().hex, f"{name}-{role}", item_id, field_id, role),
                )
        return item_id

    with get_cursor() as cur:
        cur.execute("INSERT INTO sources (id, name) VALUES (%s, %s)", (src, "nw"))
        cur.execute(
            "INSERT INTO datasets (id, name, source_id) VALUES (%s, %s, %s)",
            (ds, "Orders", src),
        )
        cur.execute(
            "INSERT INTO source_connections (id, name, endpoint, source_id) "
            "VALUES (%s, %s, %s, %s)",
            (uuid.uuid4().hex, "conn", "https://svc.example/odata", src),
        )
        for fid, fname, dtype, is_key, pos in (
            (f_order_id, "OrderID", "Edm.Int32", True, 1),
            (f_order_date, "OrderDate", "Edm.DateTimeOffset", False, 2),
            (f_country, "ShipCountry", "Edm.String", False, 3),
            (f_amount, "Amount", "Edm.Decimal", False, 4),
            (f_currency, "CurrencyCode", "Edm.String", False, 5),
            (f_quantity, "Quantity", "Edm.Int32", False, 6),
        ):
            cur.execute(
                "INSERT INTO discovered_fields (id, name, data_type, dataset_id, "
                "is_key, field_position) VALUES (%s, %s, %s, %s, %s, %s)",
                (fid, fname, dtype, ds, is_key, pos),
            )
        # a dataset without a currency field
        cur.execute("INSERT INTO sources (id, name) VALUES (%s, %s)", (src2, "nw2"))
        cur.execute(
            "INSERT INTO datasets (id, name, source_id) VALUES (%s, %s, %s)",
            (ds2, "Plain", src2),
        )
        cur.execute(
            "INSERT INTO source_connections (id, name, endpoint, source_id) "
            "VALUES (%s, %s, %s, %s)",
            (uuid.uuid4().hex, "conn2", "https://svc2.example/odata", src2),
        )
        for fid, fname, dtype, is_key, pos in (
            (f2_order_id, "OrderID", "Edm.Int32", True, 1),
            (f2_amount, "Amount", "Edm.Decimal", False, 2),
        ):
            cur.execute(
                "INSERT INTO discovered_fields (id, name, data_type, dataset_id, "
                "is_key, field_position) VALUES (%s, %s, %s, %s, %s, %s)",
                (fid, fname, dtype, ds2, is_key, pos),
            )

    kpi_sum = _item("Total Amount", "kpi", "sum", [(f_amount, "measure")])
    kpi_avg = _item("Average Amount", "kpi", "avg", [(f_amount, "measure")])
    bars = _item(
        "Amount by ShipCountry",
        "bar",
        "sum",
        [(f_country, "dimension"), (f_amount, "measure")],
    )
    line = _item(
        "Amount over OrderDate",
        "line",
        "sum",
        [(f_order_date, "temporal"), (f_amount, "measure")],
    )
    count = _item("Orders by ShipCountry", "bar", "count", [(f_country, "dimension")])
    qty_sum = _item("Total Quantity", "kpi", "sum", [(f_quantity, "measure")])
    by_currency = _item(
        "Amount by CurrencyCode",
        "bar",
        "sum",
        [(f_currency, "dimension"), (f_amount, "measure")],
    )
    plain_sum = _item("Plain Total Amount", "kpi", "sum", [(f2_amount, "measure")])

    def data(item_id, **params):
        r = client.get(
            f"/api/dashboard-items/{item_id}/data", headers=admin_headers, params=params
        )
        assert r.status_code == 200, r.text
        return r.json()

    # ---- first, from the live sample ------------------------------------------
    bodies = [data(item_id) for item_id in (kpi_sum, bars, line)]
    for body in bodies:
        assert "source" not in body
    assert bodies[0]["series"] == [{"label": "Total Amount", "value": 9180.5}]
    assert bodies[0]["currencies"] == _SUM
    assert data(kpi_avg)["currencies"] == _AVG
    assert (
        data(kpi_sum, **{"from": "1998-01-01", "to": "1998-01-31"})["currencies"]
        == _SUM_JANUARY
    )
    for item_id in (count, qty_sum, by_currency, plain_sum):
        assert "currencies" not in data(item_id)

    # ---- then, from the stored rows -------------------------------------------
    with get_cursor() as cur:
        upsert_payloads(
            cur,
            ds,
            [{"business_key": str(r["OrderID"]), "payload": r} for r in _ROWS],
        )

    bodies = [data(item_id) for item_id in (kpi_sum, bars, line)]
    for body in bodies:
        assert body["source"] == "landed"
        assert body["currencies"] == _SUM
    assert bodies[0]["series"] == [{"label": "Total Amount", "value": 9180.5}]
    assert data(kpi_avg)["currencies"] == _AVG
    assert (
        data(kpi_sum, **{"from": "1998-01-01", "to": "1998-01-31"})["currencies"]
        == _SUM_JANUARY
    )
    for item_id in (count, qty_sum, by_currency, plain_sum):
        assert "currencies" not in data(item_id)

    # ---- with the only yen order's subject erased, yen is in no entry ----------
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", PEPPER)
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO suppression_entries (id, name, key_hash, dataset_id) "
            "VALUES (%s, %s, %s, %s)",
            (uuid.uuid4().hex, "erase", subject_key_hash(ds, "3"), ds),
        )
    body = data(kpi_sum)
    assert body["total_rows"] == 6
    assert all(e["currency"] != "JPY" for e in body["currencies"])
    assert body["currencies"] == [
        {"currency": "USD", "value": 150.0, "rows": 2},
        {"currency": None, "value": 10.0, "rows": 2},
        {"currency": "EUR", "value": 20.5, "rows": 1},
    ]

    # ---- with an active personal-data flag on the currency field, the key is ---
    # gone: the flagged field is not read
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO pii_flags (id, name, dataset_id, discovered_field_id, "
            "category, status, detection_tier) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s)",
            (uuid.uuid4().hex, "flag", ds, f_currency, "other", "flagged", "schema"),
        )
    assert "currencies" not in data(kpi_sum)
