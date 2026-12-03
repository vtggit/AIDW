"""Proof for issue 909: record_audit's second row — the matching audit_log entry.

A source's create/rename/delete each surface in GET /api/audit with the same actor the
matching audit_logs rows record and a details object; a failed write leaves no audit_log row.
"""

from app.db.connection import get_cursor


def _audit_log_count() -> int:
    with get_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM audit_log")
        return cur.fetchone()["n"]


def _audit_log_actors(entity_id: str) -> dict:
    """action -> actor, as the audit_logs rows record it for this source."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor FROM audit_logs "
            "WHERE entity_type = 'sources' AND entity_id = %s",
            (entity_id,),
        )
        return {row["action"]: row["actor"] for row in cur.fetchall()}


def test_issue909_freeform(client, admin_headers):
    created = client.post(
        "/api/sources",
        json={"name": "issue-909 source", "type": "postgres"},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    source_id = created.json()["id"]

    renamed = client.put(
        f"/api/sources/{source_id}",
        json={"name": "issue-909 source (renamed)"},
        headers=admin_headers,
    )
    assert renamed.status_code == 200, renamed.text

    deleted = client.delete(f"/api/sources/{source_id}", headers=admin_headers)
    assert deleted.status_code == 204, deleted.text

    listing = client.get(
        "/api/audit?entity_type=sources&limit=100", headers=admin_headers
    )
    assert listing.status_code == 200, listing.text
    rows = [row for row in listing.json() if row["entity_id"] == source_id]

    log_actors = _audit_log_actors(source_id)
    assert len(rows) == 3
    assert {row["action"] for row in rows} == {"create", "update", "delete"}
    for row in rows:
        assert row["actor_sub"] == log_actors[row["action"]]
        assert isinstance(row["details"], dict)

    before = _audit_log_count()
    failed = client.post(
        "/api/pipelines",
        json={
            "name": "issue-909 pipeline",
            "dataset_id": "dataset-that-does-not-exist",
        },
        headers=admin_headers,
    )
    assert failed.status_code >= 400, failed.text
    assert _audit_log_count() == before
