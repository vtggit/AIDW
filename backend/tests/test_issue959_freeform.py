"""Issue 959 — the auth settings carry no defaults and fail closed.

Proves, through the public ``validate_token`` function and the
``/api/auth/me`` route, that:

* with the settings the tests configure, the dev token still
  authenticates, with the same identities as before;
* an empty ``AUTH_MODE`` rejects every token — one error log per
  attempt, 401 on the API;
* development mode with an empty ``AUTH_DEV_TOKEN`` rejects every token
  — one warning per attempt, 401 on the API;
* an unknown mode keeps its own fail-closed error;
* a fresh interpreter with the variables unset sees empty config
  values;
* the compose file carries the same empty defaults and no dev token.

The same boundaries are checked from a non-admin (role user): the
admin-only route refuses it, the reads it may make still answer, and a
token-less request is still refused as unauthenticated.
"""

import logging
import os
import re
import subprocess
import sys

import app.auth.config as auth_config
import app.auth.security as auth_security

_BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_COMPOSE_FILE = os.path.join(_BACKEND_DIR, os.pardir, "docker-compose.yml")

_REQUEST_ID_SUFFIX = re.compile(r" request_id=\S+$")

_EMPTY_MODE_ERROR = (
    "auth: AUTH_MODE is not set — failing closed; set it to production or development"
)
_EMPTY_TOKEN_WARNING = (
    "auth: AUTH_DEV_TOKEN is not configured — rejecting development token"
)
_UNKNOWN_MODE_ERROR = "auth: unsupported AUTH_MODE=prod — failing closed"

_ADMIN_HEADERS = {"Authorization": "Bearer dev-secret-token:admin"}
_USER_HEADERS = {"Authorization": "Bearer dev-secret-token:user"}


def _compose_entries(compose_text: str) -> list[tuple[int, str]]:
    """(indent, content) for each significant line of *compose_text*.

    Blank lines, full-line comments, and trailing `` #`` comments are
    dropped before content is read.
    """
    entries: list[tuple[int, str]] = []
    for line in compose_text.splitlines():
        content = re.sub(r"[ \t]+#.*$", "", line.strip())
        if not content:
            continue
        entries.append((len(line) - len(line.lstrip(" ")), content))
    return entries


def _mapping_block(
    entries: list[tuple[int, str]], start: int, owner_indent: int
) -> list[tuple[int, str]]:
    """Lines belonging to the mapping opened at *start*: everything indented
    deeper than *owner_indent* until the first line that is not."""
    end = start + 1
    while end < len(entries) and entries[end][0] > owner_indent:
        end += 1
    return entries[start + 1 : end]


def _child_index(block: list[tuple[int, str]], key: str) -> int | None:
    """Index of *key* among the block's direct children — the lines at the
    block's first (shallowest) indent — or None."""
    if not block:
        return None
    child_indent = block[0][0]
    for index, (indent, content) in enumerate(block):
        if indent == child_indent and content == f"{key}:":
            return index
    return None


def backend_env_values(compose_text: str, key: str) -> list[str]:
    """
    Values the ``backend`` service's ``environment:`` mapping assigns to
    *key*, with any trailing `` #`` comment dropped.

    The scan starts at the top-level ``services:`` mapping and measures
    every level below it relative to the line that opened it, so a
    top-level ``backend:`` key, the environment of another service, a
    prefixed key (e.g. ``XAUTH_MODE``), a comment line, and the file's
    indentation step never appear in the result; a value asserted from it
    came from the backend service.  Every occurrence is returned, so a
    caller can still require the key to appear exactly once.
    """
    entries = _compose_entries(compose_text)
    services = [i for i, (_, content) in enumerate(entries) if content == "services:"]
    if not services:
        return []
    # The shallowest "services:" is the top-level mapping; a nested one
    # cannot shadow it.
    start = min(services, key=lambda i: entries[i][0])
    services_block = _mapping_block(entries, start, entries[start][0])
    backend = _child_index(services_block, "backend")
    if backend is None:
        return []
    backend_block = _mapping_block(services_block, backend, services_block[backend][0])
    environment = _child_index(backend_block, "environment")
    if environment is None:
        return []
    environment_block = _mapping_block(
        backend_block, environment, backend_block[environment][0]
    )
    if not environment_block:
        return []
    entry_indent = environment_block[0][0]
    pattern = re.compile(rf"{re.escape(key)}:(?:[ \t]+(.+))?$")
    values: list[str] = []
    for indent, content in environment_block:
        if indent != entry_indent:
            continue
        match = pattern.fullmatch(content)
        if match is not None:
            values.append((match.group(1) or "").strip())
    return values


