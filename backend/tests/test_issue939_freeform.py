"""Proving test for issue #939 — the ingest writes go out in batches, not row by row.

Proves every acceptance criterion against the test database:

* the cursor wrapper passes every call to the real cursor and counts the statements
  that start with the two ingest INSERTs;
* a page of 1,200 distinct-key rows is written with 3 INSERTs into each table, gives
  1,200 inserts the first time and 1,200 updates when it is applied again, leaves
  1,200 op-log rows, and the last row's payload and name are stored;
* a page ``a, b, a, (no key), c`` is written with 2 INSERTs into each table, gives
  3 inserts, 1 update, 4 rows written and 1 skipped, leaves op ``update`` for ``a``
  and ``insert`` for ``b`` and ``c``, and stores the second ``a`` row's payload under
  the first ``a`` row's name;
* ``upsert_payloads`` alone: rows ``x, y, x`` are written with 2 INSERTs and return 3,
  an empty list returns 0 and sends nothing, and the stored ``x`` has the second
  payload and the first name;
* ``landing.BATCH_ROWS`` is 500, read after the checks above — so on main the proof
  fails on the statement counts.
"""

import uuid

from app.db.connection import get_cursor
from app.ingest import landing
from app.ingest.cursor import apply_rows
from app.ingest.landing import upsert_payloads


class CountingCursor:
    """Every call passes through to the wrapped cursor; the statements that start
    with the two ingest INSERTs are counted separately."""

    def __init__(self, cur):
        self._cur = cur
        self.record_inserts = 0
        self.payload_inserts = 0

    def reset(self):
        self.record_inserts = 0
        self.payload_inserts = 0

    def execute(self, query, *args):
        text = query if isinstance(query, str) else query.decode("utf-8")
        if text.startswith("INSERT INTO ingested_records"):
            self.record_inserts += 1
        elif text.startswith("INSERT INTO ingested_payloads"):
            self.payload_inserts += 1
        return self._cur.execute(query, *args)

    def __getattr__(self, name):
        return getattr(self._cur, name)


def test_issue939_freeform(test_env_setup):
    ds = uuid.uuid4().hex
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO datasets (id, name, created_at, updated_at) "
            "VALUES (%s, %s, NOW(), NOW())",
            (ds, "issue-939-ds"),
        )
        spy = CountingCursor(cur)

        # A full page: 1,200 distinct keys -> 3 batches -> 3 INSERTs into each table
        page = [{"id": f"key{i}", "name": f"row-{i}", "v": i} for i in range(1200)]
        spy.reset()
        first = apply_rows(spy, None, ds, page, ["id"])
        assert (spy.record_inserts, spy.payload_inserts) == (3, 3)
        assert first["inserts"] == 1200 and first["updates"] == 0

        spy.reset()
        second = apply_rows(spy, None, ds, page, ["id"])
        assert (spy.record_inserts, spy.payload_inserts) == (3, 3)
        assert second["inserts"] == 0 and second["updates"] == 1200

        cur.execute(
            "SELECT COUNT(*) AS n FROM ingested_records WHERE dataset_id = %s", (ds,)
        )
        assert cur.fetchone()["n"] == 1200
        cur.execute(
            "SELECT name, payload FROM ingested_payloads "
            "WHERE dataset_id = %s AND business_key = %s",
            (ds, str(page[-1]["id"])),
        )
        landed = cur.fetchone()
        assert landed is not None
        assert landed["name"] == page[-1]["name"]
        assert landed["payload"] == page[-1]

        # A repeated key: a, b, a, (no key), c -> 2 batches -> 2 INSERTs into each table
        page2 = [
            {"id": "a", "name": "first-a", "v": 1},
            {"id": "b", "name": "b", "v": 2},
            {"id": "a", "name": "second-a", "v": 3},
            {"name": "no-key"},
            {"id": "c", "name": "c", "v": 4},
        ]
        spy.reset()
        result = apply_rows(spy, None, ds, page2, ["id"])
        assert (spy.record_inserts, spy.payload_inserts) == (2, 2)
        assert result["inserts"] == 3
        assert result["updates"] == 1
        assert result["rows_written"] == 4
        assert result["skipped_no_key"] == 1

        cur.execute(
            "SELECT business_key, op FROM ingested_records "
            "WHERE dataset_id = %s AND business_key IN ('a', 'b', 'c')",
            (ds,),
        )
        ops = {row["business_key"]: row["op"] for row in cur.fetchall()}
        assert ops == {"a": "update", "b": "insert", "c": "insert"}

        cur.execute(
            "SELECT name, payload FROM ingested_payloads "
            "WHERE dataset_id = %s AND business_key = 'a'",
            (ds,),
        )
        landed_a = cur.fetchone()
        assert landed_a is not None
        assert landed_a["name"] == "first-a"
        assert landed_a["payload"] == {"id": "a", "name": "second-a", "v": 3}

        # upsert_payloads alone: x, y, x -> 2 INSERTs, returns 3
        spy.reset()
        written = upsert_payloads(
            spy,
            ds,
            [
                {"business_key": "x", "payload": {"name": "first-x", "v": 1}},
                {"business_key": "y", "payload": {"name": "y", "v": 2}},
                {"business_key": "x", "payload": {"name": "second-x", "v": 3}},
            ],
        )
        assert written == 3
        assert spy.payload_inserts == 2
        assert spy.record_inserts == 0

        # An empty list returns 0 and sends nothing
        spy.reset()
        assert upsert_payloads(spy, ds, []) == 0
        assert spy.payload_inserts == 0
        assert spy.record_inserts == 0

        cur.execute(
            "SELECT name, payload FROM ingested_payloads "
            "WHERE dataset_id = %s AND business_key = 'x'",
            (ds,),
        )
        landed_x = cur.fetchone()
        assert landed_x is not None
        assert landed_x["name"] == "first-x"
        assert landed_x["payload"] == {"name": "second-x", "v": 3}

    # Read after the checks above: on main the proof fails on the statement counts
    assert landing.BATCH_ROWS == 500
