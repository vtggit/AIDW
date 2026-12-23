"""Proof for the newest sequence run attached to load-sequence reads.

Every read is compared between the list and the single-sequence answer,
as a non-admin user. Sequences without runs answer ``last_run: null``;
the newest run by ``created_at`` then ``id`` wins whatever its status,
a stored NULL status reads as ``pending``, and a stored status is
returned verbatim. The list and the single read each use one statement,
a one-row window keeps its own ``last_run``, and the supporting index
goes away and comes back with the migration.
"""

from contextlib import contextmanager

from app.db.connection import get_cursor
from app.repositories import load_sequences_postgres_repository as repo_module
from app.repositories.load_sequences_postgres_repository import (
    LoadSequencePostgresRepository,
)
from tests.test_issue885_freeform import _alembic

_INDEX_NAME = "idx_sequence_runs_newest"
_PARENT_REVISION = "0119_sequence_run_reasons"


def _create_sequence(client, admin_headers, name):
    resp = client.post(
        "/api/load-sequences", json={"name": name}, headers=admin_headers
    )
    assert resp.status_code == 201, resp.text
    return resp.json()


def _insert_run(
    run_id,
    sequence_id,
    status,
    started_at,
    finished_at,
    created_at,
    error_detail=None,
):
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO sequence_runs "
            "(id, name, sequence_id, status, started_at, finished_at, "
            "error_detail, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (
                run_id,
                f"run {run_id}",
                sequence_id,
                status,
                started_at,
                finished_at,
                error_detail,
                created_at,
                created_at,
            ),
        )


