"""Feed credential authentication dependency.

Exposes :func:`require_feed_credential`, a FastAPI dependency that authenticates
machine-to-machine feed consumers against the ``feed_credentials`` table.

Two presentation forms are accepted:

* ``Authorization: Basic base64(user:key)`` — resolved row by row: a
  credential whose stored ``principal`` is NULL takes any user name, also an
  empty one and one that holds a colon, and its key is what follows the last
  colon, because an issued key holds none; a credential with a stored
  ``principal`` takes only that user name, and its key is everything after
  the user name and its colon, so the user name and the key may each hold a
  colon.  Either way the key must match the row's ``key_hash``.
* ``X-Api-Key: <key>`` — the key must match a credential's ``key_hash``.

When a request presents **both** a parseable Basic credential and an
``X-Api-Key``, both are resolved independently and must select the **same**
non-revoked ``feed_credentials`` row; the request then authenticates as that
row.  If the two forms resolve to different rows, or either one fails to
resolve, the request is rejected with the same generic 401 (and
``WWW-Authenticate`` challenge) used for any other failure — no detail
identifying which form failed, and no fallback from one form to the other.

Presenting only one form keeps working exactly as before: a valid
``X-Api-Key`` authenticates on its own even when an unrelated (non-Basic)
``Authorization`` header is also present, and a valid Basic ``Authorization``
header still authenticates.  Only the SHA-256 hex digest of the presented key
is ever computed; the plaintext key is never logged or echoed.  Any missing,
malformed, unknown, mismatched, or revoked credential yields a 401 with a
``WWW-Authenticate`` challenge.  A malformed stored ``key_hash`` (e.g. a
non-ASCII value) is treated as a non-match rather than raising, so it 401s
instead of 500ing.
After a non-revoked row has matched, the dependency records the use: one
conditional ``UPDATE`` sets the row's ``last_used_at`` to the current time,
changing the row only when ``last_used_at`` is ``NULL`` or more than 60
seconds old, so a busy feed writes at most once a minute per key.  A failure
of that write is logged and the request still succeeds; a failed
authentication (missing, malformed, unknown, mismatched, or revoked) never
writes.
"""

import base64
import binascii
import hashlib
import hmac
import logging

from fastapi import HTTPException, Request, status

from app.db.connection import get_cursor

logger = logging.getLogger(__name__)

_WWW_AUTHENTICATE = "Basic realm=" + chr(34) + "AIDW feed" + chr(34)


def _unauthorized() -> HTTPException:
    """Build the canonical 401 response for a failed feed credential check."""
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid or missing feed credential.",
        headers={"WWW-Authenticate": _WWW_AUTHENTICATE},
    )


def _decode_basic_authorization(authorization: str) -> str | None:
    """Decode an ``Authorization: Basic ...`` header to its ``user:key`` text.

    Returns ``None`` when the header is not a well-formed Basic credential:
    a missing or non-Basic scheme, a payload that does not base64-decode to
    UTF-8, or a decoded value without any colon.
    """
    parts = authorization.split(maxsplit=1)
    if len(parts) != 2 or parts[0].lower() != "basic":
        return None
    try:
        decoded = base64.b64decode(parts[1].strip(), validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return None
    if ":" not in decoded:
        return None
    return decoded


def _hash_matches(stored_hash, key_digest: str) -> bool:
    """Return True when a stored ``key_hash`` matches the presented key digest.

    Tolerates a malformed stored value (``None`` or a non-ASCII string that
    cannot be encoded to bytes): such a value is treated as a non-match rather
    than raising, so a corrupted row 401s instead of 500ing.
    """
    if stored_hash is None:
        return False
    try:
        stored_bytes = stored_hash.encode("utf-8")
    except (AttributeError, UnicodeEncodeError, TypeError):
        return False
    return hmac.compare_digest(stored_bytes, key_digest.encode("utf-8"))


def _load_non_revoked_rows() -> list[dict]:
    """Return every non-revoked ``feed_credentials`` row.

    The Basic form is resolved row by row — a NULL-principal row takes any
    user name — so the presented user name cannot filter the rows in SQL.
    """
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name, principal, key_hash, key_prefix, revoked, "
            "pii_reader, created_at, updated_at, last_used_at "
            "FROM feed_credentials "
            "WHERE revoked IS NOT TRUE"
        )
        rows = cur.fetchall()
    return [dict(row) for row in rows]


def _key_for_row(decoded: str, principal: str | None) -> str | None:
    """Return the key part of a decoded Basic credential for one stored row.

    A row whose ``principal`` is NULL takes any user name; its key is what
    follows the last colon, because an issued key holds none.  A row with a
    ``principal`` takes only that user name; its key is everything after the
    user name and its colon, so the user name and the key may each hold a
    colon.  ``None`` when the credential carries no key part for the row;
    ``decoded`` always holds at least one colon (see
    :func:`_decode_basic_authorization`).
    """
    if principal is None:
        return decoded.rsplit(":", 1)[1]
    prefix = principal + ":"
    if not decoded.startswith(prefix):
        return None
    return decoded[len(prefix) :]


