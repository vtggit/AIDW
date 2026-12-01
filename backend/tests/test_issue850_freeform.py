"""Issue #850 — secret references resolve only under an allowed prefix.

Proves the allowlist contract end to end:

* With ``SECRET_REF_PREFIXES`` unset, ``allowed_prefixes()`` is
  ``("SOURCE_SECRET_",)``: a prefixed reference resolves, and a reference
  naming any other environment variable (e.g. a platform password) raises
  ``SecretRefInvalid`` with a message that names the reference but never a
  value.
* A configured list (with whitespace and a trailing comma) is parsed in
  order; only references carrying one of the listed prefixes resolve.
* A list where nothing survives splitting falls back to the default.
* A stored credential whose ``secret_ref`` names a variable outside the
  allowlist fails closed in ``fetch_bytes`` (``SecretRefInvalidAuthError``,
  zero network requests); pointing the same credential at a prefixed
  reference then succeeds, and the double records exactly one request
  carrying the expected ``Basic`` ``Authorization`` header.

The egress half drives the real ``app.egress.http.fetch_bytes`` path against
an in-process HTTP double on 127.0.0.1, as in ``test_egress_fail_closed.py``.
"""

import base64
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from app.db.connection import get_cursor
from app.egress import SecretRefInvalid
from app.egress.http import SecretRefInvalidAuthError, fetch_bytes
from app.egress.secrets import allowed_prefixes, resolve_secret

# A sentinel secret value that must never appear in any exception message.
_SENTINEL = "SENTINEL-850-PLATFORM-PASSWORD-DO-NOT-LEAK"
# The body the double answers with on a successful fetch.
_BODY = b"issue850-ok"
_PRINCIPAL = "s1-principal"


class _AuthRecorder:
    """Records the Authorization header of every request the double receives."""

    def __init__(self) -> None:
        self.headers: list[str] = []
        self._lock = threading.Lock()

    def record(self, header: str | None) -> None:
        with self._lock:
            self.headers.append(header or "")

    @property
    def requests(self) -> int:
        with self._lock:
            return len(self.headers)


def _make_handler(recorder: _AuthRecorder):
    """Build a BaseHTTPRequestHandler subclass that records and answers 200."""

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - http.server API
            recorder.record(self.headers.get("Authorization"))
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(_BODY)))
            self.end_headers()
            self.wfile.write(_BODY)

        def log_message(self, *args):  # silence default stderr logging
            return

    return _Handler


@pytest.fixture
def http_double():
    """Start an in-process HTTP server on 127.0.0.1 and yield (url, recorder)."""
    recorder = _AuthRecorder()
    server = HTTPServer(("127.0.0.1", 0), _make_handler(recorder))
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}/", recorder
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_issue850_freeform(http_double, monkeypatch):
    url, recorder = http_double

    # --- The default --------------------------------------------------------
    monkeypatch.delenv("SECRET_REF_PREFIXES", raising=False)
    assert allowed_prefixes() == ("SOURCE_SECRET_",)

    monkeypatch.setenv("SOURCE_SECRET_S1", "v1")
    assert resolve_secret("SOURCE_SECRET_S1") == "v1"

    monkeypatch.setenv("PLATFORM_PASSWORD_S1", _SENTINEL)
    with pytest.raises(SecretRefInvalid) as excinfo:
        resolve_secret("PLATFORM_PASSWORD_S1")
    message = str(excinfo.value)
    assert "PLATFORM_PASSWORD_S1" in message
    assert _SENTINEL not in message

    # --- A configured list ----------------------------------------------------
    monkeypatch.setenv("SECRET_REF_PREFIXES", " ACME_ , SOURCE_SECRET_ ,")
    assert allowed_prefixes() == ("ACME_", "SOURCE_SECRET_")

    monkeypatch.setenv("ACME_TOKEN", "acme-value")
    assert resolve_secret("ACME_TOKEN") == "acme-value"
    assert resolve_secret("SOURCE_SECRET_S1") == "v1"

    with pytest.raises(SecretRefInvalid) as excinfo:
        resolve_secret("PLATFORM_PASSWORD_S1")
    message = str(excinfo.value)
    assert "PLATFORM_PASSWORD_S1" in message
    assert _SENTINEL not in message

    # --- A list with no prefixes ----------------------------------------------
    monkeypatch.setenv("SECRET_REF_PREFIXES", " , ")
    assert allowed_prefixes() == ("SOURCE_SECRET_",)
    with pytest.raises(SecretRefInvalid):
        resolve_secret("ACME_TOKEN")

    # --- A fetch ----------------------------------------------------------------
    # Back to the default allowlist; PLATFORM_PASSWORD_S1 is still set, so the
    # denial below comes from the prefix check, not from a missing variable.
    monkeypatch.delenv("SECRET_REF_PREFIXES", raising=False)
    monkeypatch.delenv("EGRESS_POLICY", raising=False)
    monkeypatch.delenv("EGRESS_ALLOWED_HOSTS", raising=False)

    source_id, conn_id, cred_id = "src-850", "conn-850", "cred-850"
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO sources (id, name, created_at, updated_at) "
            "VALUES (%s, %s, NOW(), NOW())",
            (source_id, "issue850 source"),
        )
        cur.execute(
            "INSERT INTO source_connections "
            "(id, source_id, name, endpoint, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, NOW(), NOW())",
            (conn_id, source_id, "issue850 connection", url),
        )
        cur.execute(
            "INSERT INTO source_credentials "
            "(id, source_id, name, auth_scheme, principal, secret_ref, "
            "created_at, updated_at) "
            "VALUES (%s, %s, %s, 'basic', %s, 'PLATFORM_PASSWORD_S1', NOW(), NOW())",
            (cred_id, source_id, "issue850 credential", _PRINCIPAL),
        )

    target = f"{url}data"

    with pytest.raises(SecretRefInvalidAuthError) as excinfo:
        fetch_bytes(target)
    assert recorder.requests == 0
    assert _SENTINEL not in str(excinfo.value)

    # Rotate the credential to a prefixed reference whose variable is set.
    with get_cursor() as cur:
        cur.execute(
            "UPDATE source_credentials SET secret_ref = %s WHERE id = %s",
            ("SOURCE_SECRET_S1", cred_id),
        )

    assert fetch_bytes(target) == _BODY
    assert recorder.requests == 1
    expected_auth = "Basic " + base64.b64encode(f"{_PRINCIPAL}:v1".encode()).decode(
        "ascii"
    )
    assert recorder.headers == [expected_auth]
