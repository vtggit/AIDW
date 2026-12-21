"""Proving test for issue #1202 — removing a pipeline.

A load sequence that still loads a pipeline, or a run of it still
loading, refuses the removal with 409 and changes nothing; a pending
run, ended runs and another pipeline's running run do not. A removal
then takes the pipeline, its delta cursor and its steps belonging to
no load sequence, leaving its runs, the rows they loaded, its load
sequences and the other pipeline's cursor behind.
"""

import uuid

from app.db.connection import get_cursor


def _create(client, headers, path, payload):
    response = client.post(path, json=payload, headers=headers)
    assert response.status_code == 201, response.text
    return response.json()


def _ids(client, headers, path):
    response = client.get(path, headers=headers)
    assert response.status_code == 200, response.text
    return {row["id"] for row in response.json()}


def _snapshot(client, headers):
    return {
        "datasets": _ids(client, headers, "/api/datasets"),
        "pipelines": _ids(client, headers, "/api/pipelines"),
        "delta_cursors": _ids(client, headers, "/api/delta-cursors"),
        "runs": _ids(client, headers, "/api/runs"),
        "ingested_records": _ids(client, headers, "/api/ingested-records"),
        "load_sequences": _ids(client, headers, "/api/load-sequences"),
        "sequence_steps": _ids(client, headers, "/api/sequence-steps"),
    }


def _insert_cursor(pipeline_id, name):
    cursor_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO delta_cursors "
            "(id, name, pipeline_id, cursor_kind, cursor_value, "
            "created_at, updated_at) VALUES (%s, %s, %s, 'timestamp', %s, "
            "NOW(), NOW())",
            (cursor_id, name, pipeline_id, "2026-01-01T00:00:00Z"),
        )
    return cursor_id


def _insert_run(pipeline_id, name, status):
    run_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO runs (id, name, pipeline_id, status, trigger, "
            "created_at, updated_at) VALUES (%s, %s, %s, %s, 'manual', "
            "NOW(), NOW())",
            (run_id, name, pipeline_id, status),
        )
    return run_id


def _insert_loaded_row(run_id, dataset_id):
    record_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO ingested_records "
            "(id, name, run_id, dataset_id, business_key, op, "
            "created_at, updated_at) VALUES (%s, %s, %s, %s, %s, 'insert', "
            "NOW(), NOW())",
            (record_id, "loaded-row", run_id, dataset_id, f"key-{record_id}"),
        )
    return record_id


