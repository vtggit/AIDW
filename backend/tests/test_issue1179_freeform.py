"""Proving test for issue #1179: the passwords of the sources that need a
sign-in live in a file Docker Compose hands to the backend and worker
services, and the repo documents the file, a line of it, and what a source
credential holds in the password's place.

The compose file is read as text (the test image has no YAML library), with
the service scans established in test_issue891_freeform.py. As the
non-admin user: the admin-only route the criterion names refuses the
request, the read the user may make still answers, and a request with no
token is refused as unauthenticated.
"""

import fnmatch
import re
from pathlib import Path

from tests.test_issue891_freeform import _environment_entries, _service_lines

_SOURCE_SECRETS_FILE = ".env.sources.local"
_SOURCE_SECRETS_LINE = "SOURCE_SECRET_ERP='the password'"
_COMPOSE_ENV_FILE_PATH = "${SOURCE_SECRETS_FILE:-.env.sources.local}"


def _env_file_entries(service_lines: list[str]) -> list[dict[str, str]]:
    """The items of the service's ``env_file:`` block, in file order.

    An item is either a bare file name or a mapping (``path``, ``required``);
    the mapping's keys are the lines indented under its ``- `` item.
    """
    entries: list[dict[str, str]] = []
    in_env_file = False
    current: dict[str, str] | None = None
    for line in service_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= 4:
            in_env_file = indent == 4 and stripped == "env_file:"
            current = None
            continue
        if not in_env_file:
            continue
        if stripped.startswith("- "):
            current = {}
            entries.append(current)
            stripped = stripped[2:].strip()
            if not stripped:
                continue
        if current is None:
            continue
        if ":" in stripped:
            key, _, value = stripped.partition(":")
            current[key.strip()] = value.strip()
        else:
            current.setdefault("path", stripped)
    return entries


def _block_keys(service_lines: list[str]) -> list[str]:
    """The service's own block keys (bare ``key:`` at the service indent),
    in file order — the service's mapping, one name per line."""
    keys: list[str] = []
    for line in service_lines:
        stripped = line.strip()
        indent = len(line) - len(line.lstrip(" "))
        if indent == 4 and re.fullmatch(r"[a-z][a-z0-9_]*:", stripped):
            keys.append(stripped[:-1])
    return keys


def _gitignore_covers(gitignore_text: str, filename: str) -> bool:
    """True when a pattern line of the ``.gitignore`` covers the file name.

    A pattern without a slash is matched as a glob against the name; a
    pattern with a slash is rooted at the .gitignore's directory, so it
    cannot cover a file the name alone identifies at the repo root.
    """
    for line in gitignore_text.splitlines():
        pattern = line.strip()
        if not pattern or pattern.startswith("#") or "/" in pattern:
            continue
        if fnmatch.fnmatchcase(filename, pattern):
            return True
    return False


def test_issue1179_freeform(client, user_headers):
    repo_root = Path(__file__).resolve().parents[2]
    compose_text = (repo_root / "docker-compose.yml").read_text(encoding="utf-8")
    env_example_lines = (
        (repo_root / ".env.example").read_text(encoding="utf-8").splitlines()
    )
    gitignore_text = (repo_root / ".gitignore").read_text(encoding="utf-8")
    readme_text = (repo_root / "README.md").read_text(encoding="utf-8")

    # backend and worker each get the source-secrets file — one entry, the
    # name SOURCE_SECRETS_FILE resolves, a missing file tolerated — right
    # above their environment:, which keeps its entries as before
    for service in ("backend", "worker"):
        service_lines = _service_lines(compose_text, service)
        entries = _env_file_entries(service_lines)
        assert len(entries) == 1, f"{service} env_file must hold exactly one entry"
        assert entries[0].get("path") == _COMPOSE_ENV_FILE_PATH, entries
        assert entries[0].get("required") == "false", entries
        keys = _block_keys(service_lines)
        assert keys.index("env_file") + 1 == keys.index("environment"), keys
        assert (
            _environment_entries(service_lines).get("SECRET_REF_PREFIXES")
            == "${SECRET_REF_PREFIXES:-SOURCE_SECRET_}"
        )

    # the database and frontend services take no file
    for service in ("db", "test-db", "frontend"):
        assert "env_file" not in _block_keys(_service_lines(compose_text, service))

    # git already ignores the file: a .gitignore pattern covers its name
    assert _gitignore_covers(gitignore_text, _SOURCE_SECRETS_FILE)

    # .env.example names the variable and shows a line of the file
    assert f"SOURCE_SECRETS_FILE={_SOURCE_SECRETS_FILE}" in env_example_lines
    assert f"# {_SOURCE_SECRETS_LINE}" in env_example_lines

    # the README tells the operator where the password goes and what the
    # credential holds instead
    assert _SOURCE_SECRETS_FILE in readme_text
    assert _SOURCE_SECRETS_LINE in readme_text
    assert "POST /api/source-credentials" in readme_text
    assert "secret_ref" in readme_text

    # ... and that route is admin-only: as the non-admin user the write is
    # refused and the read still answers; with no token nothing is answered
    assert (
        client.post(
            "/api/source-credentials",
            json={"name": "issue-1179-proof"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.get("/api/source-credentials", headers=user_headers).status_code == 200
    )
    assert client.get("/api/source-credentials").status_code == 401
