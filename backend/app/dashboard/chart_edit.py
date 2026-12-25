"""Freeform editing of a dashboard item's chart.

A tile's dataset is the one its fields belong to, else the dataset of the
suggestion it came from — the same resolution the tile's data read makes — and
both functions below raise for it the same way: LookupError when the tile does
not exist, ChartEditError when no dataset resolves.

* ``ChartEditError`` — a chart change the tile refuses; the route answers 422
  with its message, and nothing is stored.
* ``field_kind`` — a field's kind from the base of its data type (the part
  after the last dot): number, date, text or other.
* ``chart_definition`` — the tile's chart for any signed-in reader: its type,
  aggregation and dataset, its measure and grouping axes, every field of the
  dataset, in field order, with its kind and PII standing, and the links
  offered for a grouping field, with the fields of each linked dataset.
  A field with a link stands for the dataset that link starts from.
* ``set_chart`` — an admin change of the chart: the aggregation, the measure
  and grouping fields, an optional link for the grouping field, and the
  title.  It validates the change, then, in one
  transaction with the tile's row locked, replaces the tile's field rows with
  a measure row and a grouping row (temporal for a date field, dimension for
  any other), names each ``<role>:<field id>``, stores the grouping row's
  link when one is given, and re-derives the item type:
  kpi with no grouping, line for a date grouping, pie for another grouping on
  a pie tile, bar otherwise.  A change that would leave the tile unable to
  find its data is refused.
"""

from datetime import datetime, timezone
from uuid import uuid4

from app.audit.recorder import record_audit
from app.db.connection import get_cursor
from app.discovery.links import links_from
from app.repositories.dashboard_items_postgres_repository import (
    DashboardItemPostgresRepository,
)

_NUMBER_BASES = frozenset(
    {"Int16", "Int32", "Int64", "Decimal", "Double", "Single", "Byte", "SByte"}
)
_DATE_BASES = frozenset({"Date", "DateTime", "DateTimeOffset"})
# a flag in either of these statuses still reads as PII until decided otherwise
_ACTIVE_FLAG_STATUSES = ("flagged", "confirmed")


class ChartEditError(ValueError):
    """A chart change the tile refuses; the message is the route's 422 detail."""


def field_kind(data_type: str | None) -> str:
    """A data type's kind, from the base after the last dot ("Edm.Decimal" is "Decimal").

    "number" for Int16, Int32, Int64, Decimal, Double, Single, Byte and SByte;
    "date" for Date, DateTime and DateTimeOffset; "text" for String; "other"
    for anything else, a missing type included.
    """
    if not data_type:
        return "other"
    base = data_type.rsplit(".", 1)[-1]
    if base in _NUMBER_BASES:
        return "number"
    if base in _DATE_BASES:
        return "date"
    if base == "String":
        return "text"
    return "other"


def _resolve_dataset(cur, item: dict) -> dict:
    """The tile's dataset row (id and name) by the module's rule, on an open cursor.

    The dataset the tile's fields belong to, else the dataset of the suggestion
    it came from; a field with a link stands for the dataset that link
    starts from. Raises ChartEditError when none resolves.
    """
    cur.execute(
        "SELECT dif.link_id, df.dataset_id, l.dataset_id AS link_dataset_id "
        "FROM dashboard_item_fields dif "
        "JOIN discovered_fields df ON df.id = dif.discovered_field_id "
        "LEFT JOIN dataset_links l ON l.id = dif.link_id "
        "WHERE dif.dashboard_item_id = %s",
        (item["id"],),
    )
    dataset_ids = {
        (
            row["link_dataset_id"]
            if row["link_id"] and row["link_dataset_id"]
            else row["dataset_id"]
        )
        for row in cur.fetchall()
    }
    if len(dataset_ids) > 1:
        raise ChartEditError("item fields span multiple datasets")
    dataset_id = next(iter(dataset_ids), None)
    if dataset_id is None:
        cur.execute(
            "SELECT dataset_id FROM suggestions WHERE id = %s",
            (item.get("source_suggestion_id"),),
        )
        row = cur.fetchone()
        dataset_id = row["dataset_id"] if row else None
    if dataset_id is None:
        raise ChartEditError(
            "item has no fields or source suggestion to resolve a dataset"
        )
    cur.execute("SELECT id, name FROM datasets WHERE id = %s", (dataset_id,))
    dataset = cur.fetchone()
    if dataset is None:
        raise ChartEditError("item dataset no longer exists")
    return dict(dataset)


