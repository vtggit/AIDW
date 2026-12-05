"""Proving test for issue #946 — the optional pipeline_id filter on
GET /api/runs and the optional sequence_id filter on
GET /api/sequence-runs.

Three pipelines and three load sequences are created through the API; six
runs and six sequence runs (the second run of each sequence failed) are
inserted through the repositories, interleaved in time. The filtered and
unfiltered listings, the pagination window with X-Total-Count, the
NUL-byte refusals, and the non-admin and unauthenticated refusals are
checked through the API; the fixture is deleted at the end.
"""

import time
import uuid

from app.repositories.runs_postgres_repository import RunPostgresRepository
from app.repositories.sequence_runs_postgres_repository import (
    SequenceRunPostgresRepository,
)

# Sleep between repository creates so every created_at differs: the listings
# order by created_at DESC only, and equal timestamps would order freely.
_GAP_SECONDS = 0.01

# The runs spine records success as 'succeeded'; its status check does not
# admit the sequence run vocabulary.
_PIPELINE_RUN_STATUS = "succeeded"
_SEQUENCE_RUN_STATUSES = ("completed", "failed", "completed")


def _create_entities(client, admin_headers):
    """Create the three pipelines and three load sequences through the API."""
    pipeline_ids = []
    for index in (1, 2, 3):
        resp = client.post(
            "/api/pipelines",
            json={"name": f"issue946 pipeline {index}"},
            headers=admin_headers,
        )
        assert resp.status_code == 201, resp.text
        pipeline_ids.append(resp.json()["id"])

    sequence_ids = []
    for index in (1, 2, 3):
        resp = client.post(
            "/api/load-sequences",
            json={"name": f"issue946 sequence {index}"},
            headers=admin_headers,
        )
        assert resp.status_code == 201, resp.text
        sequence_ids.append(resp.json()["id"])

    return pipeline_ids, sequence_ids


