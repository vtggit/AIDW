"""Proving test for issue #1167 — the feed-credentials routes answer through
response models.

Proves every acceptance criterion against the test database:

* a stored credential: an admin creates one and rotates its key; rotate
  answers exactly the nine ``FeedCredentialResponse`` fields plus ``key``,
  with ``key_prefix`` the key's first eight characters; the list answers
  exactly those nine fields for every credential and lists the new one
  once; get answers exactly those nine fields, with the rotated prefix;
* a record carrying more than the models name: the service returned by
  ``get_service()``, patched for this step only, answers with the record
  plus ``key_hash`` and an extra ``internal_note``; the list and the get
  each answer only the nine fields, and rotate only the nine fields and
  ``key``, with the prefix still the key's first eight characters;
* the API schema in ``app.openapi()``: the list answers an array of
  ``FeedCredentialResponse``, get answers ``FeedCredentialResponse``, and
  rotate answers ``FeedCredentialRotateResponse`` — the nine fields plus
  the required ``key`` — while ``FeedCredentialResponse``'s properties are
  the nine fields;
* as before: a non-admin (role 'user') gets 403 from the list, get and
  rotate, an unknown id answers 404 from get and rotate, and a request
  with no token is refused as unauthenticated.
"""

import app.api.feed_credentials as feed_credentials_api

# The nine fields FeedCredentialResponse names.
NINE_FIELDS = {
    "id",
    "name",
    "principal",
    "key_prefix",
    "revoked",
    "pii_reader",
    "created_at",
    "updated_at",
    "last_used_at",
}


def _response_schema(spec: dict, path: str, method: str) -> dict:
    return spec["paths"][path][method]["responses"]["200"]["content"][
        "application/json"
    ]["schema"]


def test_issue1167_freeform(client, admin_headers, user_headers, monkeypatch):
    # ----------------------------------------------------- a stored credential
    created = client.post(
        "/api/feed-credentials",
        json={"name": "issue1167 feed", "principal": "issue1167:svc"},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    entity_id = created.json()["id"]

    rotated = client.post(
        f"/api/feed-credentials/{entity_id}/rotate", headers=admin_headers
    )
    assert rotated.status_code == 200, rotated.text
    body = rotated.json()
    assert set(body) == NINE_FIELDS | {"key"}
    key = body["key"]
    assert key and body["key_prefix"] == key[:8]

    listing = client.get("/api/feed-credentials", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    items = listing.json()
    assert isinstance(items, list) and items
    for item in items:
        assert set(item) == NINE_FIELDS
    assert sum(1 for item in items if item["id"] == entity_id) == 1

    detail = client.get(f"/api/feed-credentials/{entity_id}", headers=admin_headers)
    assert detail.status_code == 200, detail.text
    assert set(detail.json()) == NINE_FIELDS
    assert detail.json()["key_prefix"] == key[:8]

    # --------------------------------------------------------- the API schema
    spec = client.app.openapi()
    list_schema = _response_schema(spec, "/api/feed-credentials", "get")
    assert list_schema["type"] == "array"
    assert list_schema["items"]["$ref"].endswith("FeedCredentialResponse")
    assert _response_schema(spec, "/api/feed-credentials/{entity_id}", "get")[
        "$ref"
    ].endswith("FeedCredentialResponse")
    assert _response_schema(spec, "/api/feed-credentials/{entity_id}/rotate", "post")[
        "$ref"
    ].endswith("FeedCredentialRotateResponse")

    schemas = spec["components"]["schemas"]
    assert set(schemas["FeedCredentialResponse"]["properties"]) == NINE_FIELDS
    rotate_schema = schemas["FeedCredentialRotateResponse"]
    assert set(rotate_schema["properties"]) == NINE_FIELDS | {"key"}
    assert "key" in rotate_schema["required"]

    # ------------------------------------------------------------ as before
    # A non-admin (role 'user') is refused from every route the criteria
    # name; this resource grants the user no reads of its own.
    for path in (
        "/api/feed-credentials",
        f"/api/feed-credentials/{entity_id}",
    ):
        forbidden = client.get(path, headers=user_headers)
        assert forbidden.status_code == 403, forbidden.text
    forbidden_rotate = client.post(
        f"/api/feed-credentials/{entity_id}/rotate", headers=user_headers
    )
    assert forbidden_rotate.status_code == 403, forbidden_rotate.text

    # An unknown id answers 404 from get and rotate.
    unknown_get = client.get(
        "/api/feed-credentials/does-not-exist", headers=admin_headers
    )
    assert unknown_get.status_code == 404, unknown_get.text
    unknown_rotate = client.post(
        "/api/feed-credentials/does-not-exist/rotate", headers=admin_headers
    )
    assert unknown_rotate.status_code == 404, unknown_rotate.text

    # No token: still refused as unauthenticated.
    for path in (
        "/api/feed-credentials",
        f"/api/feed-credentials/{entity_id}",
    ):
        assert client.get(path).status_code == 401
    assert client.post(f"/api/feed-credentials/{entity_id}/rotate").status_code == 401

    # ------------- a record carrying more than the models name
    # The service answers with the stored record plus key_hash and an extra
    # internal_note; patched for this step only, so it affects only the
    # three requests below.
    extra_record = {**detail.json(), "key_hash": "0" * 64, "internal_note": "internal"}

    def _patched_update(entity_id, payload, actor=None):
        # The real update path persists the new key material and answers with
        # the updated record; the patch keeps key_hash and internal_note.
        updated = dict(extra_record)
        updated["key_hash"] = payload.key_hash
        updated["key_prefix"] = payload.key_prefix
        return updated

    service = feed_credentials_api.get_service()
    monkeypatch.setattr(service, "list_feed_credentials", lambda: [extra_record])
    monkeypatch.setattr(service, "get_feed_credential", lambda entity_id: extra_record)
    monkeypatch.setattr(service, "update_feed_credential", _patched_update)

    listing = client.get("/api/feed-credentials", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    for item in listing.json():
        assert set(item) == NINE_FIELDS

    detail = client.get(f"/api/feed-credentials/{entity_id}", headers=admin_headers)
    assert detail.status_code == 200, detail.text
    assert set(detail.json()) == NINE_FIELDS

    rotated = client.post(
        f"/api/feed-credentials/{entity_id}/rotate", headers=admin_headers
    )
    assert rotated.status_code == 200, rotated.text
    body = rotated.json()
    assert set(body) == NINE_FIELDS | {"key"}
    assert body["key_prefix"] == body["key"][:8]
