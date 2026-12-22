"""Issue #1182 — freeform proof: the feed's user name rule per credential.

With the suite's ``client`` and ``admin_headers``:

* the keys are made the way the page makes them — ``POST
  /api/feed-credentials`` and ``POST /api/feed-credentials/{id}/rotate`` —
  and the sign-ins are reads of ``/api/feed/v4``;
* a key without a principal signs in with its own name, another name, an
  empty one and two that hold colons; its ``last_used_at`` is null before the
  first sign-in and set after;
* a key with a principal signs in with it, and not with the key's name, an
  empty name, the principal in capitals, or the principal with something
  before or after it; a principal that holds a colon works, and so does a key
  that holds two colons, stored through ``key_hash``;
* a key that is too long, too short, empty, or the stored digest itself is
  refused, and so is a credential that was never given a key — every refusal
  the same 401 with the same challenge;
* with both forms, the same key is accepted, and another, an unknown or an
  empty ``X-Api-Key`` is refused; after a new key is issued, the old one is
  refused;
  a revoked key is refused in both forms;
* signed in as the non-admin ``user``, the admin-only routes the criteria
  name refuse the request, the reads that user may make still answer, and a
  request with no token is still refused as unauthenticated.
"""

import base64
import hashlib

_WWW_AUTHENTICATE = 'Basic realm="AIDW feed"'
_DETAIL = "Invalid or missing feed credential."


def _basic(user: str, key: str) -> str:
    token = base64.b64encode(f"{user}:{key}".encode()).decode("ascii")
    return f"Basic {token}"


