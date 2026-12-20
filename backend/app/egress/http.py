"""Egress HTTP helpers for outbound source-system calls.

This module resolves which stored credential (if any) applies to a given
outbound URL and performs the HTTP fetch with the appropriate
authorization.  It is deliberately dependency-light: it uses only the
standard library for HTTP and the shared ``get_cursor`` helper for
database access.

Security notes:
    * Credentials are resolved by matching the connection ``endpoint``
      against the target URL on an **origin and path boundary**: the
      endpoint's scheme, host, and effective port must each equal the
      target's (case-insensitive for scheme and host), and the endpoint's
      path (dot segments normalized per RFC 3986) must be a prefix of the
      target's path that ends on a path-segment boundary (``/``).  A
      longer sibling host, a different port, a different scheme, or a
      path that merely shares a textual prefix does not resolve another
      endpoint's credential.  The join key between
      ``source_connections`` and ``source_credentials`` is
      ``source_id`` — the connection's own ``id`` column is never used
      to look up a credential.
    * A caller that knows which source a fetch works for binds it with
      :func:`for_source`: while bound, only that source's connections can
      resolve a credential, so one endpoint can never hand out another
      source's credential.  Unbound, a longest match shared by connections
      of more than one source resolves to no credential and logs a warning
      naming only the number of sources that share the endpoint — never
      the URL or a credential.
    * When a source has multiple ``source_credentials`` rows, the
      intended **active** credential is selected deterministically (the
      most recently created row, ties broken by id) rather than the
      earliest, so a rotated credential takes effect.
    * A URL that resolves to a credential whose ``auth_scheme`` is
      unsupported, or that resolves to no credential at all, performs the
      anonymous fetch the pre-egress callers performed instead of
      failing closed before the request.
    * On HTTP 401/403 the raised :class:`EgressAuthError` message
      contains only the status code and the scheme names parsed from
      the ``WWW-Authenticate`` header.  The credential, principal, or
      secret value is never included.
    * The ``Authorization`` header is re-attached on a redirect only
      when the redirect target's *effective origin* (scheme, lower-cased
      host, and effective port with default ports normalized) equals the
      original request's effective origin.  A scheme downgrade (https to
      http), a port change, or a host change all drop the header.  A
      malformed or unparseable redirect port is treated as an origin
      mismatch and the header is omitted.
    * Every connection the fetch makes is opened through a guarded
      handler: the destination name is resolved once, and every address
      it resolved to is checked against the egress policy before any
      socket opens.  A host, or a redirect target's host, denied as
      written or by an address it resolves to raises
      :class:`EgressDestinationDenied` instead of a request.
    * A timeout or transport failure (``TimeoutError``, ``socket.timeout``,
      non-HTTP ``urllib.error.URLError``, other ``OSError``) raises
      :class:`EgressTransportError` with a message of the form
      ``{ClassName} while contacting {host} after {timeout}s`` — only the
      original exception class name, the request URL's hostname (or
      ``<unknown>``), and the configured timeout.  Credentials, headers,
      response bodies, and raw exception text are never included.
"""

from __future__ import annotations

import base64
import contextvars
import http.client
import logging
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager

from app.db.connection import get_cursor
from app.egress import (
    EgressError as EgressBaseError,
)
from app.egress import (
    SecretRefInvalid,
    SecretUnavailable,
)
from app.egress.policy import validate_destination, validate_resolved_address
from app.egress.secrets import resolve_secret

logger = logging.getLogger(__name__)

# The source the enclosing fetches work for, when a caller bound one via
# :func:`for_source`.  ``None`` means no source is bound.
_BOUND_SOURCE: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "egress_bound_source", default=None
)


@contextmanager
def for_source(source_id: str):
    """Bind the source that the enclosed fetches work for.

    While the binding is active, :func:`credential_for_url` resolves
    credentials only from this source's connections.  The previous binding,
    if any, is restored on exit.
    """
    token = _BOUND_SOURCE.set(source_id)
    try:
        yield source_id
    finally:
        _BOUND_SOURCE.reset(token)


class EgressError(EgressBaseError):
    """Base error for egress HTTP operations.

    Subclasses the canonical ``app.egress.EgressError`` so callers catching
    the package-level base also catch HTTP-layer failures.

    ``status`` is the HTTP status code when the source answered with an
    error status (set by :class:`EgressStatusError`), else ``None``.
    """

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


