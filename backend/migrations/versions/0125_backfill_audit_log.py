"""Copy legacy audit rows into ``audit_log``.

Every ``audit_logs`` row that names an actor, action, entity type and
entity id, fits ``audit_log``'s column sizes, and has no matching
``audit_log`` row yet is copied: ``actor`` becomes ``actor_sub`` and
``created_at`` becomes ``timestamp``, ``details_json`` holds
``{"detail": <detail>}`` when the row has a detail and ``{}`` otherwise,
and ``actor_username``, ``actor_email`` and ``actor_roles`` stay null.
Rows missing any of those fields, or too long for ``audit_log``, are
left out, as are rows already represented in ``audit_log``.

``downgrade()`` does nothing: a copied row records a change that
already happened, so removing the copy would erase history rather
than undo the change.

Revision ID: 0125_backfill_audit_log
Revises: 0124_payloads_inline
"""

from alembic import op

revision = "0125_backfill_audit_log"
down_revision = "0124_payloads_inline"
branch_labels = None
depends_on = None

BACKFILL_SQL = """
INSERT INTO audit_log (entity_type, entity_id, action, actor_sub, timestamp, details_json)
SELECT
    entity_type,
    entity_id,
    action,
    actor,
    created_at,
    CASE
        WHEN detail IS NOT NULL THEN jsonb_build_object('detail', detail)
        ELSE '{}'::jsonb
    END
FROM audit_logs
WHERE actor IS NOT NULL AND actor <> ''
  AND action IS NOT NULL AND action <> ''
  AND entity_type IS NOT NULL AND entity_type <> ''
  AND entity_id IS NOT NULL AND entity_id <> ''
  AND LENGTH(actor) <= 200
  AND LENGTH(entity_type) <= 100
  AND LENGTH(entity_id) <= 64
  AND NOT EXISTS (
        SELECT 1
        FROM audit_log AS existing
        WHERE existing.entity_type = audit_logs.entity_type
          AND existing.entity_id = audit_logs.entity_id
          AND existing.action = audit_logs.action
          AND existing.actor_sub = audit_logs.actor
          AND existing.timestamp = audit_logs.created_at
  )
ORDER BY created_at, id
"""


def upgrade() -> None:
    op.execute(BACKFILL_SQL)


def downgrade() -> None:
    pass
