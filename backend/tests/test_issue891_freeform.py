"""Proving test for issue #891: docker-compose.yml passes the egress, ingest,
OData-feed and worker/retention knobs to the backend and worker services,
.env.example documents every one of them, and the compose defaults reproduce
today's built-in behaviour (call-time readers and import-time constants)."""

import importlib
import os
import re
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import ModuleType

# name -> default value in the compose file, per service
COMPOSE_DEFAULTS = {
    # backend
    "EGRESS_POLICY": "",
    "EGRESS_ALLOWED_HOSTS": "",
    "INGEST_MAX_ROWS_PER_RUN": "50000",
    "FEED_EXTERNAL_BASE_URL": "",
    "FEED_TRUST_FORWARDED_HEADERS": "false",
    "FEED_PAGE_SIZE": "1000",
    "FEED_TOP_MAX": "5000",
    "FEED_METADATA_MAX_AGE": "300",
    # worker
    "WORKER_STALE_SEQUENCE_RUN_SECONDS": "7200",
    "WORKER_STALE_SWEEP_SECONDS": "900",
    "WORKER_STRANDED_SCHEDULED_SECONDS": "1800",
    "RETENTION_SWEEP_INTERVAL_HOURS": "24",
}

BACKEND_ENTRIES = frozenset(
    {
        "EGRESS_POLICY",
        "EGRESS_ALLOWED_HOSTS",
        "INGEST_MAX_ROWS_PER_RUN",
        "FEED_EXTERNAL_BASE_URL",
        "FEED_TRUST_FORWARDED_HEADERS",
        "FEED_PAGE_SIZE",
        "FEED_TOP_MAX",
        "FEED_METADATA_MAX_AGE",
    }
)
WORKER_ENTRIES = frozenset(
    {
        "WORKER_STALE_SEQUENCE_RUN_SECONDS",
        "WORKER_STALE_SWEEP_SECONDS",
        "WORKER_STRANDED_SCHEDULED_SECONDS",
        "RETENTION_SWEEP_INTERVAL_HOURS",
        "EGRESS_POLICY",
        "EGRESS_ALLOWED_HOSTS",
        "INGEST_MAX_ROWS_PER_RUN",
    }
)

# read at call time; the import-time constants are checked separately
CALL_TIME_READERS = frozenset(
    {
        "FEED_PAGE_SIZE",
        "FEED_TOP_MAX",
        "FEED_METADATA_MAX_AGE",
        "INGEST_MAX_ROWS_PER_RUN",
        "EGRESS_POLICY",
        "EGRESS_ALLOWED_HOSTS",
    }
)
IMPORT_TIME_CONSTANTS = frozenset(
    {
        "WORKER_STALE_SEQUENCE_RUN_SECONDS",
        "WORKER_STALE_SWEEP_SECONDS",
        "WORKER_STRANDED_SCHEDULED_SECONDS",
        "RETENTION_SWEEP_INTERVAL_HOURS",
    }
)

# the modules that read the IMPORT_TIME_CONSTANTS variables at import
IMPORT_TIME_MODULES = ("app.worker.loop", "app.retention.service")