class EgressStatusError(EgressError):
    """An HTTP error status the source answered with (any status other than
    401/403).

    ``status`` is the answered code.  The message is ``HTTP {status} —
    {reason}`` and it also holds the reason phrase, which the server wrote,
    so a person is shown the status and not the message.
    """

    def __init__(self, status: int, reason: str):
        super().__init__(f"HTTP {status} — {reason}", status=status)


class EgressAuthError(EgressError):
    """Raised when the remote endpoint rejects the supplied credentials.

    The message contains only the HTTP status code and the scheme names
    parsed from the ``WWW-Authenticate`` response header.
    """


class EgressTransportError(EgressError):
    """A timeout or transport failure while contacting the destination.

    Raised for ``TimeoutError``, ``socket.timeout``, non-HTTP
    ``urllib.error.URLError``, and other ``OSError``-family failures from
    the fetch.  The message is exactly
    ``{ClassName} while contacting {host} after {timeout}s``, where
    *ClassName* is the original exception class name, *host* is the request
    URL's hostname (userinfo never included) or ``<unknown>``, and
    *timeout* is the timeout value passed to :func:`fetch_bytes` in
    seconds.  Credentials, headers, response bodies, and raw exception
    text are never included.
    """


def _strip_trailing_slashes(value: str) -> str:
    """Remove trailing slashes from a URL string."""
    return value.rstrip("/")


def _parse_www_authenticate_schemes(header_value: str | None) -> list[str]:
    """Extract scheme names from a ``WWW-Authenticate`` header value.

    A header such as ``Basic charset="UTF-8"`` yields ``["Basic"]``.
    Multiple comma-separated challenges are each parsed.
    """
    if not header_value:
        return []
    schemes: list[str] = []
    for challenge in header_value.split(","):
        challenge = challenge.strip()
        if not challenge:
            continue
        # The scheme is the first token before any space or equals sign.
        match = re.match(r"^([A-Za-z][A-Za-z0-9._-]*)", challenge)
        if match:
            schemes.append(match.group(1))
    return schemes


class SecretUnavailableAuthError(EgressAuthError, SecretUnavailable):
    """Raised when a referenced environment variable is unset or empty."""


class SecretRefInvalidAuthError(EgressAuthError, SecretRefInvalid):
    """Raised when a secret reference is malformed."""


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Redirect handler that suppresses automatic redirect following."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _guarded_create_connection(address, timeout=None, source_address=None):
    """Open a TCP connection to *address*, a ``(host, port)`` pair.

    The name is resolved exactly once, and every address in the answer
    is checked with :func:`validate_resolved_address` before any socket
    opens — one denied address refuses the connection, so the client
    cannot fall back to another address the same name resolved to.
    The answer's addresses are then tried in order, by address, and the
    first socket that connects is returned: the timeout is set only
    when *timeout* is a number, *source_address* is bound when one is
    given, and each socket that failed is closed.  An address whose
    socket cannot even be made, as an IPv6 one on a machine without
    IPv6, counts as one that failed.  The name is never
    resolved again — the socket must connect to the very address the
    policy checked, so the name cannot resolve to one address for the
    check and another for the connection.  When no address connects the
    last connection error is raised, and when the answer is empty an
    ``OSError`` is raised.
    """
    host, port = address
    infos = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
    for info in infos:
        validate_resolved_address(host, info[4][0])
    if not infos:
        raise OSError("name resolution returned no addresses")
    last_error: OSError | None = None
    for family, socktype, proto, _canonname, sockaddr in infos:
        sock = None
        try:
            sock = socket.socket(family, socktype, proto)
            if isinstance(timeout, (int, float)) and not isinstance(timeout, bool):
                sock.settimeout(timeout)
            if source_address is not None:
                sock.bind(source_address)
            sock.connect(sockaddr)
        except OSError as exc:
            if sock is not None:
                sock.close()
            last_error = exc
            continue
        return sock
    raise last_error


class _GuardedHTTPConnection(http.client.HTTPConnection):
    """An ``HTTPConnection`` whose sockets are opened through the guard.

    The stock ``connect`` is kept; only the socket factory it calls is
    replaced, so every connection is resolved and policy-checked before
    any socket opens.
    """

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = _guarded_create_connection


class _GuardedHTTPSConnection(http.client.HTTPSConnection):
    """An ``HTTPSConnection`` whose sockets are opened through the guard.

    The stock ``connect`` is kept, so TLS still wraps the checked socket
    for the host name and the certificate is checked against the name.
    """

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = _guarded_create_connection


