"""DashboardItem API routes."""

from datetime import date

from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.auth.authorization import ROLE_ADMIN, require_role
from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.config import ENABLE_INAPI_EGRESS
from app.dashboard.chart_edit import ChartEditError, chart_definition, set_chart
from app.dashboard.data_service import ChartDataError, LiveFetchDisabled, item_data
from app.ingest.time_grain import FIRST_DAY, LAST_DAY
from app.models.dashboard_items import (
    DashboardItemChart,
    DashboardItemChartUpdate,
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
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: DashboardItemService = Depends(get_service),
):
    return service.create_dashboard_item(payload, actor=user.username or user.sub)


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
    from_: date | None = Query(default=None, alias="from", ge=FIRST_DAY, le=LAST_DAY),
    to: date | None = Query(default=None, alias="to", ge=FIRST_DAY, le=LAST_DAY),
    compare: str | None = Query(default=None),
):
    """Suppression-filtered chart series for one item.

    Landed rows answer whatever ENABLE_INAPI_EGRESS says; the flag gates only the live
    egress path, whose endpoint is the admin-configured source connection, never caller
    input.

    Optional ``from``/``to`` bound the chart to a window of the item's date field; both
    ends are inclusive and each is bounded to the calendar's edge, so an unparseable or
    out-of-range date is a 422.

    ``compare=previous`` answers the single figure against the equal window directly
    before the requested one; only that value is understood, and it needs both window
    ends, so each violation is a 422 of its own.
    """
    if compare is not None and compare != "previous":
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            "compare must be 'previous'",
        )
    if compare == "previous" and (from_ is None or to is None):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            "'compare=previous' requires both 'from' and 'to'",
        )
    if from_ is not None and to is not None and from_ > to:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            "'from' must not be after 'to'",
        )
    try:
        return item_data(
            entity_id,
            allow_live_fetch=ENABLE_INAPI_EGRESS,
            first=from_,
            last=to,
            compare=compare,
        )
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


@router.get("/{entity_id}/chart", response_model=DashboardItemChart)
def get_dashboard_item_chart(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
):
    """The tile's chart for any signed-in user, as the tile's data read is:
    its type, aggregation and dataset, its measure and grouping axes, and the
    dataset's fields with their kind and PII standing, with the links
    offered for grouping."""
    try:
        return chart_definition(entity_id)
    except LookupError:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            f"DashboardItem '{entity_id}' not found.",
        )
    except ChartEditError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc))


@router.put("/{entity_id}/chart", response_model=DashboardItemResponse)
def set_dashboard_item_chart(
    entity_id: str,
    payload: DashboardItemChartUpdate,
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
):
    """Change the tile's chart (admin): its aggregation, measure and grouping
    fields, an optional link for the grouping field, and title.  The tile's
    field rows, item type and aggregation are rewritten accordingly and
    nothing else of the tile changes; a refused change stores nothing."""
    try:
        return set_chart(
            entity_id,
            payload.aggregation,
            measure_field_id=payload.measure_field_id,
            group_by_field_id=payload.group_by_field_id,
            title=payload.title,
            group_by_link_id=payload.group_by_link_id,
            actor=user.username or user.sub,
        )
    except LookupError:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            f"DashboardItem '{entity_id}' not found.",
        )
    except ChartEditError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc))


@router.put("/{entity_id}", response_model=DashboardItemResponse)
def update_dashboard_item(
    entity_id: str,
    payload: DashboardItemUpdate,
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: DashboardItemService = Depends(get_service),
):
    entity = service.update_dashboard_item(
        entity_id, payload, actor=user.username or user.sub
    )
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"DashboardItem '{entity_id}' not found.",
        )
    return entity


@router.delete("/{entity_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_dashboard_item(
    entity_id: str,
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: DashboardItemService = Depends(get_service),
):
    if not service.delete_dashboard_item(entity_id, actor=user.username or user.sub):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"DashboardItem '{entity_id}' not found.",
        )