def _service_lines(compose_text: str, service: str) -> list[str]:
    """Return the raw lines of a service block under `services:`.

    Minimal indentation-based scan (no YAML library): the block starts at the
    2-space-indented `<service>:` key and ends at the next 2-space key (or a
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


def _environment_entries(service_lines: list[str]) -> dict[str, str]:
    """Map env-var name -> raw value inside the service's `environment:` block.

    Only a line at the block's entry indent (the indent of its first entry)
    starts an entry: lines indented deeper than that are block-scalar
    continuations of the previous value, never entries of their own.
    """
    entries: dict[str, str] = {}
    in_environment = False
    entry_indent: int | None = None
    for line in service_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= 4:
            in_environment = indent == 4 and stripped == "environment:"
            entry_indent = None
            continue
        if not in_environment:
            continue
        if entry_indent is None:
            entry_indent = indent
        if indent != entry_indent:
            continue
        if ":" in stripped:
            name, _, value = stripped.partition(":")
            entries[name.strip()] = value.strip()
    return entries


@contextmanager
def _fresh_modules(module_names: tuple[str, ...]) -> Iterator[dict[str, ModuleType]]:
    """Import the named modules from scratch, so their module-level values are
    computed against the current environment, not against whatever an earlier
    import cached.

    The previous sys.modules entries and the parent packages' attributes are
    restored on exit, leaving the interpreter state as the test found it.
    """
    saved_modules: dict[str, ModuleType] = {}
    saved_attrs: dict[str, tuple[object, bool]] = {}
    for name in module_names:
        parent_name, _, child = name.rpartition(".")
        parent = sys.modules.get(parent_name)
        saved_attrs[name] = (
            getattr(parent, child, None) if parent is not None else None,
            parent is not None and hasattr(parent, child),
        )
        if name in sys.modules:
            saved_modules[name] = sys.modules.pop(name)
    try:
        yield {name: importlib.import_module(name) for name in module_names}
    finally:
        for name, module in saved_modules.items():
            sys.modules[name] = module
        for name in module_names:
            if name not in saved_modules:
                sys.modules.pop(name, None)
        for name in module_names:
            parent_name, _, child = name.rpartition(".")
            parent = sys.modules.get(parent_name)
            if parent is None:
                continue
            attr, had_attr = saved_attrs[name]
            if had_attr:
                setattr(parent, child, attr)
            elif hasattr(parent, child):
                delattr(parent, child)


def test_issue891_freeform(monkeypatch):
    repo_root = Path(__file__).resolve().parents[2]
    compose_text = (repo_root / "docker-compose.yml").read_text(encoding="utf-8")
    env_example_text = (repo_root / ".env.example").read_text(encoding="utf-8")

    # 1. Compose: every named entry exists, exactly as NAME: ${NAME:-default},
    #    in each service the criterion names
    for service, names in (("backend", BACKEND_ENTRIES), ("worker", WORKER_ENTRIES)):
        entries = _environment_entries(_service_lines(compose_text, service))
        for name in sorted(names):
            expected = f"${{{name}:-{COMPOSE_DEFAULTS[name]}}}"
            assert entries.get(name) == expected, (
                f"{service} environment must carry exactly {name}: {expected!r},"
                f" got {entries.get(name)!r}"
            )

    # The indentation scan must not read a block-scalar continuation as an
    # entry: the continuation lines of a folded or literal value are indented
    # under it and may carry any text, entry-shaped or not.
    block_scalar_probe = (
        "services:\n"
        "  probe:\n"
        "    environment:\n"
        "      BLOCK: >-\n"
        "        EGRESS_POLICY: forged-by-a-continuation\n"
        "        plain continuation: still not an entry\n"
        "      REAL_ENTRY: ${REAL_ENTRY:-x}\n"
        "    depends_on:\n"
        "      db:\n"
        "        condition: service_healthy\n"
    )
    assert _environment_entries(_service_lines(block_scalar_probe, "probe")) == {
        "BLOCK": ">-",
        "REAL_ENTRY": "${REAL_ENTRY:-x}",
    }

    # 2. .env.example: every name appears as a NAME= line
    documented: set[str] = set()
    for line in env_example_text.splitlines():
        match = re.match(r"^([A-Z][A-Z0-9_]*)=", line)
        if match:
            documented.add(match.group(1))
    missing = set(COMPOSE_DEFAULTS) - documented
    assert not missing, f"missing a NAME= line in .env.example: {sorted(missing)}"

    # 3. The compose defaults are today's behaviour: with each default set, the
    #    call-time readers return what they return with the variable unset
    for name in sorted(CALL_TIME_READERS):
        monkeypatch.delenv(name, raising=False)

    from app.api import feed_odata
    from app.egress import policy
    from app.ingest import service as ingest_service

    page_size_unset = feed_odata._page_size()
    top_max_unset = feed_odata._feed_top_max()
    metadata_max_age_unset = feed_odata._metadata_max_age()
    max_rows_unset = ingest_service._max_rows_per_run()
    strict_unset = policy._is_strict()
    allowed_hosts_unset = policy._allowed_hosts()

    for name in sorted(CALL_TIME_READERS):
        monkeypatch.setenv(name, COMPOSE_DEFAULTS[name])

    assert feed_odata._page_size() == page_size_unset
    assert feed_odata._feed_top_max() == top_max_unset
    assert feed_odata._metadata_max_age() == metadata_max_age_unset
    assert ingest_service._max_rows_per_run() == max_rows_unset
    assert policy._is_strict() == strict_unset
    assert policy._allowed_hosts() == allowed_hosts_unset

    # 4. The import-time constants equal the compose defaults with the
    #    variables unset. They are snapshots taken at import, so the proof
    #    imports the modules only after unsetting them — a module cached by
    #    an earlier import still carries the value the environment had then.
    for name in sorted(IMPORT_TIME_CONSTANTS):
        monkeypatch.delenv(name, raising=False)

    # The snapshot is taken at import: imported while the variable holds a
    # non-default value, the module carries exactly that value. The env is
    # managed by hand here — a later monkeypatch.delenv would make the probe
    # value the state monkeypatch restores after the test.
    probe_var = "WORKER_STALE_SEQUENCE_RUN_SECONDS"
    saved_probe = os.environ.get(probe_var)
    os.environ[probe_var] = "111"
    try:
        with _fresh_modules(("app.worker.loop",)) as warmed:
            assert warmed["app.worker.loop"].STALE_SEQUENCE_RUN_SECONDS == 111
    finally:
        if saved_probe is None:
            os.environ.pop(probe_var, None)
        else:
            os.environ[probe_var] = saved_probe

    with _fresh_modules(IMPORT_TIME_MODULES) as fresh:
        worker_loop = fresh["app.worker.loop"]
        retention_service = fresh["app.retention.service"]
        # the constants are checked against the module objects currently
        # registered in sys.modules, not a reference held from before the purge
        assert sys.modules["app.worker.loop"] is worker_loop
        assert sys.modules["app.retention.service"] is retention_service
        assert (
            int(COMPOSE_DEFAULTS["WORKER_STALE_SEQUENCE_RUN_SECONDS"])
            == worker_loop.STALE_SEQUENCE_RUN_SECONDS
        )
        assert (
            int(COMPOSE_DEFAULTS["WORKER_STALE_SWEEP_SECONDS"])
            == worker_loop.STALE_SWEEP_SECONDS
        )
        assert (
            int(COMPOSE_DEFAULTS["WORKER_STRANDED_SCHEDULED_SECONDS"])
            == worker_loop.STRANDED_SCHEDULED_SECONDS
        )
        assert (
            int(COMPOSE_DEFAULTS["RETENTION_SWEEP_INTERVAL_HOURS"])
            == retention_service.SWEEP_INTERVAL_HOURS
        )
