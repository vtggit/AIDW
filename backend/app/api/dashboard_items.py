"""DashboardItem API routes."""

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.authorization import ROLE_ADMIN, require_role
from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.config import ENABLE_INAPI_EGRESS
from app.dashboard.data_service import ChartDataError, LiveFetchDisabled, item_data
from app.models.dashboard_items import (
    DashboardItemCreate,
    DashboardItemResponse,
    DashboardItemUpdate,
)
from app.repositories.dashboard_items_postgres_repository import (
    DashboardItemPostgresRepository,
)
from app.services.dashboard_items_service import DashboardItemService

router = APIRouter(prefix="/api/dashboard-items", tags=["dashboard-items"])

_repository = DashboardItemPostgresRepository()
_service = DashboardItemService(repository=_repository)


def get_service() -> DashboardItemService:
    return _service


@router.get("", response_model=list[DashboardItemResponse])
def list_dashboard_items(
    _user: AuthUser = Depends(require_authenticated_user),
    service: DashboardItemService = Depends(get_service),
):
    return service.list_dashboard_items()


@router.post(
    "", response_model=DashboardItemResponse, status_code=status.HTTP_201_CREATED
)
def create_dashboard_item(
    payload: DashboardItemCreate,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: DashboardItemService = Depends(get_service),
):
    return service.create_dashboard_item(payload)


@router.get("/{entity_id}", response_model=DashboardItemResponse)
def get_dashboard_item(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
    service: DashboardItemService = Depends(get_service),
):
    entity = service.get_dashboard_item(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"DashboardItem '{entity_id}' not found.",
        )
    return entity


@router.get("/{entity_id}/data")
def get_dashboard_item_data(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
):
    """Suppression-filtered chart series for one item.

    Landed rows answer whatever ENABLE_INAPI_EGRESS says; the flag gates only the live
    egress path, whose endpoint is the admin-configured source connection, never caller
    input.
    """
    try:
        return item_data(entity_id, allow_live_fetch=ENABLE_INAPI_EGRESS)
    except LookupError:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            f"DashboardItem '{entity_id}' not found.",
        )
    except LiveFetchDisabled:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "live chart data is disabled (set ENABLE_INAPI_EGRESS=true to enable the "
            "interim in-API egress path)",
        )
    except ChartDataError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc))


@router.put("/{entity_id}", response_model=DashboardItemResponse)
def update_dashboard_item(
    entity_id: str,
    payload: DashboardItemUpdate,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: DashboardItemService = Depends(get_service),
):
    entity = service.update_dashboard_item(entity_id, payload)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"DashboardItem '{entity_id}' not found.",
        )
    return entity


@router.delete("/{entity_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_dashboard_item(
    entity_id: str,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: DashboardItemService = Depends(get_service),
):
    if not service.delete_dashboard_item(entity_id):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"DashboardItem '{entity_id}' not found.",
        )


@router.get("/{entity_id}/series")
def get_dashboard_item_series(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
):
    """Sampled, suppression-filtered series for one dashboard_item (computed-series
    lane; interim in-API egress)."""
    from app.config import ENABLE_INAPI_EGRESS
    from app.series.dashboard_item_series import SeriesDataError, series_data

    if not ENABLE_INAPI_EGRESS:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "live series data is disabled (set ENABLE_INAPI_EGRESS=true to "
            "enable the interim in-API egress path)",
        )
    try:
        return series_data(entity_id)
    except LookupError:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            f"DashboardItem '{entity_id}' not found.",
        )
    except SeriesDataError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc))
