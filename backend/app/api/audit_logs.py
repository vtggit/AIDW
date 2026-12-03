"""AuditLog API routes — read-only; the write methods no longer exist.

Reading these rows takes the admin role, like ``GET /api/audit``.
"""

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.authorization import ROLE_ADMIN, require_role
from app.auth.models import AuthUser
from app.models.audit_logs import AuditLogResponse
from app.repositories.audit_logs_postgres_repository import AuditLogPostgresRepository
from app.services.audit_logs_service import AuditLogService

router = APIRouter(prefix="/api/audit-logs", tags=["audit-logs"])

_repository = AuditLogPostgresRepository()
_service = AuditLogService(repository=_repository)


def get_service() -> AuditLogService:
    return _service


@router.get("", response_model=list[AuditLogResponse])
def list_audit_logs(
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: AuditLogService = Depends(get_service),
):
    return service.list_audit_logs()


@router.get("/{entity_id}", response_model=AuditLogResponse)
def get_audit_log(
    entity_id: str,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: AuditLogService = Depends(get_service),
):
    entity = service.get_audit_log(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"AuditLog '{entity_id}' not found.",
        )
    return entity
