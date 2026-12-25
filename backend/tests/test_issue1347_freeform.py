"""Proof for issue #1347 — deletion-request intake is audited."""

import json
import uuid

from app.db.connection import get_cursor


def _audit_logs_rows(rid):
    with get_cursor() as cur:
        cur.execute(
            "SELECT name, action, actor, detail FROM audit_logs "
            "WHERE entity_type = 'deletion_requests' AND entity_id = %s "
            "ORDER BY created_at ASC",
            (rid,),
        )
        return cur.fetchall()


def _audit_log_rows(rid):
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor_sub, details_json FROM audit_log "
            "WHERE entity_type = 'deletion_requests' AND entity_id = %s "
            "ORDER BY timestamp ASC, id ASC",
            (rid,),
        )
        rows = []
        for row in cur.fetchall():
            details = row["details_json"]
            if isinstance(details, str):
                details = json.loads(details)
            rows.append(
                {
                    "action": row["action"],
                    "actor_sub": row["actor_sub"],
                    "details": details,
                }
            )
        return rows


def _audit_counts():
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM audit_logs "
            "WHERE entity_type = 'deletion_requests'"
        )
        audit_logs_count = cur.fetchone()["n"]
        cur.execute(
            "SELECT COUNT(*) AS n FROM audit_log "
            "WHERE entity_type = 'deletion_requests'"
        )
        audit_log_count = cur.fetchone()["n"]
    return (audit_logs_count, audit_log_count)


def test_issue1347_freeform(client, admin_headers, user_headers, monkeypatch):
    monkeypatch.setattr("app.config.INGEST_EXECUTOR", "worker")
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", "issue1347-test-pepper")

    dataset_resp = client.post(
        "/api/datasets",
        json={"name": f"issue1347-{uuid.uuid4().hex[:8]}"},
        headers=admin_headers,
    )
    assert dataset_resp.status_code == 201, dataset_resp.text
    dataset_id = dataset_resp.json()["id"]

    name_token = uuid.uuid4().hex
    subject_token = uuid.uuid4().hex
    reason_token = uuid.uuid4().hex
    name = f"intake-{name_token}"
    subject_key = f"subject-{subject_token}"
    reason = f"reason-{reason_token}"

    resp = client.post(
        "/api/deletion-requests",
        json={
            "name": name,
            "subject_key": subject_key,
            "dataset_id": dataset_id,
            "reason": reason,
            "status": "received",
        },
        headers=admin_headers,
    )
    assert resp.status_code == 201, resp.text
    rid = resp.json()["id"]

    audit_logs = _audit_logs_rows(rid)
    assert [
        (row["name"], row["action"], row["actor"], row["detail"]) for row in audit_logs
    ] == [("create deletion_requests", "create", "admin", "intake: received")]
    audit_log = _audit_log_rows(rid)
    assert [(row["action"], row["actor_sub"], row["details"]) for row in audit_log] == [
        ("create", "admin", {"detail": "intake: received"})
    ]

    for token in (name_token, subject_token, reason_token):
        for row in audit_logs:
            assert token not in str(row)
        for row in audit_log:
            assert token not in str(row)

    verify_resp = client.post(
        f"/api/deletion-requests/{rid}/verify", headers=admin_headers
    )
    assert verify_resp.status_code == 200, verify_resp.text

    audit_logs = _audit_logs_rows(rid)
    assert [
        (row["name"], row["action"], row["actor"], row["detail"]) for row in audit_logs
    ] == [
        ("create deletion_requests", "create", "admin", "intake: received"),
        (
            "update deletion_requests",
            "update",
            "admin",
            "verify: received -> verifying",
        ),
    ]
    audit_log = _audit_log_rows(rid)
    assert [(row["action"], row["actor_sub"]) for row in audit_log] == [
        ("create", "admin"),
        ("update", "admin"),
    ]

    audit_resp = client.get(
        "/api/audit?entity_type=deletion_requests&limit=100", headers=admin_headers
    )
    assert audit_resp.status_code == 200, audit_resp.text
    events = [event for event in audit_resp.json() if event["entity_id"] == rid]
    assert len(events) == 2
    assert {event["action"] for event in events} == {"create", "update"}
    assert all(event["actor_sub"] == "admin" for event in events)

    counts_before_refusals = _audit_counts()
    assert (
        client.post(
            "/api/deletion-requests",
            json={
                "name": f"refused-{uuid.uuid4().hex}",
                "subject_key": f"subject-{uuid.uuid4().hex}",
                "dataset_id": dataset_id,
                "reason": f"reason-{uuid.uuid4().hex}",
            },
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/deletion-requests",
            json={
                "subject_key": f"subject-{uuid.uuid4().hex}",
                "dataset_id": dataset_id,
            },
            headers=admin_headers,
        ).status_code
        == 422
    )
    assert _audit_counts() == counts_before_refusals

    assert (
        client.post(
            f"/api/deletion-requests/{rid}/verify", headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/deletion-requests/{rid}/reject", headers=user_headers
        ).status_code
        == 403
    )
    assert client.get("/api/deletion-requests", headers=user_headers).status_code == 403
    assert (
        client.get(f"/api/deletion-requests/{rid}", headers=user_headers).status_code
        == 403
    )
    assert (
        client.get(
            "/api/audit?entity_type=deletion_requests&limit=100", headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.post("/api/deletion-requests", json={"name": "no-token"}).status_code
        == 401
    )
    assert (
        client.get("/api/audit?entity_type=deletion_requests&limit=100").status_code
        == 401
    )
    assert client.post(f"/api/deletion-requests/{rid}/verify").status_code == 401
    assert client.get("/api/datasets", headers=user_headers).status_code == 200
    assert client.get("/api/auth/me", headers=user_headers).status_code == 200
    assert (
        client.get(f"/api/deletion-requests/{rid}", headers=admin_headers).json()[
            "status"
        ]
        == "verifying"
    )

    def _failing_record_audit(*args, **kwargs):
        raise RuntimeError("audit unavailable")

    monkeypatch.setattr(
        "app.repositories.deletion_requests_postgres_repository.record_audit",
        _failing_record_audit,
    )
    rollback_name = f"rollback-{uuid.uuid4().hex}"
    try:
        rollback_resp = client.post(
            "/api/deletion-requests",
            json={
                "name": rollback_name,
                "subject_key": f"subject-{uuid.uuid4().hex}",
                "dataset_id": dataset_id,
                "reason": f"reason-{uuid.uuid4().hex}",
                "status": "received",
            },
            headers=admin_headers,
        )
    except Exception:
        pass
    else:
        assert rollback_resp.status_code >= 500, rollback_resp.text
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM deletion_requests WHERE name = %s",
            (rollback_name,),
        )
        assert cur.fetchone()["n"] == 0
