"""SuppressionEntry API routes — read-only; the write methods no longer exist."""

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.models.suppression_entries import SuppressionEntryResponse
from app.repositories.suppression_entries_postgres_repository import (
    SuppressionEntryPostgresRepository,
)
from app.services.suppression_entries_service import SuppressionEntryService

router = APIRouter(prefix="/api/suppression-entries", tags=["suppression-entries"])

_repository = SuppressionEntryPostgresRepository()
_service = SuppressionEntryService(repository=_repository)


def get_service() -> SuppressionEntryService:
    return _service


@router.get("", response_model=list[SuppressionEntryResponse])
def list_suppression_entries(
    _user: AuthUser = Depends(require_authenticated_user),
    service: SuppressionEntryService = Depends(get_service),
):
    return service.list_suppression_entries()


@router.get("/{entity_id}", response_model=SuppressionEntryResponse)
def get_suppression_entry(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
    service: SuppressionEntryService = Depends(get_service),
):
    entity = service.get_suppression_entry(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"SuppressionEntry '{entity_id}' not found.",
        )
    return entity
