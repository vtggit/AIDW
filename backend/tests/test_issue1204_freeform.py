"""Proof for issue #1204 — a sequence's steps set as one ordered list."""

import uuid
from datetime import datetime

from app.db.connection import get_cursor
from app.models.sequence_steps import SequenceStepResponse
from app.services.sequence_execution_service import execute_sequence_run

_STEP_KEYS = {
    "order_index",
    "id",
    "name",
    "sequence_id",
    "pipeline_id",
    "label",
    "created_at",
    "updated_at",
}


def _check_steps(body, sequence_id):
    """Assert a whole-list body is exactly list[SequenceStepResponse], in order."""
    assert isinstance(body, list), body
    for position, step in enumerate(body):
        assert isinstance(step, dict), step
        assert set(step) == _STEP_KEYS, step
        validated = SequenceStepResponse.model_validate(step)
        assert validated.id == step["id"]
        assert isinstance(step["id"], str) and step["id"]
        assert isinstance(step["name"], str) and step["name"]
        assert step["sequence_id"] == sequence_id, step
        assert isinstance(step["pipeline_id"], str) and step["pipeline_id"], step
        assert step["label"] is None or isinstance(step["label"], str), step
        assert (
            type(step["order_index"]) is int and step["order_index"] == position
        ), step
        for key in ("created_at", "updated_at"):
            assert isinstance(step[key], str), step
            parsed = datetime.fromisoformat(step[key])
            assert parsed.tzinfo is not None, step


def _get_steps(client, headers, sequence_id):
    resp = client.get(f"/api/load-sequences/{sequence_id}/steps", headers=headers)
    assert resp.status_code == 200, resp.text
    _check_steps(resp.json(), sequence_id)
    return resp.json()


def _audit_rows(entity_id):
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor, detail FROM audit_logs "
            "WHERE entity_type = 'load_sequences' AND entity_id = %s "
            "ORDER BY created_at, id",
            (entity_id,),
        )
        return [(r["action"], r["actor"], r["detail"]) for r in cur.fetchall()]


def _assert_unchanged(
    client, admin_headers, sequence_id, expected_steps, expected_audit
):
    assert _get_steps(client, admin_headers, sequence_id) == expected_steps
    assert _audit_rows(sequence_id) == expected_audit