def test_issue959_freeform(client, monkeypatch):
    records: list[logging.LogRecord] = []
    collector = logging.Handler(level=logging.DEBUG)
    collector.emit = lambda record: records.append(record)

    security_logger = logging.getLogger("app.auth.security")
    previous_level = security_logger.level
    security_logger.setLevel(logging.DEBUG)
    security_logger.addHandler(collector)

    def set_setting(name: str, value: str) -> None:
        """Point the env var, app.auth.config and app.auth.security at *value*."""
        monkeypatch.setenv(name, value)
        monkeypatch.setattr(auth_config, name, value, raising=False)
        monkeypatch.setattr(auth_security, name, value, raising=False)

    def logged() -> list[tuple[int, str]]:
        return [
            (record.levelno, _REQUEST_ID_SUFFIX.sub("", record.getMessage()))
            for record in records
        ]

    try:
        # --- As the tests configure it --------------------------------------
        set_setting("AUTH_MODE", "development")
        set_setting("AUTH_DEV_TOKEN", "dev-secret-token")

        resp = client.get("/api/auth/me", headers=_ADMIN_HEADERS)
        assert resp.status_code == 200, resp.text
        assert "admin" in resp.json()["user"]["roles"]

        # --- AUTH_MODE empty: no token is accepted ---------------------------
        set_setting("AUTH_MODE", "")

        records.clear()
        assert auth_security.validate_token("any-token") is None
        assert logged() == [(logging.ERROR, _EMPTY_MODE_ERROR)]

        records.clear()
        resp = client.get("/api/auth/me", headers=_ADMIN_HEADERS)
        assert resp.status_code == 401, resp.text
        assert logged() == [(logging.ERROR, _EMPTY_MODE_ERROR)]

        # --- development mode, AUTH_DEV_TOKEN empty ---------------------------
        set_setting("AUTH_MODE", "development")
        set_setting("AUTH_DEV_TOKEN", "")

        for raw_token in (":admin", "dev-secret-token:admin"):
            records.clear()
            assert auth_security.validate_token(raw_token) is None
            assert logged() == [(logging.WARNING, _EMPTY_TOKEN_WARNING)]

        for raw_token in (":admin", "dev-secret-token:admin"):
            records.clear()
            resp = client.get(
                "/api/auth/me",
                headers={"Authorization": f"Bearer {raw_token}"},
            )
            assert resp.status_code == 401, resp.text
            assert logged() == [(logging.WARNING, _EMPTY_TOKEN_WARNING)]

        # --- token configured, unknown mode -----------------------------------
        set_setting("AUTH_DEV_TOKEN", "dev-secret-token")
        set_setting("AUTH_MODE", "prod")

        records.clear()
        assert auth_security.validate_token("any-token") is None
        assert logged() == [(logging.ERROR, _UNKNOWN_MODE_ERROR)]

        # --- development mode again --------------------------------------------
        set_setting("AUTH_MODE", "development")

        resp = client.get("/api/auth/me", headers=_ADMIN_HEADERS)
        assert resp.status_code == 200, resp.text
        assert "admin" in resp.json()["user"]["roles"]

        # --- Identity: the same boundaries, from a non-admin (role user) ------
        resp = client.get("/api/auth/me", headers=_USER_HEADERS)
        assert resp.status_code == 200, resp.text
        roles = resp.json()["user"]["roles"]
        assert "user" in roles and "admin" not in roles

        # The admin-only route refuses the non-admin...
        resp = client.get(
            "/api/workflows/instances/issue959-proof", headers=_USER_HEADERS
        )
        assert resp.status_code == 403, resp.text
        # ...and a token-less request is still unauthenticated, on both routes.
        resp = client.get("/api/auth/me")
        assert resp.status_code == 401, resp.text
        resp = client.get("/api/workflows/instances/issue959-proof")
        assert resp.status_code == 401, resp.text

        # --- a fresh interpreter with the variables unset -----------------------
        env = dict(os.environ)
        env.pop("AUTH_MODE", None)
        env.pop("AUTH_DEV_TOKEN", None)
        result = subprocess.run(
            [
                sys.executable,
                "-c",
                "from app.auth import config; print(repr(config.AUTH_MODE), repr(config.AUTH_DEV_TOKEN))",
            ],
            capture_output=True,
            text=True,
            cwd=_BACKEND_DIR,
            env=env,
        )
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == "'' ''"

        # --- the compose file carries no defaults either ------------------------
        with open(_COMPOSE_FILE, encoding="utf-8") as compose_file:
            compose = compose_file.read()
        assert backend_env_values(compose, "AUTH_MODE") == ["${AUTH_MODE:-}"]
        assert backend_env_values(compose, "AUTH_DEV_TOKEN") == ["${AUTH_DEV_TOKEN:-}"]
        assert "dev-secret-token" not in compose

        # The check is anchored to the top-level "services:" mapping, not to
        # the first "backend:" key in the file: a decoy top-level backend
        # block (like the old development defaults), another service's
        # environment, a comment line, and a prefixed key must not be able
        # to satisfy it.
        hostile = "\n".join(
            [
                "backend:",
                "  environment:",
                "    AUTH_MODE: ${AUTH_MODE:-development}",
                "    AUTH_DEV_TOKEN: ${AUTH_DEV_TOKEN:-dev-secret-token}",
                "services:",
                "  other:",
                "    environment:",
                "      AUTH_MODE: ${AUTH_MODE:-development}",
                "  backend:",
                "    environment:",
                "      # AUTH_MODE: ${AUTH_MODE:-}",
                "      XAUTH_MODE: ${AUTH_MODE:-}",
                "      AUTH_MODE: ${AUTH_MODE:-}",
                "  later:",
                "    environment:",
                "      AUTH_MODE: ${AUTH_MODE:-staging}",
            ]
        )
        assert backend_env_values(hostile, "AUTH_MODE") == ["${AUTH_MODE:-}"]
        assert backend_env_values(hostile, "AUTH_DEV_TOKEN") == []

        # ...and it measures every level relative to the line that opened
        # it, so the scan does not depend on the file's indentation step.
        wide = "\n".join(
            [
                "services:",
                "    other:",
                "        environment:",
                "            AUTH_MODE: ${AUTH_MODE:-development}",
                "    backend:",
                "        environment:",
                "            AUTH_MODE: ${AUTH_MODE:-}",
                "            AUTH_DEV_TOKEN: ${AUTH_DEV_TOKEN:-}",
                "    later:",
                "        environment:",
                "            AUTH_MODE: ${AUTH_MODE:-staging}",
            ]
        )
        assert backend_env_values(wide, "AUTH_MODE") == ["${AUTH_MODE:-}"]
        assert backend_env_values(wide, "AUTH_DEV_TOKEN") == ["${AUTH_DEV_TOKEN:-}"]
    finally:
        security_logger.removeHandler(collector)
        security_logger.setLevel(previous_level)
