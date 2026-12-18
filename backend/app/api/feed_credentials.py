"""FeedCredential API routes.

``key_hash`` is never returned to any caller, admin included; every route
also answers through a response model, which names no ``key_hash`` and
drops any field it does not name.
"""

import hashlib
import secrets

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.authorization import ROLE_ADMIN, require_role
from app.auth.models import AuthUser
from app.models.feed_credentials import (
    FeedCredentialCreate,
    FeedCredentialResponse,
    FeedCredentialRotateResponse,
    FeedCredentialUpdate,
)
from app.repositories.feed_credentials_postgres_repository import (
    FeedCredentialPostgresRepository,
)
from app.services.feed_credentials_service import FeedCredentialService

router = APIRouter(prefix="/api/feed-credentials", tags=["feed-credentials"])

_repository = FeedCredentialPostgresRepository()
_service = FeedCredentialService(repository=_repository)


def get_service() -> FeedCredentialService:
    return _service


def _strip_key_material(entity: dict) -> dict:
    """Return a copy of *entity* without its key material.

    ``key_hash`` is never returned to any caller, admin included.
    """
    redacted = dict(entity)
    redacted.pop("key_hash", None)
    return redacted


@router.get("", response_model=list[FeedCredentialResponse])
def list_feed_credentials(
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: FeedCredentialService = Depends(get_service),
):
    entities = service.list_feed_credentials()
    return [_strip_key_material(entity) for entity in entities]


@router.post(
    "", response_model=FeedCredentialResponse, status_code=status.HTTP_201_CREATED
)
def create_feed_credential(
    payload: FeedCredentialCreate,
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: FeedCredentialService = Depends(get_service),
):
    return service.create_feed_credential(payload, actor=user.username or user.sub)


@router.post("/{entity_id}/rotate", response_model=FeedCredentialRotateResponse)
def rotate_feed_credential(
    entity_id: str,
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: FeedCredentialService = Depends(get_service),
):
    """Rotate a feed credential's key.

    Generates a fresh key, persists only its SHA-256 digest and 8-char prefix,
    and answers through ``FeedCredentialRotateResponse`` with the updated
    record plus the plaintext key exactly once. The plaintext is never
    persisted and never logged. The rotation is audited as an update of
    ``key_hash, key_prefix``; no key material reaches the trail.
    """
    existing = service.get_feed_credential(entity_id)
    if existing is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"FeedCredential '{entity_id}' not found.",
        )

    plaintext_key = secrets.token_urlsafe(32)
    key_hash = hashlib.sha256(plaintext_key.encode()).hexdigest()
    key_prefix = plaintext_key[:8]

    updated = service.update_feed_credential(
        entity_id,
        FeedCredentialUpdate(key_hash=key_hash, key_prefix=key_prefix),
        actor=user.username or user.sub,
    )
    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"FeedCredential '{entity_id}' not found.",
        )

    result = _strip_key_material(updated)
    result["key"] = plaintext_key
    return result


@router.get("/{entity_id}", response_model=FeedCredentialResponse)
def get_feed_credential(
    entity_id: str,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: FeedCredentialService = Depends(get_service),
):
    entity = service.get_feed_credential(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"FeedCredential '{entity_id}' not found.",
        )
    return _strip_key_material(entity)


@router.put("/{entity_id}", response_model=FeedCredentialResponse)
def update_feed_credential(
    entity_id: str,
    payload: FeedCredentialUpdate,
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: FeedCredentialService = Depends(get_service),
):
    entity = service.update_feed_credential(
        entity_id, payload, actor=user.username or user.sub
    )
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"FeedCredential '{entity_id}' not found.",
        )
    return entity


@router.delete("/{entity_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_feed_credential(
    entity_id: str,
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: FeedCredentialService = Depends(get_service),
):
    if not service.delete_feed_credential(entity_id, actor=user.username or user.sub):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"FeedCredential '{entity_id}' not found.",
        )