def _flagged_field_ids(cur, dataset_id: str) -> set:
    """The ids of the dataset's fields carrying an active PII flag."""
    cur.execute(
        "SELECT DISTINCT discovered_field_id FROM pii_flags "
        "WHERE dataset_id = %s AND status IN %s AND discovered_field_id IS NOT NULL",
        (dataset_id, _ACTIVE_FLAG_STATUSES),
    )
    return {row["discovered_field_id"] for row in cur.fetchall()}


def chart_definition(item_id: str) -> dict:
    """The tile's chart: its type, aggregation and dataset, its measure and
    grouping axes, and the dataset's fields in field order, each with its
    kind and whether it carries an active PII flag. The grouping axis also
    carries its link, when it has one, and ``links`` lists the links of the
    dataset offered for grouping — the ones its last discovery found, plus
    the link the grouping already goes by when that discovery no longer
    finds it — each with the fields here it goes by, whether both datasets
    have loaded rows, and the linked dataset's fields in field order.

    Raises LookupError when the tile does not exist and ChartEditError when
    no dataset resolves.
    """
    if "\x00" in item_id:
        # a NUL byte cannot be a stored id (and would stop the driver): the
        # tile does not exist
        raise LookupError("dashboard item not found")
    with get_cursor() as cur:
        cur.execute("SELECT * FROM dashboard_items WHERE id = %s", (item_id,))
        item = cur.fetchone()
        if item is None:
            raise LookupError("dashboard item not found")

        dataset = _resolve_dataset(cur, item)
        withheld = _flagged_field_ids(cur, dataset["id"])

        cur.execute(
            "SELECT field_role, discovered_field_id, link_id "
            "FROM dashboard_item_fields "
            "WHERE dashboard_item_id = %s",
            (item_id,),
        )
        by_role = {row["field_role"]: row for row in cur.fetchall()}
        measure_field_id = (
            by_role["measure"]["discovered_field_id"] if "measure" in by_role else None
        )
        grouping = by_role.get("dimension") or by_role.get("temporal")
        group_by_field_id = grouping["discovered_field_id"] if grouping else None
        group_by_link_id = grouping["link_id"] if grouping else None

        cur.execute(
            "SELECT id, name, data_type, is_key FROM discovered_fields "
            "WHERE dataset_id = %s ORDER BY field_position NULLS LAST, name",
            (dataset["id"],),
        )
        fields = [
            {
                "id": row["id"],
                "name": row["name"],
                "data_type": row["data_type"],
                "kind": field_kind(row["data_type"]),
                "is_key": bool(row["is_key"]),
                "withheld": row["id"] in withheld,
            }
            for row in cur.fetchall()
        ]

        offered = links_from(cur, dataset["id"], also=group_by_link_id)
        linked_ids = {dataset["id"]} | {link["dataset"]["id"] for link in offered}
        loaded_ids: set = set()
        if linked_ids:
            cur.execute(
                "SELECT DISTINCT dataset_id FROM ingested_payloads "
                "WHERE dataset_id = ANY(%s)",
                (sorted(linked_ids),),
            )
            loaded_ids = {row["dataset_id"] for row in cur.fetchall()}
        links = []
        flagged_by_dataset: dict[str, set] = {}
        for link in offered:
            linked_dataset_id = link["dataset"]["id"]
            if linked_dataset_id not in flagged_by_dataset:
                flagged_by_dataset[linked_dataset_id] = _flagged_field_ids(
                    cur, linked_dataset_id
                )
            cur.execute(
                "SELECT id, name, data_type, is_key FROM discovered_fields "
                "WHERE dataset_id = %s ORDER BY field_position NULLS LAST, name",
                (linked_dataset_id,),
            )
            linked_rows = cur.fetchall()
            linked_withheld = flagged_by_dataset[linked_dataset_id]
            linked_fields = [
                {
                    "id": row["id"],
                    "name": row["name"],
                    "data_type": row["data_type"],
                    "kind": field_kind(row["data_type"]),
                    "is_key": bool(row["is_key"]),
                    "withheld": row["id"] in linked_withheld,
                }
                for row in linked_rows
            ]
            source_by_linked = {
                pair["linked_field"]: pair["field"] for pair in link["fields"]
            }
            through: list[str] = []
            for row in linked_rows:
                if row["is_key"]:
                    source = source_by_linked.get(row["name"])
                    if source is not None and source not in through:
                        through.append(source)
            for pair in link["fields"]:
                if pair["field"] not in through:
                    through.append(pair["field"])
            links.append(
                {
                    "id": link["id"],
                    "name": link["name"],
                    "dataset": link["dataset"],
                    "through": through,
                    "loaded": dataset["id"] in loaded_ids
                    and linked_dataset_id in loaded_ids,
                    "fields": linked_fields,
                }
            )

    return {
        "item_id": item["id"],
        "item_type": item["item_type"],
        "aggregation": item["aggregation"],
        "dataset": {"id": dataset["id"], "name": dataset["name"]},
        "measure_field_id": measure_field_id,
        "group_by_field_id": group_by_field_id,
        "group_by_link_id": group_by_link_id,
        "fields": fields,
        "links": links,
    }


