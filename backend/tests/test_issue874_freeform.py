"""Proving test for issue #874 — the feed credential ``pii_reader`` flag.

Proves every acceptance criterion against the test database:

* a credential created with only a name reads ``pii_reader`` false in the
  create response, the list, the detail, and its stored row;
* a credential created with ``pii_reader`` true reads true in the same
  four places;
* ``PUT {"pii_reader": true}`` and then ``PUT {"pii_reader": false}`` each
  agree between response and stored row, and a rename-only PUT on the
  other credential leaves its flag untouched;
* a create and an update that send ``pii_reader`` null are refused with
  422 naming the field, and the refused update changes nothing;
* the column is NOT NULL with a default of false, and a row inserted
  naming only id, name, created_at and updated_at reads false;
* downgrading to the parent revision drops the column; a row written while
  it is gone reads true after the upgrade to head, so existing credentials
  keep their access, while a row inserted after the upgrade reads false.
"""

import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

from app.db.connection import get_cursor


def _columns() -> set:
    with get_cursor() as cur:
        cur.execute(
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_name = 'feed_credentials' AND table_schema = 'public'"
        )
        return {row["column_name"] for row in cur.fetchall()}


def _column_meta() -> dict | None:
    with get_cursor() as cur:
        cur.execute(
            "SELECT is_nullable, column_default FROM information_schema.columns "
            "WHERE table_name = 'feed_credentials' AND table_schema = 'public' "
            "AND column_name = 'pii_reader'"
        )
        row = cur.fetchone()
    return dict(row) if row else None


def _stored(credential_id: str) -> bool | None:
    """Read pii_reader straight from the stored row (None if no row)."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT pii_reader FROM feed_credentials WHERE id = %s",
            (credential_id,),
        )
        row = cur.fetchone()
    return row["pii_reader"] if row else None


def _insert_row(credential_id: str, name: str) -> None:
    """Insert a row naming only id, name, created_at and updated_at."""
    now = datetime.now(timezone.utc)
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO feed_credentials (id, name, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s)",
            (credential_id, name, now, now),
        )


def _alembic(*args: str) -> None:
    """Run an alembic command against the test database."""
    backend_dir = Path(__file__).resolve().parents[1]
    env = {**os.environ, "DB_NAME": "aicrm_test_db"}
    subprocess.run(
        [
            sys.executable,
            "-m",
            "alembic",
            "-c",
            str(backend_dir / "alembic.ini"),
            *args,
        ],
        cwd=backend_dir,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )


def test_issue874_freeform(client, admin_headers):
    created_ids: list[str] = []

    def _check_everywhere(credential_id: str, expected: bool) -> None:
        listing = client.get("/api/feed-credentials", headers=admin_headers)
        assert listing.status_code == 200, listing.text
        listed = next(item for item in listing.json() if item["id"] == credential_id)
        assert listed["pii_reader"] is expected

        detail = client.get(
            f"/api/feed-credentials/{credential_id}", headers=admin_headers
        )
        assert detail.status_code == 200, detail.text
        assert detail.json()["pii_reader"] is expected

        assert _stored(credential_id) is expected

    # ------------------------------------------------------------------
    # Criterion: created without the field, pii_reader is false in the
    # create response, the list, the detail, and the stored row.
    # ------------------------------------------------------------------
    first = client.post(
        "/api/feed-credentials",
        json={"name": "issue874 plain"},
        headers=admin_headers,
    )
    assert first.status_code == 201, first.text
    first_id = first.json()["id"]
    created_ids.append(first_id)
    assert first.json()["pii_reader"] is False
    _check_everywhere(first_id, False)

    # ------------------------------------------------------------------
    # Criterion: created with pii_reader true, it is true in the same
    # four places.
    # ------------------------------------------------------------------
    second = client.post(
        "/api/feed-credentials",
        json={"name": "issue874 pii", "pii_reader": True},
        headers=admin_headers,
    )
    assert second.status_code == 201, second.text
    second_id = second.json()["id"]
    created_ids.append(second_id)
    assert second.json()["pii_reader"] is True
    _check_everywhere(second_id, True)

    # ------------------------------------------------------------------
    # Criterion: explicit updates flip the flag (response and stored row
    # agree each time); a rename-only update leaves it untouched.
    # ------------------------------------------------------------------
    for value in (True, False):
        updated = client.put(
            f"/api/feed-credentials/{first_id}",
            json={"pii_reader": value},
            headers=admin_headers,
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["pii_reader"] is value
        assert _stored(first_id) is value

    renamed = client.put(
        f"/api/feed-credentials/{second_id}",
        json={"name": "issue874 pii renamed"},
        headers=admin_headers,
    )
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "issue874 pii renamed"
    assert renamed.json()["pii_reader"] is True
    assert _stored(second_id) is True

    # ------------------------------------------------------------------
    # Criterion: a create or an update that sends pii_reader null is
    # refused with 422 naming the field; the refused update changes
    # nothing.
    # ------------------------------------------------------------------
    null_create = client.post(
        "/api/feed-credentials",
        json={"name": "issue874 null", "pii_reader": None},
        headers=admin_headers,
    )
    assert null_create.status_code == 422, null_create.text
    assert "pii_reader" in json.dumps(null_create.json())

    null_update = client.put(
        f"/api/feed-credentials/{second_id}",
        json={"pii_reader": None},
        headers=admin_headers,
    )
    assert null_update.status_code == 422, null_update.text
    assert "pii_reader" in json.dumps(null_update.json())
    assert _stored(second_id) is True

    # ------------------------------------------------------------------
    # Criterion: the column is NOT NULL with a default of false, and a
    # row inserted without naming it reads false.
    # ------------------------------------------------------------------
    meta = _column_meta()
    assert meta is not None
    assert meta["is_nullable"] == "NO"
    assert "false" in (meta["column_default"] or "")

    _insert_row("issue874-default", "issue874 default row")
    assert _stored("issue874-default") is False

    # ------------------------------------------------------------------
    # Criterion: existing credentials keep their access. Downgrade to
    # the parent revision (the column disappears), write a row, upgrade
    # to head: that row reads true; a row inserted after the upgrade
    # reads false.
    # ------------------------------------------------------------------
    _alembic("downgrade", "0106_retention_payloads")
    try:
        assert "pii_reader" not in _columns()
        _insert_row("issue874-legacy", "issue874 legacy row")
    finally:
        _alembic("upgrade", "head")

    assert _stored("issue874-legacy") is True

    _insert_row("issue874-post", "issue874 post-upgrade row")
    assert _stored("issue874-post") is False

    # ------------------------------------------------------------------
    # Tear down: delete every credential the test created.
    # ------------------------------------------------------------------
    for credential_id in created_ids + [
        "issue874-default",
        "issue874-legacy",
        "issue874-post",
    ]:
        deleted = client.delete(
            f"/api/feed-credentials/{credential_id}", headers=admin_headers
        )
        assert deleted.status_code == 204, deleted.text
