"""Business logic for sources."""

from app.models.sources import SourceCreate, SourceUpdate
from app.repositories.sources_postgres_repository import SourcePostgresRepository
from app.services.removal_service import remove_source


class SourceService:
    """Service layer for sources."""

    def __init__(self, repository: SourcePostgresRepository):
        self.repository = repository

    def list_sources(self) -> list[dict]:
        return self.repository.list_all()

    def get_source(self, entity_id: str) -> dict | None:
        return self.repository.get_by_id(entity_id)

    def create_source(self, payload: SourceCreate, actor: str | None = None) -> dict:
        return self.repository.create(payload.model_dump(), actor=actor)

    def update_source(
        self, entity_id: str, payload: SourceUpdate, actor: str | None = None
    ) -> dict | None:
        return self.repository.update(
            entity_id, payload.model_dump(exclude_unset=True), actor=actor
        )

    def delete_source(self, entity_id: str, actor: str | None = None) -> bool:
        return remove_source(entity_id, actor)
