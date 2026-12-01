"""DeltaCursor API routes — read-only; the write methods no longer exist."""

# parity: backend-only ingest internals: change-data-capture positions

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.models.delta_cursors import DeltaCursorResponse
from app.repositories.delta_cursors_postgres_repository import (
    DeltaCursorPostgresRepository,
)
from app.services.delta_cursors_service import DeltaCursorService

router = APIRouter(prefix="/api/delta-cursors", tags=["delta-cursors"])

_repository = DeltaCursorPostgresRepository()
_service = DeltaCursorService(repository=_repository)


def get_service() -> DeltaCursorService:
    return _service


@router.get("", response_model=list[DeltaCursorResponse])
def list_delta_cursors(
    _user: AuthUser = Depends(require_authenticated_user),
    service: DeltaCursorService = Depends(get_service),
):
    return service.list_delta_cursors()


@router.get("/{entity_id}", response_model=DeltaCursorResponse)
def get_delta_cursor(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
    service: DeltaCursorService = Depends(get_service),
):
    entity = service.get_delta_cursor(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"DeltaCursor '{entity_id}' not found.",
        )
    return entity