def test_issue1204_freeform(client, admin_headers, user_headers, monkeypatch):
    # The whole-list routes answer as list[SequenceStepResponse].
    spec = client.app.openapi()
    steps_path = spec["paths"]["/api/load-sequences/{sequence_id}/steps"]
    for method in ("get", "put"):
        schema = steps_path[method]["responses"]["200"]["content"]["application/json"][
            "schema"
        ]
        assert schema["type"] == "array", schema
        assert schema["items"]["$ref"].endswith("SequenceStepResponse"), schema
    assert set(spec["components"]["schemas"]["SequenceStepResponse"]["properties"]) == (
        _STEP_KEYS
    )

    def _create_sequence(name):
        resp = client.post(
            "/api/load-sequences", json={"name": name}, headers=admin_headers
        )
        assert resp.status_code == 201, resp.text
        return resp.json()["id"]

    def _create_pipeline(name):
        resp = client.post("/api/pipelines", json={"name": name}, headers=admin_headers)
        assert resp.status_code == 201, resp.text
        return resp.json()["id"]

    sequence_id = _create_sequence("Seq One")
    other_sequence_id = _create_sequence("Seq Two")
    pipeline_alpha = _create_pipeline("PipeAlpha")
    pipeline_beta = _create_pipeline("PipeBeta")
    pipeline_gamma = _create_pipeline("PipeGamma")

    # Empty list, read by an admin and by a user; no sign-in is refused.
    assert _get_steps(client, admin_headers, sequence_id) == []
    assert _get_steps(client, user_headers, sequence_id) == []
    assert client.get(f"/api/load-sequences/{sequence_id}/steps").status_code == 401

    # A list of two pipelines, set and read back in order.
    resp = client.put(
        f"/api/load-sequences/{sequence_id}/steps",
        json={
            "steps": [{"pipeline_id": pipeline_alpha}, {"pipeline_id": pipeline_beta}]
        },
        headers=admin_headers,
    )
    assert resp.status_code == 200, resp.text
    _check_steps(resp.json(), sequence_id)
    first = resp.json()
    assert [s["pipeline_id"] for s in first] == [pipeline_alpha, pipeline_beta]
    assert [s["name"] for s in first] == ["PipeAlpha", "PipeBeta"]
    assert [s["order_index"] for s in first] == [0, 1]
    assert all(s["label"] is None for s in first)
    assert _get_steps(client, admin_headers, sequence_id) == first
    assert _audit_rows(sequence_id) == [
        ("create", "admin", None),
        ("update", "admin", "steps: PipeAlpha, PipeBeta"),
    ]

    # The other sequence gets a step of its own, for the cross-sequence refusal.
    resp = client.put(
        f"/api/load-sequences/{other_sequence_id}/steps",
        json={"steps": [{"pipeline_id": pipeline_alpha}]},
        headers=admin_headers,
    )
    assert resp.status_code == 200, resp.text
    _check_steps(resp.json(), other_sequence_id)
    other_step_id = resp.json()[0]["id"]

    # Swap the two, with a third pipeline in between, keeping a label set in
    # the database on the Alpha step.
    with get_cursor() as cur:
        cur.execute(
            "UPDATE sequence_steps SET label = %s WHERE id = %s",
            ("LabelAlpha", first[0]["id"]),
        )
    resp = client.put(
        f"/api/load-sequences/{sequence_id}/steps",
        json={
            "steps": [
                {"id": first[1]["id"]},
                {"pipeline_id": pipeline_gamma},
                {"id": first[0]["id"]},
            ]
        },
        headers=admin_headers,
    )
    assert resp.status_code == 200, resp.text
    _check_steps(resp.json(), sequence_id)
    swapped = resp.json()
    assert [s["order_index"] for s in swapped] == [0, 1, 2]
    assert [s["pipeline_id"] for s in swapped] == [
        pipeline_beta,
        pipeline_gamma,
        pipeline_alpha,
    ]
    assert [s["name"] for s in swapped] == ["PipeBeta", "PipeGamma", "PipeAlpha"]
    assert swapped[0]["id"] == first[1]["id"]
    assert swapped[2]["id"] == first[0]["id"]
    assert swapped[2]["label"] == "LabelAlpha"
    assert swapped[0]["label"] is None and swapped[1]["label"] is None
    assert _audit_rows(sequence_id)[-1] == (
        "update",
        "admin",
        "steps: PipeBeta, PipeGamma, LabelAlpha",
    )

    bpmn = client.get(f"/api/load-sequences/{sequence_id}/bpmn", headers=user_headers)
    assert bpmn.status_code == 200, bpmn.text
    bpmn_xml = bpmn.json()["bpmn_xml"]
    assert (
        bpmn_xml.index("PipeBeta")
        < bpmn_xml.index("PipeGamma")
        < bpmn_xml.index("LabelAlpha")
    )

    # Every refused list leaves the steps and the audit exactly as they were.
    expected_steps = _get_steps(client, admin_headers, sequence_id)
    expected_audit = _audit_rows(sequence_id)

    def _refused(body, detail=None):
        resp = client.put(
            f"/api/load-sequences/{sequence_id}/steps",
            json=body,
            headers=admin_headers,
        )
        assert resp.status_code == 422, resp.text
        if detail is not None:
            assert resp.json()["detail"] == detail, resp.text
        _assert_unchanged(
            client, admin_headers, sequence_id, expected_steps, expected_audit
        )
        return resp

    _refused(
        {"steps": [{"id": other_step_id}]},
        f"Step '{other_step_id}' is not a step of this load sequence.",
    )
    unknown_step = f"unknown-step-{uuid.uuid4().hex[:8]}"
    _refused(
        {"steps": [{"id": unknown_step}]},
        f"Step '{unknown_step}' is not a step of this load sequence.",
    )
    _refused(
        {"steps": [{"id": swapped[0]["id"]}, {"id": swapped[0]["id"]}]},
        f"Step '{swapped[0]['id']}' is in the list twice.",
    )
    unknown_pipeline = f"unknown-pipeline-{uuid.uuid4().hex[:8]}"
    _refused(
        {"steps": [{"pipeline_id": pipeline_alpha}, {"pipeline_id": unknown_pipeline}]},
        f"Pipeline '{unknown_pipeline}' not found.",
    )
    assert (
        "not both"
        in _refused(
            {"steps": [{"id": swapped[0]["id"], "pipeline_id": pipeline_alpha}]}
        ).text
    )
    assert "not both" in _refused({"steps": [{}]}).text
    _refused({"steps": [{"pipeline_id": pipeline_alpha}] * 201})

    # Unknown sequence: 404 on both requests.
    unknown_sequence = f"unknown-seq-{uuid.uuid4().hex[:8]}"
    resp = client.get(
        f"/api/load-sequences/{unknown_sequence}/steps", headers=admin_headers
    )
    assert resp.status_code == 404, resp.text
    assert resp.json()["detail"] == f"LoadSequence '{unknown_sequence}' not found."
    resp = client.put(
        f"/api/load-sequences/{unknown_sequence}/steps",
        json={"steps": []},
        headers=admin_headers,
    )
    assert resp.status_code == 404, resp.text
    assert resp.json()["detail"] == f"LoadSequence '{unknown_sequence}' not found."

    # Admin-only PUT: a user gets 403, no sign-in is refused.
    assert (
        client.put(
            f"/api/load-sequences/{sequence_id}/steps",
            json={"steps": []},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert client.put(
        f"/api/load-sequences/{sequence_id}/steps", json={"steps": []}
    ).status_code in (401, 403)
    _assert_unchanged(
        client, admin_headers, sequence_id, expected_steps, expected_audit
    )

    # A run loads the three pipelines in the new order; a PUT from inside
    # each load is refused while the run is running.
    run_resp = client.post(
        "/api/sequence-runs",
        json={"name": "Run One", "sequence_id": sequence_id, "status": "pending"},
        headers=admin_headers,
    )
    assert run_resp.status_code == 201, run_resp.text
    run_id = run_resp.json()["id"]

    loaded = []
    inside_puts = []

    def _fake_start_run(pipeline_id):
        loaded.append(pipeline_id)
        inside_puts.append(
            client.put(
                f"/api/load-sequences/{sequence_id}/steps",
                json={"steps": []},
                headers=admin_headers,
            )
        )
        return {"status": "succeeded"}

    monkeypatch.setattr("app.ingest.service.start_run", _fake_start_run)
    result = execute_sequence_run(run_id)
    assert loaded == [pipeline_beta, pipeline_gamma, pipeline_alpha]
    assert len(inside_puts) == 3
    for inside in inside_puts:
        assert inside.status_code == 409, inside.text
        assert inside.json()["detail"] == (
            "This load sequence is running. Change its steps once the run has ended."
        )
    assert result["status"] == "completed"
    assert [s["name"] for s in result["steps"]] == [
        "PipeBeta",
        "PipeGamma",
        "PipeAlpha",
    ]
    assert _get_steps(client, admin_headers, sequence_id) == expected_steps

    # One kept step removes the other two; the run history keeps all three
    # names, with the removed steps' step_id now null.
    resp = client.put(
        f"/api/load-sequences/{sequence_id}/steps",
        json={"steps": [{"id": swapped[0]["id"]}]},
        headers=admin_headers,
    )
    assert resp.status_code == 200, resp.text
    _check_steps(resp.json(), sequence_id)
    assert [s["id"] for s in resp.json()] == [swapped[0]["id"]]
    assert resp.json()[0]["order_index"] == 0
    assert _audit_rows(sequence_id)[-1] == ("update", "admin", "steps: PipeBeta")

    history = client.get(f"/api/sequence-runs/{run_id}", headers=user_headers)
    assert history.status_code == 200, history.text
    history_steps = history.json()["steps"]
    assert [s["name"] for s in history_steps] == [
        "PipeBeta",
        "PipeGamma",
        "PipeAlpha",
    ]
    assert history_steps[0]["step_id"] == swapped[0]["id"]
    assert history_steps[1]["step_id"] is None
    assert history_steps[2]["step_id"] is None

    # An empty list removes the last step; the other sequence is untouched.
    resp = client.put(
        f"/api/load-sequences/{sequence_id}/steps",
        json={"steps": []},
        headers=admin_headers,
    )
    assert resp.status_code == 200, resp.text
    _check_steps(resp.json(), sequence_id)
    assert resp.json() == []
    assert _get_steps(client, user_headers, sequence_id) == []
    assert _audit_rows(sequence_id)[-1] == ("update", "admin", "steps: none")
    assert [s["id"] for s in _get_steps(client, admin_headers, other_sequence_id)] == [
        other_step_id
    ]