def _match_key(rows: list[dict], key: str) -> dict | None:
    """Return the first row whose ``key_hash`` matches ``key``, else None.

    Only the SHA-256 hex digest of ``key`` is compared (via
    :func:`hmac.compare_digest`); a ``NULL`` or malformed stored value never
    matches.
    """
    key_digest = hashlib.sha256(key.encode("utf-8")).hexdigest()
    for row in rows:
        if _hash_matches(row.get("key_hash"), key_digest):
            return row
    return None


def _match_basic(rows: list[dict], decoded: str) -> dict | None:
    """Resolve a decoded Basic credential row by row against stored rows.

    Each row decides its own user-name rule and key part (see
    :func:`_key_for_row`); the first row whose key part matches its
    ``key_hash`` wins.  An empty key part never matches, so a presentation
    with an empty key, and a row without a stored key, 401.
    """
    for row in rows:
        key = _key_for_row(decoded, row.get("principal"))
        if not key:
            continue
        key_digest = hashlib.sha256(key.encode("utf-8")).hexdigest()
        if _hash_matches(row.get("key_hash"), key_digest):
            return row
    return None


def _record_last_used(credential_id: str) -> None:
    """Best-effort: record that a matched feed credential was just used.

    One conditional ``UPDATE`` changes the row only when ``last_used_at`` is
    ``NULL`` or more than 60 seconds old, so a busy feed writes at most once
    a minute per key.  Any failure is logged and swallowed: recording usage
    must never fail an authenticated request, and nothing here is called on
    the failure paths of :func:`require_feed_credential` (a failed
    authentication never writes).
    """
    try:
        with get_cursor() as cur:
            cur.execute(
                "UPDATE feed_credentials "
                "SET last_used_at = NOW() "
                "WHERE id = %s "
                "AND (last_used_at IS NULL "
                "OR last_used_at < NOW() - INTERVAL '60 seconds')",
                (credential_id,),
            )
    except Exception:  # noqa: BLE001 - a usage-recording failure must not 500 the feed
        logger.exception(
            "Failed to record feed credential last_used_at (id=%s); request continues",
            credential_id,
        )


def require_feed_credential(request: Request) -> dict:
    """Authenticate a feed consumer and return the matched credential row.

    Accepts ``Authorization: Basic base64(user:key)`` or
    ``X-Api-Key: <key>``.  A valid ``X-Api-Key`` authenticates even when an
    unrelated (non-Basic) ``Authorization`` header is also present; a valid
    Basic ``Authorization`` header still authenticates.  The Basic credential
    is resolved row by row: a row whose stored ``principal`` is NULL takes
    any user name, also an empty one and one that holds a colon, and
    validates the key part that follows the last colon; a row with a stored
    ``principal`` matches only that user name and validates everything after
    the user name and its colon, so the user name and the key may each hold a
    colon.  When both a parseable Basic credential and an ``X-Api-Key`` are
    presented, both are resolved and must select the same non-revoked row;
    any disagreement or resolution failure is rejected with the generic 401.
    Only the SHA-256 hex digest of the presented key is compared (via
    :func:`hmac.compare_digest`) against the rows' ``key_hash``; a ``NULL`` or
    malformed ``key_hash`` never matches.

    Raises:
        HTTPException: 401 with a ``WWW-Authenticate`` challenge on any
            missing, malformed, unknown, mismatched, or revoked credential.

    Returns:
        The matched ``feed_credentials`` row as a dict.
    """
    authorization = request.headers.get("Authorization")
    api_key = request.headers.get("X-Api-Key")

    decoded = _decode_basic_authorization(authorization) if authorization else None

    # Both a parseable Basic credential and an X-Api-Key are present: resolve
    # each independently and require they select the same non-revoked row.
    if decoded is not None and api_key is not None:
        if not api_key:
            raise _unauthorized()

        rows = _load_non_revoked_rows()
        basic_row = _match_basic(rows, decoded)
        api_row = _match_key(rows, api_key)

        if basic_row is None or api_row is None:
            raise _unauthorized()
        if basic_row.get("id") != api_row.get("id"):
            raise _unauthorized()
        _record_last_used(basic_row.get("id"))
        return basic_row

    # Exactly one form is presented (or a non-Basic Authorization alongside an
    # X-Api-Key): resolve that single form as before.
    if decoded is not None:
        row = _match_basic(_load_non_revoked_rows(), decoded)
    elif api_key:
        row = _match_key(_load_non_revoked_rows(), api_key)
    else:
        raise _unauthorized()

    if row is None:
        raise _unauthorized()
    _record_last_used(row.get("id"))
    return row