def set_chart(
    item_id: str,
    aggregation: str,
    measure_field_id: str | None = None,
    group_by_field_id: str | None = None,
    title: str | None = None,
    group_by_link_id: str | None = None,
    actor: str | None = None,
) -> dict:
    """Rewrite the tile's chart and return the tile as the repository reads it.

    The change is checked first — the aggregation, the measure and grouping
    against each other, and the title — then applied in one transaction with
    the tile's row locked: the measure is checked against the tile's own
    dataset, and the grouping against the linked dataset when a link is
    given, for membership, active PII flags and (for the measure) a number
    kind, and a change that leaves no field on a tile that would then find
    no dataset is refused. When an actor is given, an `update` audit row for
    the tile, with detail `chart`, is written on the same cursor, so it
    commits or rolls back with the change. Nothing else of the tile changes. Raises
    LookupError when the tile does not exist and ChartEditError, with the
    refusal's message, when it refuses; a refused change stores nothing.
    """
    if "\x00" in item_id:
        # a NUL byte cannot be a stored id (and would stop the driver): the
        # tile does not exist
        raise LookupError("dashboard item not found")
    if aggregation not in ("count", "sum", "avg"):
        raise ChartEditError("aggregation must be count, sum or avg")
    if group_by_link_id is not None and group_by_field_id is None:
        raise ChartEditError("a link needs a grouping field")
    if aggregation == "count" and measure_field_id is not None:
        raise ChartEditError("count takes no measure field")
    if aggregation == "sum" and measure_field_id is None:
        raise ChartEditError("sum needs a measure field")
    if aggregation == "avg" and measure_field_id is None:
        raise ChartEditError("avg needs a measure field")
    if measure_field_id is not None and measure_field_id == group_by_field_id:
        raise ChartEditError("the grouping field cannot be the measure field")
    if title is not None and not title.strip():
        raise ChartEditError("title cannot be blank")

    now = datetime.now(timezone.utc)
    with get_cursor() as cur:
        cur.execute(
            "SELECT * FROM dashboard_items WHERE id = %s FOR UPDATE", (item_id,)
        )
        item = cur.fetchone()
        if item is None:
            raise LookupError("dashboard item not found")

        dataset = _resolve_dataset(cur, item)

        cur.execute(
            "SELECT field_role, link_id FROM dashboard_item_fields "
            "WHERE dashboard_item_id = %s",
            (item_id,),
        )
        current_by_role = {row["field_role"]: row for row in cur.fetchall()}
        current_grouping = current_by_role.get("dimension") or current_by_role.get(
            "temporal"
        )
        current_link_id = current_grouping["link_id"] if current_grouping else None

        wanted = [f for f in (measure_field_id, group_by_field_id) if f is not None]
        cur.execute(
            "SELECT id, name, data_type FROM discovered_fields "
            "WHERE dataset_id = %s",
            (dataset["id"],),
        )
        fields = {row["id"]: dict(row) for row in cur.fetchall()}
        if measure_field_id is not None and measure_field_id not in fields:
            raise ChartEditError(
                f"field '{measure_field_id}' is not a field of this tile's dataset"
            )

        grouping_fields = fields
        grouping_dataset_id = dataset["id"]
        if group_by_link_id is not None:
            if "\x00" in group_by_link_id:
                raise ChartEditError(
                    f"link '{group_by_link_id}' is not a link of this tile's dataset"
                )
            offered = links_from(cur, dataset["id"], also=current_link_id)
            link = next(
                (entry for entry in offered if entry["id"] == group_by_link_id),
                None,
            )
            if link is None:
                raise ChartEditError(
                    f"link '{group_by_link_id}' is not a link of this tile's dataset"
                )
            grouping_dataset_id = link["dataset"]["id"]
            cur.execute(
                "SELECT id, name, data_type FROM discovered_fields "
                "WHERE dataset_id = %s",
                (grouping_dataset_id,),
            )
            grouping_fields = {row["id"]: dict(row) for row in cur.fetchall()}
            if group_by_field_id not in grouping_fields:
                raise ChartEditError(
                    f"field '{group_by_field_id}' is not a field of "
                    f"'{link['dataset']['name']}'"
                )
        elif group_by_field_id is not None and group_by_field_id not in fields:
            raise ChartEditError(
                f"field '{group_by_field_id}' is not a field of this tile's dataset"
            )

        flagged = _flagged_field_ids(cur, dataset["id"])
        if measure_field_id is not None and measure_field_id in flagged:
            raise ChartEditError(
                f"'{fields[measure_field_id]['name']}' carries an active PII flag"
            )
        if group_by_field_id is not None:
            grouping_flagged = _flagged_field_ids(cur, grouping_dataset_id)
            if group_by_field_id in grouping_flagged:
                raise ChartEditError(
                    f"'{grouping_fields[group_by_field_id]['name']}' "
                    "carries an active PII flag"
                )

        if (
            measure_field_id is not None
            and field_kind(fields[measure_field_id]["data_type"]) != "number"
        ):
            raise ChartEditError(
                f"'{fields[measure_field_id]['name']}' is not a number field"
            )

        if not wanted:
            # the change leaves the tile field-less: it must still resolve its
            # data, and without fields only its own suggestion can do that
            cur.execute(
                "SELECT dataset_id FROM suggestions WHERE id = %s",
                (item.get("source_suggestion_id"),),
            )
            row = cur.fetchone()
            if row is None or row["dataset_id"] != dataset["id"]:
                raise ChartEditError(
                    "this tile did not come from a suggestion of its dataset, "
                    "so it needs a measure or a grouping field"
                )

        cur.execute(
            "DELETE FROM dashboard_item_fields WHERE dashboard_item_id = %s",
            (item_id,),
        )
        if measure_field_id is not None:
            cur.execute(
                "INSERT INTO dashboard_item_fields (id, name, dashboard_item_id, "
                "discovered_field_id, field_role, link_id, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    str(uuid4()),
                    f"measure:{measure_field_id}",
                    item_id,
                    measure_field_id,
                    "measure",
                    None,
                    now,
                    now,
                ),
            )
        if group_by_field_id is not None:
            role = (
                "temporal"
                if field_kind(grouping_fields[group_by_field_id]["data_type"]) == "date"
                else "dimension"
            )
            cur.execute(
                "INSERT INTO dashboard_item_fields (id, name, dashboard_item_id, "
                "discovered_field_id, field_role, link_id, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    str(uuid4()),
                    f"{role}:{group_by_field_id}",
                    item_id,
                    group_by_field_id,
                    role,
                    group_by_link_id,
                    now,
                    now,
                ),
            )

        if group_by_field_id is None:
            new_type = "kpi"
        elif field_kind(grouping_fields[group_by_field_id]["data_type"]) == "date":
            new_type = "line"
        elif item["item_type"] == "pie":
            new_type = "pie"
        else:
            new_type = "bar"

        if title is not None:
            cur.execute(
                "UPDATE dashboard_items SET item_type = %s, aggregation = %s, "
                "title = %s, updated_at = %s WHERE id = %s",
                (new_type, aggregation, title.strip(), now, item_id),
            )
        else:
            cur.execute(
                "UPDATE dashboard_items SET item_type = %s, aggregation = %s, "
                "updated_at = %s WHERE id = %s",
                (new_type, aggregation, now, item_id),
            )

        if actor is not None:
            record_audit(
                cur, actor, "update", "dashboard_items", item_id, detail="chart"
            )

    return DashboardItemPostgresRepository().get_by_id(item_id)
