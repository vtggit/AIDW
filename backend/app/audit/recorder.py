"""Same-transaction audit writes (governance #79).

record_audit writes both audit rows on the CALLER'S cursor — the audit_logs row and its
matching audit_log row: an audited write and its audit rows commit or roll back together, so
the audit trail can never claim more or less than what actually happened. Fail-closed on
unknown actions BEFORE any write. This is the single helper every mutating write-path calls —
keep it dependency-free (no service imports) so any layer can use it inside its own
transaction.
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone

_ACTIONS = ("create", "update", "delete")


def record_audit(
    cur,
    actor: str,
    action: str,
    entity_type: str,
    entity_id: str,
    detail: str | None = None,
) -> str:
    """INSERT the audit_logs row and its matching audit_log row on the caller's open cursor.

    Returns the audit_logs row id. `action` must be one of create/update/delete (the
    audit_logs CHECK enum) — anything else raises ValueError before any write reaches the
    cursor.
    """
    if action not in _ACTIONS:
        raise ValueError(f"action {action!r} is not one of {_ACTIONS}")
    now = datetime.now(timezone.utc)
    audit_id = uuid.uuid4().hex
    cur.execute(
        "INSERT INTO audit_logs (id, name, actor, action, entity_type, entity_id, "
        "detail, created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
        (
            audit_id,
            f"{action} {entity_type}",
            actor,
            action,
            entity_type,
            str(entity_id),
            detail,
            now,
            now,
        ),
    )
    details = {"detail": detail} if detail is not None else {}
    cur.execute(
        "INSERT INTO audit_log (entity_type, entity_id, action, actor_sub, timestamp, "
        "details_json) VALUES (%s, %s, %s, %s, %s, %s)",
        (
            entity_type,
            str(entity_id),
            action,
            actor,
            now,
            json.dumps(details),
        ),
    )
    return audit_id
