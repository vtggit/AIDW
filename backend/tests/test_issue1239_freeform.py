"""Proving test for issue #1239: two `alembic upgrade head` runs started
together on one database serialize on a transaction-scoped advisory lock —
the first applies the steps, the second reads the committed head and
no-ops — and the compose backend health check tolerates a start that
spends a long time in migrations; the migration URL also survives a
DB_PASSWORD with URL metacharacters and an IPv6 DB_HOST.
"""

import contextlib
import os
import re
import subprocess
import sys
import time
import uuid
from pathlib import Path

import psycopg2
import psycopg2.sql

_BACKEND_DIR = Path(__file__).resolve().parents[1]
_REPO_ROOT = _BACKEND_DIR.parent

# The session database tests/conftest.py creates and migrates for the
# suite; the fresh database built here must end with exactly its stored
# version and public schema.
_SUITE_DB_NAME = "aicrm_test_db"

# How long to wait until both upgrade processes are observed waiting on a
# lock, and how long an upgrade may take once the table lock is released.
_WAIT_FOR_LOCKS_SECONDS = 90
_UPGRADE_TIMEOUT_SECONDS = 300


def _db_params(dbname: str) -> dict:
    return dict(
        host=os.getenv("DB_HOST", "localhost"),
        port=os.getenv("DB_PORT", "5432"),
        user=os.getenv("DB_USER", "aicrm"),
        password=os.getenv("DB_PASSWORD", "aicrm"),
        dbname=dbname,
    )


def _admin_connection():
    """Autocommit connection for CREATE/DROP DATABASE.

    Tries the configured user first, like tests/conftest.py, and falls
    back to the postgres superuser.
    """
    try:
        conn = psycopg2.connect(
            host=os.getenv("DB_HOST", "localhost"),
            port=os.getenv("DB_PORT", "5432"),
            user=os.getenv("DB_USER", "aicrm"),
            password=os.getenv("DB_PASSWORD", "aicrm"),
            dbname="postgres",
        )
    except psycopg2.OperationalError:
        conn = psycopg2.connect(
            host=os.getenv("DB_HOST", "localhost"),
            port=os.getenv("DB_PORT", "5432"),
            user="postgres",
            password=os.getenv("DB_PASSWORD", "aicrm"),
            dbname="postgres",
        )
    conn.autocommit = True
    return conn


def _drop_database(admin, dbname: str) -> None:
    with admin.cursor() as cur:
        cur.execute(
            "SELECT pid FROM pg_stat_activity "
            "WHERE datname = %s AND pid <> pg_backend_pid()",
            [dbname],
        )
        for row in cur.fetchall():
            cur.execute("SELECT pg_terminate_backend(%s)", [row[0]])
        cur.execute(
            psycopg2.sql.SQL("DROP DATABASE IF EXISTS {}").format(
                psycopg2.sql.Identifier(dbname)
            )
        )


def _service_lines(compose_text: str, service: str) -> list[str]:
    """Return the raw lines of a service block under `services:`.

    Minimal indentation-based scan (no YAML library), as in
    tests/test_issue891_freeform.py: the block starts at the 2-space
    indented `<service>:` key and ends at the next 2-space key (or a
    top-level key).
    """
    in_services = False
    in_service = False
    service_lines: list[str] = []
    for line in compose_text.splitlines():
        if not in_services:
            if line.rstrip() == "services:":
                in_services = True
            continue
        if not line.strip() or line.lstrip().startswith("#"):
            if in_service:
                service_lines.append(line)
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent == 0:
            break
        if indent == 2:
            if in_service:
                break
            in_service = line.rstrip() == f"  {service}:"
            continue
        if in_service:
            service_lines.append(line)
    assert in_service, f"{service} service block not found in docker-compose.yml"
    return service_lines


def _healthcheck_start_period(backend_lines: list[str]) -> str | None:
    """The backend healthcheck's start_period value, as written in the file."""
    in_healthcheck = False
    entry_indent: int | None = None
    for line in backend_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= 4:
            in_healthcheck = indent == 4 and stripped == "healthcheck:"
            entry_indent = None
            continue
        if not in_healthcheck:
            continue
        if entry_indent is None:
            entry_indent = indent
        if indent != entry_indent:
            continue
        if stripped.startswith("start_period:"):
            return stripped.partition(":")[2].strip()
    return None


def _duration_seconds(value: str) -> float:
    """Parse a compose duration ("10m", "600s", "600000ms", "1h30m", "2d")
    into seconds."""
    parts = re.findall(r"(\d+(?:\.\d+)?)(ms|[smhd])", value)
    assert parts, f"unparseable duration: {value!r}"
    total = 0.0
    for amount, unit in parts:
        total += (
            float(amount)
            * {
                "ms": 0.001,
                "s": 1,
                "m": 60,
                "h": 3600,
                "d": 86400,
            }[unit]
        )
    return total


