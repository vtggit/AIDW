"""Proving test for Issue #1355 — bounds on the process-validation delta."""

from app.db.connection import get_cursor

_DEF_ID = "vtest1355-def-1"
_UNKNOWN_ID = "vtest1355-unknown"

_NEW_STEP_KEY = "k" + "a" * 254
_NEW_FLOW_KEY = "k" + "b" * 254


def _seed_process():
    """Seed a process definition with start, service, gateway, and end steps."""
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO process_definitions (id, name, process_key, version) "
            "VALUES (%s, %s, %s, %s)",
            (_DEF_ID, "Validate Limits Test", "proc_validate_limits_test", "1"),
        )

        steps = [
            ("v1355-start", "Start", "start_1", 0, "start", None),
            ("v1355-svc", "Do Work", "svc_1", 1, "service", "${approve}"),
            ("v1355-gw", "Choose", "gw_1", 2, "gateway", None),
            ("v1355-end-a", "Approved", "end_a", 3, "end", None),
            ("v1355-end-b", "Rejected", "end_b", 4, "end", None),
        ]
        for sid, name, key, ordinal, stype, impl in steps:
            cur.execute(
                "INSERT INTO process_steps "
                "(id, name, step_key, ordinal, step_type, service_impl, process_definition_id) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                (sid, name, key, ordinal, stype, impl, _DEF_ID),
            )

        flows = [
            ("v1355-f1", "f1", "f1", "start_1", "svc_1", None, False),
            ("v1355-f2", "f2", "f2", "svc_1", "gw_1", None, False),
            ("v1355-f3", "f3", "f3", "gw_1", "end_a", None, True),
            ("v1355-f4", "f4", "f4", "gw_1", "end_b", "${rejected}", False),
        ]
        for fid, name, key, src, tgt, cond, default in flows:
            cur.execute(
                "INSERT INTO sequence_flows "
                "(id, name, flow_key, source_step, target_step, condition_expression, is_default, process_definition_id) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                (fid, name, key, src, tgt, cond, default, _DEF_ID),
            )


