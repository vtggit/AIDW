"""The capability record gains a third, suppression entry.

The record is loaded the same way as in the earlier capability-record
proof, including the duplicate-key-rejecting loader. The first two
entries are unchanged, the third carries exactly the suppression fields
and values, its ``proof`` names a top-level test in ``backend/tests``,
and its mutation ``target`` resolves to a callable.
"""

import importlib

from test_issue716_freeform import (
    BACKEND_ROOT,
    CONFIG_PATH,
    _load_rejecting_duplicate_keys,
    _top_level_test_function_names,
    yaml,
)

_EXPECTED_FIRST_TWO = [
    {
        "id": "gdpr_erasure_execution",
        "markers": ["gdpr"],
        "status": "shipped",
        "proof": "tests/test_erasure_executor.py::test_erasure_end_to_end",
        "mutation": {
            "target": "app.governance.executor:execute_deletion",
            "returns": False,
        },
    },
    {
        "id": "gdpr_retention_sweep",
        "markers": ["gdpr"],
        "status": "shipped",
        "proof": (
            "tests/test_retention_sweep.py"
            "::test_class_scoped_purge_deletes_only_past_cutoff"
        ),
        "mutation": {
            "target": "app.retention.service:_do_sweep",
            "returns": None,
        },
    },
]

_EXPECTED_THIRD = {
    "id": "gdpr_erasure_suppression",
    "markers": ["suppression"],
    "status": "shipped",
    "proof": (
        "tests/test_dashboard_item_series.py" "::test_dashboard_item_series_series"
    ),
    "mutation": {
        "target": "app.dashboard.data_service:subject_key_hash",
        "returns": None,
    },
}


def test_issue1299_freeform():
    assert CONFIG_PATH.is_file(), f"missing capability record: {CONFIG_PATH}"
    raw_text = CONFIG_PATH.read_text(encoding="utf-8")
    document = yaml.safe_load(raw_text)

    # Duplicate YAML keys are invisible to loaded-dict checks, so the
    # record must also load cleanly under a duplicate-key-rejecting loader.
    _load_rejecting_duplicate_keys(raw_text)

    assert isinstance(document, dict), f"record is not a mapping: {document!r}"
    capabilities = document.get("capabilities")
    assert isinstance(
        capabilities, list
    ), f"record has no 'capabilities' list: {document!r}"
    assert len(capabilities) == 3, (
        f"record must hold exactly three entries, got {len(capabilities)}: "
        f"{capabilities!r}"
    )

    # The first two entries are unchanged.
    assert (
        capabilities[:2] == _EXPECTED_FIRST_TWO
    ), f"first two entries must be unchanged, got: {capabilities[:2]!r}"
    expected_returns = {
        "gdpr_erasure_execution": False,
        "gdpr_retention_sweep": None,
    }
    for entry in capabilities[:2]:
        assert entry["mutation"]["returns"] is expected_returns[entry["id"]], (
            f"{entry['id']} mutation.returns must be exactly "
            f"{expected_returns[entry['id']]!r}, "
            f"got {entry['mutation']['returns']!r}"
        )

    # The third entry has exactly these fields and values.
    third = capabilities[2]
    assert (
        third == _EXPECTED_THIRD
    ), f"third entry must be exactly the suppression entry, got: {third!r}"
    assert set(third) == {"id", "markers", "status", "proof", "mutation"}
    assert set(third["mutation"]) == {"target", "returns"}
    assert third["mutation"]["returns"] is None, (
        f"third entry mutation.returns must be exactly None, "
        f"got {third['mutation']['returns']!r} "
        f"({type(third['mutation']['returns']).__name__})"
    )

    # Its proof names a top-level test in backend/tests.
    file_path, _, function_name = third["proof"].partition("::")
    assert function_name, f"proof is not a 'path::function' nodeid: {third['proof']!r}"
    test_file = BACKEND_ROOT / file_path
    assert test_file.is_file(), f"proof file missing from backend: {test_file}"
    assert test_file.is_relative_to(
        BACKEND_ROOT / "tests"
    ), f"proof must name a test under backend/tests: {third['proof']!r}"
    assert (
        test_file.name.startswith("test_") and test_file.suffix == ".py"
    ), f"proof file is not a pytest test module: {test_file}"
    assert function_name in _top_level_test_function_names(
        test_file
    ), f"proof names no existing top-level test function: {third['proof']!r}"

    # Its target resolves to a callable.
    target = third["mutation"]["target"]
    module_name, _, attribute_name = target.partition(":")
    assert attribute_name, f"mutation target is not 'module:attr': {target!r}"
    module = importlib.import_module(module_name)
    assert callable(
        getattr(module, attribute_name)
    ), f"mutation target is not a callable: {target!r}"
