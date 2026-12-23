"""Proof for issue #1203 — removing a source.

Two sources are set up, tested and discovered, with three datasets
each. The other source holds every kind of use a dataset can have.
The target source is refused, in turn, by four pipelines, then one
pipeline with a tile tied only by its suggestion and one tied only
by a field, then by loaded rows in each of the two tables, then by
an erasure — done and only asked for — alongside a pipeline. Each
refusal changes nothing, a removal whose last audit entry fails
leaves every row as it was, and once nothing uses the source it
goes, with its datasets, connections and credentials audited by
name. A source with nothing made for it goes as well, and a removal
with no actor still audits.
"""

import json
import uuid
from datetime import datetime

from app.db.connection import get_cursor

_TABLES = (
    "sources",
    "datasets",
    "discovered_fields",
    "field_profiles",
    "pii_flags",
    "retention_policies",
    "suggestions",
    "suggestion_fields",
    "dashboard_items",
    "dashboard_item_fields",
    "pipelines",
    "source_connections",
    "source_credentials",
    "odata_service_configs",
    "connection_tests",
    "discovery_runs",
    "ingested_records",
    "ingested_payloads",
    "suppression_entries",
    "deletion_requests",
)


def _freeze(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, dict):
        return tuple(sorted((key, _freeze(item)) for key, item in value.items()))
    if isinstance(value, (list, tuple)):
        return tuple(_freeze(item) for item in value)
    return value


def _snapshot():
    snapshot = {}
    with get_cursor() as cur:
        for table in _TABLES:
            cur.execute(f'SELECT * FROM "{table}" ORDER BY id')
            snapshot[table] = [
                tuple(sorted((key, _freeze(item)) for key, item in row.items()))
                for row in cur.fetchall()
            ]
    return snapshot


def _audit_counts():
    with get_cursor() as cur:
        counts = {}
        for table in ("audit_logs", "audit_log"):
            cur.execute(f'SELECT COUNT(*) AS n FROM "{table}"')
            counts[table] = cur.fetchone()["n"]
    return counts


def _create(client, headers, path, payload):
    response = client.post(path, json=payload, headers=headers)
    assert response.status_code == 201, response.text
    return response.json()


def _delete(client, headers, path):
    response = client.delete(path, headers=headers)
    assert response.status_code == 204, response.text
    return response


def _delete_db(table, entity_id):
    with get_cursor() as cur:
        cur.execute(f'DELETE FROM "{table}" WHERE id = %s', (entity_id,))


def _insert_payload(dataset_id, name, business_key):
    payload_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO ingested_payloads "
            "(id, name, dataset_id, business_key, payload, created_at, "
            "updated_at) VALUES (%s, %s, %s, %s, %s::jsonb, NOW(), NOW())",
            (payload_id, name, dataset_id, business_key, json.dumps({"value": 1})),
        )
    return payload_id


def _insert_suppression(dataset_id, name, key_hash):
    entry_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO suppression_entries "
            "(id, name, dataset_id, key_hash, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, NOW(), NOW())",
            (entry_id, name, dataset_id, key_hash),
        )
    return entry_id


def _insert_discovery_run(source_id, name):
    run_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO discovery_runs "
            "(id, name, source_id, status, trigger, created_at, updated_at) "
            "VALUES (%s, %s, %s, 'succeeded', 'manual', NOW(), NOW())",
            (run_id, name, source_id),
        )
    return run_id


def _insert_ingested_record(dataset_id, name, business_key):
    record_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO ingested_records "
            "(id, name, dataset_id, business_key, op, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, 'insert', NOW(), NOW())",
            (record_id, name, dataset_id, business_key),
        )
    return record_id


