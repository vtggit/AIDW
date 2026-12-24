"""The audit backfill copies legacy rows that ``audit_log`` lacks yet.

Proves, against the test database, that the backfill migration's single
statement copies exactly the eligible legacy rows, oldest first, with
their times and details, and leaves every other row out.
"""

import contextlib
import json
import pathlib
import uuid
from datetime import datetime, timedelta, timezone

import psycopg2
import psycopg2.extras

_BACKEND = pathlib.Path(__file__).resolve().parents[1]


def test_issue1320_freeform(client, admin_headers):
    from alembic.config import Config as AlembicConfig
    from alembic.script import ScriptDirectory

    from app.audit.recorder import record_audit
    from app.db.connection import get_connection_params

    # ------------------------------------------------------------------
    # Find the backfill migration through alembic's own chain.
    # ------------------------------------------------------------------
    config = AlembicConfig(str(_BACKEND / "alembic.ini"))
    script = ScriptDirectory.from_config(config)
    matches = [
        rev
        for rev in script.walk_revisions()
        if rev.revision.endswith("_backfill_audit_log")
    ]
    assert len(matches) == 1, f"expected one backfill revision, got {matches}"
    revision = matches[0]
    assert revision.down_revision == "0124_payloads_inline"
    migration = revision.module
    backfill_sql = migration.BACKFILL_SQL
    assert isinstance(backfill_sql, str) and backfill_sql.strip()

    # ------------------------------------------------------------------
    # upgrade() runs exactly the backfill statement; downgrade() runs
    # nothing, so the copies stay.
    # ------------------------------------------------------------------
    class _StandIn:
        def __init__(self):
            self.calls = []

        def execute(self, statement):
            self.calls.append(statement)

    recorder = _StandIn()
    original_op = migration.op
    migration.op = recorder
    try:
        migration.upgrade()
        assert recorder.calls == [backfill_sql]
        migration.downgrade()
        assert recorder.calls == [backfill_sql]
    finally:
        migration.op = original_op

    # ------------------------------------------------------------------
    # Fixture rows, under an entity type used by no other run.
    # ------------------------------------------------------------------
    suffix = uuid.uuid4().hex[:12]
    entity_type = f"issue1320-{suffix}"

    def _padded(prefix, length):
        return (prefix + "x" * length)[:length]

    type_100 = _padded(f"issue1320-{suffix}-100-", 100)
    type_101 = _padded(f"issue1320-{suffix}-101-", 101)
    entity_types = [entity_type, type_100, type_101]

    main_id = f"issue1320-main-{suffix}"
    recorded_id = f"issue1320-recorded-{suffix}"
    anon_id = f"issue1320-anon-{suffix}"
    dave_id = f"issue1320-dave-{suffix}"
    frank_id = f"issue1320-frank-{suffix}"
    entity_id_64 = _padded(f"issue1320-{suffix}-64-", 64)
    entity_id_65 = _padded(f"issue1320-{suffix}-65-", 65)
    long_actor_id = f"issue1320-long-actor-ok-{suffix}"
    too_long_actor_id = f"issue1320-long-actor-long-{suffix}"
    no_action_id = f"issue1320-no-action-{suffix}"
    no_type_id = f"issue1320-no-type-{suffix}"
    type100_id = f"issue1320-type100-{suffix}"
    type101_id = f"issue1320-type101-{suffix}"
    empty_actor_id = f"issue1320-empty-actor-{suffix}"
    empty_type_id = f"issue1320-empty-type-{suffix}"
    empty_action_id = f"issue1320-empty-action-{suffix}"
    actor_200 = "a" * 200
    actor_201 = "b" * 201

    def _at(day, hour, minute=0):
        return datetime(2026, 1, day, hour, minute, tzinfo=timezone.utc)

    alice_time = _at(1, 9)
    bob_time = _at(1, 10)
    bob_updated = _at(1, 12, 30)
    dave_time = _at(1, 11)
    frank_time = _at(1, 12)
    id64_time = _at(1, 13)
    actor200_time = _at(1, 14)
    bob_detail = f"bob detail {suffix}"

    audit_logs_ids = []

    def _normalize(details):
        if isinstance(details, str):
            return json.loads(details)
        return details

    try:
        conn = psycopg2.connect(**get_connection_params())
        try:

            def _insert_audit_logs(
                cur,
                *,
                actor,
                action,
                entity_type_value,
                entity_id,
                detail,
                created_at,
                updated_at=None,
            ):
                row_id = uuid.uuid4().hex
                cur.execute(
                    "INSERT INTO audit_logs (id, name, actor, action, entity_type, "
                    "entity_id, detail, created_at, updated_at) "
                    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                    (
                        row_id,
                        (
                            f"{action} {entity_type_value}"
                            if action and entity_type_value
                            else "issue1320-fixture"
                        ),
                        actor,
                        action,
                        entity_type_value,
                        entity_id,
                        detail,
                        created_at,
                        updated_at if updated_at is not None else created_at,
                    ),
                )
                audit_logs_ids.append(row_id)
                return row_id

            def _insert_audit_log_only(
                cur, *, actor_sub, action, entity_type_value, entity_id, timestamp
            ):
                cur.execute(
                    "INSERT INTO audit_log (entity_type, entity_id, action, "
                    "actor_sub, timestamp, details_json) "
                    "VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
                    (
                        entity_type_value,
                        entity_id,
                        action,
                        actor_sub,
                        timestamp,
                        json.dumps({}),
                    ),
                )
                return cur.fetchone()["id"]

            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                # One entity, written update first, then its earlier create.
                _insert_audit_logs(
                    cur,
                    actor="bob",
                    action="update",
                    entity_type_value=entity_type,
                    entity_id=main_id,
                    detail=bob_detail,
                    created_at=bob_time,
                    updated_at=bob_updated,
                )
                _insert_audit_logs(
                    cur,
                    actor="alice",
                    action="create",
                    entity_type_value=entity_type,
                    entity_id=main_id,
                    detail=None,
                    created_at=alice_time,
                )
                # A change recorded through the helper writes both rows.
                recorded_audit_id = record_audit(
                    cur,
                    "carol",
                    "create",
                    entity_type,
                    recorded_id,
                    detail="recorded detail",
                )
                audit_logs_ids.append(recorded_audit_id)
                # Anonymous delete: no actor at all.
                _insert_audit_logs(
                    cur,
                    actor=None,
                    action="delete",
                    entity_type_value=entity_type,
                    entity_id=anon_id,
                    detail=None,
                    created_at=_at(1, 15),
                )
                # Dave, beside an audit_log-only row for the same entity,
                # action and time, but another actor.
                _insert_audit_logs(
                    cur,
                    actor="dave",
                    action="update",
                    entity_type_value=entity_type,
                    entity_id=dave_id,
                    detail=None,
                    created_at=dave_time,
                )
                _insert_audit_log_only(
                    cur,
                    actor_sub="erin",
                    action="update",
                    entity_type_value=entity_type,
                    entity_id=dave_id,
                    timestamp=dave_time,
                )
                # Frank, beside an audit_log-only row for the same entity,
                # action and actor, one minute later than his row.
                _insert_audit_logs(
                    cur,
                    actor="frank",
                    action="update",
                    entity_type_value=entity_type,
                    entity_id=frank_id,
                    detail=None,
                    created_at=frank_time,
                )
                _insert_audit_log_only(
                    cur,
                    actor_sub="frank",
                    action="update",
                    entity_type_value=entity_type,
                    entity_id=frank_id,
                    timestamp=frank_time + timedelta(minutes=1),
                )
                # Boundary lengths for entity id and actor.
                _insert_audit_logs(
                    cur,
                    actor="grace",
                    action="create",
                    entity_type_value=entity_type,
                    entity_id=entity_id_64,
                    detail=None,
                    created_at=id64_time,
                )
                _insert_audit_logs(
                    cur,
                    actor="heidi",
                    action="create",
                    entity_type_value=entity_type,
                    entity_id=entity_id_65,
                    detail=None,
                    created_at=_at(1, 21),
                )
                _insert_audit_logs(
                    cur,
                    actor=actor_200,
                    action="create",
                    entity_type_value=entity_type,
                    entity_id=long_actor_id,
                    detail=None,
                    created_at=actor200_time,
                )
                _insert_audit_logs(
                    cur,
                    actor=actor_201,
                    action="create",
                    entity_type_value=entity_type,
                    entity_id=too_long_actor_id,
                    detail=None,
                    created_at=_at(1, 22),
                )
                # Missing fields, each in its own row.
                _insert_audit_logs(
                    cur,
                    actor="leo",
                    action=None,
                    entity_type_value=entity_type,
                    entity_id=no_action_id,
                    detail=None,
                    created_at=_at(1, 16),
                )
                _insert_audit_logs(
                    cur,
                    actor="mia",
                    action="create",
                    entity_type_value=entity_type,
                    entity_id=None,
                    detail=None,
                    created_at=_at(1, 17),
                )
                _insert_audit_logs(
                    cur,
                    actor="ivan",
                    action="create",
                    entity_type_value=None,
                    entity_id=no_type_id,
                    detail=None,
                    created_at=_at(1, 18),
                )
                # Boundary lengths for entity type, each under its own type.
                _insert_audit_logs(
                    cur,
                    actor="judy",
                    action="create",
                    entity_type_value=type_100,
                    entity_id=type100_id,
                    detail=None,
                    created_at=_at(1, 19),
                )
                _insert_audit_logs(
                    cur,
                    actor="karl",
                    action="create",
                    entity_type_value=type_101,
                    entity_id=type101_id,
                    detail=None,
                    created_at=_at(1, 20),
                )
                # Empty strings count as missing, where the table allows them.
                _insert_audit_logs(
                    cur,
                    actor="",
                    action="create",
                    entity_type_value=entity_type,
                    entity_id=empty_actor_id,
                    detail=None,
                    created_at=_at(1, 23),
                )
                _insert_audit_logs(
                    cur,
                    actor="nina",
                    action="create",
                    entity_type_value=entity_type,
                    entity_id="",
                    detail=None,
                    created_at=_at(1, 23, 30),
                )
                _insert_audit_logs(
                    cur,
                    actor="olga",
                    action="create",
                    entity_type_value="",
                    entity_id=empty_type_id,
                    detail=None,
                    created_at=_at(2, 0),
                )
                # The action check admits only create/update/delete, so
                # drop it to store an empty action, then restore it as
                # not valid until cleanup removes the row again.
                cur.execute(
                    "ALTER TABLE audit_logs DROP CONSTRAINT chk_audit_logs_action"
                )
                try:
                    _insert_audit_logs(
                        cur,
                        actor="pete",
                        action="",
                        entity_type_value=entity_type,
                        entity_id=empty_action_id,
                        detail=None,
                        created_at=_at(2, 1),
                    )
                finally:
                    cur.execute(
                        "ALTER TABLE audit_logs ADD CONSTRAINT chk_audit_logs_action "
                        "CHECK (action IN ('create', 'update', 'delete')) NOT VALID"
                    )
            conn.commit()

            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                cur.execute(
                    "SELECT id FROM audit_log WHERE entity_type = %s",
                    (entity_type,),
                )
                before_ids = {row["id"] for row in cur.fetchall()}
                cur.execute("SELECT COUNT(*) AS n FROM audit_log")
                total_before = cur.fetchone()["n"]

            with conn.cursor() as cur:
                cur.execute(backfill_sql)
            conn.commit()

            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                cur.execute(
                    "SELECT id, entity_type, entity_id, action, actor_sub, "
                    "actor_username, actor_email, actor_roles, timestamp, "
                    "details_json FROM audit_log WHERE entity_type = %s "
                    "ORDER BY id",
                    (entity_type,),
                )
                new_rows = [
                    row for row in cur.fetchall() if row["id"] not in before_ids
                ]
                cur.execute("SELECT COUNT(*) AS n FROM audit_log")
                total_after_first = cur.fetchone()["n"]

            # The new rows, oldest first, are exactly the eligible copies.
            expected = [
                (main_id, "create", "alice", alice_time, {}),
                (main_id, "update", "bob", bob_time, {"detail": bob_detail}),
                (dave_id, "update", "dave", dave_time, {}),
                (frank_id, "update", "frank", frank_time, {}),
                (entity_id_64, "create", "grace", id64_time, {}),
                (long_actor_id, "create", actor_200, actor200_time, {}),
            ]
            assert len(new_rows) == len(expected), new_rows
            for row, (exp_id, exp_action, exp_actor, exp_time, exp_details) in zip(
                new_rows, expected
            ):
                assert row["entity_type"] == entity_type
                assert row["entity_id"] == exp_id
                assert row["action"] == exp_action
                assert row["actor_sub"] == exp_actor
                assert row["timestamp"] == exp_time
                assert _normalize(row["details_json"]) == exp_details
                assert row["actor_username"] is None
                assert row["actor_email"] is None
                assert row["actor_roles"] is None
            assert total_after_first > total_before

            def _count_for(cur, entity_type_value, entity_id_value):
                cur.execute(
                    "SELECT COUNT(*) AS n FROM audit_log "
                    "WHERE entity_type = %s AND entity_id = %s",
                    (entity_type_value, entity_id_value),
                )
                return cur.fetchone()["n"]

            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                # The change recorded through the helper is not duplicated.
                assert _count_for(cur, entity_type, recorded_id) == 1
                # The pre-existing rows each gained exactly one copy.
                assert _count_for(cur, entity_type, dave_id) == 2
                assert _count_for(cur, entity_type, frank_id) == 2
                # Nothing else was copied.
                assert _count_for(cur, entity_type, anon_id) == 0
                assert _count_for(cur, entity_type, entity_id_65) == 0
                assert _count_for(cur, entity_type, too_long_actor_id) == 0
                assert _count_for(cur, entity_type, no_action_id) == 0
                assert _count_for(cur, entity_type, empty_actor_id) == 0
                assert _count_for(cur, entity_type, "") == 0
                assert _count_for(cur, entity_type, empty_action_id) == 0
                assert _count_for(cur, "", empty_type_id) == 0
                cur.execute(
                    "SELECT COUNT(*) AS n FROM audit_log "
                    "WHERE entity_type IS NULL AND entity_id = %s",
                    (no_type_id,),
                )
                assert cur.fetchone()["n"] == 0
                # The exactly-100-character type is copied, the 101 one is not.
                cur.execute(
                    "SELECT entity_id, action, actor_sub, timestamp, details_json "
                    "FROM audit_log WHERE entity_type = %s ORDER BY id",
                    (type_100,),
                )
                type100_rows = cur.fetchall()
                assert len(type100_rows) == 1
                assert type100_rows[0]["entity_id"] == type100_id
                assert type100_rows[0]["action"] == "create"
                assert type100_rows[0]["actor_sub"] == "judy"
                assert type100_rows[0]["timestamp"] == _at(1, 19)
                assert _normalize(type100_rows[0]["details_json"]) == {}
                assert _count_for(cur, type_101, type101_id) == 0

            # A second run copies nothing more.
            with conn.cursor() as cur:
                cur.execute(backfill_sql)
            conn.commit()
            with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
                cur.execute("SELECT COUNT(*) AS n FROM audit_log")
                assert cur.fetchone()["n"] == total_after_first

            # The copied changes read back through the public API.
            response = client.get(
                "/api/audit",
                params={"entity_type": entity_type, "limit": 100},
                headers=admin_headers,
            )
            assert response.status_code == 200, response.text
            events = response.json()
            by_key = {
                (event["entity_id"], event["action"], event["actor_sub"]): event
                for event in events
            }
            for exp_id, exp_action, exp_actor, exp_time, exp_details in expected:
                event = by_key[(exp_id, exp_action, exp_actor)]
                assert event["actor_sub"] == exp_actor
                assert event["details"] == exp_details
                parsed = datetime.fromisoformat(
                    event["timestamp"].replace("Z", "+00:00")
                )
                assert parsed == exp_time
            assert by_key[(recorded_id, "create", "carol")]["details"] == {
                "detail": "recorded detail"
            }
        finally:
            conn.close()
    finally:
        # Remove everything this test wrote, from both tables, pass or fail.
        clean_conn = None
        try:
            clean_conn = psycopg2.connect(**get_connection_params())
            with clean_conn.cursor() as cur:
                if audit_logs_ids:
                    cur.execute(
                        "DELETE FROM audit_logs WHERE id = ANY(%s)",
                        (audit_logs_ids,),
                    )
                cur.execute(
                    "DELETE FROM audit_log WHERE entity_type = ANY(%s)",
                    (entity_types,),
                )
                cur.execute(
                    "DELETE FROM audit_log "
                    "WHERE entity_type = '' AND entity_id = %s",
                    (empty_type_id,),
                )
                cur.execute(
                    "DELETE FROM audit_log "
                    "WHERE entity_type IS NULL AND entity_id = %s",
                    (no_type_id,),
                )
                cur.execute(
                    "DELETE FROM audit_logs WHERE entity_type = ANY(%s)",
                    (entity_types,),
                )
                cur.execute(
                    "DELETE FROM audit_logs WHERE entity_type IS NULL "
                    "AND id = ANY(%s)",
                    (audit_logs_ids,),
                )
                cur.execute(
                    "ALTER TABLE audit_logs VALIDATE CONSTRAINT chk_audit_logs_action"
                )
            clean_conn.commit()
        except Exception:
            if clean_conn is not None:
                with contextlib.suppress(Exception):
                    clean_conn.rollback()
        finally:
            if clean_conn is not None:
                clean_conn.close()
