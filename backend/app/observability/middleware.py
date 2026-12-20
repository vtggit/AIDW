"""Request ID and request logging middleware for AICRM backend.

Every incoming request gets a unique correlation ID that is:
    - Taken from the ``X-Request-ID`` header when it is 1 to 64 characters
      of letters, digits, ``.``, ``_`` and ``-``; anything else — like the
      header's absence — gets a generated ID, because the ID is echoed in
      responses as well as in logs
    - Attached to the response via the ``X-Request-ID`` header
    - Available to all log lines through the logging context
    - Kept on ``request.state.request_id`` for the exception handlers that
      run outside the middleware, when the logging context is already cleared

In addition, a single summary log line is emitted per request so you can
answer: what request came in, what request ID it had, and whether it
succeeded or failed.

This makes it trivial to grep all log lines belonging to a single request.
"""

import logging
import re
import time
import uuid

from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.types import ASGIApp

from app.observability.logging import clear_request_id, set_request_id

# Header name used for request correlation
REQUEST_ID_HEADER = "X-Request-ID"

# The ID is echoed in responses as well as in logs, so a caller-supplied
# value is trusted only when it is made purely of these characters.
_CALLER_REQUEST_ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")


def _caller_request_id(value: str | None) -> str | None:
    """Return a caller-supplied request ID if it is safe to echo, else None."""
    if value is not None and _CALLER_REQUEST_ID_RE.fullmatch(value) is not None:
        return value
    return None


logger = logging.getLogger(__name__)


class RequestIDMiddleware(BaseHTTPMiddleware):
    """Assign a request ID to every request and expose it in logs + response."""

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint):
        # Take a caller-supplied ID when it is safe to echo, else generate one
        request_id = (
            _caller_request_id(request.headers.get(REQUEST_ID_HEADER))
            or _generate_request_id()
        )
        # Keep the ID on the request too: the 500 handler runs outside this
        # middleware, when the logging context is already cleared
        request.state.request_id = request_id
        set_request_id(request_id)

        try:
            response = await call_next(request)
            response.headers[REQUEST_ID_HEADER] = request_id
            return response
        finally:
            clear_request_id()


class RequestLoggingMiddleware(BaseHTTPMiddleware):
    """Log a summary line for every request after it completes.

    Each request produces one ``INFO`` log line containing the HTTP method,
    path, response status code, and duration in milliseconds.  Unhandled
    exceptions produce an ``ERROR`` log line instead.
    """

    def __init__(self, app: ASGIApp):
        super().__init__(app)
        # Silence the default uvicorn access log to avoid duplication
        # when running under uvicorn; keep our structured line instead.
        uvicorn_access = logging.getLogger("uvicorn.access")
        uvicorn_access.setLevel(logging.WARNING)

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint):
        start = time.perf_counter()

        try:
            response = await call_next(request)
        except Exception as exc:
            duration_ms = round((time.perf_counter() - start) * 1000, 2)
            logger.error(
                "request failed method=%s path=%s status=500 duration_ms=%s error=%s",
                request.method,
                request.url.path,
                duration_ms,
                exc,
            )
            raise

        duration_ms = round((time.perf_counter() - start) * 1000, 2)
        logger.info(
            "request completed method=%s path=%s status=%s duration_ms=%s",
            request.method,
            request.url.path,
            response.status_code,
            duration_ms,
        )
        return response


def _generate_request_id() -> str:
    """Generate a short, URL-safe request ID."""
    return str(uuid.uuid4())