def _make_source(client, admin_headers, name, secret_ref, dataset_names):
    source = _create(
        client, admin_headers, "/api/sources", {"name": name, "type": "odata"}
    )
    source_id = source["id"]
    setup = client.put(
        f"/api/sources/{source_id}/setup",
        json={
            "name": name,
            "endpoint": "https://example.test/odata",
            "protocol_version": "v4.01",
            "sign_in": {"principal": "svc", "secret_ref": secret_ref},
        },
        headers=admin_headers,
    )
    assert setup.status_code == 200, setup.text
    connections = [
        row
        for row in client.get("/api/source-connections", headers=admin_headers).json()
        if row["source_id"] == source_id
    ]
    credentials = [
        row
        for row in client.get("/api/source-credentials", headers=admin_headers).json()
        if row["source_id"] == source_id
    ]
    assert len(connections) == 1 and len(credentials) == 1, (connections, credentials)
    config = _create(
        client,
        admin_headers,
        "/api/odata-service-configs",
        {
            "name": f"{name} config",
            "source_id": source_id,
            "metadata_path": "$metadata",
            "default_entity_set": "Customers",
        },
    )
    test = _create(
        client,
        admin_headers,
        "/api/connection-tests",
        {
            "name": f"{name} test",
            "source_id": source_id,
            "status": "ok",
            "message": "ok",
        },
    )
    run_id = _insert_discovery_run(source_id, f"{name} discovery")
    datasets = {}
    fields = {}
    suggestions = {}
    for dataset_name in dataset_names:
        dataset = _create(
            client,
            admin_headers,
            "/api/datasets",
            {"name": dataset_name, "source_id": source_id},
        )
        datasets[dataset_name] = dataset["id"]
        field = _create(
            client,
            admin_headers,
            "/api/discovered-fields",
            {
                "name": f"{dataset_name} Id",
                "dataset_id": dataset["id"],
                "data_type": "Edm.Int32",
                "is_key": True,
            },
        )
        fields[dataset_name] = field["id"]
        _create(
            client,
            admin_headers,
            "/api/field-profiles",
            {"name": f"{dataset_name} Id profile", "discovered_field_id": field["id"]},
        )
        _create(
            client,
            admin_headers,
            "/api/pii-flags",
            {
                "name": f"{dataset_name} PII flag",
                "dataset_id": dataset["id"],
                "discovered_field_id": field["id"],
                "category": "contact",
                "detection_tier": "schema",
                "status": "flagged",
            },
        )
        _create(
            client,
            admin_headers,
            "/api/retention-policies",
            {
                "name": f"{dataset_name} retention",
                "dataset_id": dataset["id"],
                "table_class": "ingested_records",
                "action": "purge",
                "scope": "dataset",
            },
        )
        suggestion = _create(
            client,
            admin_headers,
            "/api/suggestions",
            {
                "name": f"{dataset_name} suggestion",
                "dataset_id": dataset["id"],
                "title": f"{dataset_name} suggestion",
                "item_type": "kpi",
                "aggregation": "count",
                "strategy": "schema-only",
                "status": "suggested",
                "fingerprint": f"{dataset_name.lower().replace(' ', '-')}-fp",
            },
        )
        suggestions[dataset_name] = suggestion["id"]
        _create(
            client,
            admin_headers,
            "/api/suggestion-fields",
            {
                "name": f"{dataset_name} suggestion field",
                "suggestion_id": suggestion["id"],
                "discovered_field_id": field["id"],
                "field_role": "measure",
            },
        )
    return {
        "id": source_id,
        "name": name,
        "datasets": datasets,
        "fields": fields,
        "suggestions": suggestions,
        "connection_id": connections[0]["id"],
        "credential_id": credentials[0]["id"],
        "config_id": config["id"],
        "test_id": test["id"],
        "run_id": run_id,
    }


def _give_other_uses(client, admin_headers, other):
    _create(
        client,
        admin_headers,
        "/api/pipelines",
        {"name": "Other Load", "dataset_id": other["datasets"]["Other Customers"]},
    )
    _create(
        client,
        admin_headers,
        "/api/dashboard-items",
        {
            "name": "other-count-tile",
            "source_suggestion_id": other["suggestions"]["Other Orders"],
            "title": "Other Tile",
            "item_type": "kpi",
            "aggregation": "count",
        },
    )
    hand_tile = _create(
        client,
        admin_headers,
        "/api/dashboard-items",
        {"name": "Other Hand Tile", "item_type": "bar", "aggregation": "sum"},
    )
    _create(
        client,
        admin_headers,
        "/api/dashboard-item-fields",
        {
            "name": "other-hand-field",
            "dashboard_item_id": hand_tile["id"],
            "discovered_field_id": other["fields"]["Other Products"],
            "field_role": "measure",
        },
    )
    _insert_payload(
        other["datasets"]["Other Customers"], "other-payload", "other-cust-1"
    )
    _insert_ingested_record(
        other["datasets"]["Other Orders"], "other-loaded", "other-ord-1"
    )
    _insert_suppression(
        other["datasets"]["Other Customers"], "other-erasure", "other-hash"
    )
    _create(
        client,
        admin_headers,
        "/api/deletion-requests",
        {
            "name": "other-erasure-request",
            "dataset_id": other["datasets"]["Other Orders"],
            "subject_key": "other-subject",
            "reason": "other erasure",
        },
    )


def _refuse(client, admin_headers, source_id, expected, before):
    refused = client.delete(f"/api/sources/{source_id}", headers=admin_headers)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == expected, refused.text
    assert "Other" not in refused.json()["detail"]
    assert _snapshot() == before


