"""Run API routes (the ingestion run spine). Run rows are written by the ingest
executor (the pipeline-run endpoint and the worker); this router only reads them."""

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.models.runs import RunResponse
from app.repositories.runs_postgres_repository import RunPostgresRepository
from app.services.runs_service import RunService

router = APIRouter(prefix="/api/runs", tags=["runs"])

_repository = RunPostgresRepository()
_service = RunService(repository=_repository)


def get_service() -> RunService:
    return _service


@router.get("", response_model=list[RunResponse])
def list_runs(
    pipeline_id: str | None = None,
    _user: AuthUser = Depends(require_authenticated_user),
    service: RunService = Depends(get_service),
):
    # Postgres text cannot store NUL, so a value containing NUL bytes can
    # never match a row — but psycopg2 refuses to quote such a parameter
    # (ValueError, which would surface as a 500). Answer 422 naming the
    # parameter.
    if pipeline_id is not None and "\x00" in pipeline_id:
        raise HTTPException(
            status_code=422,
            detail=(
                "Invalid value for parameter 'pipeline_id': "
                "must not contain null bytes."
            ),
        )
    return service.list_runs(pipeline_id=pipeline_id)


@router.get("/{entity_id}", response_model=RunResponse)
def get_run(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
    service: RunService = Depends(get_service),
):
    entity = service.get_run(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Run '{entity_id}' not found.",
        )
    return entity
