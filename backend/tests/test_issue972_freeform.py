"""Proving test for issue #972 — test-db's port binds to loopback by default.

Proves every acceptance criterion against the repository files:

* docker-compose.yml: test-db's only ports entry is
  ``${TEST_DB_BIND_HOST:-127.0.0.1}:5433:5432`` while db, backend and
  frontend keep their published ports, and the bare ``5433:5432``
  mapping is gone from the file;
* compose's ``${VAR:-default}`` rule (the default wins when the variable
  is unset or empty) resolves the entry to ``127.0.0.1:5433:5432`` with
  TEST_DB_BIND_HOST unset or empty, and to ``0.0.0.0:5433:5432`` when it
  is 0.0.0.0;
* .env.example names the variable (``TEST_DB_BIND_HOST=127.0.0.1``);
* README.md says the test-db host port 5433 is on loopback only;
* backend/run_tests.sh still reaches the test database on localhost:5433.
"""

import re
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[2]


def _service_block(compose_text: str, service: str) -> list[str]:
    """The lines of one service's block under docker-compose's services:."""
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


def _ports_entries(service_lines: list[str]) -> list[str]:
    """The quoted entries of the service's ports: list, in order."""
    entries: list[str] = []
    in_ports = False
    for line in service_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped == "ports:":
            in_ports = True
            continue
        if in_ports:
            match = re.fullmatch(r'- "([^"]*)"', stripped)
            if match:
                entries.append(match.group(1))
            else:
                in_ports = False
    return entries


def _compose_substitute(entry: str, env: dict[str, str]) -> str:
    """Apply compose's ${VAR:-default} rule to every placeholder: the
    default wins when the variable is unset or empty."""

    def _substitute(match: re.Match) -> str:
        value = env.get(match.group("name"), "")
        return value if value else match.group("default")

    return re.sub(
        r"\$\{(?P<name>[A-Za-z_][A-Za-z0-9_]*):-(?P<default>[^}]*)\}",
        _substitute,
        entry,
    )


def test_issue972_freeform():
    # ------------------------------------------------------------------
    # docker-compose.yml — each service's published ports
    # ------------------------------------------------------------------
    compose_text = (_REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    expected_ports = {
        "test-db": ["${TEST_DB_BIND_HOST:-127.0.0.1}:5433:5432"],
        "db": ["${DB_PORT_HOST:-5432}:5432"],
        "backend": ["${BACKEND_BIND_HOST:-127.0.0.1}:${BACKEND_PORT_HOST:-9000}:9000"],
        "frontend": ["${FRONTEND_PORT_HOST:-8080}:8080"],
    }
    for service, expected in expected_ports.items():
        entries = _ports_entries(_service_block(compose_text, service))
        assert entries == expected, f"{service} ports: {entries}"
    # The bare host:container mapping is gone — the port is now host-bound.
    assert '"5433:5432"' not in compose_text

    # ------------------------------------------------------------------
    # The default: compose's ${VAR:-default} rule on the test-db entry
    # ------------------------------------------------------------------
    test_db_entry = _ports_entries(_service_block(compose_text, "test-db"))[0]
    assert _compose_substitute(test_db_entry, {}) == "127.0.0.1:5433:5432"
    assert _compose_substitute(test_db_entry, {"TEST_DB_BIND_HOST": ""}) == (
        "127.0.0.1:5433:5432"
    )
    assert (
        _compose_substitute(test_db_entry, {"TEST_DB_BIND_HOST": "0.0.0.0"})
        == "0.0.0.0:5433:5432"
    )

    # ------------------------------------------------------------------
    # .env.example names the variable
    # ------------------------------------------------------------------
    env_example_lines = (
        (_REPO_ROOT / ".env.example").read_text(encoding="utf-8").splitlines()
    )
    assert "TEST_DB_BIND_HOST=127.0.0.1" in env_example_lines

    # ------------------------------------------------------------------
    # README says the test-db host port is on loopback only
    # ------------------------------------------------------------------
    readme_text = " ".join(
        (_REPO_ROOT / "README.md").read_text(encoding="utf-8").split()
    )
    assert "(`test-db`, host port 5433 on loopback only, no volume)" in readme_text

    # ------------------------------------------------------------------
    # run_tests.sh still reaches the test database on localhost:5433
    # ------------------------------------------------------------------
    run_tests_lines = (
        (_REPO_ROOT / "backend" / "run_tests.sh")
        .read_text(encoding="utf-8")
        .splitlines()
    )
    assert 'export DB_HOST="localhost"' in run_tests_lines
    assert "TEST_DB_PORT=5433" in run_tests_lines