def test_issue1203_freeform(client, admin_headers, user_headers, monkeypatch):
    assert (
        "409"
        in client.app.openapi()["paths"]["/api/sources/{entity_id}"]["delete"][
            "responses"
        ]
    )

    other = _make_source(
        client,
        admin_headers,
        "Otherwind",
        "SOURCE_SECRET_OTHERWIND",
        ["Other Customers", "Other Orders", "Other Products"],
    )
    _give_other_uses(client, admin_headers, other)
    before_target = _snapshot()

    target = _make_source(
        client,
        admin_headers,
        "Northwind",
        "SOURCE_SECRET_NORTHWIND",
        ["Customers", "Orders", "Products"],
    )
    source_id = target["id"]

    # Four pipelines use the source's datasets.
    pipeline_ids = {}
    for pipeline_name, dataset_name in (
        ("Load A", "Customers"),
        ("Load B", "Orders"),
        ("Load C", "Products"),
        ("Load D", "Customers"),
    ):
        pipeline_ids[pipeline_name] = _create(
            client,
            admin_headers,
            "/api/pipelines",
            {"name": pipeline_name, "dataset_id": target["datasets"][dataset_name]},
        )["id"]
    before = _snapshot()
    _refuse(
        client,
        admin_headers,
        source_id,
        "Source 'Northwind' is in use: 4 pipelines "
        "(Load A, Load B, Load C and 1 more). Remove those first.",
        before,
    )

    # Removal is admin-only; a user may still read, and no token is refused.
    assert (
        client.delete(f"/api/sources/{source_id}", headers=user_headers).status_code
        == 403
    )
    assert client.delete(f"/api/sources/{source_id}").status_code == 401
    assert client.get("/api/sources", headers=user_headers).status_code == 200
    assert (
        client.get(f"/api/sources/{source_id}", headers=user_headers).status_code == 200
    )
    assert client.get("/api/sources").status_code == 401
    assert _snapshot() == before

    for pipeline_name in ("Load A", "Load B", "Load C"):
        _delete(client, admin_headers, f"/api/pipelines/{pipeline_ids[pipeline_name]}")

    # One tile is tied only by its suggestion, one only by a field.
    suggestion_tile = _create(
        client,
        admin_headers,
        "/api/dashboard-items",
        {
            "name": "customers-count-tile",
            "source_suggestion_id": target["suggestions"]["Customers"],
            "title": "Customers",
            "item_type": "kpi",
            "aggregation": "count",
        },
    )
    hand_tile = _create(
        client,
        admin_headers,
        "/api/dashboard-items",
        {"name": "Products by hand", "item_type": "bar", "aggregation": "sum"},
    )
    # A title left empty is no title: the tile goes by its name.
    with get_cursor() as cur:
        cur.execute(
            "UPDATE dashboard_items SET title = '' WHERE id = %s", (hand_tile["id"],)
        )
    hand_field = _create(
        client,
        admin_headers,
        "/api/dashboard-item-fields",
        {
            "name": "products-hand-field",
            "dashboard_item_id": hand_tile["id"],
            "discovered_field_id": target["fields"]["Products"],
            "field_role": "measure",
        },
    )
    before = _snapshot()
    _refuse(
        client,
        admin_headers,
        source_id,
        "Source 'Northwind' is in use: 1 pipeline (Load D), "
        "2 tiles (Customers, Products by hand). Remove those first.",
        before,
    )
    _delete(client, admin_headers, f"/api/dashboard-item-fields/{hand_field['id']}")
    _delete(client, admin_headers, f"/api/dashboard-items/{suggestion_tile['id']}")
    _delete(client, admin_headers, f"/api/dashboard-items/{hand_tile['id']}")
    _delete(client, admin_headers, f"/api/pipelines/{pipeline_ids['Load D']}")

    # Loaded rows in each of the two tables.
    payload_id = _insert_payload(
        target["datasets"]["Customers"], "customers-payload", "cust-1"
    )
    loaded_id = _insert_ingested_record(
        target["datasets"]["Orders"], "orders-loaded", "ord-1"
    )
    before = _snapshot()
    _refuse(
        client,
        admin_headers,
        source_id,
        "Source 'Northwind' is in use: 2 datasets with loaded rows "
        "(Customers, Orders). Remove those first.",
        before,
    )
    _delete_db("ingested_records", loaded_id)

    # One dataset with loaded rows is counted as one.
    before = _snapshot()
    _refuse(
        client,
        admin_headers,
        source_id,
        "Source 'Northwind' is in use: 1 dataset with loaded rows "
        "(Customers). Remove those first.",
        before,
    )
    _delete_db("ingested_payloads", payload_id)

    # An erasure done, and one only asked for, while a pipeline uses it.
    suppression_id = _insert_suppression(
        target["datasets"]["Customers"], "customers-erasure", "cust-hash"
    )
    erasure_request = _create(
        client,
        admin_headers,
        "/api/deletion-requests",
        {
            "name": "orders-erasure-request",
            "dataset_id": target["datasets"]["Orders"],
            "subject_key": "subject-1",
            "reason": "erasure requested",
        },
    )
    extra_pipeline = _create(
        client,
        admin_headers,
        "/api/pipelines",
        {"name": "Load E", "dataset_id": target["datasets"]["Products"]},
    )
    before = _snapshot()
    _refuse(
        client,
        admin_headers,
        source_id,
        "Source 'Northwind' cannot be removed: an erasure concerns "
        "2 datasets (Customers, Orders), and without its record the "
        "erased subject would be loaded again.",
        before,
    )
    _delete_db("suppression_entries", suppression_id)
    _delete_db("deletion_requests", erasure_request["id"])
    _delete(client, admin_headers, f"/api/pipelines/{extra_pipeline['id']}")

    # A removal whose last audit entry fails leaves every row as it was.
    before = _snapshot()
    audits_before = _audit_counts()
    import app.services.removal_service as removal_service

    real_audit = removal_service.record_audit
    audit_calls = {"n": 0}

    def audit_that_fails_last(cur, actor, action, entity_type, entity_id, detail=None):
        audit_calls["n"] += 1
        if audit_calls["n"] == 6:
            raise RuntimeError("the last audit entry fails")
        return real_audit(cur, actor, action, entity_type, entity_id, detail=detail)

    with monkeypatch.context() as patched:
        patched.setattr(
            "app.services.removal_service.record_audit", audit_that_fails_last
        )
        try:
            doomed = client.delete(f"/api/sources/{source_id}", headers=admin_headers)
        except Exception:
            doomed = None
    assert doomed is None or doomed.status_code >= 500
    assert audit_calls["n"] == 6, audit_calls
    assert _snapshot() == before
    assert _audit_counts() == audits_before

    # Nothing uses the source now.
    removed = client.delete(f"/api/sources/{source_id}", headers=admin_headers)
    assert removed.status_code == 204, removed.text
    assert _snapshot() == before_target
    assert (
        client.get(f"/api/sources/{source_id}", headers=admin_headers).status_code
        == 404
    )

    expected_audits = {
        source_id: ("sources", "Northwind"),
        target["datasets"]["Customers"]: ("datasets", "Customers"),
        target["datasets"]["Orders"]: ("datasets", "Orders"),
        target["datasets"]["Products"]: ("datasets", "Products"),
        target["connection_id"]: ("source_connections", "Northwind"),
        target["credential_id"]: ("source_credentials", "Northwind"),
    }
    entries = [
        entry
        for entry in client.get("/api/audit-logs", headers=admin_headers).json()
        if entry.get("action") == "delete" and entry.get("entity_id") in expected_audits
    ]
    assert len(entries) == 6, entries
    for entry in entries:
        assert entry["actor"] == "admin", entry
        assert entry["entity_type"] == expected_audits[entry["entity_id"]][0], entry
        assert entry["detail"] == expected_audits[entry["entity_id"]][1], entry

    second = client.delete(f"/api/sources/{source_id}", headers=admin_headers)
    assert second.status_code == 404, second.text
    assert second.json()["detail"] == f"Source '{source_id}' not found."

    bare = _create(client, admin_headers, "/api/sources", {"name": "Bare"})
    _delete(client, admin_headers, f"/api/sources/{bare['id']}")

    # With no actor, the audit entries are still written, actor null.
    from app.services.removal_service import remove_source

    anonymous = _create(client, admin_headers, "/api/sources", {"name": "Anonymous"})
    anonymous_dataset = _create(
        client,
        admin_headers,
        "/api/datasets",
        {"name": "Anonymous Data", "source_id": anonymous["id"]},
    )
    assert remove_source(anonymous["id"], actor=None) is True
    assert remove_source(anonymous["id"], actor=None) is False
    assert remove_source("no-such-source") is False
    with get_cursor() as cur:
        cur.execute(
            "SELECT entity_type, entity_id, detail, actor FROM audit_logs "
            "WHERE action = 'delete' AND entity_id IN (%s, %s) ORDER BY entity_type",
            (anonymous["id"], anonymous_dataset["id"]),
        )
        anonymous_audits = [dict(row) for row in cur.fetchall()]
    assert anonymous_audits == [
        {
            "entity_type": "datasets",
            "entity_id": anonymous_dataset["id"],
            "detail": "Anonymous Data",
            "actor": None,
        },
        {
            "entity_type": "sources",
            "entity_id": anonymous["id"],
            "detail": "Anonymous",
            "actor": None,
        },
    ]
