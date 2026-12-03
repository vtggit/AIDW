"""Proving test for issue #933 — the per-process connection pool behind ``get_cursor``.

Proves every acceptance criterion:

* ``pool_size()`` is 10 with ``DB_POOL_SIZE`` unset, ``""``, ``"0"``,
  ``"-3"`` and ``"x"``, and 4 with ``"4"``;
* two ``get_cursor()`` uses in a row run on the same backend
  (the same ``pg_backend_pid()``), so the connection is reused;
* a pooled connection whose backend was terminated with
  ``pg_terminate_backend`` from a separate connection is replaced: the
  next use succeeds on a different backend;
* with ``DB_POOL_SIZE=1`` a second thread's use waits for the one
  connection instead of failing, and finishes once the first thread
  releases it — neither thread raises.
"""

import threading
import time

import psycopg2

from app.db.connection import get_connection_params, get_cursor, pool_size


def test_issue933_freeform(monkeypatch):
    # ------------------------------------------------------------------
    # 1. pool_size(): 10 for unset, empty, zero, negative and non-numeric
    #    DB_POOL_SIZE; the parsed value for a positive integer.
    # ------------------------------------------------------------------
    monkeypatch.delenv("DB_POOL_SIZE", raising=False)
    assert pool_size() == 10
    for raw in ("", "0", "-3", "x"):
        monkeypatch.setenv("DB_POOL_SIZE", raw)
        assert pool_size() == 10, raw
    monkeypatch.setenv("DB_POOL_SIZE", "4")
    assert pool_size() == 4
    # Back to the default size for the rest of the test.
    monkeypatch.delenv("DB_POOL_SIZE", raising=False)

    # ------------------------------------------------------------------
    # 2. Reuse: two uses in a row run on the same backend.
    # ------------------------------------------------------------------
    with get_cursor() as cur:
        cur.execute("SELECT pg_backend_pid() AS pid")
        first_pid = cur.fetchone()["pid"]
    with get_cursor() as cur:
        cur.execute("SELECT pg_backend_pid() AS pid")
        second_pid = cur.fetchone()["pid"]
    assert second_pid == first_pid

    # ------------------------------------------------------------------
    # 3. A dead connection is replaced. Terminate the pooled backend from
    #    a separate connection and wait until it is gone; the next use
    #    succeeds on a different backend.
    # ------------------------------------------------------------------
    admin = psycopg2.connect(**get_connection_params())
    try:
        cur = admin.cursor()
        cur.execute("SELECT pg_terminate_backend(%s)", (second_pid,))
        cur.fetchone()
        admin.commit()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            cur.execute("SELECT 1 FROM pg_stat_activity WHERE pid = %s", (second_pid,))
            if cur.fetchone() is None:
                break
            time.sleep(0.05)
    finally:
        admin.close()
    with get_cursor() as cur:
        cur.execute("SELECT pg_backend_pid() AS pid")
        third_pid = cur.fetchone()["pid"]
    assert third_pid != second_pid

    # ------------------------------------------------------------------
    # 4. Waiting, not failing: with a pool of one connection, the second
    #    thread blocks while the first holds it, then finishes once the
    #    first releases; neither thread raises.
    # ------------------------------------------------------------------
    monkeypatch.setenv("DB_POOL_SIZE", "1")
    first_done = threading.Event()
    second_started = threading.Event()
    second_done = threading.Event()
    release = threading.Event()
    errors = []

    def first_use():
        try:
            with get_cursor() as cur:
                cur.execute("SELECT pg_backend_pid() AS pid")
                cur.fetchone()
                first_done.set()
                release.wait(timeout=10)
        except BaseException as exc:
            errors.append(exc)

    def second_use():
        try:
            second_started.set()
            with get_cursor() as cur:
                cur.execute("SELECT pg_backend_pid() AS pid")
                cur.fetchone()
        except BaseException as exc:
            errors.append(exc)
        finally:
            second_done.set()

    first_thread = threading.Thread(target=first_use)
    second_thread = threading.Thread(target=second_use)
    first_thread.start()
    assert first_done.wait(timeout=10)
    second_thread.start()
    assert second_started.wait(timeout=10)
    time.sleep(0.3)
    assert not second_done.is_set()
    release.set()
    first_thread.join(timeout=10)
    second_thread.join(timeout=10)
    assert not first_thread.is_alive()
    assert second_done.is_set()
    assert not errors
