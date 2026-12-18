"""Proof test for issue #1169 — feed-credential writes record their audit trail.

Every audited write (create, update, rotate, revoke, delete) records its
audit row on the same transaction as the write; the trail names the fields
an update wrote — key material never reaches it — and a write that fails,
or whose audit row cannot be written, leaves no trace at all.
"""

import hashlib
import json
import uuid

import app.repositories.feed_credentials_postgres_repository as fc_repo
from app.db.connection import get_cursor

BASE = "/api/feed-credentials"


def _audit_logs_rows(entity_id: str) -> list[tuple]:
    """The credential's audit_logs rows (action, actor, detail), oldest first."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor, detail FROM audit_logs "
            "WHERE entity_type = 'feed_credentials' AND entity_id = %s "
            "ORDER BY created_at, id",
            (entity_id,),
        )
        return [(r["action"], r["actor"], r["detail"]) for r in cur.fetchall()]


def _audit_log_count(entity_id: str) -> int:
    """How many audit_log rows the credential has."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM audit_log "
            "WHERE entity_type = 'feed_credentials' AND entity_id = %s",
            (entity_id,),
        )
        return cur.fetchone()["n"]


def _trail_text(entity_id: str) -> str:
    """Every detail the credential's two audit tables hold, concatenated."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT COALESCE(detail, '') AS d FROM audit_logs "
            "WHERE entity_type = 'feed_credentials' AND entity_id = %s",
            (entity_id,),
        )
        parts = [r["d"] for r in cur.fetchall()]
        cur.execute(
            "SELECT details_json AS d FROM audit_log "
            "WHERE entity_type = 'feed_credentials' AND entity_id = %s",
            (entity_id,),
        )
        parts.extend(
            d if isinstance(d, str) else json.dumps(d or {})
            for d in (r["d"] for r in cur.fetchall())
        )
    return " ".join(parts)


def _write_fails(response) -> None:
    """A failing write: an error, or a 5xx answer."""
    assert (
        response is None or response.status_code >= 500
    ), f"expected a failure, got {response.status_code if response else 'no error'}"


def test_issue1169_freeform(client, admin_headers, user_headers, monkeypatch):
    # ------------------------------------------------------------------
    # Create: the only row reads (create, admin, no detail).
    # ------------------------------------------------------------------
    created = client.post(
        BASE,
        json={"name": "r6 audited", "principal": "r6:svc"},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    entity_id = created.json()["id"]

    assert _audit_logs_rows(entity_id) == [("create", "admin", None)]
    assert _audit_log_count(entity_id) == 1

    # ------------------------------------------------------------------
    # Change: name and pii_reader, in the order the update writes them.
    # ------------------------------------------------------------------
    upd = client.put(
        f"{BASE}/{entity_id}",
        json={"name": "r6 renamed", "pii_reader": True},
        headers=admin_headers,
    )
    assert upd.status_code == 200, upd.text
    assert _audit_logs_rows(entity_id)[-1] == ("update", "admin", "name, pii_reader")

    # ------------------------------------------------------------------
    # Rotate: audited as an update of key_hash, key_prefix; neither table
    # holds the new key or its digest.
    # ------------------------------------------------------------------
    rotated = client.post(f"{BASE}/{entity_id}/rotate", headers=admin_headers)
    assert rotated.status_code == 200, rotated.text
    key = rotated.json()["key"]
    digest = hashlib.sha256(key.encode()).hexdigest()
    assert _audit_logs_rows(entity_id)[-1] == (
        "update",
        "admin",
        "key_hash, key_prefix",
    )
    trail = _trail_text(entity_id)
    assert key not in trail, "the new key must not reach the trail"
    assert digest not in trail, "the new key's digest must not reach the trail"

    # ------------------------------------------------------------------
    # Revoke: the new row names only the field written.
    # ------------------------------------------------------------------
    upd = client.put(
        f"{BASE}/{entity_id}", json={"revoked": True}, headers=admin_headers
    )
    assert upd.status_code == 200, upd.text
    assert _audit_logs_rows(entity_id)[-1] == ("update", "admin", "revoked")

    # ------------------------------------------------------------------
    # Writes that fail: an unknown id 404s and records nothing.
    # ------------------------------------------------------------------
    unknown_id = f"unknown-{uuid.uuid4().hex[:8]}"
    assert (
        client.put(
            f"{BASE}/{unknown_id}", json={"name": "ghost"}, headers=admin_headers
        ).status_code
        == 404
    )
    assert (
        client.delete(f"{BASE}/{unknown_id}", headers=admin_headers).status_code == 404
    )
    assert (
        client.post(f"{BASE}/{unknown_id}/rotate", headers=admin_headers).status_code
        == 404
    )
    assert _audit_logs_rows(unknown_id) == []
    assert _audit_log_count(unknown_id) == 0

    # The same three by a non-admin answer 403, and add no row.
    assert (
        client.put(
            f"{BASE}/{unknown_id}", json={"name": "ghost"}, headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.delete(f"{BASE}/{unknown_id}", headers=user_headers).status_code == 403
    )
    assert (
        client.post(f"{BASE}/{unknown_id}/rotate", headers=user_headers).status_code
        == 403
    )
    assert _audit_logs_rows(unknown_id) == []
    assert _audit_log_count(unknown_id) == 0

    # ------------------------------------------------------------------
    # Identity: the non-admin (role 'user') resolves, each admin-only
    # route the criteria name refuses it, the reads it may make still
    # answer, and no token is still unauthenticated.
    # ------------------------------------------------------------------
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    assert (
        client.post(BASE, json={"name": "r6 denied"}, headers=user_headers).status_code
        == 403
    )
    assert (
        client.put(
            f"{BASE}/{entity_id}", json={"name": "r6 denied"}, headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.post(f"{BASE}/{entity_id}/rotate", headers=user_headers).status_code
        == 403
    )
    assert client.delete(f"{BASE}/{entity_id}", headers=user_headers).status_code == 403

    # This resource grants the user no reads of its own; the reads it may
    # make still answer.
    assert client.get(BASE, headers=user_headers).status_code == 403
    assert client.get(f"{BASE}/{entity_id}", headers=user_headers).status_code == 403

    assert client.get(BASE).status_code == 401
    assert client.get(f"{BASE}/{entity_id}").status_code == 401
    assert client.post(f"{BASE}/{entity_id}/rotate").status_code == 401

    # ------------------------------------------------------------------
    # Delete: create, update, update, update, delete — the last with no
    # detail — and five audit_log rows.
    # ------------------------------------------------------------------
    dele = client.delete(f"{BASE}/{entity_id}", headers=admin_headers)
    assert dele.status_code == 204, dele.text

    rows = _audit_logs_rows(entity_id)
    assert [r[0] for r in rows] == ["create", "update", "update", "update", "delete"]
    assert all(r[1] == "admin" for r in rows)
    assert rows[-1][2] is None  # the delete carries no detail
    assert _audit_log_count(entity_id) == 5

    # ------------------------------------------------------------------
    # The audit view lists its five events, each with actor_sub admin.
    # ------------------------------------------------------------------
    view = client.get(
        "/api/audit",
        params={"entity_type": "feed_credentials", "limit": 100},
        headers=admin_headers,
    )
    assert view.status_code == 200, view.text
    events = [e for e in view.json() if e["entity_id"] == entity_id]
    assert len(events) == 5
    assert all(e["actor_sub"] == "admin" for e in events)
    assert sorted(e["action"] for e in events) == [
        "create",
        "delete",
        "update",
        "update",
        "update",
    ]

    # ------------------------------------------------------------------
    # One transaction: with record_audit raised, every write fails and
    # none of them lands.
    # ------------------------------------------------------------------
    created = client.post(
        BASE, json={"name": "r6 plain", "principal": "r6:plain"}, headers=admin_headers
    )
    assert created.status_code == 201, created.text
    second_id = created.json()["id"]

    def _boom(*args, **kwargs):
        raise RuntimeError("the audit write is down")

    monkeypatch.setattr(fc_repo, "record_audit", _boom)

    try:
        doomed = client.post(BASE, json={"name": "r6 doomed"}, headers=admin_headers)
    except Exception:
        doomed = None
    _write_fails(doomed)
    listing = client.get(BASE, headers=admin_headers)
    assert listing.status_code == 200, listing.text
    assert all(x["name"] != "r6 doomed" for x in listing.json())

    try:
        renamed = client.put(
            f"{BASE}/{second_id}",
            json={"name": "r6 doomed rename"},
            headers=admin_headers,
        )
    except Exception:
        renamed = None
    _write_fails(renamed)
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["name"] == "r6 plain"  # left as it was

    try:
        dele = client.delete(f"{BASE}/{second_id}", headers=admin_headers)
    except Exception:
        dele = None
    _write_fails(dele)
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text  # still in place
