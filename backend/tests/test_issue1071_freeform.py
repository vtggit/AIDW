"""Proof for issue 1071 — freeform dashboard arrangement, through the API.

One test against the test database: the plain dashboard and dashboard-item
updates store the grid fields and keep them across updates that do not name
them; PUT /api/dashboards/{id}/arrangement puts a dashboard's tiles in the
caller's order and sizes for everyone — admin only, in one transaction,
deleting only the caller's own layouts of those tiles — and stores nothing
for a refused request; a tile's create or delete parks on the dashboard's
row lock, so it cannot change the tiles while an arrangement is stored.
"""

import threading
import time
from contextlib import suppress

import psycopg2

from app.db.connection import get_connection_params


def _row_lock(dashboard_id: str):
    """A second transaction holding the dashboard's row, and its id.

    That id is how the test notices the application has parked on this very
    row: a waiting statement asks PostgreSQL to be woken when it ends.
    """
    conn = psycopg2.connect(**get_connection_params())
    conn.autocommit = False
    with conn.cursor() as cur:
        cur.execute(
            "SELECT id FROM dashboards WHERE id = %s FOR UPDATE", (dashboard_id,)
        )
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


def _while_parked(dashboard_id: str, request, what: str):
    """Run ``request`` while the dashboard's row is held elsewhere.

    The held row is released only once the request's transaction has parked
    on it, so the request cannot change the dashboard's tiles without first
    waiting for whatever holds the row — an arrangement among other things.
    """
    holder, holder_xid = _row_lock(dashboard_id)
    failure = []

    def free():
        try:
            probe = psycopg2.connect(**get_connection_params())
            deadline = time.monotonic() + 20
            try:
                while not _is_waiting_for(probe, holder_xid):
                    if time.monotonic() > deadline:
                        raise AssertionError(f"{what} never waited on the row")
                    time.sleep(0.05)
            finally:
                probe.close()
            holder.commit()
        except BaseException as exc:  # raised below, once the caller is back
            with suppress(Exception):
                holder.rollback()
            failure.append(exc)

    worker = threading.Thread(target=free)
    worker.start()
    try:
        return request()
    finally:
        worker.join(30)
        if failure:
            raise AssertionError(f"{what}: {failure[0]!r}")


def _post(client, url, payload, headers):
    response = client.post(url, json=payload, headers=headers)
    assert response.status_code == 201, response.text
    return response.json()


