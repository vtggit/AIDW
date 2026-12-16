"""Proving test for Issue #1160 — what became of the suggestions.

GET /api/suggestions/outcomes counts every suggestion by the kind it is — its item
type and aggregation — with its status, and, of the accepted ones, what the tile
made from it kept, changed or retitled: kept when the tile still carries the
suggestion's type, aggregation and fields, changed when it differs in any of them,
retitled when, kept or changed, its title is no longer the suggestion's. An
accepted suggestion no tile names is neither kept nor changed, and a suggestion
without a kind counts under the kind where the missing part is null, which sorts
first. The route answers any signed-in user, as the list does, and stands ahead of
the id routes so "outcomes" is never read as a suggestion id.
"""

from app.db.connection import get_cursor
from tests.test_dashboard_item_data import (
    _accept,
    _dataset_id,
    _discover,
    _field_id,
    _suggestions_for_source,
)

ZERO_COUNTS = {
    "made": 0,
    "open": 0,
    "stale": 0,
    "dismissed": 0,
    "accepted": 0,
    "kept": 0,
    "changed": 0,
    "retitled": 0,
}


def _outcomes(client, headers):
    response = client.get("/api/suggestions/outcomes", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def _expect_kind(body, item_type, aggregation, **counts):
    kind = next(
        k
        for k in body["kinds"]
        if k["item_type"] == item_type and k["aggregation"] == aggregation
    )
    expected = dict(ZERO_COUNTS, **counts)
    assert kind == {
        "item_type": item_type,
        "aggregation": aggregation,
        **expected,
    }, kind


def _expect_total(body, **counts):
    assert body["total"] == dict(ZERO_COUNTS, **counts), body["total"]


def test_issue1160_freeform(client, admin_headers, user_headers, monkeypatch):
    # ------------------------------------------------------- nothing yet
    # No suggestion: the plain user reads no kind and every count at zero.
    assert _outcomes(client, user_headers) == {"kinds": [], "total": dict(ZERO_COUNTS)}

    # ------------------------------------------------- six suggestions
    # The Orders dataset turns into the full item mix: one of each kind.
    sid = _discover(client, admin_headers, monkeypatch)
    assert len(_suggestions_for_source(client, admin_headers, sid)) == 6

    body = _outcomes(client, admin_headers)
    assert [(k["item_type"], k["aggregation"]) for k in body["kinds"]] == [
        ("bar", "count"),
        ("bar", "sum"),
        ("kpi", "count"),
        ("kpi", "sum"),
        ("line", "sum"),
        ("table", "none"),
    ]
    for kind in body["kinds"]:
        assert kind == {
            "item_type": kind["item_type"],
            "aggregation": kind["aggregation"],
            **dict(ZERO_COUNTS, made=1, open=1),
        }

    # ------------------------------------------------- what became of them
    bar_count_tile = _accept(client, admin_headers, sid, "Orders by ShipCountry")
    bar_sum_tile = _accept(client, admin_headers, sid, "Freight by ShipCountry")
    line_sum_tile = _accept(client, admin_headers, sid, "Freight over OrderDate")
    kpi_sum_tile = _accept(client, admin_headers, sid, "Total Freight")

    # The bar-count tile is retitled, the bar-sum tile averaged — the plain tile
    # update — and the line tile removed, which hands its suggestion back to the
    # inbox.
    assert (
        client.put(
            f"/api/dashboard-items/{bar_count_tile['id']}",
            json={"title": "Orders by country"},
            headers=admin_headers,
        ).status_code
        == 200
    )
    assert (
        client.put(
            f"/api/dashboard-items/{bar_sum_tile['id']}",
            json={"aggregation": "avg"},
            headers=admin_headers,
        ).status_code
        == 200
    )
    assert (
        client.delete(
            f"/api/dashboard-items/{line_sum_tile['id']}", headers=admin_headers
        ).status_code
        == 204
    )
    line_suggestion = next(
        s
        for s in _suggestions_for_source(client, admin_headers, sid)
        if s["title"] == "Freight over OrderDate"
    )
    assert line_suggestion["status"] == "suggested"  # released, ready to re-accept

    table_suggestion = next(
        s
        for s in _suggestions_for_source(client, admin_headers, sid)
        if s["title"] == "Orders details"
    )
    assert (
        client.post(
            f"/api/suggestions/{table_suggestion['id']}/dismiss",
            headers=admin_headers,
        ).status_code
        == 200
    )

    # Two more through the plain suggestion API: a bar-count one as stale, and a
    # line-sum one as accepted that no tile names.
    assert (
        client.post(
            "/api/suggestions",
            json={
                "name": "stale bars",
                "item_type": "bar",
                "aggregation": "count",
                "status": "stale",
            },
            headers=admin_headers,
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/api/suggestions",
            json={
                "name": "orphan line",
                "item_type": "line",
                "aggregation": "sum",
                "status": "accepted",
            },
            headers=admin_headers,
        ).status_code
        == 201
    )

    body = _outcomes(client, admin_headers)
    _expect_kind(body, "bar", "count", made=2, stale=1, accepted=1, kept=1, retitled=1)
    _expect_kind(body, "bar", "sum", made=1, accepted=1, changed=1)
    _expect_kind(body, "kpi", "count", made=1, open=1)
    _expect_kind(body, "kpi", "sum", made=1, accepted=1, kept=1)
    _expect_kind(body, "line", "sum", made=2, open=1, accepted=1)
    _expect_kind(body, "table", "none", made=1, dismissed=1)
    _expect_total(
        body,
        made=8,
        open=2,
        stale=1,
        dismissed=1,
        accepted=4,
        kept=2,
        changed=1,
        retitled=1,
    )

    # ------------------------------------------------------ fields alone
    # The Total Freight tile's measure becomes CustomerID, in the database: the
    # fields alone decide kept from changed.
    ds = _dataset_id(sid)
    with get_cursor() as cur:
        cur.execute(
            "UPDATE dashboard_item_fields SET discovered_field_id = %s "
            "WHERE dashboard_item_id = %s AND field_role = 'measure'",
            (_field_id(ds, "CustomerID"), kpi_sum_tile["id"]),
        )

    body = _outcomes(client, admin_headers)
    _expect_kind(body, "kpi", "sum", made=1, accepted=1, changed=1)
    _expect_total(
        body,
        made=8,
        open=2,
        stale=1,
        dismissed=1,
        accepted=4,
        kept=1,
        changed=2,
        retitled=1,
    )

    # ------------------------------------------------- the kind of chart alone
    # The Orders-by-ShipCountry tile becomes a pie: the item type alone decides
    # kept from changed.
    assert (
        client.put(
            f"/api/dashboard-items/{bar_count_tile['id']}",
            json={"item_type": "pie"},
            headers=admin_headers,
        ).status_code
        == 200
    )

    body = _outcomes(client, admin_headers)
    _expect_kind(
        body, "bar", "count", made=2, stale=1, accepted=1, changed=1, retitled=1
    )
    _expect_total(
        body,
        made=8,
        open=2,
        stale=1,
        dismissed=1,
        accepted=4,
        kept=0,
        changed=3,
        retitled=1,
    )

    # ----------------------------------------------------------- no kind
    # A suggestion with only a name and a status: its kind has a null part, and
    # the null part sorts ahead of the six.
    assert (
        client.post(
            "/api/suggestions",
            json={"name": "mystery", "status": "suggested"},
            headers=admin_headers,
        ).status_code
        == 201
    )

    body = _outcomes(client, admin_headers)
    assert [(k["item_type"], k["aggregation"]) for k in body["kinds"]] == [
        (None, None),
        ("bar", "count"),
        ("bar", "sum"),
        ("kpi", "count"),
        ("kpi", "sum"),
        ("line", "sum"),
        ("table", "none"),
    ]
    _expect_kind(body, None, None, made=1, open=1)
    _expect_total(
        body,
        made=9,
        open=3,
        stale=1,
        dismissed=1,
        accepted=4,
        kept=0,
        changed=3,
        retitled=1,
    )

    # ---------------------------------------------------------- who may
    # No sign-in: refused. The id routes still answer a suggestion by its id,
    # and 404 for an id that names none.
    bar_suggestion = next(
        s
        for s in _suggestions_for_source(client, admin_headers, sid)
        if s["title"] == "Orders by ShipCountry"
    )
    assert client.get("/api/suggestions/outcomes").status_code in (401, 403)
    assert (
        client.get(
            f"/api/suggestions/{bar_suggestion['id']}", headers=admin_headers
        ).status_code
        == 200
    )
    assert (
        client.get(
            "/api/suggestions/no-such-suggestion", headers=admin_headers
        ).status_code
        == 404
    )

    # The plain user: the admin-only routes the counts were built through refuse
    # it, the reads it may make still answer with the same body, and a request
    # with no token is refused as unauthenticated.
    assert (
        client.post(
            "/api/suggestions", json={"name": "no"}, headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"/api/dashboard-items/{bar_count_tile['id']}",
            json={"title": "no"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/suggestions/{bar_suggestion['id']}/accept", headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/suggestions/{table_suggestion['id']}/dismiss",
            headers=user_headers,
        ).status_code
        == 403
    )
    assert client.get("/api/suggestions", headers=user_headers).status_code == 200
    assert (
        client.get(
            f"/api/suggestions/{bar_suggestion['id']}", headers=user_headers
        ).status_code
        == 200
    )
    assert _outcomes(client, user_headers) == body
    assert client.get("/api/suggestions/outcomes").status_code in (401, 403)
    assert client.get("/api/suggestions").status_code in (401, 403)