def _row_counts():
    """Return current row counts for process_steps and sequence_flows."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS step_count FROM process_steps WHERE process_definition_id = %s",
            (_DEF_ID,),
        )
        step_count = cur.fetchone()["step_count"]

        cur.execute(
            "SELECT COUNT(*) AS flow_count FROM sequence_flows WHERE process_definition_id = %s",
            (_DEF_ID,),
        )
        flow_count = cur.fetchone()["flow_count"]
    return step_count, flow_count


def _at_limit_payload():
    """A delta sitting exactly on every limit, and still a valid process."""
    return {
        "add_steps": [
            {
                "step_key": _NEW_STEP_KEY,
                "name": "n" * 255,
                "ordinal": 5,
                "step_type": "service",
                "service_impl": "${" + "x" * 252 + "}",
                "candidate_groups": [f"group-{i}" for i in range(31)] + ["c" * 255],
                "form_key": "f" * 255,
            }
        ],
        "add_flows": [
            {
                "flow_key": _NEW_FLOW_KEY,
                "source_step": "svc_1",
                "target_step": _NEW_STEP_KEY,
                "condition_expression": "c" * 255,
            },
            {
                "flow_key": "new_out",
                "source_step": _NEW_STEP_KEY,
                "target_step": "end_a",
            },
        ],
        "remove_step_keys": ["r" * 255] + [f"missing-step-{i}" for i in range(199)],
        "remove_flow_keys": ["r" * 255] + [f"missing-flow-{i}" for i in range(199)],
    }


def _post(client, user_headers, payload, definition_id=_DEF_ID):
    return client.post(
        f"/api/process-definitions/{definition_id}/validate",
        headers=user_headers,
        json=payload,
    )


def _assert_validation_error(resp, field):
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["detail"] == "Request validation failed."
    assert any(
        error.get("field") == field for error in body["errors"]
    ), f"expected an errors entry with field {field!r}, got {body['errors']!r}"


def test_issue1355_freeform(client, user_headers):
    _seed_process()
    assert _row_counts() == (5, 4)

    # ---- Within the limits: every text at 255, 32 candidate groups, 200 removals.
    resp = _post(client, user_headers, _at_limit_payload())
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["valid"] is True
    assert f'id="{_NEW_STEP_KEY}"' in body["bpmn_xml"]

    # ---- Each text one character over its limit, one at a time.
    over_limit_texts = [
        (
            lambda p: p["add_steps"][0].__setitem__("step_key", "k" + "a" * 255),
            "body.add_steps.0.step_key",
        ),
        (
            lambda p: p["add_steps"][0].__setitem__("name", "n" * 256),
            "body.add_steps.0.name",
        ),
        (
            lambda p: p["add_steps"][0].__setitem__("step_type", "s" * 256),
            "body.add_steps.0.step_type",
        ),
        (
            lambda p: p["add_steps"][0].__setitem__(
                "service_impl", "${" + "x" * 253 + "}"
            ),
            "body.add_steps.0.service_impl",
        ),
        (
            lambda p: p["add_steps"][0]["candidate_groups"].__setitem__(31, "c" * 256),
            "body.add_steps.0.candidate_groups.31",
        ),
        (
            lambda p: p["add_steps"][0].__setitem__("form_key", "f" * 256),
            "body.add_steps.0.form_key",
        ),
        (
            lambda p: p["add_flows"][0].__setitem__("flow_key", "k" + "b" * 255),
            "body.add_flows.0.flow_key",
        ),
        (
            lambda p: p["add_flows"][0].__setitem__("condition_expression", "c" * 256),
            "body.add_flows.0.condition_expression",
        ),
        (
            lambda p: p["add_flows"][0].__setitem__("source_step", "s" * 256),
            "body.add_flows.0.source_step",
        ),
        (
            lambda p: p["add_flows"][0].__setitem__("target_step", "t" * 256),
            "body.add_flows.0.target_step",
        ),
        (
            lambda p: p["remove_step_keys"].__setitem__(0, "r" * 256),
            "body.remove_step_keys.0",
        ),
        (
            lambda p: p["remove_flow_keys"].__setitem__(0, "r" * 256),
            "body.remove_flow_keys.0",
        ),
    ]
    for mutate, field in over_limit_texts:
        payload = _at_limit_payload()
        mutate(payload)
        _assert_validation_error(_post(client, user_headers, payload), field)

    # ---- Each list one entry over its limit.
    payload = _at_limit_payload()
    payload["add_steps"][0]["candidate_groups"] = [f"group-{i}" for i in range(33)]
    _assert_validation_error(
        _post(client, user_headers, payload),
        "body.add_steps.0.candidate_groups",
    )

    payload = _at_limit_payload()
    payload["remove_step_keys"] = [f"missing-step-{i}" for i in range(201)]
    _assert_validation_error(
        _post(client, user_headers, payload), "body.remove_step_keys"
    )

    payload = _at_limit_payload()
    payload["remove_flow_keys"] = [f"missing-flow-{i}" for i in range(201)]
    _assert_validation_error(
        _post(client, user_headers, payload), "body.remove_flow_keys"
    )

    payload = _at_limit_payload()
    payload["add_steps"] = [
        {"step_key": f"extra_{i}", "ordinal": i, "step_type": "user"}
        for i in range(201)
    ]
    _assert_validation_error(_post(client, user_headers, payload), "body.add_steps")

    payload = _at_limit_payload()
    payload["add_flows"] = [
        {
            "flow_key": f"extra_flow_{i}",
            "source_step": "start_1",
            "target_step": "end_a",
        }
        for i in range(201)
    ]
    _assert_validation_error(_post(client, user_headers, payload), "body.add_flows")

    # ---- The combined cap: each list within its own limit, together over 200.
    combined = {
        "add_steps": [
            {"step_key": f"combo_step_{i}", "ordinal": i, "step_type": "user"}
            for i in range(150)
        ],
        "add_flows": [
            {
                "flow_key": f"combo_flow_{i}",
                "source_step": "start_1",
                "target_step": "end_a",
            }
            for i in range(51)
        ],
    }
    resp = _post(client, user_headers, combined)
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"] == "Delta too large: 201 additions (limit is 200)"

    # ---- Removals: the seeded XML holds both, a removal drops both.
    resp = _post(client, user_headers, {})
    assert resp.status_code == 200, resp.text
    assert resp.json()["valid"] is True
    assert 'id="end_b"' in resp.json()["bpmn_xml"]
    assert 'id="f4"' in resp.json()["bpmn_xml"]

    resp = _post(
        client,
        user_headers,
        {"remove_step_keys": ["end_b"], "remove_flow_keys": ["f4"]},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["valid"] is True
    assert 'id="end_b"' not in resp.json()["bpmn_xml"]
    assert 'id="f4"' not in resp.json()["bpmn_xml"]

    # ---- The other answers: unknown definition, and no token.
    resp = _post(
        client,
        user_headers,
        {"add_steps": [{"step_key": "extra_1", "ordinal": 5, "step_type": "user"}]},
        definition_id=_UNKNOWN_ID,
    )
    assert resp.status_code == 404, resp.text
    assert resp.json()["detail"] == "process definition not found"

    resp = client.post(f"/api/process-definitions/{_DEF_ID}/validate", json={})
    assert resp.status_code == 401, resp.text

    # ---- Nothing was stored: still the seeded five steps and four flows.
    assert _row_counts() == (5, 4)