def _digest(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def _refused(response) -> tuple:
    """Record one refusal: it must be the generic 401 with the challenge."""
    assert response.status_code == 401, (response.status_code, response.text)
    return (
        response.status_code,
        response.headers.get("WWW-Authenticate"),
        response.json().get("detail"),
    )


def _rotate_key(client, admin_headers, credential_id: str) -> str:
    rotated = client.post(
        f"/api/feed-credentials/{credential_id}/rotate", headers=admin_headers
    )
    assert rotated.status_code == 200, rotated.text
    return rotated.json()["key"]


def test_issue1182_freeform(client, admin_headers, user_headers):
    refusals = []

    # --- a credential without a principal takes any user name -------------
    created = client.post(
        "/api/feed-credentials", json={"name": "freeform"}, headers=admin_headers
    )
    assert created.status_code == 201, created.text
    free_id = created.json()["id"]
    assert created.json()["principal"] is None
    assert created.json()["last_used_at"] is None

    free_key = _rotate_key(client, admin_headers, free_id)

    before = client.get(f"/api/feed-credentials/{free_id}", headers=admin_headers)
    assert before.status_code == 200, before.text
    assert before.json()["last_used_at"] is None

    for user in ("freeform", "some-other-consumer", "", "user:one", "a:b"):
        ok = client.get(
            "/api/feed/v4", headers={"Authorization": _basic(user, free_key)}
        )
        assert ok.status_code == 200, (user, ok.text)

    after = client.get(f"/api/feed-credentials/{free_id}", headers=admin_headers)
    assert after.status_code == 200, after.text
    assert after.json()["last_used_at"] is not None

    # --- a credential with a principal takes only that user name ----------
    bound = client.post(
        "/api/feed-credentials",
        json={"name": "bound-key", "principal": "bound-user"},
        headers=admin_headers,
    )
    assert bound.status_code == 201, bound.text
    bound_id = bound.json()["id"]
    bound_key = _rotate_key(client, admin_headers, bound_id)

    ok = client.get(
        "/api/feed/v4", headers={"Authorization": _basic("bound-user", bound_key)}
    )
    assert ok.status_code == 200, ok.text

    for user in ("bound-key", "", "BOUND-USER", "x-bound-user", "bound-user-x"):
        refusals.append(
            _refused(
                client.get(
                    "/api/feed/v4",
                    headers={"Authorization": _basic(user, bound_key)},
                )
            )
        )

    # --- a principal that holds a colon; a key that holds two -------------
    colon = client.post(
        "/api/feed-credentials",
        json={"name": "colon-principal", "principal": "team:ops"},
        headers=admin_headers,
    )
    assert colon.status_code == 201, colon.text
    colon_key = _rotate_key(client, admin_headers, colon.json()["id"])

    ok = client.get(
        "/api/feed/v4", headers={"Authorization": _basic("team:ops", colon_key)}
    )
    assert ok.status_code == 200, ok.text

    multi_key = "ma:ny:colons"
    multi = client.post(
        "/api/feed-credentials",
        json={
            "name": "two-colon-key",
            "principal": "multi-user",
            "key_hash": _digest(multi_key),
        },
        headers=admin_headers,
    )
    assert multi.status_code == 201, multi.text

    ok = client.get(
        "/api/feed/v4", headers={"Authorization": _basic("multi-user", multi_key)}
    )
    assert ok.status_code == 200, ok.text

    # --- keys that are too long, too short, empty, or the digest ----------
    for bad_key in ("k", "k" * 10_000, "", _digest(bound_key)):
        refusals.append(
            _refused(
                client.get(
                    "/api/feed/v4",
                    headers={"Authorization": _basic("bound-user", bad_key)},
                )
            )
        )

    # --- a credential that was never given a key ---------------------------
    keyless = client.post(
        "/api/feed-credentials", json={"name": "keyless"}, headers=admin_headers
    )
    assert keyless.status_code == 201, keyless.text

    refusals.append(
        _refused(
            client.get(
                "/api/feed/v4",
                headers={"Authorization": _basic("anyone", "no-key-issued")},
            )
        )
    )
    refusals.append(
        _refused(client.get("/api/feed/v4", headers={"X-Api-Key": "no-key-issued"}))
    )

    # --- both forms: the same key is accepted, any other is refused --------
    ok = client.get(
        "/api/feed/v4",
        headers={
            "Authorization": _basic("bound-user", bound_key),
            "X-Api-Key": bound_key,
        },
    )
    assert ok.status_code == 200, ok.text

    ok = client.get(
        "/api/feed/v4",
        headers={
            "Authorization": _basic("whoever", free_key),
            "X-Api-Key": free_key,
        },
    )
    assert ok.status_code == 200, ok.text

    refusals.append(
        _refused(
            client.get(
                "/api/feed/v4",
                headers={
                    "Authorization": _basic("bound-user", bound_key),
                    "X-Api-Key": free_key,
                },
            )
        )
    )
    refusals.append(
        _refused(
            client.get(
                "/api/feed/v4",
                headers={
                    "Authorization": _basic("bound-user", bound_key),
                    "X-Api-Key": "unknown-key",
                },
            )
        )
    )
    refusals.append(
        _refused(
            client.get(
                "/api/feed/v4",
                headers={
                    "Authorization": _basic("bound-user", bound_key),
                    "X-Api-Key": "",
                },
            )
        )
    )

    # --- a new key supersedes the old one ----------------------------------
    new_free_key = _rotate_key(client, admin_headers, free_id)
    assert new_free_key != free_key

    refusals.append(
        _refused(
            client.get(
                "/api/feed/v4",
                headers={"Authorization": _basic("freeform", free_key)},
            )
        )
    )
    refusals.append(
        _refused(client.get("/api/feed/v4", headers={"X-Api-Key": free_key}))
    )

    ok = client.get(
        "/api/feed/v4", headers={"Authorization": _basic("freeform", new_free_key)}
    )
    assert ok.status_code == 200, ok.text

    # --- a revoked key is refused in both forms ----------------------------
    doomed = client.post(
        "/api/feed-credentials",
        json={"name": "doomed", "principal": "doomed-user"},
        headers=admin_headers,
    )
    assert doomed.status_code == 201, doomed.text
    doomed_id = doomed.json()["id"]
    doomed_key = _rotate_key(client, admin_headers, doomed_id)

    ok = client.get(
        "/api/feed/v4", headers={"Authorization": _basic("doomed-user", doomed_key)}
    )
    assert ok.status_code == 200, ok.text

    update = client.put(
        f"/api/feed-credentials/{doomed_id}",
        json={"revoked": True},
        headers=admin_headers,
    )
    assert update.status_code == 200, update.text

    refusals.append(
        _refused(
            client.get(
                "/api/feed/v4",
                headers={"Authorization": _basic("doomed-user", doomed_key)},
            )
        )
    )
    refusals.append(
        _refused(client.get("/api/feed/v4", headers={"X-Api-Key": doomed_key}))
    )

    # --- every refusal above is the same 401 with the same challenge -------
    canonical = (401, _WWW_AUTHENTICATE, _DETAIL)
    assert refusals, "expected at least one refusal"
    for refusal in refusals:
        assert refusal == canonical, refusal

    # --- the same routes, signed in as the non-admin user ------------------
    denied = client.post(
        "/api/feed-credentials", json={"name": "nope"}, headers=user_headers
    )
    assert denied.status_code == 403, denied.text

    denied = client.post(
        f"/api/feed-credentials/{free_id}/rotate", headers=user_headers
    )
    assert denied.status_code == 403, denied.text

    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text

    unauthenticated = client.get("/api/feed-credentials")
    assert unauthenticated.status_code == 401, unauthenticated.text
