"""IngestedRecord API routes (the CDC op-log). Ingestion and erasure write
these rows; reading them takes the admin role because they carry raw
business keys."""

# parity: backend-only ingest internals: the CDC op-log, browsed through datasets and dashboards

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.authorization import ROLE_ADMIN, require_role
from app.auth.models import AuthUser
from app.models.ingested_records import IngestedRecordResponse
from app.repositories.ingested_records_postgres_repository import (
    IngestedRecordPostgresRepository,
)
from app.services.ingested_records_service import IngestedRecordService

router = APIRouter(prefix="/api/ingested-records", tags=["ingested-records"])

_repository = IngestedRecordPostgresRepository()
_service = IngestedRecordService(repository=_repository)


def get_service() -> IngestedRecordService:
    return _service


@router.get("", response_model=list[IngestedRecordResponse])
def list_ingested_records(
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: IngestedRecordService = Depends(get_service),
):
    return service.list_ingested_records()


@router.get("/{entity_id}", response_model=IngestedRecordResponse)
def get_ingested_record(
    entity_id: str,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: IngestedRecordService = Depends(get_service),
):
    if "\x00" in entity_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"IngestedRecord '{entity_id}' not found.",
        )
    entity = service.get_ingested_record(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"IngestedRecord '{entity_id}' not found.",
        )
    return entity
