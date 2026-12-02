"""Business logic for audit_logs."""

from app.repositories.audit_logs_postgres_repository import AuditLogPostgresRepository


class AuditLogService:
    """Service layer for audit_logs."""

    def __init__(self, repository: AuditLogPostgresRepository):
        self.repository = repository

    def list_audit_logs(self) -> list[dict]:
        return self.repository.list_all()

    def get_audit_log(self, entity_id: str) -> dict | None:
        return self.repository.get_by_id(entity_id)
