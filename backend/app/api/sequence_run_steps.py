"""SequenceRunStep API routes. Step rows are written by the sequence execution
service; this router only reads them."""

# parity: backend-only child records of a load sequence, shown through the Sequences section

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.models.sequence_run_steps import (
    SequenceRunStepResponse,
)
from app.repositories.sequence_run_steps_postgres_repository import (
    SequenceRunStepPostgresRepository,
)
from app.services.sequence_run_steps_service import SequenceRunStepService

router = APIRouter(prefix="/api/sequence-run-steps", tags=["sequence-run-steps"])

_repository = SequenceRunStepPostgresRepository()
_service = SequenceRunStepService(repository=_repository)


def get_service() -> SequenceRunStepService:
    return _service


@router.get("", response_model=list[SequenceRunStepResponse])
def list_sequence_run_steps(
    _user: AuthUser = Depends(require_authenticated_user),
    service: SequenceRunStepService = Depends(get_service),
):
    return service.list_sequence_run_steps()


@router.get("/{entity_id}", response_model=SequenceRunStepResponse)
def get_sequence_run_step(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
    service: SequenceRunStepService = Depends(get_service),
):
    entity = service.get_sequence_run_step(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"SequenceRunStep '{entity_id}' not found.",
        )
    return entity