def test_issue1202_freeform(client, admin_headers, user_headers):
    dataset_id = _create(client, admin_headers, "/api/datasets", {"name": "Orders"})[
        "id"
    ]
    pipeline_id = _create(
        client,
        admin_headers,
        "/api/pipelines",
        {"name": "Orders", "dataset_id": dataset_id},
    )["id"]
    other_pipeline_id = _create(
        client,
        admin_headers,
        "/api/pipelines",
        {"name": "Other", "dataset_id": dataset_id},
    )["id"]

    cursor_id = _insert_cursor(pipeline_id, "orders-cursor")
    other_cursor_id = _insert_cursor(other_pipeline_id, "other-cursor")

    succeeded_run_id = _insert_run(pipeline_id, "orders-succeeded", "succeeded")
    _insert_run(pipeline_id, "orders-failed", "failed")
    _insert_run(pipeline_id, "orders-pending", "pending")
    _insert_run(other_pipeline_id, "other-running", "running")
    loaded_id = _insert_loaded_row(succeeded_run_id, dataset_id)

    # One load sequence loads the pipeline in two steps; one step
    # belongs to no load sequence.
    nightly_id = _create(
        client, admin_headers, "/api/load-sequences", {"name": "Nightly"}
    )["id"]
    nightly_step_ids = [
        _create(
            client,
            admin_headers,
            "/api/sequence-steps",
            {
                "name": f"nightly-step-{index}",
                "sequence_id": nightly_id,
                "pipeline_id": pipeline_id,
                "order_index": index,
            },
        )["id"]
        for index in range(2)
    ]
    orphan_step_id = _create(
        client,
        admin_headers,
        "/api/sequence-steps",
        {"name": "orphan-step", "pipeline_id": pipeline_id},
    )["id"]

    before = _snapshot(client, admin_headers)
    refused = client.delete(f"/api/pipelines/{pipeline_id}", headers=admin_headers)
    assert refused.status_code == 409, refused.text
    assert (
        refused.json()["detail"]
        == "Pipeline 'Orders' is used by 1 load sequence (Nightly). "
        "Take it out of its steps first."
    )
    assert _snapshot(client, admin_headers) == before

    # The removal is admin-only: a user is refused, reads still
    # answer for that user, and no token is unauthenticated.
    assert (
        client.delete(f"/api/pipelines/{pipeline_id}", headers=user_headers).status_code
        == 403
    )
    assert client.get("/api/pipelines", headers=user_headers).status_code == 200
    assert client.get("/api/datasets", headers=user_headers).status_code == 200
    assert client.get("/api/runs", headers=user_headers).status_code == 200
    assert client.get("/api/load-sequences", headers=user_headers).status_code == 200
    assert client.get("/api/sequence-steps", headers=user_headers).status_code == 200
    assert client.delete(f"/api/pipelines/{pipeline_id}").status_code == 401
    assert client.get("/api/pipelines").status_code == 401
    assert _snapshot(client, admin_headers) == before

    # Five load sequences load the pipeline, two of them named
    # Nightly; a sixth loads only the other pipeline.
    additional_step_ids = []
    for sequence_name in ("Hourly", "Month end", "Nightly", "Yearly"):
        sequence_id = _create(
            client,
            admin_headers,
            "/api/load-sequences",
            {"name": sequence_name},
        )["id"]
        additional_step_ids.append(
            _create(
                client,
                admin_headers,
                "/api/sequence-steps",
                {
                    "name": f"{sequence_name}-step",
                    "sequence_id": sequence_id,
                    "pipeline_id": pipeline_id,
                    "order_index": 0,
                },
            )["id"]
        )
    unrelated_id = _create(
        client, admin_headers, "/api/load-sequences", {"name": "Aardvark"}
    )["id"]
    unrelated_step_id = _create(
        client,
        admin_headers,
        "/api/sequence-steps",
        {
            "name": "aardvark-step",
            "sequence_id": unrelated_id,
            "pipeline_id": other_pipeline_id,
            "order_index": 0,
        },
    )["id"]

    before_five = _snapshot(client, admin_headers)
    refused = client.delete(f"/api/pipelines/{pipeline_id}", headers=admin_headers)
    assert refused.status_code == 409, refused.text
    assert (
        refused.json()["detail"] == "Pipeline 'Orders' is used by 5 load sequences "
        "(Hourly, Month end, Nightly and 2 more). "
        "Take it out of their steps first."
    )
    assert "Aardvark" not in refused.json()["detail"]
    assert _snapshot(client, admin_headers) == before_five

    # Take the pipeline out of every load sequence's steps, leaving
    # the step belonging to no load sequence.
    for step_id in nightly_step_ids + additional_step_ids:
        response = client.delete(
            f"/api/sequence-steps/{step_id}", headers=admin_headers
        )
        assert response.status_code == 204, response.text

    # A run of the pipeline still loading refuses the removal.
    running_run_id = _insert_run(pipeline_id, "orders-running", "running")
    before_running = _snapshot(client, admin_headers)
    refused = client.delete(f"/api/pipelines/{pipeline_id}", headers=admin_headers)
    assert refused.status_code == 409, refused.text
    assert (
        refused.json()["detail"]
        == "Pipeline 'Orders' is loading now. Remove it once the load has ended."
    )
    assert _snapshot(client, admin_headers) == before_running

    # The load has ended. The ended runs, the pending run and the
    # other pipeline's running run are not in the way.
    with get_cursor() as cur:
        cur.execute(
            "UPDATE runs SET status = 'succeeded' WHERE id = %s", (running_run_id,)
        )
    before_removal = _snapshot(client, admin_headers)

    removed = client.delete(f"/api/pipelines/{pipeline_id}", headers=admin_headers)
    assert removed.status_code == 204, removed.text

    after = _snapshot(client, admin_headers)
    assert after["datasets"] == before_removal["datasets"]
    assert after["pipelines"] == before_removal["pipelines"] - {pipeline_id}
    assert after["delta_cursors"] == before_removal["delta_cursors"] - {cursor_id}
    assert after["runs"] == before_removal["runs"]
    assert after["ingested_records"] == before_removal["ingested_records"]
    assert after["load_sequences"] == before_removal["load_sequences"]
    assert after["sequence_steps"] == (
        before_removal["sequence_steps"] - {orphan_step_id}
    )
    assert other_cursor_id in after["delta_cursors"]
    assert unrelated_step_id in after["sequence_steps"]

    loaded = client.get(f"/api/ingested-records/{loaded_id}", headers=admin_headers)
    assert loaded.status_code == 200, loaded.text
    assert loaded.json()["run_id"] == succeeded_run_id

    audit = client.get("/api/audit-logs", headers=admin_headers)
    assert audit.status_code == 200, audit.text
    entries = [
        entry
        for entry in audit.json()
        if entry.get("entity_type") == "pipelines"
        and entry.get("entity_id") == pipeline_id
        and entry.get("action") == "delete"
    ]
    assert len(entries) == 1
    assert entries[0]["detail"] == "Orders"

    assert (
        client.delete(
            f"/api/pipelines/{pipeline_id}", headers=admin_headers
        ).status_code
        == 404
    )
