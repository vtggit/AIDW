"""Proving test for issue #971 — the readiness check names the database
failure, not its message.

Proves every acceptance criterion through the public route, no headers:

* with the database up, ``GET /api/health/ready`` is 200, ``status`` is
  ``ok`` and the ``database`` dependency carries no detail;
* with ``get_connection`` made to raise a ``psycopg2.OperationalError``
  whose message names an internal host, address and username, the check
  is still 200, ``status`` is ``degraded`` and the dependency detail is
  exactly ``"OperationalError"`` — none of the message reaches the
  response, while the full exception is still written to the
  ``app.api.health`` server log;
* with ``get_connection`` made to raise a real SQLSTATE 22012 error
  triggered against the test database before anything is patched
  (``SELECT 1/0``), the detail is exactly
  ``"DivisionByZero (SQLSTATE 22012)"`` and the body carries no part
  of the exception's message;
* with the original ``get_connection`` back, the check is ``ok`` again.
"""

import logging

import psycopg2

import app.db.connection as db_connection
from app.db.connection import get_cursor

_READY = "/api/health/ready"

_CONN_ERROR_MESSAGE = (
    'connection to server at "db-internal.example" (10.9.8.7), port 5432 '
    'failed: FATAL: password authentication failed for user "aidw_owner"'
)


def test_issue971_freeform(client, monkeypatch, caplog):
    # ------------------------------------------------------------------
    # Setup: before anything is patched, trigger a real SQLSTATE error
    # in the test database and keep the exception.
    # ------------------------------------------------------------------
    division_error = None
    try:
        with get_cursor() as cur:
            cur.execute("SELECT 1/0")
    except Exception as exc:
        division_error = exc
    assert division_error is not None
    assert getattr(division_error, "pgcode", None) == "22012"

    original_get_connection = db_connection.get_connection

    # ------------------------------------------------------------------
    # The database up
    # ------------------------------------------------------------------
    r = client.get(_READY)
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["dependencies"] == [
        {"name": "database", "status": "ok", "detail": None}
    ]

    # ------------------------------------------------------------------
    # A connection error: the detail names the failure, not the message
    # ------------------------------------------------------------------
    def _connection_error():
        raise psycopg2.OperationalError(_CONN_ERROR_MESSAGE)

    monkeypatch.setattr(db_connection, "get_connection", _connection_error)
    r = client.get(_READY)
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "degraded"
    assert body["dependencies"] == [
        {"name": "database", "status": "error", "detail": "OperationalError"}
    ]
    for leaked in (
        "db-internal.example",
        "10.9.8.7",
        "aidw_owner",
        "password authentication",
    ):
        assert leaked not in r.text

    health_error_messages = [
        record.getMessage()
        for record in caplog.records
        if record.name == "app.api.health" and record.levelno >= logging.ERROR
    ]
    assert any(
        "health: database check failed" in message
        and "db-internal.example" in message
        and "aidw_owner" in message
        for message in health_error_messages
    )

    # ------------------------------------------------------------------
    # The SQLSTATE error: class name and code, no message text
    # ------------------------------------------------------------------
    def _sqlstate_error():
        raise division_error

    monkeypatch.setattr(db_connection, "get_connection", _sqlstate_error)
    r = client.get(_READY)
    assert r.status_code == 200
    body = r.json()
    assert body["dependencies"] == [
        {
            "name": "database",
            "status": "error",
            "detail": "DivisionByZero (SQLSTATE 22012)",
        }
    ]
    assert "division" not in r.text

    # ------------------------------------------------------------------
    # The original get_connection back
    # ------------------------------------------------------------------
    monkeypatch.setattr(db_connection, "get_connection", original_get_connection)
    r = client.get(_READY)
    assert r.status_code == 200
    assert r.json()["status"] == "ok"
