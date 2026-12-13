"""Proof for issue #1068 — deleting a tile or a dashboard takes its dependents.

A tile is more than its own row: it has ``dashboard_item_fields`` rows, a
``dashboard_item_layouts`` row per user who placed it, and it remembers the suggestion
it was accepted from. ``DELETE /api/dashboard-items/{id}`` removes all of that and
hands the suggestion back to the inbox — ``suggested``, so it can be accepted a second
time, or ``stale`` when the source has since lost a field the suggestion needs
(discovery revives it once the field is back) — and never overwrites a decision the user
made elsewhere, such as a dismissal. ``DELETE /api/dashboards/{id}`` takes the tiles on
it the same way, in the same transaction: a step that fails leaves nothing deleted, and
another dashboard's tiles are not looked at, and a delete that finds the dashboard
already gone leaves every tile, and every suggestion, where it is.
"""

import threading
import time
from contextlib import suppress

import psycopg2

from app.db.connection import get_connection_params, get_cursor
from tests.test_dashboard_item_data import (
    _accept,
    _data,
    _dataset_id,
    _discover,
    _enable_data,
    _suggestions_for_source,
)

_DEPENDENT_TABLES = ("dashboard_item_fields", "dashboard_item_layouts")


def _expected(fields: int, layouts: int) -> dict:
    """An expected pair of dependent-row counts."""
    return {"dashboard_item_fields": fields, "dashboard_item_layouts": layouts}


# ------------------------------------------------------------------ row inspection


def _count(query: str, params: tuple = ()) -> int:
    with get_cursor() as cur:
        cur.execute(query, params)
        return cur.fetchone()["count"]


def _dependent_counts(tile_id: str) -> dict:
    """How many rows of each dependent table name this tile."""
    return {
        table: _count(
            f"SELECT count(*) FROM {table} WHERE dashboard_item_id = %s",
            (tile_id,),
        )
        for table in _DEPENDENT_TABLES
    }


def _dangling_counts() -> dict:
    """How many rows of each dependent table name no tile that exists."""
    return {
        table: _count(
            f"SELECT count(*) FROM {table} t "
            "WHERE t.dashboard_item_id IS NULL OR NOT EXISTS "
            "(SELECT 1 FROM dashboard_items i "
            "WHERE i.id = t.dashboard_item_id)"
        )
        for table in _DEPENDENT_TABLES
    }


def _tiles(client, headers) -> dict:
    response = client.get("/api/dashboard-items", headers=headers)
    assert response.status_code == 200, response.text
    return {tile["id"]: tile for tile in response.json()}


def _boards(client, headers) -> dict:
    response = client.get("/api/dashboards", headers=headers)
    assert response.status_code == 200, response.text
    return {board["id"]: board for board in response.json()}


def _status(client, headers, suggestion_id: str) -> str:
    response = client.get(f"/api/suggestions/{suggestion_id}", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()["status"]


def _statuses(client, headers) -> dict:
    response = client.get("/api/suggestions", headers=headers)
    assert response.status_code == 200, response.text
    return {row["id"]: row["status"] for row in response.json()}


# ------------------------------------------------------------------- public moves


def _item_url(tile_id: str) -> str:
    return f"/api/dashboard-items/{tile_id}"


def _board_url(dashboard_id: str) -> str:
    return f"/api/dashboards/{dashboard_id}"


def _accept_url(suggestion_id: str) -> str:
    return f"/api/suggestions/{suggestion_id}/accept"


def _dismiss_url(suggestion_id: str) -> str:
    return f"/api/suggestions/{suggestion_id}/dismiss"


def _discover_url(source_id: str) -> str:
    return f"/api/sources/{source_id}/discover"


def _place(client, headers, tile_id: str) -> None:
    """One user records their layout for one tile."""
    response = client.post(
        "/api/dashboard-item-layouts",
        json={"name": f"placement-{tile_id}", "dashboard_item_id": tile_id},
        headers=headers,
    )
    assert response.status_code == 201, response.text


def _move(client, headers, tile_id: str, dashboard_id: str) -> None:
    response = client.put(
        _item_url(tile_id),
        json={"dashboard_id": dashboard_id},
        headers=headers,
    )
    assert response.status_code == 200, response.text


def _delete(client, headers, url: str) -> int:
    response = client.delete(url, headers=headers)
    assert response.status_code in (204, 404), f"{url} -> {response.status_code}"
    return response.status_code


def _tile_row_lock(tile_id: str):
    """A second transaction holding one tile's row, so deleting it has to wait."""
    conn = psycopg2.connect(**get_connection_params())
    conn.autocommit = False
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id FROM dashboard_items WHERE id = %s FOR UPDATE", (tile_id,)
        )
        assert cur.fetchone() is not None
    return conn


