"""AuditLog data models."""

from pydantic import BaseModel


class AuditLogResponse(BaseModel):
    """Response model for a audit_log record."""

    id: str
    name: str
    actor: str | None = None
    entity_type: str | None = None
    entity_id: str | None = None
    detail: str | None = None
    action: str | None = None
    created_at: str
    updated_at: str
