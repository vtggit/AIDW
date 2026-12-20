"""ConnectionTest API routes."""

# parity: backend-only run history of the Sources screen's Test action

import time
import urllib.error
import xml.parsers.expat
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status

import app.egress.http as egress_http
from app.auth.authorization import ROLE_ADMIN, require_role
from app.auth.dependencies import require_authenticated_user
from app.auth.models import AuthUser
from app.config import ENABLE_INAPI_EGRESS
from app.db.connection import get_cursor
from app.discovery.schema_reader import holds_description
from app.egress.http import (
    EgressAuthError,
    EgressError,
    EgressStatusError,
    EgressTransportError,
    resolve_fetch_timeout,
)
from app.egress.policy import EgressDestinationDenied
from app.egress.secrets import SecretRefInvalid, SecretUnavailable
from app.models.connection_tests import (
    ConnectionTestCreate,
    ConnectionTestResponse,
    ConnectionTestUpdate,
)
from app.repositories.connection_tests_postgres_repository import (
    ConnectionTestPostgresRepository,
)
from app.services.connection_tests_service import ConnectionTestService

router = APIRouter(prefix="/api/connection-tests", tags=["connection-tests"])

_repository = ConnectionTestPostgresRepository()
_service = ConnectionTestService(repository=_repository)


def get_service() -> ConnectionTestService:
    return _service


def _answers_with_description(document: bytes) -> bool:
    """Whether a 2xx body is a parseable OData service description: it passes
    the ``holds_description`` tag pre-filter and parses as XML.  A body that
    passes the pre-filter but fails to parse is not a description either.

    The parse is namespace-lenient: a source's $metadata may use prefixes
    without declaring them, so an unbound prefix does not disqualify.
    """
    if not holds_description(document):
        return False
    parser = xml.parsers.expat.ParserCreate()
    try:
        parser.Parse(document, True)
    except xml.parsers.expat.ExpatError:
        return False
    return True


@router.get("", response_model=list[ConnectionTestResponse])
def list_connection_tests(
    _user: AuthUser = Depends(require_authenticated_user),
    service: ConnectionTestService = Depends(get_service),
):
    return service.list_connection_tests()


@router.post(
    "", response_model=ConnectionTestResponse, status_code=status.HTTP_201_CREATED
)
def create_connection_test(
    payload: ConnectionTestCreate,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: ConnectionTestService = Depends(get_service),
):
    return service.create_connection_test(payload)


@router.post("/{entity_id}/run", response_model=ConnectionTestResponse)
def run_connection_test(
    entity_id: str,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: ConnectionTestService = Depends(get_service),
):
    """Execute a live connectivity check against the test's source metadata URL.

    The fetch is delegated to the egress subsystem (``app.egress.http.fetch_bytes``),
    which resolves the applicable stored credential and applies its authorization.
    This module performs no credential handling of its own.

    A 2xx body is ``ok`` only when it is a parseable OData service description
    (passes the ``holds_description`` pre-filter and parses as XML); every
    other body is stored as ``unreachable``.
    """
    # Gated by ENABLE_INAPI_EGRESS like discovery and profiling: the live
    # in-API egress path is interim and off by default.
    if not ENABLE_INAPI_EGRESS:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "in-API connection tests are disabled (set ENABLE_INAPI_EGRESS=true to "
            "enable the interim in-API egress path)",
        )
    entity = service.get_connection_test(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"ConnectionTest '{entity_id}' not found.",
        )

    source_id = entity.get("source_id")
    if source_id is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"ConnectionTest '{entity_id}' has no source to test.",
        )

    with get_cursor() as cur:
        cur.execute(
            "SELECT endpoint, timeout_seconds FROM source_connections WHERE source_id = %s "
            "ORDER BY created_at LIMIT 1",
            (source_id,),
        )
        connection_row = cur.fetchone()
        cur.execute(
            "SELECT metadata_path FROM odata_service_configs WHERE source_id = %s "
            "ORDER BY created_at LIMIT 1",
            (source_id,),
        )
        config_row = cur.fetchone()

    if connection_row is None or not connection_row.get("endpoint"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"ConnectionTest '{entity_id}' has no source connection endpoint.",
        )

    try:
        fetch_timeout = resolve_fetch_timeout(connection_row.get("timeout_seconds"))
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc

    endpoint = str(connection_row["endpoint"]).rstrip("/")
    metadata_path = (config_row or {}).get("metadata_path") or "$metadata"
    metadata_path = str(metadata_path).lstrip("/")
    metadata_url = f"{endpoint}/{metadata_path}"

    started = time.monotonic()
    try:
        with egress_http.for_source(source_id):
            document = egress_http.fetch_bytes(metadata_url, timeout=fetch_timeout)
        if _answers_with_description(document):
            result_status = "ok"
            message = "Connection test succeeded."
        else:
            result_status = "unreachable"
            message = "The address did not answer with an OData service description."
    except EgressAuthError:
        result_status = "auth_failed"
        message = "Authentication failed against the source endpoint."
    except EgressDestinationDenied:
        result_status = "unreachable"
        message = "Destination denied by egress policy."
    except (SecretUnavailable, SecretRefInvalid):
        result_status = "unreachable"
        message = "Credential unavailable for this source."
    except EgressStatusError as exc:
        result_status = "unreachable"
        message = f"The source answered HTTP {exc.status} for its $metadata document."
    except EgressTransportError:
        result_status = "unreachable"
        message = "Source endpoint is unreachable."
    except EgressError:
        result_status = "unreachable"
        message = "The source gave no usable answer."
    except (urllib.error.URLError, TimeoutError):
        result_status = "unreachable"
        message = "Source endpoint is unreachable."
    latency_ms = int((time.monotonic() - started) * 1000)
    tested_at = datetime.now(timezone.utc).isoformat()

    with get_cursor() as cur:
        cur.execute(
            "UPDATE connection_tests "
            "SET status = %s, message = %s, latency_ms = %s, tested_at = %s, "
            "updated_at = %s WHERE id = %s",
            (result_status, message, latency_ms, tested_at, tested_at, entity_id),
        )

    updated = service.get_connection_test(entity_id)
    if updated is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"ConnectionTest '{entity_id}' not found.",
        )
    return updated


@router.get("/{entity_id}", response_model=ConnectionTestResponse)
def get_connection_test(
    entity_id: str,
    _user: AuthUser = Depends(require_authenticated_user),
    service: ConnectionTestService = Depends(get_service),
):
    entity = service.get_connection_test(entity_id)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"ConnectionTest '{entity_id}' not found.",
        )
    return entity


@router.put("/{entity_id}", response_model=ConnectionTestResponse)
def update_connection_test(
    entity_id: str,
    payload: ConnectionTestUpdate,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: ConnectionTestService = Depends(get_service),
):
    entity = service.update_connection_test(entity_id, payload)
    if entity is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"ConnectionTest '{entity_id}' not found.",
        )
    return entity


@router.delete("/{entity_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_connection_test(
    entity_id: str,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
    service: ConnectionTestService = Depends(get_service),
):
    if not service.delete_connection_test(entity_id):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"ConnectionTest '{entity_id}' not found.",
        )