def test_issue946_freeform(client, admin_headers, user_headers):
    run_repo = RunPostgresRepository()
    sequence_run_repo = SequenceRunPostgresRepository()
    pipeline_ids: list[str] = []
    sequence_ids: list[str] = []
    created_run_ids: list[str] = []
    created_sequence_run_ids: list[str] = []
    # ids per owning entity, in creation (= time) order.
    runs_by_pipeline: dict[str, list[str]] = {}
    sequence_runs_by_sequence: dict[str, list[str]] = {}

    try:
        pipeline_ids, sequence_ids = _create_entities(client, admin_headers)

        # Interleave the creates in time: each round takes one run of each of
        # the first two pipelines and of the first two sequences, so the
        # unfiltered listings hold the entities' runs mixed together.
        for round_index in range(3):
            for owner in (
                (pipeline_ids[0], run_repo, _PIPELINE_RUN_STATUS, "pipeline"),
                (
                    sequence_ids[0],
                    sequence_run_repo,
                    _SEQUENCE_RUN_STATUSES[round_index],
                    "sequence",
                ),
                (pipeline_ids[1], run_repo, _PIPELINE_RUN_STATUS, "pipeline"),
                (
                    sequence_ids[1],
                    sequence_run_repo,
                    _SEQUENCE_RUN_STATUSES[round_index],
                    "sequence",
                ),
            ):
                owner_id, repo, status, kind = owner
                run = repo.create(
                    {
                        "name": f"issue946 {kind} run {owner_id} {round_index + 1}",
                        f"{kind}_id": owner_id,
                        "status": status,
                    }
                )
                if kind == "pipeline":
                    created_run_ids.append(run["id"])
                    runs_by_pipeline.setdefault(owner_id, []).append(run["id"])
                else:
                    created_sequence_run_ids.append(run["id"])
                    sequence_runs_by_sequence.setdefault(owner_id, []).append(run["id"])
                time.sleep(_GAP_SECONDS)

        # --- GET /api/runs?pipeline_id -------------------------------------
        unfiltered = client.get("/api/runs", headers=user_headers)
        assert unfiltered.status_code == 200, unfiltered.text
        unfiltered_ids = [row["id"] for row in unfiltered.json()]
        # Omitted: the list is unchanged — every created run, newest first.
        assert unfiltered_ids == list(reversed(created_run_ids))
        owner_of_run = {row["id"]: row["pipeline_id"] for row in unfiltered.json()}

        for pipeline_id in pipeline_ids[:2]:
            expected = list(reversed(runs_by_pipeline[pipeline_id]))
            resp = client.get(
                "/api/runs", params={"pipeline_id": pipeline_id}, headers=user_headers
            )
            assert resp.status_code == 200, resp.text
            rows = resp.json()
            filtered_ids = [row["id"] for row in rows]
            # Exactly its runs, newest first, in the unfiltered list's order.
            assert filtered_ids == expected
            assert filtered_ids == [
                run_id
                for run_id in unfiltered_ids
                if owner_of_run[run_id] == pipeline_id
            ]
            assert all(row["pipeline_id"] == pipeline_id for row in rows)

        # A pipeline with no runs, and an id no pipeline has: empty lists.
        for empty_pipeline in (pipeline_ids[2], str(uuid.uuid4())):
            resp = client.get(
                "/api/runs",
                params={"pipeline_id": empty_pipeline},
                headers=user_headers,
            )
            assert resp.status_code == 200, resp.text
            assert resp.json() == []

        resp = client.get(
            "/api/runs",
            params={"pipeline_id": "bad\x00id"},
            headers=user_headers,
        )
        assert resp.status_code == 422, resp.text
        assert "pipeline_id" in resp.json()["detail"]

        # --- GET /api/sequence-runs?sequence_id ------------------------------
        unfiltered = client.get("/api/sequence-runs", headers=user_headers)
        assert unfiltered.status_code == 200, unfiltered.text
        unfiltered_ids = [row["id"] for row in unfiltered.json()]
        assert unfiltered_ids == list(reversed(created_sequence_run_ids))
        # Omitted: the list and its header are unchanged.
        assert unfiltered.headers["X-Total-Count"] == str(len(unfiltered_ids))
        owner_of_sequence_run = {
            row["id"]: row["sequence_id"] for row in unfiltered.json()
        }

        for sequence_id in sequence_ids[:2]:
            expected = list(reversed(sequence_runs_by_sequence[sequence_id]))
            failed_run_id = sequence_runs_by_sequence[sequence_id][1]

            resp = client.get(
                "/api/sequence-runs",
                params={"sequence_id": sequence_id},
                headers=user_headers,
            )
            assert resp.status_code == 200, resp.text
            filtered_ids = [row["id"] for row in resp.json()]
            # Exactly its runs, newest first, in the unfiltered list's order.
            assert filtered_ids == expected
            assert filtered_ids == [
                run_id
                for run_id in unfiltered_ids
                if owner_of_sequence_run[run_id] == sequence_id
            ]
            assert resp.headers["X-Total-Count"] == "3"

            # The filters combine: only the failed run of this sequence.
            resp = client.get(
                "/api/sequence-runs",
                params={"sequence_id": sequence_id, "status": "failed"},
                headers=user_headers,
            )
            assert resp.status_code == 200, resp.text
            assert [row["id"] for row in resp.json()] == [failed_run_id]
            assert resp.headers["X-Total-Count"] == "1"

            # The window applies after the filter; the header counts the
            # filtered set before the window.
            resp = client.get(
                "/api/sequence-runs",
                params={"sequence_id": sequence_id, "limit": 2},
                headers=user_headers,
            )
            assert resp.status_code == 200, resp.text
            assert [row["id"] for row in resp.json()] == expected[:2]
            assert resp.headers["X-Total-Count"] == "3"

            resp = client.get(
                "/api/sequence-runs",
                params={"sequence_id": sequence_id, "limit": 2, "offset": 2},
                headers=user_headers,
            )
            assert resp.status_code == 200, resp.text
            assert [row["id"] for row in resp.json()] == expected[2:]
            assert resp.headers["X-Total-Count"] == "3"

        # The third sequence: empty list, count of the filtered set.
        resp = client.get(
            "/api/sequence-runs",
            params={"sequence_id": sequence_ids[2]},
            headers=user_headers,
        )
        assert resp.status_code == 200, resp.text
        assert resp.json() == []
        assert resp.headers["X-Total-Count"] == "0"

        resp = client.get(
            "/api/sequence-runs",
            params={"sequence_id": "bad\x00id"},
            headers=user_headers,
        )
        assert resp.status_code == 422, resp.text
        assert "sequence_id" in resp.json()["detail"]

        # --- Access is unchanged: a non-admin reads, admin-only routes
        # refuse it, and a tokenless request is refused. ---------------------
        for route in ("/api/pipelines", "/api/load-sequences", "/api/sequence-runs"):
            resp = client.post(
                route, json={"name": "issue946 refused"}, headers=user_headers
            )
            assert resp.status_code == 403, (route, resp.text)
        assert client.get("/api/runs", headers=user_headers).status_code == 200
        assert client.get("/api/sequence-runs", headers=user_headers).status_code == 200
        assert client.get("/api/runs").status_code == 401
        assert client.get("/api/sequence-runs").status_code == 401

    finally:
        for run_id in created_run_ids:
            assert run_repo.delete(run_id)
        for run_id in created_sequence_run_ids:
            assert sequence_run_repo.delete(run_id)
        for sequence_id in sequence_ids:
            resp = client.delete(
                f"/api/load-sequences/{sequence_id}", headers=admin_headers
            )
            assert resp.status_code == 204, resp.text
        for pipeline_id in pipeline_ids:
            resp = client.delete(f"/api/pipelines/{pipeline_id}", headers=admin_headers)
            assert resp.status_code == 204, resp.text