def test_issue1071_freeform(client, admin_headers, user_headers):
    # --- a dashboard with three tiles, another with one ---
    dash_a = _post(client, "/api/dashboards", {"name": "tiles a"}, admin_headers)
    dash_b = _post(client, "/api/dashboards", {"name": "tiles b"}, admin_headers)

    def make_tile(dashboard_id, name, position):
        return _post(
            client,
            "/api/dashboard-items",
            {
                "name": name,
                "dashboard_id": dashboard_id,
                "position": position,
            },
            admin_headers,
        )["id"]

    tile_a = make_tile(dash_a["id"], "a", 1)
    tile_b = make_tile(dash_a["id"], "b", 2)
    tile_c = make_tile(dash_a["id"], "c", 3)
    tile_d = make_tile(dash_b["id"], "d", 1)

    # --- an admin and another user each lay out one tile of each dashboard ---
    def make_layout(headers, name, tile_id):
        return _post(
            client,
            "/api/dashboard-item-layouts",
            {"name": name, "dashboard_item_id": tile_id},
            headers,
        )["id"]

    admin_layout_a = make_layout(admin_headers, "admin on a", tile_a)
    admin_layout_b = make_layout(admin_headers, "admin on d", tile_d)
    user_layout_a = make_layout(user_headers, "user on a", tile_a)
    user_layout_b = make_layout(user_headers, "user on d", tile_d)

    # --- the plain updates store the grid fields ---
    response = client.put(
        f"/api/dashboard-items/{tile_a}",
        json={"grid_col_start": 2, "grid_col_span": 6, "grid_row_span": 3},
        headers=admin_headers,
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["grid_col_start"] == 2
    assert body["grid_col_span"] == 6
    assert body["grid_row_span"] == 3

    response = client.put(
        f"/api/dashboards/{dash_a['id']}",
        json={"grid_columns": 8},
        headers=admin_headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["grid_columns"] == 8

    # ... and an update that does not name them keeps them
    response = client.put(
        f"/api/dashboard-items/{tile_a}",
        json={"title": "renamed a"},
        headers=admin_headers,
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["title"] == "renamed a"
    assert body["grid_col_start"] == 2
    assert body["grid_col_span"] == 6
    assert body["grid_row_span"] == 3

    response = client.put(
        f"/api/dashboards/{dash_a['id']}",
        json={"description": "kept"},
        headers=admin_headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["description"] == "kept"
    assert response.json()["grid_columns"] == 8

    # ... and a null or empty name is refused, with the name standing
    for bad_name in (None, ""):
        response = client.put(
            f"/api/dashboards/{dash_a['id']}",
            json={"name": bad_name},
            headers=admin_headers,
        )
        assert response.status_code == 422, response.text
    assert (
        client.get(f"/api/dashboards/{dash_a['id']}", headers=admin_headers).json()[
            "name"
        ]
        == "tiles a"
    )

    # a sent name still replaces it
    response = client.put(
        f"/api/dashboards/{dash_a['id']}",
        json={"name": "tiles a renamed"},
        headers=admin_headers,
    )
    assert response.status_code == 200, response.text
    assert response.json()["name"] == "tiles a renamed"

    # --- refused, and nothing is stored ---
    # the other user: every admin-only route the criteria name is refused
    assert (
        client.put(
            f"/api/dashboards/{dash_a['id']}/arrangement",
            json={"items": [{"id": tile_a}]},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"/api/dashboard-items/{tile_a}",
            json={"title": "nope"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"/api/dashboards/{dash_a['id']}",
            json={"description": "nope"},
            headers=user_headers,
        ).status_code
        == 403
    )

    # ... but the reads that user may make still answer
    assert client.get("/api/dashboards", headers=user_headers).status_code == 200
    assert (
        client.get(f"/api/dashboards/{dash_a['id']}", headers=user_headers).status_code
        == 200
    )
    assert client.get("/api/dashboard-items", headers=user_headers).status_code == 200
    assert (
        client.get("/api/dashboard-item-layouts", headers=user_headers).status_code
        == 200
    )

    # ... and a request with no token is refused as unauthenticated
    assert client.get("/api/dashboards").status_code == 401
    assert (
        client.put(
            f"/api/dashboards/{dash_a['id']}/arrangement", json={"items": []}
        ).status_code
        == 401
    )

    # an unknown dashboard
    assert (
        client.put(
            "/api/dashboards/no-such-dashboard/arrangement",
            json={"items": []},
            headers=admin_headers,
        ).status_code
        == 404
    )

    conflict_detail = (
        "This dashboard's tiles have changed in the meantime. "
        "Reload the page and arrange them again."
    )

    def arrange(items):
        return client.put(
            f"/api/dashboards/{dash_a['id']}/arrangement",
            json={"items": items},
            headers=admin_headers,
        )

    def assert_conflict(response):
        assert response.status_code == 409, response.text
        assert response.json()["detail"] == conflict_detail

    # a list with a tile missing
    assert_conflict(arrange([{"id": tile_a}, {"id": tile_b}]))
    # a list with a tile of the other dashboard
    assert_conflict(arrange([{"id": tile_a}, {"id": tile_b}, {"id": tile_d}]))
    # a list with a tile twice
    assert_conflict(
        arrange([{"id": tile_a}, {"id": tile_b}, {"id": tile_c}, {"id": tile_a}])
    )
    # an empty one
    assert_conflict(arrange([]))
    # sizes out of their range
    for bad_columns in (0, 13):
        response = arrange(
            [
                {"id": tile_a, "grid_col_span": bad_columns},
                {"id": tile_b},
                {"id": tile_c},
            ]
        )
        assert response.status_code == 422, response.text
    for bad_rows in (0, 7):
        response = arrange(
            [
                {"id": tile_a, "grid_row_span": bad_rows},
                {"id": tile_b},
                {"id": tile_c},
            ]
        )
        assert response.status_code == 422, response.text

    # afterwards the tiles are as before, and the admin still has both layouts
    items = client.get("/api/dashboard-items", headers=admin_headers).json()
    by_id = {record["id"]: record for record in items}
    assert by_id[tile_a]["position"] == 1
    assert by_id[tile_b]["position"] == 2
    assert by_id[tile_c]["position"] == 3
    assert by_id[tile_a]["grid_col_start"] == 2
    assert by_id[tile_a]["grid_col_span"] == 6
    assert by_id[tile_a]["grid_row_span"] == 3
    assert by_id[tile_b]["grid_col_span"] is None
    assert by_id[tile_b]["grid_row_span"] is None
    assert by_id[tile_c]["grid_col_start"] is None
    assert by_id[tile_d]["dashboard_id"] == dash_b["id"]
    assert by_id[tile_d]["position"] == 1
    admin_layouts = {
        record["id"]
        for record in client.get(
            "/api/dashboard-item-layouts", headers=admin_headers
        ).json()
    }
    assert admin_layout_a in admin_layouts
    assert admin_layout_b in admin_layouts

    # --- a tile change waits for the dashboard's row, as an arrangement does ---
    def create_tile_e():
        return client.post(
            "/api/dashboard-items",
            json={"name": "e", "dashboard_id": dash_a["id"]},
            headers=admin_headers,
        )

    response = _while_parked(dash_a["id"], create_tile_e, "a tile creation")
    assert response.status_code == 201, response.text
    tile_e = response.json()["id"]

    def delete_tile_e():
        return client.delete(f"/api/dashboard-items/{tile_e}", headers=admin_headers)

    response = _while_parked(dash_a["id"], delete_tile_e, "a tile deletion")
    assert response.status_code == 204, response.text

    items = client.get("/api/dashboard-items", headers=admin_headers).json()
    assert {
        record["id"] for record in items if record["dashboard_id"] == dash_a["id"]
    } == {tile_a, tile_b, tile_c}

    # --- saved: the new order and sizes stand for everyone ---
    response = arrange(
        [
            {"id": tile_c, "grid_col_span": 6, "grid_row_span": None},
            {"id": tile_b},
            {"id": tile_a, "grid_row_span": 4},
        ]
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert [record["id"] for record in body] == [tile_c, tile_b, tile_a]
    assert [record["position"] for record in body] == [1, 2, 3]
    by_id = {record["id"]: record for record in body}
    assert by_id[tile_c]["grid_col_span"] == 6
    assert by_id[tile_c]["grid_row_span"] is None
    assert by_id[tile_b]["grid_col_span"] is None
    assert by_id[tile_b]["grid_row_span"] is None
    assert by_id[tile_a]["grid_col_span"] is None
    assert by_id[tile_a]["grid_row_span"] == 4
    assert by_id[tile_a]["grid_col_start"] is None
    assert by_id[tile_b]["grid_col_start"] is None
    assert by_id[tile_c]["grid_col_start"] is None
    assert all(record["dashboard_id"] == dash_a["id"] for record in body)

    # for the other user, too
    items = client.get("/api/dashboard-items", headers=user_headers).json()
    a_tiles = [record for record in items if record["dashboard_id"] == dash_a["id"]]
    assert [record["id"] for record in a_tiles] == [tile_c, tile_b, tile_a]
    assert [record["position"] for record in a_tiles] == [1, 2, 3]
    d_tile = next(record for record in items if record["id"] == tile_d)
    assert d_tile["position"] == 1
    assert d_tile["grid_col_span"] is None
    assert d_tile["grid_row_span"] is None

    # the admin has no layout for this dashboard's tile any more, still the
    # one for the other dashboard's; the other user has both
    admin_layouts = {
        record["id"]
        for record in client.get(
            "/api/dashboard-item-layouts", headers=admin_headers
        ).json()
    }
    assert admin_layout_a not in admin_layouts
    assert admin_layout_b in admin_layouts
    user_layouts = {
        record["id"]
        for record in client.get(
            "/api/dashboard-item-layouts", headers=user_headers
        ).json()
    }
    assert user_layout_a in user_layouts
    assert user_layout_b in user_layouts

    # --- saved again with another order and no sizes: every size automatic ---
    response = arrange([{"id": tile_b}, {"id": tile_a}, {"id": tile_c}])
    assert response.status_code == 200, response.text
    body = response.json()
    assert [record["id"] for record in body] == [tile_b, tile_a, tile_c]
    assert [record["position"] for record in body] == [1, 2, 3]
    for record in body:
        assert record["grid_col_span"] is None
        assert record["grid_row_span"] is None
        assert record["grid_col_start"] is None

    # --- a dashboard without tiles takes an empty list and answers with one ---
    dash_c = _post(client, "/api/dashboards", {"name": "no tiles"}, admin_headers)
    response = client.put(
        f"/api/dashboards/{dash_c['id']}/arrangement",
        json={"items": []},
        headers=admin_headers,
    )
    assert response.status_code == 200, response.text
    assert response.json() == []
