"""What became of the dashboard suggestions the engine made.

Every suggestion is counted by the kind it is — its own item type and aggregation —
with its status split across open, stale, dismissed and accepted, and, of the
accepted ones that a tile was made from, what the tile did to the suggestion:
``kept`` when the tile still carries the suggestion's item type and aggregation and
its fields, ``changed`` when the tile differs in any of those, and ``retitled`` when,
kept or changed, the tile's title is no longer the suggestion's. The fields are the
sets of (field_role, discovered_field_id) pairs — the tile's ``dashboard_item_fields``
against the suggestion's ``suggestion_fields``. An accepted suggestion no tile names
counts as neither kept nor changed, and a suggestion without an item type or an
aggregation counts under the kind where that part is null, which sorts before any
value.
"""

from app.db.connection import get_cursor
from app.models.suggestions import SuggestionOutcomes

# The eight counts every kind and the total carry.
COUNTS = (
    "made",
    "open",
    "stale",
    "dismissed",
    "accepted",
    "kept",
    "changed",
    "retitled",
)

# The status that fills each status count.
_STATUS_COUNT = {
    "suggested": "open",
    "stale": "stale",
    "dismissed": "dismissed",
    "accepted": "accepted",
}


def _kind_key(kind: tuple) -> tuple:
    """Sort a kind by its parts, a null part ahead of any value."""
    return tuple((part is not None, part) for part in kind)


def _field_sets(cur, query: str, key: str, ids: list) -> dict:
    """The (field_role, discovered_field_id) pairs of one field table, by the id that
    names them."""
    sets: dict = {}
    if ids:
        cur.execute(query, (ids,))
        for field in cur.fetchall():
            sets.setdefault(field[key], set()).add(
                (field["field_role"], field["discovered_field_id"])
            )
    return sets


def suggestion_outcomes() -> SuggestionOutcomes:
    """Count the suggestions per kind and total the counts over the kinds.

    Reads only: the suggestions with their tiles in one query, then the fields of
    the accepted ones a tile names, one query per field table.
    """
    with get_cursor() as cur:
        cur.execute(
            "SELECT s.id AS suggestion_id, s.item_type AS item_type, "
            "s.aggregation AS aggregation, s.status AS status, s.title AS title, "
            "di.id AS tile_id, di.title AS tile_title, "
            "di.item_type AS tile_item_type, di.aggregation AS tile_aggregation "
            "FROM suggestions s "
            "LEFT JOIN dashboard_items di ON di.source_suggestion_id = s.id"
        )
        rows = cur.fetchall()

        accepted_tiles = [
            (row["suggestion_id"], row["tile_id"])
            for row in rows
            if row["status"] == "accepted" and row["tile_id"] is not None
        ]
        suggestion_fields = _field_sets(
            cur,
            "SELECT suggestion_id, field_role, discovered_field_id "
            "FROM suggestion_fields WHERE suggestion_id = ANY(%s)",
            "suggestion_id",
            sorted({suggestion_id for suggestion_id, _ in accepted_tiles}),
        )
        item_fields = _field_sets(
            cur,
            "SELECT dashboard_item_id, field_role, discovered_field_id "
            "FROM dashboard_item_fields WHERE dashboard_item_id = ANY(%s)",
            "dashboard_item_id",
            sorted({tile_id for _, tile_id in accepted_tiles}),
        )

    kinds: dict = {}
    for row in rows:
        kind = (row["item_type"], row["aggregation"])
        counts = kinds.setdefault(kind, {count: 0 for count in COUNTS})
        counts["made"] += 1
        count = _STATUS_COUNT.get(row["status"])
        if count is not None:
            counts[count] += 1
        if count == "accepted" and row["tile_id"] is not None:
            kept = (
                row["tile_item_type"] == row["item_type"]
                and row["tile_aggregation"] == row["aggregation"]
                and item_fields.get(row["tile_id"], set())
                == suggestion_fields.get(row["suggestion_id"], set())
            )
            counts["kept" if kept else "changed"] += 1
            if row["tile_title"] != row["title"]:
                counts["retitled"] += 1

    ordered = sorted(kinds, key=_kind_key)
    return SuggestionOutcomes(
        kinds=[
            {
                "item_type": kind[0],
                "aggregation": kind[1],
                **kinds[kind],
            }
            for kind in ordered
        ],
        total={count: sum(kinds[kind][count] for kind in ordered) for count in COUNTS},
    )
