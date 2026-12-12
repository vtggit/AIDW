"""SequenceRun API routes. Sequence runs are created by this router and their
execution state is written by the sequence execution service."""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Response

from app.auth.authorization import ROLE_ADMIN, require_role
from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.config import ENABLE_INAPI_EGRESS, INGEST_EXECUTOR
from app.db.connection import get_cursor
from app.models.sequence_runs import (
    SequenceRunCreate,
    SequenceRunDetailResponse,
    SequenceRunResponse,
)
from app.repositories.sequence_run_steps_postgres_repository import (
    SequenceRunStepPostgresRepository,
)
from app.repositories.sequence_runs_postgres_repository import (
    SequenceRunPostgresRepository,
)
from app.services.sequence_execution_service import execute_sequence_run
from app.services.sequence_runs_service import SequenceRunService

router = APIRouter(prefix="/api/sequence-runs", tags=["sequence-runs"])

_repository = SequenceRunPostgresRepository()
_step_repository = SequenceRunStepPostgresRepository()
_service = SequenceRunService(repository=_repository)


def get_service() -> SequenceRunService:
    return _service


def _run_with_steps(entity: dict) -> SequenceRunDetailResponse:
    """A run body plus its own step records, in the order they were recorded."""
    return SequenceRunDetailResponse.model_validate(
        {**entity, "steps": _step_repository.list_by_run_id(entity["id"])}
    )


@router.get("", response_model=list[SequenceRunResponse])
def list_sequence_runs(
    limit: int | None = None,
    offset: int | None = None,
    status: str | None = None,
    sequence_id: str | None = None,
    _user: AuthUser = Depends(require_authenticated_user),
    service: SequenceRunService = Depends(get_service),
    response: Response = None,
):
    # Pagination contract: limit must be within 1..100 and offset must be >= 0.
    # A violation is a client error (422) that names the offending parameter.
    if limit is not None and (limit < 1 or limit > 100):
        raise HTTPException(
            status_code=422,
            detail="Invalid value for parameter 'limit': must be between 1 and 100.",
        )
    if offset is not None and offset < 0:
        raise HTTPException(
            status_code=422,
            detail="Invalid value for parameter 'offset': must be 0 or greater.",
        )
    if status is not None and "\x00" in status:
        raise HTTPException(
            status_code=422,
            detail="Invalid value for parameter 'status': must not contain null bytes.",
        )
    # Postgres text cannot store NUL, so a value containing NUL bytes can
    # never match a row — but psycopg2 refuses to quote such a parameter
    # (ValueError, which would surface as a 500). Answer 422 naming the
    # parameter.
    if sequence_id is not None and "\x00" in sequence_id:
        raise HTTPException(
            status_code=422,
            detail=(
                "Invalid value for parameter 'sequence_id': "
                "must not contain null bytes."
            ),
        )
    # X-Total-Count reflects the (optionally filtered) total, before the window.
    if response is not None:
        response.headers["X-Total-Count"] = str(
            service.count_sequence_runs(status=status, sequence_id=sequence_id)
        )
    # Fetch only the requested window through the service.
    return service.list_sequence_runs(
        limit=limit, offset=offset, status=status, sequence_id=sequence_id
    )


@router.post("", response_model=SequenceRunResponse, status_code=201)
def create_sequence_run(
    payload: SequenceRunCreate,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: SequenceRunService = Depends(get_service),
):
    return service.create_sequence_run(payload)


@router.get("/{entity_id}", response_model=SequenceRunDetailResponse)
def get_sequence_run(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
    service: SequenceRunService = Depends(get_service),
):
    """A sequence run and the step records it owns."""
    # Postgres text cannot store NUL, so an id containing NUL bytes can never
    # match a row — but psycopg2 refuses to quote such a parameter (ValueError,
    # which would surface as a 500). Answer 404 like any other unknown id.
    if "\x00" in entity_id:
        raise HTTPException(
            status_code=404,
            detail=f"SequenceRun '{entity_id}' not found.",
        )
    entity = service.get_sequence_run(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=404,
            detail=f"SequenceRun '{entity_id}' not found.",
        )
    return _run_with_steps(entity)


