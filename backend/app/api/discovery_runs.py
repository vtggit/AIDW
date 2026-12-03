"""DiscoveryRun API routes. Discovery writes these rows."""

# parity: backend-only run history of the Sources screen's Discover action

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.models.discovery_runs import DiscoveryRunResponse
from app.repositories.discovery_runs_postgres_repository import (
    DiscoveryRunPostgresRepository,
)
from app.services.discovery_runs_service import DiscoveryRunService

router = APIRouter(prefix="/api/discovery-runs", tags=["discovery-runs"])

_repository = DiscoveryRunPostgresRepository()
_service = DiscoveryRunService(repository=_repository)


def get_service() -> DiscoveryRunService:
    return _service


@router.get("", response_model=list[DiscoveryRunResponse])
def list_discovery_runs(
    _user: AuthUser = Depends(require_authenticated_user),
    service: DiscoveryRunService = Depends(get_service),
):
    return service.list_discovery_runs()


@router.get("/{entity_id}", response_model=DiscoveryRunResponse)
def get_discovery_run(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
    service: DiscoveryRunService = Depends(get_service),
):
    entity = service.get_discovery_run(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"DiscoveryRun '{entity_id}' not found.",
        )
    return entity