def _delete_while_blocked(client, headers, url: str, monkeypatch) -> None:
    """A delete that cannot finish: it must fail rather than half-delete.

    A statement timeout on the application's own connection ends the waiting
    transaction with an error, which is how any other failing step would end it.
    """
    monkeypatch.setenv("DB_STATEMENT_TIMEOUT_MS", "2000")
    try:
        response = client.delete(url, headers=headers)
        failed = response.status_code >= 500
    except Exception:  # the failed transaction surfaces to the caller
        failed = True
    finally:
        monkeypatch.delenv("DB_STATEMENT_TIMEOUT_MS", raising=False)
    assert failed, f"{url} went through while its row was locked elsewhere"


def _suggestion_id(client, headers, source_id: str, title: str) -> str:
    rows = _suggestions_for_source(client, headers, source_id)
    return next(row["id"] for row in rows if row["title"] == title)


def _row_lock(table: str, row_id: str):
    """A second transaction holding one row, and the id it is known by.

    That id is how the test notices the application has parked on this very row:
    a waiting statement asks PostgreSQL to be woken when it ends.
    """
    conn = psycopg2.connect(**get_connection_params())
    conn.autocommit = False
    with conn.cursor() as cur:
        cur.execute(f"SELECT id FROM {table} WHERE id = %s FOR UPDATE", (row_id,))
        assert cur.fetchone() is not None
        cur.execute("SELECT txid_current()::text")
        return conn, cur.fetchone()[0]


def _is_waiting_for(probe, holder_xid: str) -> bool:
    """True when another transaction has parked waiting for ``holder_xid``."""
    with probe.cursor() as cur:
        cur.execute(
            "SELECT 1 FROM pg_locks WHERE locktype = 'transactionid' "
            "AND NOT granted AND transactionid::text = %s",
            (holder_xid,),
        )
        return cur.fetchone() is not None


def _delete_while_row_is_taken(
    client, headers, url: str, holder, holder_xid: str, mutate: str, monkeypatch
) -> int:
    """A delete whose last step is overtaken by another transaction.

    ``holder`` already locks a row the delete needs. The delete parks on that lock;
    only then does ``mutate`` run and commit on ``holder``, so the delete resumes
    facing a row another transaction has just rewritten or removed. What it did
    before parking has to stand or fall as one decision: a delete that ends finding
    its subject gone leaves every tile where it is, and releasing a suggestion never
    covers up the status that newer transaction wrote.
    """
    failure = []
    monkeypatch.setenv("DB_STATEMENT_TIMEOUT_MS", "30000")

    def hand_over():
        try:
            probe = psycopg2.connect(**get_connection_params())
            deadline = time.monotonic() + 20
            try:
                while not _is_waiting_for(probe, holder_xid):
                    if time.monotonic() > deadline:
                        raise AssertionError(
                            f"{url} never waited on the row held elsewhere"
                        )
                    time.sleep(0.05)
            finally:
                probe.close()
            with holder.cursor() as cur:
                cur.execute(mutate)
            holder.commit()
        except BaseException as exc:  # raised below, once the caller is back
            with suppress(Exception):
                holder.rollback()
            failure.append(exc)

    worker = threading.Thread(target=hand_over)
    worker.start()
    try:
        response = client.delete(url, headers=headers)
    finally:
        worker.join(30)
        monkeypatch.delenv("DB_STATEMENT_TIMEOUT_MS", raising=False)
    if failure:
        raise AssertionError(f"{url}: {failure[0]!r}")
    return response.status_code


# ------------------------------------------------------------------------- proof


