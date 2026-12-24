"""Persist and read dataset links discovered from a source's schema."""

from __future__ import annotations

from uuid import uuid4

from app.db.connection import get_cursor


def store_links(cur, source_id: str, run_id: str, datasets) -> None:
    """Write the links of the datasets read in one statement on ``cur``.

    Targets resolve by name against every dataset row of ``source_id`` in
    the same transaction, not only the datasets read in this run. A link
    whose target has no such row is left out entirely. A link already
    stored under its dataset and name keeps its id and first-seen run
    and takes the new target, fields and last-seen run.
    """
    cur.execute("SELECT id, name FROM datasets WHERE source_id = %s", (source_id,))
    by_name = {row["name"]: row["id"] for row in cur.fetchall()}
    rows: list[tuple] = []
    for dataset in datasets:
        dataset_id = by_name.get(dataset.name)
        if dataset_id is None:
            continue
        for link in getattr(dataset, "links", ()) or ():
            linked_dataset_id = by_name.get(link.dataset)
            if linked_dataset_id is None or not link.fields:
                continue
            rows.append(
                (
                    str(uuid4()),
                    link.name,
                    dataset_id,
                    linked_dataset_id,
                    [field for field, _linked in link.fields],
                    [linked for _field, linked in link.fields],
                    run_id,
                    run_id,
                )
            )
    if not rows:
        return
    values = ", ".join(
        "(%s, %s, %s, %s, %s, %s, %s, %s, NOW(), NOW())" for _row in rows
    )
    params: list = []
    for row in rows:
        params.extend(row)
    cur.execute(
        "INSERT INTO dataset_links "
        "(id, name, dataset_id, linked_dataset_id, fields, linked_fields, "
        "first_seen_run_id, last_seen_run_id, created_at, updated_at) "
        f"VALUES {values} "
        "ON CONFLICT (dataset_id, name) DO UPDATE SET "
        "linked_dataset_id = EXCLUDED.linked_dataset_id, "
        "fields = EXCLUDED.fields, "
        "linked_fields = EXCLUDED.linked_fields, "
        "last_seen_run_id = EXCLUDED.last_seen_run_id, "
        "updated_at = NOW()",
        params,
    )


def links_of(dataset_id: str) -> list[dict]:
    """Return the links last seen in the same run as ``dataset_id``.

    Only an exact non-NULL match on ``last_seen_run_id`` counts: a link
    whose run has passed, or whose ``last_seen_run_id`` is NULL, is not
    returned. Sorted by name without regard to case, then by id.
    Raises LookupError for an unknown dataset.
    """
    with get_cursor() as cur:
        return links_from(cur, dataset_id)


def _format_link(row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "dataset": {"id": row["linked_id"], "name": row["linked_name"]},
        "fields": [
            {"field": field, "linked_field": linked_field}
            for field, linked_field in zip(
                row["fields"] or [], row["linked_fields"] or []
            )
        ],
    }


def links_from(cur, dataset_id: str, also: str | None = None) -> list[dict]:
    """Return the links of ``dataset_id`` last seen in its current run.

    Only an exact non-NULL match on ``last_seen_run_id`` counts, as
    :func:`links_of` requires. When *also* names a link of the dataset,
    that link is included too even when its run has passed, so a caller
    keeping an existing reference can still see it. Sorted by name
    without regard to case, then by id. Raises LookupError for an
    unknown dataset.
    """
    if "\x00" in dataset_id:
        raise LookupError(f"Dataset '{dataset_id}' not found.")
    cur.execute("SELECT last_seen_run_id FROM datasets WHERE id = %s", (dataset_id,))
    dataset = cur.fetchone()
    if dataset is None:
        raise LookupError(f"Dataset '{dataset_id}' not found.")
    rows = []
    last_seen = dataset["last_seen_run_id"]
    if last_seen is not None:
        cur.execute(
            "SELECT l.id, l.name, l.fields, l.linked_fields, "
            "linked.id AS linked_id, linked.name AS linked_name "
            "FROM dataset_links l "
            "JOIN datasets linked ON linked.id = l.linked_dataset_id "
            "WHERE l.dataset_id = %s AND l.last_seen_run_id = %s",
            (dataset_id, last_seen),
        )
        rows = cur.fetchall()
    if also and "\x00" not in also:
        cur.execute(
            "SELECT l.id, l.name, l.fields, l.linked_fields, "
            "linked.id AS linked_id, linked.name AS linked_name "
            "FROM dataset_links l "
            "JOIN datasets linked ON linked.id = l.linked_dataset_id "
            "WHERE l.id = %s AND l.dataset_id = %s",
            (also, dataset_id),
        )
        extra = cur.fetchone()
        if extra is not None and all(row["id"] != also for row in rows):
            rows.append(extra)
    rows = sorted(rows, key=lambda row: (row["name"].lower(), row["id"]))
    return [_format_link(row) for row in rows]
