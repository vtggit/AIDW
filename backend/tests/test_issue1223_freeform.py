"""Proof for the change-date rule and the loads that go by it."""

import json
import re
import urllib.parse
from pathlib import Path

from app.ingest.change_date import change_date_field
from app.repositories.delta_cursors_postgres_repository import (
    DeltaCursorPostgresRepository,
)


def _field(name, data_type="Edm.DateTimeOffset", is_key=False, field_id=None):
    return {
        "id": field_id or name,
        "name": name,
        "data_type": data_type,
        "is_key": is_key,
    }


def _picked_name(fields):
    picked = change_date_field(fields)
    return picked["name"] if picked is not None else None


def _add_field(client, admin_headers, dataset_id, name, data_type, position):
    response = client.post(
        "/api/discovered-fields",
        json={
            "name": name,
            "data_type": data_type,
            "is_key": False,
            "dataset_id": dataset_id,
            "field_position": position,
        },
        headers=admin_headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _make_orders(client, admin_headers):
    source_id = client.post(
        "/api/sources",
        json={"name": "orders-src", "type": "odata"},
        headers=admin_headers,
    ).json()["id"]
    client.post(
        "/api/source-connections",
        json={
            "name": "conn",
            "endpoint": "https://svc.example/odata",
            "protocol_version": "V4",
            "source_id": source_id,
        },
        headers=admin_headers,
    )
    dataset_id = client.post(
        "/api/datasets",
        json={"name": "Orders", "source_id": source_id},
        headers=admin_headers,
    ).json()["id"]
    client.post(
        "/api/discovered-fields",
        json={
            "name": "OrderID",
            "data_type": "Edm.Int32",
            "is_key": True,
            "dataset_id": dataset_id,
            "field_position": 0,
        },
        headers=admin_headers,
    )
    _add_field(client, admin_headers, dataset_id, "OrderDate", "Edm.DateTimeOffset", 1)
    return dataset_id


def _make_pipeline(client, admin_headers, dataset_id, name):
    response = client.post(
        "/api/pipelines",
        json={"name": name, "dataset_id": dataset_id, "cdc_pattern": "cursor"},
        headers=admin_headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _cursor_for_pipeline(client, admin_headers, pipeline_id):
    rows = [
        cursor
        for cursor in client.get("/api/delta-cursors", headers=admin_headers).json()
        if cursor["pipeline_id"] == pipeline_id
    ]
    return rows[0] if rows else None


def _cursor_field_name(client, admin_headers, cursor):
    return next(
        field["name"]
        for field in client.get("/api/discovered-fields", headers=admin_headers).json()
        if field["id"] == cursor["cursor_field_id"]
    )


def _run(client, admin_headers, pipeline_id):
    response = client.post(f"/api/pipelines/{pipeline_id}/runs", headers=admin_headers)
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["status"] == "succeeded", body
    return body


def _stub_page(rows, url):
    query = dict(
        urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query, keep_blank_values=True)
    )
    selected = list(rows)
    if "$filter" in query:
        conditions = []
        for part in query["$filter"].split(" or "):
            match = re.match(r"(\w+)\s+(gt|ge|eq)\s+(.+)", part.strip())
            if not match:
                continue
            literal = match.group(3).strip()
            if literal.startswith("datetime'") and literal.endswith("'"):
                literal = literal[len("datetime'") : -1]
            elif literal.startswith("'") and literal.endswith("'"):
                literal = literal[1:-1].replace("''", "'")
            conditions.append((match.group(1), match.group(2), literal))
        if conditions:

            def _matches(row):
                for field, operator, literal in conditions:
                    if field not in row:
                        continue
                    value = row[field]
                    if isinstance(value, (int, float)) and not isinstance(value, bool):
                        try:
                            target = float(literal)
                        except ValueError:
                            continue
                        if operator == "gt" and value > target:
                            return True
                        if operator == "ge" and value >= target:
                            return True
                        if operator == "eq" and value == target:
                            return True
                    elif (
                        operator == "gt"
                        and str(value) > literal
                        or operator == "ge"
                        and str(value) >= literal
                        or operator == "eq"
                        and str(value) == literal
                    ):
                        return True
                return False

            selected = [row for row in selected if _matches(row)]
    if "$orderby" in query:
        for part in reversed(query["$orderby"].split(",")):
            bits = part.strip().split()
            if not bits:
                continue
            selected.sort(
                key=lambda row, name=bits[0]: (
                    row.get(name) if row.get(name) is not None else ""
                ),
                reverse=len(bits) > 1 and bits[1].lower() == "desc",
            )
    top = int(query.get("$top", "500") or 500)
    skip = int(query.get("$skip", "0") or 0)
    return selected[skip : skip + top]


def test_issue1223_freeform(client, admin_headers, monkeypatch):
    repo_root = Path(__file__).resolve().parents[2]
    env_lines = (repo_root / ".env.example").read_text(encoding="utf-8").splitlines()
    env_index = env_lines.index("INGEST_CHANGE_FIELD=change-date")
    assert env_index > next(
        i
        for i, line in enumerate(env_lines)
        if line.startswith("INGEST_MAX_ROWS_PER_RUN=")
    )
    comment = []
    for line in reversed(env_lines[:env_index]):
        if not line.startswith("#"):
            break
        comment.append(line)
    assert "change-date" in "\n".join(comment)
    assert "any-date" in "\n".join(comment)
    compose_text = (repo_root / "docker-compose.yml").read_text(encoding="utf-8")
    assert (
        compose_text.count("INGEST_CHANGE_FIELD: ${INGEST_CHANGE_FIELD:-change-date}")
        >= 2
    )
    assert compose_text.index("INGEST_CHANGE_FIELD:") > compose_text.index(
        "INGEST_MAX_ROWS_PER_RUN:"
    )

    # The suite environment sets any-date; this test starts from the default.
    monkeypatch.delenv("INGEST_CHANGE_FIELD", raising=False)

    # The rule: names that are helper words around a change word, with a day-holding type.
    for name, data_type in [
        ("LastModifiedDateTime", "Edm.DateTimeOffset"),
        ("Last_Date_Modified", "Edm.DateTimeOffset"),
        ("modifiedon", "Edm.DateTimeOffset"),
        ("LAST_UPDATE_DATE", "Edm.Date"),
        ("write_date", "Edm.DateTimeOffset"),
        ("SystemModifiedAt", "Edm.DateTimeOffset"),
        ("RecordUpdatedDate", "Edm.DateTimeOffset"),
        ("LocalChangeTime", "Edm.DateTimeOffset"),
        ("RowWrittenAt", "Edm.DateTimeOffset"),
        ("LastEditedDate", "Edm.DateTimeOffset"),
        ("DateModified", "Edm.DateTimeOffset"),
        ("ModifiedDat", "Edm.Date"),
        ("ModifiedTim", "Edm.Date"),
        ("ModificationDateTime", "Edm.DateTimeOffset"),
    ]:
        assert _picked_name([_field(name, data_type)]) == name

    for name in ("PriceChangeDate", "NextUpdateDate", "ExchangeRateDate", "CreatedAt"):
        assert _picked_name([_field(name, "Edm.DateTimeOffset")]) is None

    # Ten names and types that do not count, alone and together.
    non_counting = [
        ("PriceChangeDate", "Edm.DateTimeOffset"),
        ("NextUpdateDate", "Edm.DateTimeOffset"),
        ("ExchangeRateDate", "Edm.Date"),
        ("CreatedAt", "Edm.DateTimeOffset"),
        ("OrderDate", "Edm.DateTimeOffset"),
        ("ModifiedTime", "Edm.Time"),
        ("LastModifiedTime", "Edm.TimeOfDay"),
        ("LastModifiedDate", "Edm.String"),
        ("ModifiedDate", "Edm.Int32"),
        ("ChangeDate", "Edm.String"),
    ]
    assert len(non_counting) == 10
    for name, data_type in non_counting:
        assert _picked_name([_field(name, data_type)]) is None
    assert (
        _picked_name([_field(name, data_type) for name, data_type in non_counting])
        is None
    )

    # A key field never counts, even with a perfect name and type.
    assert _picked_name([_field("LastModifiedDateTime", is_key=True)]) is None
    assert (
        _picked_name(
            [_field("LastModifiedDateTime", is_key=True), _field("write_date")]
        )
        == "write_date"
    )

    # The change field of each named system, among its other dates.
    for system_field in [
        ("LastModifiedDateTime", "Edm.DateTimeOffset"),  # Acumatica
        ("ModifiedDate", "Edm.DateTimeOffset"),  # Dynamics 365
        ("SystemModifiedAt", "Edm.DateTimeOffset"),  # Business Central
        ("ModifiedOn", "Edm.DateTimeOffset"),  # Dataverse
        ("LastChangeDateTime", "Edm.DateTimeOffset"),  # SAP S/4HANA
        ("UpdateDate", "Edm.Date"),  # SAP Business One
        ("LastUpdateDate", "Edm.DateTimeOffset"),  # Oracle
        ("write_date", "Edm.DateTimeOffset"),  # Odoo
        ("LastModifiedDate", "Edm.DateTimeOffset"),  # Salesforce
    ]:
        assert (
            _picked_name([_field("OrderDate"), _field(*system_field)])
            == system_field[0]
        )

    # Of several: a time-holding field first, then the name markers, then field order.
    assert (
        _picked_name([_field("ModDate", "Edm.Date"), _field("UpdDateTime", "Edm.Date")])
        == "UpdDateTime"
    )
    assert (
        _picked_name(
            [_field("ModDate", "Edm.Date"), _field("UpdDate", "Edm.DateTimeOffset")]
        )
        == "UpdDate"
    )
    assert (
        _picked_name([_field("ModDate", "Edm.Date"), _field("UpdStamp", "Edm.Date")])
        == "UpdStamp"
    )
    assert (
        _picked_name([_field("ModDate", "Edm.Date"), _field("LastMod", "Edm.Date")])
        == "LastMod"
    )
    assert (
        _picked_name([_field("UpdDate", "Edm.Date"), _field("ModDate", "Edm.Date")])
        == "ModDate"
    )
    assert (
        _picked_name([_field("ChangeDate", "Edm.Date"), _field("UpdDate", "Edm.Date")])
        == "UpdDate"
    )
    assert (
        _picked_name(
            [_field("WriteDate", "Edm.Date"), _field("ChangeDate", "Edm.Date")]
        )
        == "ChangeDate"
    )
    assert (
        _picked_name(
            [
                _field("WriteDate", "Edm.Date", field_id="first"),
                _field("WriteDate", "Edm.Date", field_id="second"),
            ]
        )
        == "WriteDate"
        and change_date_field(
            [
                _field("WriteDate", "Edm.Date", field_id="first"),
                _field("WriteDate", "Edm.Date", field_id="second"),
            ]
        )["id"]
        == "first"
    )

    # The setting: default and any-date, and an unknown value as the default.
    assert _picked_name([_field("OrderDate")]) is None
    assert _picked_name([_field("PriceModifiedDate")]) is None
    monkeypatch.setenv("INGEST_CHANGE_FIELD", "change-date")
    assert _picked_name([_field("OrderDate")]) is None
    monkeypatch.setenv("INGEST_CHANGE_FIELD", "any-date")
    assert (
        _picked_name(
            [
                _field("OrderDate"),
                _field("ItemUpdatedDate"),
                _field("PriceModifiedDate"),
                _field("OrderCreatedDate"),
                _field("ExchangeChangedDate"),
            ]
        )
        == "PriceModifiedDate"
    )
    assert (
        _picked_name(
            [
                _field("OrderDate"),
                _field("ExchangeChangedDate"),
                _field("ItemUpdatedDate"),
                _field("OrderCreatedDate"),
            ]
        )
        == "ItemUpdatedDate"
    )
    assert (
        _picked_name(
            [
                _field("OrderDate"),
                _field("OrderCreatedDate"),
                _field("ExchangeChangedDate"),
            ]
        )
        == "ExchangeChangedDate"
    )
    assert (
        _picked_name([_field("OrderDate"), _field("OrderCreatedDate")])
        == "OrderCreatedDate"
    )
    assert _picked_name([_field("InvoiceDate"), _field("OrderDate")]) == "InvoiceDate"
    assert (
        _picked_name([_field("PriceModifiedDate", is_key=True), _field("OrderDate")])
        == "OrderDate"
    )
    assert (
        _picked_name([_field("PriceModifiedDate", "Edm.String"), _field("OrderDate")])
        == "OrderDate"
    )
    assert (
        _picked_name([_field("PriceModifiedDate"), _field("write_date")])
        == "write_date"
    )
    monkeypatch.setenv("INGEST_CHANGE_FIELD", "not-a-real-value")
    assert _picked_name([_field("OrderDate")]) is None
    assert _picked_name([_field("PriceModifiedDate")]) is None
    assert _picked_name([_field("write_date")]) == "write_date"
    monkeypatch.delenv("INGEST_CHANGE_FIELD", raising=False)

    # The loads: four orders from a stub that honours $filter and $orderby.
    dataset_id = _make_orders(client, admin_headers)
    pipeline_id = _make_pipeline(client, admin_headers, dataset_id, "orders-pipe")
    rows = [
        {"OrderID": 1, "OrderDate": "1998-05-01T00:00:00Z", "Freight": 10},
        {"OrderID": 2, "OrderDate": "1998-05-02T00:00:00Z", "Freight": 11},
        {"OrderID": 3, "OrderDate": "1998-05-03T00:00:00Z", "Freight": 12},
        {"OrderID": 4, "OrderDate": "1998-05-04T00:00:00Z", "Freight": 13},
    ]
    calls = []

    def fake_fetch(url, timeout=None):
        calls.append(url)
        return json.dumps({"value": _stub_page(rows, url)}).encode()

    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.ingest.service._fetch_page", fake_fetch)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows",
        lambda url: json.dumps({"value": []}).encode(),
    )

    body = _run(client, admin_headers, pipeline_id)
    assert body["rows_read"] == 4 and body["inserts"] == 4
    assert "$filter" not in calls[-1]
    assert "$orderby=OrderID asc" in urllib.parse.unquote(calls[-1])
    assert _cursor_for_pipeline(client, admin_headers, pipeline_id) is None
    rows[0]["Freight"] = 99
    body = _run(client, admin_headers, pipeline_id)
    assert body["rows_read"] == 4 and body["updates"] == 4
    assert "$filter" not in calls[-1]
    assert "$orderby=OrderID asc" in urllib.parse.unquote(calls[-1])
    assert _cursor_for_pipeline(client, admin_headers, pipeline_id) is None

    monkeypatch.setenv("INGEST_CHANGE_FIELD", "any-date")
    body = _run(client, admin_headers, pipeline_id)
    assert body["rows_read"] == 4 and body["updates"] == 4
    assert "$filter" not in calls[-1]
    assert "$orderby=OrderDate asc,OrderID asc" in urllib.parse.unquote(calls[-1])
    cursor = _cursor_for_pipeline(client, admin_headers, pipeline_id)
    assert cursor is not None and cursor["cursor_kind"] == "timestamp"
    assert _cursor_field_name(client, admin_headers, cursor) == "OrderDate"
    assert cursor["cursor_value"] == "1998-05-04T00:00:00Z"
    rows[0]["Freight"] = 100
    body = _run(client, admin_headers, pipeline_id)
    assert body["rows_read"] == 1 and body["updates"] == 1
    assert (
        "$filter=OrderDate gt 1998-05-04T00:00:00Z or OrderDate eq 1998-05-04T00:00:00Z"
        in urllib.parse.unquote(calls[-1])
    )
    assert (
        _cursor_for_pipeline(client, admin_headers, pipeline_id)["cursor_value"]
        == "1998-05-04T00:00:00Z"
    )

    monkeypatch.delenv("INGEST_CHANGE_FIELD", raising=False)
    body = _run(client, admin_headers, pipeline_id)
    assert body["rows_read"] == 4 and body["updates"] == 4
    assert "$filter" not in calls[-1]
    assert "$orderby=OrderID asc" in urllib.parse.unquote(calls[-1])
    assert _cursor_for_pipeline(client, admin_headers, pipeline_id) is None

    _add_field(
        client, admin_headers, dataset_id, "LastChangeDateTime", "Edm.DateTimeOffset", 2
    )
    for index, row in enumerate(rows):
        row["LastChangeDateTime"] = f"1998-06-0{index + 1}T00:00:00Z"
    body = _run(client, admin_headers, pipeline_id)
    assert body["rows_read"] == 4 and body["updates"] == 4
    assert "$filter" not in calls[-1]
    assert "$orderby=LastChangeDateTime asc,OrderID asc" in urllib.parse.unquote(
        calls[-1]
    )
    cursor = _cursor_for_pipeline(client, admin_headers, pipeline_id)
    assert _cursor_field_name(client, admin_headers, cursor) == "LastChangeDateTime"
    assert cursor["cursor_value"] == "1998-06-04T00:00:00Z"
    body = _run(client, admin_headers, pipeline_id)
    assert body["rows_read"] == 1 and body["updates"] == 1
    assert (
        "$filter=LastChangeDateTime gt 1998-06-04T00:00:00Z or LastChangeDateTime eq 1998-06-04T00:00:00Z"
        in urllib.parse.unquote(calls[-1])
    )

    # A timestamp position on a field the rule no longer picks is dropped.
    stale_pipeline_id = _make_pipeline(client, admin_headers, dataset_id, "stale-pipe")
    order_date_id = next(
        field["id"]
        for field in client.get("/api/discovered-fields", headers=admin_headers).json()
        if field["name"] == "OrderDate" and field["dataset_id"] == dataset_id
    )
    DeltaCursorPostgresRepository().create(
        {
            "name": "stale",
            "pipeline_id": stale_pipeline_id,
            "cursor_field_id": order_date_id,
            "cursor_kind": "timestamp",
            "cursor_value": "1998-05-04T00:00:00Z",
        }
    )
    body = _run(client, admin_headers, stale_pipeline_id)
    assert body["rows_read"] == 4
    assert "$filter" not in calls[-1]
    assert "$orderby=LastChangeDateTime asc,OrderID asc" in urllib.parse.unquote(
        calls[-1]
    )
    cursor = _cursor_for_pipeline(client, admin_headers, stale_pipeline_id)
    assert _cursor_field_name(client, admin_headers, cursor) == "LastChangeDateTime"
    assert cursor["cursor_value"] == "1998-06-04T00:00:00Z"

    # A placeholder date on one row leaves no position, on two loads in a row.
    placeholder_pipeline_id = _make_pipeline(
        client, admin_headers, dataset_id, "placeholder-pipe"
    )
    for placeholder in ("0001-01-01T00:00:00Z", "9999-12-31T00:00:00Z"):
        rows[0]["LastChangeDateTime"] = placeholder
        for _ in range(2):
            body = _run(client, admin_headers, placeholder_pipeline_id)
            assert body["rows_read"] == 4
            assert "$filter" not in calls[-1]
            cursor = _cursor_for_pipeline(
                client, admin_headers, placeholder_pipeline_id
            )
            assert cursor is not None
            assert (
                _cursor_field_name(client, admin_headers, cursor)
                == "LastChangeDateTime"
            )
            assert cursor["cursor_value"] is None
    rows[0]["LastChangeDateTime"] = "1998-06-01T00:00:00Z"
    rows[1]["LastChangeDateTime"] = "not-a-date"
    body = _run(client, admin_headers, placeholder_pipeline_id)
    assert body["rows_read"] == 4 and "$filter" not in calls[-1]
    assert (
        _cursor_for_pipeline(client, admin_headers, placeholder_pipeline_id)[
            "cursor_value"
        ]
        is None
    )
    rows[1]["LastChangeDateTime"] = "1998-06-02T00:00:00Z"

    # A numeric position on OrderID stays and the load goes by it.
    numeric_pipeline_id = _make_pipeline(
        client, admin_headers, dataset_id, "numeric-pipe"
    )
    order_id = next(
        field["id"]
        for field in client.get("/api/discovered-fields", headers=admin_headers).json()
        if field["name"] == "OrderID" and field["dataset_id"] == dataset_id
    )
    DeltaCursorPostgresRepository().create(
        {
            "name": "numeric",
            "pipeline_id": numeric_pipeline_id,
            "cursor_field_id": order_id,
            "cursor_kind": "numeric",
            "cursor_value": "2",
        }
    )
    body = _run(client, admin_headers, numeric_pipeline_id)
    assert body["rows_read"] == 3 and body["updates"] == 3
    assert "$orderby=OrderID asc" in urllib.parse.unquote(calls[-1])
    assert "$filter=OrderID gt 2 or OrderID eq 2" in urllib.parse.unquote(calls[-1])
    cursor = _cursor_for_pipeline(client, admin_headers, numeric_pipeline_id)
    assert cursor["cursor_kind"] == "numeric" and cursor["cursor_field_id"] == order_id
    assert cursor["cursor_value"] == "4"

    # A timestamp position without a field stays and ingests unfiltered.
    fieldless_pipeline_id = _make_pipeline(
        client, admin_headers, dataset_id, "fieldless-pipe"
    )
    DeltaCursorPostgresRepository().create(
        {
            "name": "fieldless",
            "pipeline_id": fieldless_pipeline_id,
            "cursor_field_id": None,
            "cursor_kind": "timestamp",
            "cursor_value": "1998-05-04T00:00:00Z",
        }
    )
    body = _run(client, admin_headers, fieldless_pipeline_id)
    assert body["rows_read"] == 4 and body["updates"] == 4
    assert "$filter" not in calls[-1]
    assert "$orderby=OrderID asc" in urllib.parse.unquote(calls[-1])
    cursor = _cursor_for_pipeline(client, admin_headers, fieldless_pipeline_id)
    assert cursor["cursor_field_id"] is None
    assert cursor["cursor_value"] == "1998-05-04T00:00:00Z"
