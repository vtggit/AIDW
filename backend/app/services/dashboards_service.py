"""Business logic for dashboards."""

from app.models.dashboards import (
    DashboardArrangement,
    DashboardCreate,
    DashboardUpdate,
)
from app.repositories.dashboards_postgres_repository import DashboardPostgresRepository


class DashboardService:
    """Service layer for dashboards."""

    def __init__(self, repository: DashboardPostgresRepository):
        self.repository = repository

    def list_dashboards(self) -> list[dict]:
        return self.repository.list_all()

    def get_dashboard(self, entity_id: str) -> dict | None:
        return self.repository.get_by_id(entity_id)

    def create_dashboard(
        self, payload: DashboardCreate, actor: str | None = None
    ) -> dict:
        return self.repository.create(payload.model_dump(), actor=actor)

    def update_dashboard(
        self, entity_id: str, payload: DashboardUpdate, actor: str | None = None
    ) -> dict | None:
        return self.repository.update(
            entity_id, payload.model_dump(exclude_unset=True), actor=actor
        )

    def arrange_dashboard(
        self,
        entity_id: str,
        payload: DashboardArrangement,
        caller_user_id: str,
        actor: str | None = None,
    ) -> list[dict] | None:
        return self.repository.arrange(
            entity_id,
            [item.model_dump() for item in payload.items],
            caller_user_id,
            actor=actor,
        )

    def delete_dashboard(self, entity_id: str, actor: str | None = None) -> bool:
        return self.repository.delete(entity_id, actor=actor)