def _list_as_user(client, user_headers, query=""):
    resp = client.get(f"/api/load-sequences{query}", headers=user_headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _get_as_user(client, user_headers, sequence_id):
    resp = client.get(f"/api/load-sequences/{sequence_id}", headers=user_headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _assert_last_run(client, user_headers, sequence_id, expected):
    listing = _list_as_user(client, user_headers)
    by_id = {entry["id"]: entry for entry in listing}
    assert sequence_id in by_id, listing
    assert by_id[sequence_id]["last_run"] == expected, by_id[sequence_id]
    single = _get_as_user(client, user_headers, sequence_id)
    assert single["last_run"] == expected, single
    assert single["last_run"] == by_id[sequence_id]["last_run"]
    if expected is not None:
        assert set(expected) == {
            "id",
            "status",
            "started_at",
            "finished_at",
            "error_detail",
        }
        assert set(single["last_run"]) == set(expected)
        assert isinstance(single["last_run"]["status"], str)


def _index_defs():
    with get_cursor() as cur:
        cur.execute(
            "SELECT indexname, indexdef FROM pg_indexes "
            "WHERE tablename = 'sequence_runs' AND indexname = %s",
            (_INDEX_NAME,),
        )
        return [dict(row) for row in cur.fetchall()]


def _assert_index_present():
    defs = _index_defs()
    assert len(defs) == 1, defs
    indexdef = defs[0]["indexdef"]
    inner = indexdef[indexdef.rindex("(") + 1 : indexdef.rindex(")")]
    columns = []
    directions = []
    for part in inner.split(","):
        tokens = part.strip().split()
        columns.append(tokens[0])
        directions.append(tokens[1] if len(tokens) > 1 else "")
    assert columns == ["sequence_id", "created_at", "id"], indexdef
    assert directions[1] == "DESC" and directions[2] == "DESC", indexdef


class _CountingCursor:
    """Pass every call through, recording each executed statement."""

    def __init__(self, cursor, statements):
        self._cursor = cursor
        self._statements = statements

    def execute(self, query, *args):
        self._statements.append(query if isinstance(query, str) else query.decode())
        return self._cursor.execute(query, *args)

    def __getattr__(self, name):
        return getattr(self._cursor, name)


def test_issue1200_freeform(client, admin_headers, user_headers, monkeypatch):
    # Three new sequences have no run yet.
    fresh = [
        _create_sequence(client, admin_headers, f"issue1200 fresh {index}")
        for index in range(3)
    ]
    for entry in fresh:
        assert entry["last_run"] is None, entry
        _assert_last_run(client, user_headers, entry["id"], None)

    # Identity: admin-only writes refuse a non-admin and an unauthenticated
    # caller, while the reads a user may make still answer.
    assert client.get("/api/load-sequences").status_code == 401
    assert client.get(f"/api/load-sequences/{fresh[0]['id']}").status_code == 401
    assert (
        client.post(
            "/api/load-sequences", json={"name": "nope"}, headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"/api/load-sequences/{fresh[0]['id']}",
            json={"name": "nope"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.delete(
            f"/api/load-sequences/{fresh[0]['id']}", headers=user_headers
        ).status_code
        == 403
    )

    # The fifth night's failed run is newest by created_at, although the
    # fourth night's run is inserted afterwards.
    fifth = _create_sequence(client, admin_headers, "issue1200 fifth night")
    _insert_run(
        "issue1200-a-fifth",
        fifth["id"],
        "failed",
        "2026-12-05T22:01:00+00:00",
        "2026-12-05T22:05:30+00:00",
        "2026-12-05T22:00:00+00:00",
        "fifth night: upstream timeout",
    )
    _insert_run(
        "issue1200-a-fourth",
        fifth["id"],
        "completed",
        "2026-12-04T22:01:00+00:00",
        "2026-12-04T22:04:00+00:00",
        "2026-12-04T22:00:00+00:00",
    )
    expected_fifth = {
        "id": "issue1200-a-fifth",
        "status": "failed",
        "started_at": "2026-12-05T22:01:00+00:00",
        "finished_at": "2026-12-05T22:05:30+00:00",
        "error_detail": "fifth night: upstream timeout",
    }
    _assert_last_run(client, user_headers, fifth["id"], expected_fifth)
    single_keys = list(_get_as_user(client, user_headers, fifth["id"]).keys())
    assert single_keys.index("last_run") == single_keys.index("description") + 1

    # Another sequence has its own last run.
    own = _create_sequence(client, admin_headers, "issue1200 own run")
    _insert_run(
        "issue1200-b-older",
        own["id"],
        "failed",
        "2026-12-02T10:00:00+00:00",
        "2026-12-02T10:01:00+00:00",
        "2026-12-02T09:59:00+00:00",
        "older failure",
    )
    _insert_run(
        "issue1200-b-own",
        own["id"],
        "completed",
        "2026-12-03T10:00:00+00:00",
        "2026-12-03T10:02:00+00:00",
        "2026-12-03T09:59:00+00:00",
    )
    _assert_last_run(
        client,
        user_headers,
        own["id"],
        {
            "id": "issue1200-b-own",
            "status": "completed",
            "started_at": "2026-12-03T10:00:00+00:00",
            "finished_at": "2026-12-03T10:02:00+00:00",
            "error_detail": None,
        },
    )

    # A newer running run takes its place.
    running = _create_sequence(client, admin_headers, "issue1200 running")
    _insert_run(
        "issue1200-c-older",
        running["id"],
        "completed",
        "2026-12-02T08:00:00+00:00",
        "2026-12-02T08:01:00+00:00",
        "2026-12-02T07:59:00+00:00",
    )
    _insert_run(
        "issue1200-c-running",
        running["id"],
        "running",
        "2026-12-06T08:00:00+00:00",
        None,
        "2026-12-06T07:59:00+00:00",
    )
    _assert_last_run(
        client,
        user_headers,
        running["id"],
        {
            "id": "issue1200-c-running",
            "status": "running",
            "started_at": "2026-12-06T08:00:00+00:00",
            "finished_at": None,
            "error_detail": None,
        },
    )

    # A newer run without a status that has not started reads as pending,
    # with no times and no reason.
    unstarted = _create_sequence(client, admin_headers, "issue1200 unstarted")
    _insert_run(
        "issue1200-d-older",
        unstarted["id"],
        "failed",
        "2026-12-02T09:00:00+00:00",
        "2026-12-02T09:01:00+00:00",
        "2026-12-02T08:59:00+00:00",
        "older failure",
    )
    _insert_run(
        "issue1200-d-null",
        unstarted["id"],
        None,
        None,
        None,
        "2026-12-07T09:00:00+00:00",
    )
    _assert_last_run(
        client,
        user_headers,
        unstarted["id"],
        {
            "id": "issue1200-d-null",
            "status": "pending",
            "started_at": None,
            "finished_at": None,
            "error_detail": None,
        },
    )

    # Equal created_at values fall back to id, descending.
    tie = _create_sequence(client, admin_headers, "issue1200 tie")
    _insert_run(
        "issue1200-e-aaa",
        tie["id"],
        "completed",
        "2026-12-08T12:00:00+00:00",
        "2026-12-08T12:01:00+00:00",
        "2026-12-08T12:00:00+00:00",
    )
    _insert_run(
        "issue1200-e-zzz",
        tie["id"],
        "failed",
        "2026-12-08T12:00:00+00:00",
        "2026-12-08T12:02:00+00:00",
        "2026-12-08T12:00:00+00:00",
        "tie winner",
    )
    _assert_last_run(
        client,
        user_headers,
        tie["id"],
        {
            "id": "issue1200-e-zzz",
            "status": "failed",
            "started_at": "2026-12-08T12:00:00+00:00",
            "finished_at": "2026-12-08T12:02:00+00:00",
            "error_detail": "tie winner",
        },
    )

    # A non-null stored status is returned verbatim, including waiting.
    # The status check does not admit waiting, so the check is dropped
    # only for this insert and restored once the waiting row is gone.
    waiting = _create_sequence(client, admin_headers, "issue1200 waiting")
    with get_cursor() as cur:
        cur.execute(
            "ALTER TABLE sequence_runs DROP CONSTRAINT IF EXISTS sequence_runs_status_check"
        )
    try:
        _insert_run(
            "issue1200-f-waiting",
            waiting["id"],
            "waiting",
            None,
            None,
            "2026-12-09T09:00:00+00:00",
        )
        _assert_last_run(
            client,
            user_headers,
            waiting["id"],
            {
                "id": "issue1200-f-waiting",
                "status": "waiting",
                "started_at": None,
                "finished_at": None,
                "error_detail": None,
            },
        )
    finally:
        with get_cursor() as cur:
            cur.execute(
                "DELETE FROM sequence_runs WHERE id = %s", ("issue1200-f-waiting",)
            )
            cur.execute(
                "ALTER TABLE sequence_runs ADD CONSTRAINT sequence_runs_status_check "
                "CHECK (status IN ('pending', 'running', 'completed', 'failed'))"
            )

    # Changing the schedule answers last_run too.
    updated = client.put(
        f"/api/load-sequences/{fifth['id']}",
        json={"schedule_cadence": "hourly", "schedule_enabled": True},
        headers=admin_headers,
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["schedule_cadence"] == "hourly"
    assert updated.json()["last_run"] == expected_fifth
    _assert_last_run(client, user_headers, fifth["id"], expected_fifth)

    # The list and the single read each run one statement, and carry
    # the same last_run as the routes.
    statements: list[str] = []
    original_get_cursor = repo_module.get_cursor

    @contextmanager
    def probing_cursor():
        with original_get_cursor() as cursor:
            yield _CountingCursor(cursor, statements)

    monkeypatch.setattr(repo_module, "get_cursor", probing_cursor)
    repository = LoadSequencePostgresRepository()
    statements.clear()
    rows = repository.list_all()
    assert len(statements) == 1, statements
    assert {row["id"] for row in rows} >= {
        entry["id"] for entry in [*fresh, fifth, own, running, unstarted, tie, waiting]
    }
    assert {row["id"]: row for row in rows}[fifth["id"]]["last_run"] == expected_fifth
    statements.clear()
    assert repository.get_by_id(fifth["id"])["last_run"] == expected_fifth
    assert len(statements) == 1, statements
    assert repository.get_by_id("issue1200-missing") is None

    # A window of one row has its own last run.
    listing = _list_as_user(client, user_headers)
    offset = next(
        index for index, entry in enumerate(listing) if entry["id"] == fifth["id"]
    )
    window = _list_as_user(client, user_headers, f"?limit=1&offset={offset}")
    assert len(window) == 1, window
    assert window[0]["id"] == fifth["id"]
    assert window[0]["last_run"] == expected_fifth
    assert (
        window[0]["last_run"]
        == _get_as_user(client, user_headers, fifth["id"])["last_run"]
    )

    # The index has the three columns in their order, goes away with a
    # downgrade to the parent revision, and comes back at head.
    _assert_index_present()
    _alembic("downgrade", _PARENT_REVISION)
    try:
        assert _index_defs() == [], _index_defs()
    finally:
        _alembic("upgrade", "head")
    _assert_index_present()
    _assert_last_run(client, user_headers, fifth["id"], expected_fifth)
