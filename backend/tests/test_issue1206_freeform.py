"""Proof for issue #1206 — removing a dataset.

One dataset, "Orders", is built out with a field, profile, flag,
retention policy, suggestion, loaded rows and, in turn, a pipeline,
tiles and erasures. Another dataset keeps a pipeline, a tile, loaded
rows and an erasure that are never named or removed. Every refusal
answers with its whole text and changes nothing, a removal whose
audit entry fails leaves every row as it was, and once nothing uses
the dataset it goes with one audit entry, leaving every table as it
was before the dataset was made. A bare dataset goes as well, and a
removal with no actor is audited with a null actor.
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
    "ingested_records",
    "ingested_payloads",
    "suppression_entries",
    "deletion_requests",
    "dataset_links",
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


def _insert_record(dataset_id, name, business_key):
    record_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO ingested_records "
            "(id, name, dataset_id, business_key, op, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, 'insert', NOW(), NOW())",
            (record_id, name, dataset_id, business_key),
        )
    return record_id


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


def _make_dataset(client, admin_headers, source_id, name):
    """A dataset with a field, profile, flag, retention policy and suggestion."""
    dataset = _create(
        client,
        admin_headers,
        "/api/datasets",
        {"name": name, "source_id": source_id},
    )
    field = _create(
        client,
        admin_headers,
        "/api/discovered-fields",
        {
            "name": f"{name} Id",
            "dataset_id": dataset["id"],
            "data_type": "Edm.Int32",
            "is_key": True,
        },
    )
    _create(
        client,
        admin_headers,
        "/api/field-profiles",
        {
            "name": f"{name} Id profile",
            "discovered_field_id": field["id"],
            "min_value": f"min:{name}",
            "max_value": f"max:{name}",
            "most_common_value": f"common:{name}",
        },
    )
    _create(
        client,
        admin_headers,
        "/api/pii-flags",
        {
            "name": f"{name} PII flag",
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
            "name": f"{name} retention",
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
            "name": f"{name} suggestion",
            "dataset_id": dataset["id"],
            "title": f"{name} suggestion",
            "item_type": "kpi",
            "aggregation": "count",
            "strategy": "schema-only",
            "status": "suggested",
            "fingerprint": f"{name.lower().replace(' ', '-')}-fp",
        },
    )
    _create(
        client,
        admin_headers,
        "/api/suggestion-fields",
        {
            "name": f"{name} suggestion field",
            "suggestion_id": suggestion["id"],
            "discovered_field_id": field["id"],
            "field_role": "measure",
        },
    )
    return {
        "id": dataset["id"],
        "name": name,
        "field_id": field["id"],
        "suggestion_id": suggestion["id"],
    }


def _refuse(client, admin_headers, dataset_id, expected, before):
    refused = client.delete(f"/api/datasets/{dataset_id}", headers=admin_headers)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == expected, refused.text
    assert "Other" not in refused.json()["detail"]
    assert _snapshot() == before


def test_issue1206_freeform(client, admin_headers, user_headers, monkeypatch):
    assert (
        "409"
        in client.app.openapi()["paths"]["/api/datasets/{entity_id}"]["delete"][
            "responses"
        ]
    )

    # Another dataset, with a pipeline, a tile, rows and an erasure.
    other_source = _create(client, admin_headers, "/api/sources", {"name": "Otherwind"})
    other = _make_dataset(client, admin_headers, other_source["id"], "Other Orders")
    _create(
        client,
        admin_headers,
        "/api/pipelines",
        {"name": "Other Load", "dataset_id": other["id"]},
    )
    _create(
        client,
        admin_headers,
        "/api/dashboard-items",
        {
            "name": "other-count-tile",
            "source_suggestion_id": other["suggestion_id"],
            "title": "Other Tile",
            "item_type": "kpi",
            "aggregation": "count",
        },
    )
    _insert_payload(other["id"], "other-payload", "other-1")
    _insert_record(other["id"], "other-loaded", "other-1")
    _insert_suppression(other["id"], "other-erasure", "other-hash")

    # The target dataset, on a source of its own.
    target_source = _create(
        client, admin_headers, "/api/sources", {"name": "Northwind"}
    )
    before_target = _snapshot()
    orders = _make_dataset(client, admin_headers, target_source["id"], "Orders")
    dataset_id = orders["id"]
    for index in range(1, 4):
        _insert_payload(dataset_id, f"orders-payload-{index}", f"orders-{index}")
    for index in range(1, 3):
        _insert_record(dataset_id, f"orders-loaded-{index}", f"orders-{index}")

    # A pipeline alone refuses.
    pipeline = _create(
        client,
        admin_headers,
        "/api/pipelines",
        {"name": "Load orders", "dataset_id": dataset_id},
    )
    before = _snapshot()
    _refuse(
        client,
        admin_headers,
        dataset_id,
        "Dataset 'Orders' is in use: 1 pipeline (Load orders). " "Remove those first.",
        before,
    )

    # Removal is admin-only; a user may still read, and no token is refused.
    assert (
        client.delete(f"/api/datasets/{dataset_id}", headers=user_headers).status_code
        == 403
    )
    assert client.delete(f"/api/datasets/{dataset_id}").status_code == 401
    assert (
        client.post(
            "/api/datasets", json={"name": "Nope"}, headers=user_headers
        ).status_code
        == 403
    )
    assert client.get("/api/datasets", headers=user_headers).status_code == 200
    assert (
        client.get(f"/api/datasets/{dataset_id}", headers=user_headers).status_code
        == 200
    )
    assert client.get("/api/datasets").status_code == 401
    assert client.get(f"/api/datasets/{dataset_id}").status_code == 401
    assert _snapshot() == before

    # One tile from a suggestion, without a field, and one built by hand
    # from a field of the dataset, alongside the pipeline.
    suggestion_tile = _create(
        client,
        admin_headers,
        "/api/dashboard-items",
        {
            "name": "late-orders-tile",
            "source_suggestion_id": orders["suggestion_id"],
            "title": "Late orders",
            "item_type": "kpi",
            "aggregation": "count",
        },
    )
    hand_tile = _create(
        client,
        admin_headers,
        "/api/dashboard-items",
        {
            "name": "open-orders-tile",
            "title": "Open orders",
            "item_type": "bar",
            "aggregation": "sum",
        },
    )
    hand_field = _create(
        client,
        admin_headers,
        "/api/dashboard-item-fields",
        {
            "name": "open-orders-field",
            "dashboard_item_id": hand_tile["id"],
            "discovered_field_id": orders["field_id"],
            "field_role": "measure",
        },
    )
    before = _snapshot()
    _refuse(
        client,
        admin_headers,
        dataset_id,
        "Dataset 'Orders' is in use: 1 pipeline (Load orders), "
        "2 tiles (Late orders, Open orders). Remove those first.",
        before,
    )

    # An erasure done, then one only asked for, while the pipeline and
    # the tiles are still there.
    erasure_text = (
        "Dataset 'Orders' cannot be removed: an erasure concerns it, "
        "and without its record the erased subject would be loaded again."
    )
    suppression_id = _insert_suppression(dataset_id, "orders-erasure", "orders-hash")
    before = _snapshot()
    _refuse(client, admin_headers, dataset_id, erasure_text, before)
    _delete_db("suppression_entries", suppression_id)

    request = _create(
        client,
        admin_headers,
        "/api/deletion-requests",
        {
            "name": "orders-erasure-request",
            "dataset_id": dataset_id,
            "subject_key": "subject-1",
            "reason": "erasure requested",
        },
    )
    before = _snapshot()
    _refuse(client, admin_headers, dataset_id, erasure_text, before)
    _delete_db("deletion_requests", request["id"])

    # The two tiles alone refuse.
    _delete(client, admin_headers, f"/api/pipelines/{pipeline['id']}")
    before = _snapshot()
    _refuse(
        client,
        admin_headers,
        dataset_id,
        "Dataset 'Orders' is in use: 2 tiles (Late orders, Open orders). "
        "Remove those first.",
        before,
    )
    _delete(client, admin_headers, f"/api/dashboard-item-fields/{hand_field['id']}")
    _delete(client, admin_headers, f"/api/dashboard-items/{suggestion_tile['id']}")
    _delete(client, admin_headers, f"/api/dashboard-items/{hand_tile['id']}")

    # A removal whose audit entry fails leaves every row as it was.
    before = _snapshot()
    audits_before = _audit_counts()
    audit_calls = {"n": 0}

    def _audit_boom(*args, **kwargs):
        audit_calls["n"] += 1
        raise RuntimeError("the audit entry fails")

    with monkeypatch.context() as patched:
        patched.setattr("app.services.removal_service.record_audit", _audit_boom)
        try:
            doomed = client.delete(f"/api/datasets/{dataset_id}", headers=admin_headers)
        except Exception:
            doomed = None
    assert doomed is None or doomed.status_code >= 500
    assert audit_calls["n"] == 1, audit_calls
    assert _snapshot() == before
    assert _audit_counts() == audits_before

    # Nothing uses the dataset now.
    removed = client.delete(f"/api/datasets/{dataset_id}", headers=admin_headers)
    assert removed.status_code == 204, removed.text
    assert _snapshot() == before_target
    assert (
        client.get(f"/api/datasets/{dataset_id}", headers=admin_headers).status_code
        == 404
    )
    entries = [
        entry
        for entry in client.get("/api/audit-logs", headers=admin_headers).json()
        if entry.get("action") == "delete" and entry.get("entity_id") == dataset_id
    ]
    assert len(entries) == 1, entries
    assert entries[0]["actor"] == "admin", entries
    assert entries[0]["entity_type"] == "datasets", entries
    assert entries[0]["detail"] == "Orders, loaded rows: 3", entries

    second = client.delete(f"/api/datasets/{dataset_id}", headers=admin_headers)
    assert second.status_code == 404, second.text
    assert second.json()["detail"] == f"Dataset '{dataset_id}' not found."

    # A dataset with nothing made for it goes as well.
    bare = _create(client, admin_headers, "/api/datasets", {"name": "Bare"})
    _delete(client, admin_headers, f"/api/datasets/{bare['id']}")

    # With no actor, the removal is still audited, with a null actor.
    from app.services.removal_service import remove_dataset

    anonymous = _create(
        client,
        admin_headers,
        "/api/datasets",
        {"name": "Anonymous Data", "source_id": target_source["id"]},
    )
    assert remove_dataset(anonymous["id"], actor=None) is True
    assert remove_dataset(anonymous["id"], actor=None) is False
    assert remove_dataset("no-such-dataset") is False
    with get_cursor() as cur:
        cur.execute(
            "SELECT entity_type, entity_id, detail, actor FROM audit_logs "
            "WHERE action = 'delete' AND entity_id = %s",
            (anonymous["id"],),
        )
        anonymous_audits = [dict(row) for row in cur.fetchall()]
    assert anonymous_audits == [
        {
            "entity_type": "datasets",
            "entity_id": anonymous["id"],
            "detail": "Anonymous Data, loaded rows: 0",
            "actor": None,
        }
    ]
