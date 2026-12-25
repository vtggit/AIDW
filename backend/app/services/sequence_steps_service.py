"""Business logic for sequence_steps."""

from app.models.sequence_steps import SequenceStepCreate, SequenceStepUpdate
from app.repositories.sequence_steps_postgres_repository import (
    SequenceStepPostgresRepository,
)


class SequenceStepService:
    """Service layer for sequence_steps."""

    def __init__(self, repository: SequenceStepPostgresRepository):
        self.repository = repository

    def list_sequence_steps(self) -> list[dict]:
        return self.repository.list_all()

    def get_sequence_step(self, entity_id: str) -> dict | None:
        return self.repository.get_by_id(entity_id)

    def create_sequence_step(
        self, payload: SequenceStepCreate, actor: str | None = None
    ) -> dict:
        return self.repository.create(payload.model_dump(), actor=actor)

    def update_sequence_step(
        self, entity_id: str, payload: SequenceStepUpdate, actor: str | None = None
    ) -> dict | None:
        return self.repository.update(
            entity_id, payload.model_dump(exclude_unset=True), actor=actor
        )

    def delete_sequence_step(self, entity_id: str, actor: str | None = None) -> bool:
        return self.repository.delete(entity_id, actor=actor)