@router.post("/{run_id}/execute")
def execute_run(
    run_id: str,
    response: Response,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
):
    """Execute a pending sequence run.

    INGEST_EXECUTOR=worker: nothing executes in the API — a pending,
    unclaimed run gets execute_requested_at stamped (kept when already
    set) and answers 202 with the run and its steps — empty until the
    worker claims it — as GET /api/sequence-runs/{id} returns them; the
    connector worker claims and executes it.
    INGEST_EXECUTOR=inline: the run executes in the API, but only with
    ENABLE_INAPI_EGRESS true (503 naming both settings when off);
    processes steps in order, recording per-step state, and returns 200
    with the final run state even if steps failed.
    Returns 409 for a run that is not pending or already claimed, 404 for
    an unknown run.
    """
    # Postgres text cannot store NUL, so a run id containing NUL bytes can
    # never match a row — but psycopg2 refuses to quote such a parameter
    # (ValueError, which would surface as a 500). Answer 404 like any other
    # unknown id.
    if "\x00" in run_id:
        raise HTTPException(
            status_code=404,
            detail=f"SequenceRun '{run_id}' not found.",
        )

    if INGEST_EXECUTOR == "worker":
        run = _repository.get_by_id(run_id)
        if run is None:
            raise HTTPException(
                status_code=404,
                detail=f"SequenceRun '{run_id}' not found.",
            )
        current_status = run.get("status") or "pending"
        if current_status != "pending":
            raise HTTPException(
                status_code=409,
                detail=(
                    f"SequenceRun '{run_id}' is not pending "
                    f"(current status: {current_status})."
                ),
            )
        if run.get("started_at") is not None:
            raise HTTPException(
                status_code=409,
                detail=f"SequenceRun '{run_id}' is already claimed.",
            )
        # One transaction: stamp the request (kept when already set) and
        # refresh updated_at, fenced on the same pending/unclaimed
        # predicates so a run claimed concurrently is reported, never
        # double-requested.
        now = datetime.now(timezone.utc)
        with get_cursor() as cur:
            cur.execute(
                "UPDATE sequence_runs "
                "SET execute_requested_at = COALESCE(execute_requested_at, %s), "
                "updated_at = %s "
                "WHERE id = %s "
                "AND COALESCE(status, 'pending') = 'pending' "
                "AND started_at IS NULL",
                (now, now, run_id),
            )
            stamped = cur.rowcount > 0

        if not stamped:
            rechecked = _repository.get_by_id(run_id)
            if rechecked is None:
                raise HTTPException(
                    status_code=404,
                    detail=f"SequenceRun '{run_id}' not found.",
                )
            raise HTTPException(
                status_code=409,
                detail=f"SequenceRun '{run_id}' is already claimed.",
            )

        row = _repository.get_by_id(run_id)
        if row is None:
            raise HTTPException(
                status_code=404,
                detail=f"SequenceRun '{run_id}' not found.",
            )
        response.status_code = 202
        # The run body, serialized exactly as GET /api/sequence-runs/{id}
        # returns it — including the steps recorded so far.
        return _run_with_steps(row)

    if not ENABLE_INAPI_EGRESS:
        raise HTTPException(
            status_code=503,
            detail=(
                "in-API sequence run execution is disabled (set "
                "ENABLE_INAPI_EGRESS=true to enable the interim in-API egress "
                "path, or INGEST_EXECUTOR=worker to enqueue for the worker)"
            ),
        )

    try:
        return execute_sequence_run(run_id)
    except HTTPException as exc:
        raise exc
    except Exception as exc:
        # Should not happen, but catch any unexpected errors
        raise HTTPException(
            status_code=500,
            detail=f"Unexpected error executing run: {str(exc)}",
        )