class _GuardedHTTPHandler(urllib.request.HTTPHandler):
    """An ``HTTPHandler`` that opens every connection through the guard."""

    def do_open(self, http_class, req, **http_conn_args):
        return super().do_open(_GuardedHTTPConnection, req, **http_conn_args)


class _GuardedHTTPSHandler(urllib.request.HTTPSHandler):
    """An ``HTTPSHandler`` that opens every connection through the guard."""

    def do_open(self, http_class, req, **http_conn_args):
        return super().do_open(_GuardedHTTPSConnection, req, **http_conn_args)


def _effective_origin(url: str) -> tuple[str, str, int] | None:
    """Return the effective origin ``(scheme, host, port)`` of *url*.

    The scheme is lower-cased, the host is lower-cased, and the port is
    the URL's explicit port when present and parseable, otherwise the
    scheme's default port (80 for http, 443 for https).  Returns ``None``
    when the URL has no host, its explicit port is malformed or
    unparseable, or the scheme is not http/https.
    """
    parsed = urllib.parse.urlparse(url)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if not host:
        return None
    try:
        explicit_port = parsed.port
    except (ValueError, TypeError):
        return None
    if explicit_port is None:
        if scheme == "http":
            port = 80
        elif scheme == "https":
            port = 443
        else:
            return None
    else:
        port = explicit_port
    return (scheme, host, port)


def _effective_port(parsed: urllib.parse.ParseResult) -> int:
    """Return the effective port of a parsed URL.

    The explicit port when present and parseable, otherwise the scheme's
    default port (80 for http, 443 for https), or 0 when the scheme has
    no default.  Comparing effective ports means an endpoint on one port
    never resolves a credential for a target on a different port.
    """
    try:
        explicit = parsed.port
    except (ValueError, TypeError):
        explicit = None
    if explicit is not None:
        return explicit
    scheme = (parsed.scheme or "").lower()
    if scheme == "http":
        return 80
    if scheme == "https":
        return 443
    return 0


def _normalize_path(path: str) -> str:
    """Remove dot segments from a URL path per RFC 3986 §5.2.4.

    ``/api/../secret`` normalizes to ``/secret`` so that a path that
    merely contains a dot segment is compared on its effective path, not
    its raw textual form.  An empty path stays empty.
    """
    if not path:
        return ""
    output: list[str] = []
    for segment in path.split("/"):
        if segment == ".":
            continue
        if segment == "..":
            if output:
                output.pop()
            continue
        output.append(segment)
    result = "/".join(output)
    if path.startswith("/") and not result.startswith("/"):
        result = "/" + result
    return result


def _endpoint_matches_target(endpoint: str, target: str) -> bool:
    """Return True when *endpoint* matches *target* on an origin and path boundary.

    The endpoint's scheme, host, and effective port must each equal the
    target's (case-insensitive for scheme and host), and the endpoint's
    path (dot segments normalized) must be a prefix of the target's path
    that ends on a path-segment boundary (``/``).  A longer sibling host,
    a different port, a different scheme, or a path that merely shares a
    textual prefix does not match.
    """
    ep = urllib.parse.urlparse(endpoint)
    tg = urllib.parse.urlparse(target)

    if (ep.scheme or "").lower() != (tg.scheme or "").lower():
        return False

    ep_host = (ep.hostname or "").lower()
    tg_host = (tg.hostname or "").lower()
    if not ep_host or ep_host != tg_host:
        return False

    if _effective_port(ep) != _effective_port(tg):
        return False

    ep_path = _normalize_path(ep.path or "")
    tg_path = _normalize_path(tg.path or "")

    if ep_path == tg_path:
        return True
    if ep_path == "":
        return True
    if not ep_path.endswith("/"):
        ep_path += "/"
    return tg_path.startswith(ep_path)