def test_issue1068_freeform(client, admin_headers, user_headers, monkeypatch):
    _enable_data(monkeypatch)

    # ------------------------------------------------------------- a tile deleted
    source = _discover(client, admin_headers, monkeypatch)
    tile = _accept(client, admin_headers, source, "Orders by ShipCountry")
    second = _accept(client, admin_headers, source, "Freight by ShipCountry")
    retired = _accept(client, admin_headers, source, "Total Freight")
    tile_suggestion = tile["source_suggestion_id"]
    second_suggestion = second["source_suggestion_id"]
    retired_suggestion = retired["source_suggestion_id"]

    dismissed = client.post(_dismiss_url(retired_suggestion), headers=admin_headers)
    assert dismissed.status_code == 200, dismissed.text
    for headers in (admin_headers, user_headers):
        for placed in (tile, second):
            _place(client, headers, placed["id"])

    # Both tiles really do have dependents to lose: one field row per axis the
    # suggestion carried, and one layout row for each of the two users.
    tile_rows = _dependent_counts(tile["id"])
    assert tile_rows["dashboard_item_fields"] >= 1
    assert tile_rows["dashboard_item_layouts"] == 2
    second_rows = _dependent_counts(second["id"])
    assert second_rows["dashboard_item_fields"] >= 1
    assert second_rows["dashboard_item_layouts"] == 2
    assert _dangling_counts() == _expected(0, 0)

    # A step that fails costs the whole deletion: the tile, its rows and its
    # suggestion's status all stay exactly as they were.
    lock = _tile_row_lock(tile["id"])
    try:
        blocked = _item_url(tile["id"])
        _delete_while_blocked(client, admin_headers, blocked, monkeypatch)
    finally:
        lock.rollback()
        lock.close()

    assert tile["id"] in _tiles(client, admin_headers)
    assert _dependent_counts(tile["id"]) == tile_rows
    assert _status(client, admin_headers, tile_suggestion) == "accepted"

    assert _delete(client, admin_headers, _item_url(tile["id"])) == 204

    tiles = _tiles(client, admin_headers)
    assert tile["id"] not in tiles
    assert second["id"] in tiles
    assert _dependent_counts(tile["id"]) == _expected(0, 0)
    assert _dependent_counts(second["id"]) == second_rows
    assert _dangling_counts() == _expected(0, 0)

    assert _status(client, admin_headers, tile_suggestion) == "suggested"
    assert _status(client, admin_headers, second_suggestion) == "accepted"
    assert _status(client, admin_headers, retired_suggestion) == "dismissed"

    # Back in the inbox it is accepted again — a new tile, charting the same thing.
    again = client.post(_accept_url(tile_suggestion), headers=admin_headers)
    assert again.status_code == 200, again.text
    revived = again.json()
    assert revived["id"] != tile["id"]
    chart = _data(client, admin_headers, revived["id"])
    assert chart.status_code == 200, chart.text
    assert sorted(
        (point["label"], point["value"]) for point in chart.json()["series"]
    ) == [("France", 3), ("UK", 3), ("USA", 4)]

    # ---------------------------------------------- a suggestion dismissed since
    assert _delete(client, admin_headers, _item_url(retired["id"])) == 204

    assert _status(client, admin_headers, retired_suggestion) == "dismissed"
    assert _dependent_counts(retired["id"]) == _expected(0, 0)

    # ------------------------------------------------- a tile missing its field
    temporal = _discover(client, admin_headers, monkeypatch)
    line = _accept(client, admin_headers, temporal, "Freight over OrderDate")
    line_suggestion = _suggestion_id(
        client, admin_headers, temporal, "Freight over OrderDate"
    )
    assert line["source_suggestion_id"] == line_suggestion

    with get_cursor() as cur:
        cur.execute(
            "DELETE FROM discovered_fields WHERE dataset_id = %s "
            "AND name = 'OrderDate'",
            (_dataset_id(temporal),),
        )

    assert _delete(client, admin_headers, _item_url(line["id"])) == 204

    assert _status(client, admin_headers, line_suggestion) == "stale"
    assert _dependent_counts(line["id"]) == _expected(0, 0)

    rediscovered = client.post(_discover_url(temporal), headers=admin_headers)
    assert rediscovered.status_code == 200, rediscovered.text
    assert _status(client, admin_headers, line_suggestion) == "suggested"

    # ---------------------------------------------- a dashboard with two tiles
    board_source = _discover(client, admin_headers, monkeypatch)
    board = client.post(
        "/api/dashboards", json={"name": "Board one"}, headers=admin_headers
    ).json()
    neighbour = client.post(
        "/api/dashboards", json={"name": "Board two"}, headers=admin_headers
    ).json()
    left = _accept(client, admin_headers, board_source, "Orders by ShipCountry")
    right = _accept(client, admin_headers, board_source, "Freight by ShipCountry")
    outsider = _accept(client, admin_headers, board_source, "Orders details")
    left_suggestion = left["source_suggestion_id"]
    right_suggestion = right["source_suggestion_id"]
    outsider_suggestion = outsider["source_suggestion_id"]
    for placed, target in ((left, board), (right, board), (outsider, neighbour)):
        _move(client, admin_headers, placed["id"], target["id"])
        _place(client, admin_headers, placed["id"])
    _place(client, user_headers, right["id"])

    outsider_rows = _dependent_counts(outsider["id"])
    assert outsider_rows["dashboard_item_fields"] >= 1
    assert outsider_rows["dashboard_item_layouts"] == 1

    lock = _tile_row_lock(left["id"])
    try:
        blocked = _board_url(board["id"])
        _delete_while_blocked(client, admin_headers, blocked, monkeypatch)
    finally:
        lock.rollback()
        lock.close()

    assert board["id"] in _boards(client, admin_headers)
    assert {left["id"], right["id"]} <= set(_tiles(client, admin_headers))
    assert _status(client, admin_headers, left_suggestion) == "accepted"

    assert _delete(client, admin_headers, _board_url(board["id"])) == 204

    tiles = _tiles(client, admin_headers)
    assert left["id"] not in tiles
    assert right["id"] not in tiles
    assert board["id"] not in _boards(client, admin_headers)
    for gone in (left, right):
        assert _dependent_counts(gone["id"]) == _expected(0, 0)
    assert _status(client, admin_headers, left_suggestion) == "suggested"
    assert _status(client, admin_headers, right_suggestion) == "suggested"
    assert _dangling_counts() == _expected(0, 0)

    assert neighbour["id"] in _boards(client, admin_headers)
    assert outsider["id"] in tiles
    assert _dependent_counts(outsider["id"]) == outsider_rows
    assert _status(client, admin_headers, outsider_suggestion) == "accepted"

    # --------------------- a dashboard row someone else deletes in the meantime
    raced_source = _discover(client, admin_headers, monkeypatch)
    raced = client.post(
        "/api/dashboards", json={"name": "Raced board"}, headers=admin_headers
    ).json()
    aboard = _accept(client, admin_headers, raced_source, "Orders by ShipCountry")
    aboard_suggestion = aboard["source_suggestion_id"]
    _move(client, admin_headers, aboard["id"], raced["id"])
    _place(client, admin_headers, aboard["id"])
    # A tile no dashboard holds is no one's to take away either.
    aside = client.post(
        "/api/dashboard-items", json={"name": "Aside"}, headers=admin_headers
    ).json()
    aboard_rows = _dependent_counts(aboard["id"])
    assert aboard_rows["dashboard_item_fields"] >= 1
    assert aboard_rows["dashboard_item_layouts"] == 1

    holder, held = _row_lock("dashboards", raced["id"])
    try:
        overtaken = _delete_while_row_is_taken(
            client,
            admin_headers,
            _board_url(raced["id"]),
            holder,
            held,
            f"DELETE FROM dashboards WHERE id = '{raced['id']}'",
            monkeypatch,
        )
    finally:
        holder.close()

    assert overtaken == 404
    assert raced["id"] not in _boards(client, admin_headers)
    survivors = _tiles(client, admin_headers)
    assert aboard["id"] in survivors
    assert aside["id"] in survivors
    assert _dependent_counts(aboard["id"]) == aboard_rows
    assert _status(client, admin_headers, aboard_suggestion) == "accepted"
    assert _dangling_counts() == _expected(0, 0)

    # ------------------- a status someone else decides while the tile goes away
    rival_source = _discover(client, admin_headers, monkeypatch)
    rival = _accept(client, admin_headers, rival_source, "Freight by ShipCountry")
    rival_suggestion = rival["source_suggestion_id"]
    _place(client, admin_headers, rival["id"])

    holder, held = _row_lock("suggestions", rival_suggestion)
    try:
        dismissed_elsewhere = _delete_while_row_is_taken(
            client,
            admin_headers,
            _item_url(rival["id"]),
            holder,
            held,
            "UPDATE suggestions SET status = 'dismissed' "
            f"WHERE id = '{rival_suggestion}'",
            monkeypatch,
        )
    finally:
        holder.close()

    assert dismissed_elsewhere == 204
    assert rival["id"] not in _tiles(client, admin_headers)
    assert _dependent_counts(rival["id"]) == _expected(0, 0)
    assert _status(client, admin_headers, rival_suggestion) == "dismissed"

    # --------------------- a dashboard without tiles, a tile no suggestion made
    empty = client.post(
        "/api/dashboards", json={"name": "No tiles"}, headers=admin_headers
    ).json()
    hand_made = client.post(
        "/api/dashboard-items", json={"name": "Handmade"}, headers=admin_headers
    ).json()
    everything = _statuses(client, admin_headers)

    assert _delete(client, admin_headers, _board_url(empty["id"])) == 204
    assert _delete(client, admin_headers, _item_url(hand_made["id"])) == 204
    assert _delete(client, admin_headers, _board_url(empty["id"])) == 404
    assert _delete(client, admin_headers, _item_url(hand_made["id"])) == 404

    assert empty["id"] not in _boards(client, admin_headers)
    assert hand_made["id"] not in _tiles(client, admin_headers)
    assert _statuses(client, admin_headers) == everything
    assert _dangling_counts() == _expected(0, 0)
