"""PostgreSQL connection helper."""

import os
import re
import threading
from contextlib import contextmanager, suppress

import psycopg2
import psycopg2.extensions
import psycopg2.extras

from app.config import DB_HOST, DB_NAME, DB_PASSWORD, DB_PORT, DB_USER

_DIGITS = re.compile(r"\d+", re.ASCII)
_DEFAULT_POOL_SIZE = 10

_pool = None
_pool_lock = threading.Lock()


def _statement_timeout_ms() -> int | None:
    """Return ``DB_STATEMENT_TIMEOUT_MS`` as a positive integer, or ``None``.

    Unset, empty, zero, negative, or non-integer values all yield ``None`` so
    connections behave exactly as they do today.
    """
    raw = os.getenv("DB_STATEMENT_TIMEOUT_MS", "")
    if not _DIGITS.fullmatch(raw):
        return None
    value = int(raw)
    return value if value > 0 else None


def pool_size() -> int:
    """Return the connection pool size.

    Reads ``DB_POOL_SIZE`` at call time: a value of digits only naming a
    positive integer is used as-is; anything else (unset, empty, zero,
    negative or non-numeric) falls back to 10.
    """
    raw = os.getenv("DB_POOL_SIZE", "")
    if not _DIGITS.fullmatch(raw):
        return _DEFAULT_POOL_SIZE
    value = int(raw)
    return value if value > 0 else _DEFAULT_POOL_SIZE


def get_connection_params() -> dict:
    """Return a dict of connection parameters.

    Reads from os.environ at call time so tests can override DB_NAME
    (or any other DB setting) by setting environment variables before
    the call.  Falls back to the module-level defaults from app.config.

    ``DB_STATEMENT_TIMEOUT_MS`` is read the same way: when it holds a
    positive integer, the parameters carry
    ``options="-c statement_timeout=<value>"`` so PostgreSQL aborts
    runaway queries; any other value is ignored.

    Useful for tests and external tools that need the raw parameters
    rather than a live connection object.
    """
    params = {
        "host": os.getenv("DB_HOST", DB_HOST),
        "port": int(os.getenv("DB_PORT", str(DB_PORT))),
        "dbname": os.getenv("DB_NAME", DB_NAME),
        "user": os.getenv("DB_USER", DB_USER),
        "password": os.getenv("DB_PASSWORD", DB_PASSWORD),
    }
    statement_timeout_ms = _statement_timeout_ms()
    if statement_timeout_ms is not None:
        params["options"] = f"-c statement_timeout={statement_timeout_ms}"
    return params


def get_connection():
    """Return a new psycopg2 connection to the PostgreSQL database."""
    return psycopg2.connect(**get_connection_params())


class _Pool:
    """A lazy stack of at most ``size`` connections owned by one process.

    Connections are opened only when needed, reused last-in-first-out,
    and shared between threads through a ``BoundedSemaphore`` that makes
    a caller wait while every connection is in use instead of failing.
    """

    def __init__(self, params: dict, size: int):
        self.params = params
        self.size = size
        self.pid = os.getpid()
        self.idle: list = []
        self.lock = threading.Lock()
        self.available = threading.BoundedSemaphore(size)

    def close(self):
        """Close every idle connection."""
        with self.lock:
            for conn in self.idle:
                _close_quietly(conn)
            self.idle.clear()


def _close_quietly(conn):
    """Close a connection, ignoring errors (a dead one is already gone)."""
    with suppress(Exception):
        conn.close()


def _is_live(conn) -> bool:
    """Return True if a reused connection still answers ``SELECT 1``.

    The probe transaction is rolled back, so a live connection comes back
    to the caller with an idle transaction; a closed or broken
    connection reports False and is left to be closed by the caller.
    """
    if conn.closed:
        return False
    try:
        cur = conn.cursor()
        try:
            cur.execute("SELECT 1")
            cur.fetchone()
        finally:
            cur.close()
        conn.rollback()
        return True
    except Exception:
        return False


def _is_idle(conn) -> bool:
    """Return True if the connection is open with an idle transaction."""
    try:
        return (
            not conn.closed
            and conn.info.transaction_status
            == psycopg2.extensions.TRANSACTION_STATUS_IDLE
        )
    except Exception:
        return False


def _checkout(pool):
    """Return a live connection: the most recently idle one, else a new one.

    Idle connections are tried most-recently-returned first; each is
    probed before use, and a probe failure or a closed connection is
    closed and skipped.
    """
    while True:
        with pool.lock:
            if not pool.idle:
                break
            conn = pool.idle.pop()
        if _is_live(conn):
            return conn
        _close_quietly(conn)
    return psycopg2.connect(**pool.params)


def _return_to_pool(pool, conn):
    """Put a connection back on its pool's idle stack, or close it.

    A connection whose pool was already replaced (by a fork, an
    environment change or a test reset) is closed instead of being
    stranded on an abandoned pool.
    """
    if pool is not _pool:
        _close_quietly(conn)
        return
    with pool.lock:
        pool.idle.append(conn)


def _current_pool():
    """Return this process's pool for the current parameters and size.

    A pool belongs to one process, one set of connection parameters and
    one size, so a forked child or a changed environment gets a fresh
    pool on its next cursor. A superseded pool of this process is closed;
    an inherited one (different pid) is only discarded — a protocol close
    in a forked child would cut the sockets the parent still holds.
    """
    global _pool
    params = get_connection_params()
    size = pool_size()
    with _pool_lock:
        pool = _pool
        if (
            pool is None
            or pool.pid != os.getpid()
            or pool.params != params
            or pool.size != size
        ):
            if pool is not None and pool.pid == os.getpid():
                pool.close()
            pool = _Pool(params, size)
            _pool = pool
        return pool


@contextmanager
def get_cursor():
    """Context manager that yields a RealDictCursor over a pooled connection.

    The connection is taken from the per-process pool, waiting (never
    failing) while every connection is in use, and goes back to the pool
    after the commit, or the rollback on an error, when its transaction
    is idle; a connection that broke is closed instead.
    """
    pool = _current_pool()
    pool.available.acquire()
    conn = None
    try:
        conn = _checkout(pool)
        usable = True
        try:
            cur = conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
            try:
                yield cur
                conn.commit()
            except Exception:
                try:
                    conn.rollback()
                except Exception:
                    usable = False
                raise
            finally:
                try:
                    cur.close()
                except Exception:
                    usable = False
        finally:
            if conn is not None:
                if usable and _is_idle(conn):
                    _return_to_pool(pool, conn)
                    conn = None
                else:
                    _close_quietly(conn)
    finally:
        pool.available.release()