def credential_for_url(url: str) -> dict | None:
    """Return the active credential row for the connection matching *url*.

    Selection logic:
        1. Find the ``source_connections`` rows whose ``endpoint`` matches
           *url* on an origin and path boundary (exact scheme, host, and
           effective port, plus a path prefix ending on a segment
           boundary), preferring the longest matching endpoint.  When a
           source is bound via :func:`for_source`, only that source's
           connections are considered; unbound, every connection is.
        2. Read the matched rows' ``source_id`` column(s).  Unbound, a
           longest match shared by connections of more than one source is
           ambiguous and resolves to no credential (a warning is logged
           naming the number of sources, never the URL or a credential).
        3. Return the intended **active** ``source_credentials`` row for
           that ``source_id`` — the most recently created row, ties
           broken by id — so a rotated credential takes effect.

    Returns ``None`` when no connection endpoint matches *url*, when the
    bound source's connections do not match, when the matched connection
    has a null ``source_id``, when an unbound match is ambiguous across
    sources, or when the source has no credential row.
    """
    target = _strip_trailing_slashes(url)
    bound = _BOUND_SOURCE.get()

    with get_cursor() as cur:
        if bound is not None:
            cur.execute(
                "SELECT id, endpoint, source_id FROM source_connections "
                "WHERE endpoint IS NOT NULL AND source_id = %s",
                (bound,),
            )
        else:
            cur.execute(
                "SELECT id, endpoint, source_id FROM source_connections WHERE endpoint IS NOT NULL"
            )
        connections = cur.fetchall()

    # Find the connection whose endpoint matches the target on an origin and
    # path boundary, keeping every connection at the longest matching
    # endpoint so an unbound match can be checked for source ambiguity.
    matched: list[dict] = []
    best_len = -1
    for conn in connections:
        endpoint = _strip_trailing_slashes(conn["endpoint"])
        if not endpoint:
            continue
        if _endpoint_matches_target(endpoint, target):
            if len(endpoint) > best_len:
                best_len = len(endpoint)
                matched = [conn]
            elif len(endpoint) == best_len:
                matched.append(conn)

    if not matched:
        return None

    sources = {conn["source_id"] for conn in matched if conn["source_id"] is not None}
    if bound is None and len(sources) > 1:
        # The endpoint is shared by several sources and no caller bound one:
        # send no credential rather than another source's.  The warning
        # counts the sources; it never names the URL or a credential.
        logger.warning(
            "egress credential match is ambiguous: the endpoint is shared by "
            "%d sources — no credential sent",
            len(sources),
        )
        return None

    source_id = next(iter(sources), None)
    if source_id is None:
        return None

    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name, auth_scheme, principal, secret_ref, token_endpoint, "
            "source_id, created_at, updated_at "
            "FROM source_credentials WHERE source_id = %s "
            "ORDER BY created_at DESC, id DESC LIMIT 1",
            (source_id,),
        )
        row = cur.fetchone()

    return row


DEFAULT_FETCH_TIMEOUT_SECONDS = 30
MIN_FETCH_TIMEOUT_SECONDS = 1
MAX_FETCH_TIMEOUT_SECONDS = 600


def resolve_fetch_timeout(timeout_seconds: int | None) -> int:
    """Resolve a source connection's stored fetch timeout to seconds.

    ``None`` (a NULL ``source_connections.timeout_seconds``) resolves to
    the 30-second default.  A set value must be an integer in [1, 600];
    any other value (zero, negative, out of range, non-integer, or
    boolean) raises ``ValueError`` naming the ``timeout_seconds`` field.
    The stored value is never echoed in the message, so hostile input
    cannot inject text into the error.
    """
    if timeout_seconds is None:
        return DEFAULT_FETCH_TIMEOUT_SECONDS
    if (
        isinstance(timeout_seconds, bool)
        or not isinstance(timeout_seconds, int)
        or not MIN_FETCH_TIMEOUT_SECONDS <= timeout_seconds <= MAX_FETCH_TIMEOUT_SECONDS
    ):
        raise ValueError(
            "source_connections.timeout_seconds must be an integer between "
            f"{MIN_FETCH_TIMEOUT_SECONDS} and {MAX_FETCH_TIMEOUT_SECONDS}"
        )
    return timeout_seconds


def _transport_error(url: str, timeout: int, exc: Exception) -> EgressTransportError:
    """Build the typed transport error for *exc* raised while fetching *url*.

    The message is exactly
    ``{exc.__class__.__name__} while contacting {host} after {timeout}s``
    where *host* is the request URL's hostname (userinfo never included)
    or ``<unknown>`` when the URL has none.  No credentials, headers,
    response bodies, or raw exception text appear in the result.
    """
    host = urllib.parse.urlparse(url).hostname or "<unknown>"
    return EgressTransportError(
        f"{exc.__class__.__name__} while contacting {host} after {timeout}s"
    )