def _waits_for_healthy(service_lines: list[str], service: str) -> bool:
    """True if the service's depends_on waits for `service` to be healthy."""
    in_depends = False
    entry_indent: int | None = None
    current: str | None = None
    for line in service_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= 4:
            in_depends = indent == 4 and stripped == "depends_on:"
            entry_indent = None
            current = None
            continue
        if not in_depends:
            continue
        if entry_indent is None:
            entry_indent = indent
        if indent == entry_indent:
            current = stripped.rstrip(":")
        elif current == service and stripped == "condition: service_healthy":
            return True
    return False


def test_issue1239_freeform(test_database) -> None:
    # 1. docker-compose.yml: the backend health check tolerates a start that
    #    spends a long time in migrations, and the worker still waits for a
    #    healthy backend before it starts.
    compose_text = (_REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")

    start_period = _healthcheck_start_period(_service_lines(compose_text, "backend"))
    assert start_period is not None, "backend healthcheck lost its start_period"
    assert _duration_seconds("600000ms") == 600.0, (
        "a start_period written in milliseconds must be read as "
        "milliseconds, not as minutes"
    )
    assert (
        _duration_seconds(start_period) >= 10 * 60
    ), f"backend start_period {start_period!r} is under ten minutes"
    assert _waits_for_healthy(
        _service_lines(compose_text, "worker"), "backend"
    ), "worker no longer waits for a healthy backend"

    # 2. Live proof: two `alembic upgrade head` processes started together on
    #    a fresh database. Its alembic_version table is committed empty and
    #    then held in ACCESS EXCLUSIVE mode by an open transaction, so the
    #    first process blocks writing the version and the second blocks on
    #    the migration's advisory lock. The database comes from template0 so
    #    it starts empty even if the server's usual template already holds
    #    the whole schema.
    fresh_db = f"aicrm_issue1239_{uuid.uuid4().hex[:12]}"
    admin = _admin_connection()
    locker = None
    processes: list[subprocess.Popen] = []
    try:
        with admin.cursor() as cur:
            cur.execute(
                psycopg2.sql.SQL("CREATE DATABASE {} TEMPLATE template0").format(
                    psycopg2.sql.Identifier(fresh_db)
                )
            )

        setup = psycopg2.connect(**_db_params(fresh_db))
        try:
            with setup.cursor() as cur:
                cur.execute(
                    "CREATE TABLE alembic_version "
                    "(version_num VARCHAR(32) PRIMARY KEY)"
                )
            setup.commit()
        finally:
            setup.close()

        locker = psycopg2.connect(**_db_params(fresh_db))
        with locker.cursor() as cur:
            cur.execute("LOCK TABLE alembic_version IN ACCESS EXCLUSIVE MODE")
            cur.execute("SELECT pg_backend_pid()")
            locker_pid = cur.fetchone()[0]

        env = {
            "DB_HOST": os.getenv("DB_HOST", "localhost"),
            "DB_PORT": os.getenv("DB_PORT", "5432"),
            "DB_USER": os.getenv("DB_USER", "aicrm"),
            "DB_PASSWORD": os.getenv("DB_PASSWORD", "aicrm"),
            "DB_NAME": fresh_db,
        }
        for _ in range(2):
            processes.append(
                subprocess.Popen(
                    [sys.executable, "-m", "alembic", "upgrade", "head"],
                    cwd=_BACKEND_DIR,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                )
            )

        waiting = 0
        deadline = time.monotonic() + _WAIT_FOR_LOCKS_SECONDS
        with admin.cursor() as cur:
            while time.monotonic() < deadline:
                cur.execute(
                    "SELECT COUNT(*) FROM pg_stat_activity "
                    "WHERE datname = %s AND wait_event_type = 'Lock' "
                    "AND pid <> %s",
                    [fresh_db, locker_pid],
                )
                waiting = cur.fetchone()[0]
                if waiting >= 2:
                    break
                time.sleep(0.2)
        assert waiting >= 2, (
            "both upgrade processes must be observed waiting on a lock "
            "(pg_stat_activity wait_event_type = 'Lock') before either ends"
        )
        for proc in processes:
            assert proc.poll() is None, (
                "an upgrade process ended before both were observed "
                "waiting on a lock"
            )

        # Let the table go: the blocked process finishes and commits, its
        # transaction ends and releases the advisory lock, and the other
        # process then reads the committed head and applies nothing.
        locker.rollback()
        locker.close()
        locker = None

        outputs = []
        for proc in processes:
            out, _ = proc.communicate(timeout=_UPGRADE_TIMEOUT_SECONDS)
            assert proc.returncode == 0, f"alembic upgrade head failed:\n{out}"
            outputs.append(out)
        counts = [out.count("Running upgrade") for out in outputs]
        assert counts.count(0) == 1 and sum(counts) > 0, (
            "'Running upgrade' must stand in the output of exactly one of "
            f"the two processes, per-process counts: {counts}"
        )

        def public_stats(dbname: str) -> tuple[list[str], int]:
            conn = psycopg2.connect(**_db_params(dbname))
            try:
                with conn.cursor() as cur:
                    cur.execute("SELECT version_num FROM alembic_version ORDER BY 1")
                    versions = [row[0] for row in cur.fetchall()]
                    cur.execute(
                        "SELECT COUNT(*) FROM information_schema.columns "
                        "WHERE table_schema = 'public'"
                    )
                    column_count = cur.fetchone()[0]
            finally:
                conn.close()
            return versions, column_count

        assert public_stats(fresh_db) == public_stats(_SUITE_DB_NAME), (
            "the fresh database must end with the same stored version and "
            "public schema as the suite's own database"
        )

        # 3. Migration URL: a DB_PASSWORD containing URL metacharacters must
        #    still reach the server verbatim — a dedicated role with such a
        #    password upgrades a dedicated fresh database to head, which
        #    fails outright if the password is not encoded into the URL.
        mig_password = "p@ss:wo/rd"
        mig_role = f"aicrm_issue1239_role_{uuid.uuid4().hex[:8]}"
        mig_db = f"aicrm_issue1239_pw_{uuid.uuid4().hex[:12]}"
        try:
            with admin.cursor() as cur:
                cur.execute(
                    psycopg2.sql.SQL("CREATE ROLE {} LOGIN PASSWORD %s").format(
                        psycopg2.sql.Identifier(mig_role)
                    ),
                    [mig_password],
                )
                cur.execute(
                    psycopg2.sql.SQL(
                        "CREATE DATABASE {} TEMPLATE template0 OWNER {}"
                    ).format(
                        psycopg2.sql.Identifier(mig_db),
                        psycopg2.sql.Identifier(mig_role),
                    )
                )
            result = subprocess.run(
                [sys.executable, "-m", "alembic", "upgrade", "head"],
                cwd=_BACKEND_DIR,
                env={
                    "DB_HOST": os.getenv("DB_HOST", "localhost"),
                    "DB_PORT": os.getenv("DB_PORT", "5432"),
                    "DB_USER": mig_role,
                    "DB_PASSWORD": mig_password,
                    "DB_NAME": mig_db,
                },
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=_UPGRADE_TIMEOUT_SECONDS,
            )
            assert result.returncode == 0, (
                "alembic upgrade head failed with a DB_PASSWORD containing "
                f"URL metacharacters:\n{result.stdout}"
            )
            assert "Running upgrade" in result.stdout
        finally:
            _drop_database(admin, mig_db)
            with admin.cursor() as cur:
                cur.execute(
                    psycopg2.sql.SQL("DROP ROLE IF EXISTS {}").format(
                        psycopg2.sql.Identifier(mig_role)
                    )
                )

        # 4. Migration URL: an IPv6 DB_HOST must be bracketed so the URL
        #    parses — with nothing listening on ::1 the upgrade must fail
        #    at the network layer (a refused connection), not while parsing
        #    the URL.
        result = subprocess.run(
            [sys.executable, "-m", "alembic", "upgrade", "head"],
            cwd=_BACKEND_DIR,
            env={
                "DB_HOST": "::1",
                "DB_PORT": os.getenv("DB_PORT", "5432"),
                "DB_USER": os.getenv("DB_USER", "aicrm"),
                "DB_PASSWORD": os.getenv("DB_PASSWORD", "aicrm"),
                "DB_NAME": "does_not_exist",
            },
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=60,
        )
        assert (
            result.returncode != 0
        ), "nothing listens on [::1], so this upgrade must fail"
        assert "connection to server" in result.stdout, (
            "an IPv6 DB_HOST must reach a connection attempt, not die in "
            f"URL parsing:\n{result.stdout}"
        )
    finally:
        for proc in processes:
            if proc.poll() is None:
                proc.kill()
        for proc in processes:
            proc.wait(timeout=10)
        if locker is not None:
            with contextlib.suppress(psycopg2.Error):
                locker.close()
        _drop_database(admin, fresh_db)
        admin.close()