def fetch_bytes(url: str, timeout: int = 30) -> bytes:
    """Fetch *url* and return the response body as bytes.

    Redirects are followed manually (at most 3 hops).  Each redirect
    target is validated via :func:`validate_destination` before the
    request is sent.  The ``Authorization`` header (when a credential is
    resolved) is re-attached on a redirect only when the redirect
    target's effective origin (scheme, lower-cased host, and effective
    port with default ports normalized) equals the original request's
    effective origin; otherwise it is omitted.  A malformed or
    unparseable redirect port is treated as an origin mismatch.

    Every connection the fetch makes — the first request and every
    redirect hop — is opened through the guarded handlers, which
    resolve the destination once and check every resolved address
    against the egress policy before a socket opens.

    A URL that resolves to no credential, or to a credential whose
    ``auth_scheme`` is unsupported, performs the anonymous fetch the
    pre-egress callers performed (no ``Authorization`` header) rather
    than failing closed before the request.

    Raises:
        EgressDestinationDenied: for a host, or a redirect target's
            host, denied as written or by an address it resolves to.
        EgressAuthError: on HTTP 401 or 403.
        EgressTransportError: on a timeout or transport failure
        (``TimeoutError``, ``socket.timeout``, non-HTTP ``urllib.error.URLError``,
        or other ``OSError``).
        EgressStatusError: on an HTTP error status the source answered with
        (any status other than 401/403).
        EgressError: on too many redirects, or a redirect without a target.
    """
    validate_destination(url)
    credential = credential_for_url(url)

    original_origin = _effective_origin(url)

    auth_header: str | None = None
    if credential is not None:
        auth_scheme = credential.get("auth_scheme")
        if auth_scheme is not None:
            if auth_scheme == "basic":
                principal = credential.get("principal") or ""
                if not principal.strip():
                    raise EgressAuthError("credential principal is empty or whitespace")
                secret_ref = credential.get("secret_ref") or ""
                try:
                    secret = resolve_secret(secret_ref)
                except SecretUnavailable as exc:
                    raise SecretUnavailableAuthError(str(exc)) from exc
                except SecretRefInvalid as exc:
                    raise SecretRefInvalidAuthError(str(exc)) from exc
                token = base64.b64encode(f"{principal}:{secret}".encode()).decode(
                    "ascii"
                )
                auth_header = f"Basic {token}"
            # An unsupported auth_scheme falls through to an anonymous fetch
            # (no Authorization header) rather than failing closed.

    # The first request and every redirect hop connect through the
    # guarded handlers: each destination name is resolved once, and
    # every resolved address is checked against the egress policy
    # before any socket opens.
    opener = urllib.request.build_opener(
        _NoRedirectHandler, _GuardedHTTPHandler, _GuardedHTTPSHandler
    )
    current_url = url
    max_hops = 3
    hop_count = 0

    while True:
        request = urllib.request.Request(current_url)
        if auth_header is not None:
            current_origin = _effective_origin(current_url)
            if (
                original_origin is not None
                and current_origin is not None
                and current_origin == original_origin
            ):
                request.add_header("Authorization", auth_header)

        try:
            with opener.open(request, timeout=timeout) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (301, 302, 303, 307, 308):
                hop_count += 1
                if hop_count > max_hops:
                    raise EgressError(
                        f"too many redirects (max {max_hops} hops)"
                    ) from exc
                location = exc.headers.get("Location")
                if location is None:
                    raise EgressError(
                        f"HTTP {exc.code} — missing Location header"
                    ) from exc
                if not location.startswith(("http://", "https://")):
                    location = urllib.parse.urljoin(current_url, location)
                validate_destination(location)
                current_url = location
                continue
            if exc.code in (401, 403):
                www_auth = exc.headers.get("WWW-Authenticate") if exc.headers else None
                schemes = _parse_www_authenticate_schemes(www_auth)
                scheme_text = ", ".join(schemes) if schemes else "unknown"
                raise EgressAuthError(
                    f"HTTP {exc.code} — authentication failed "
                    f"(scheme: {scheme_text})"
                ) from exc
            raise EgressStatusError(exc.code, exc.reason) from exc
        except urllib.error.URLError as exc:
            raise _transport_error(url, timeout, exc) from exc
        except (TimeoutError, OSError) as exc:
            raise _transport_error(url, timeout, exc) from exc
