"""Proof for issue #1196 — a source's set-up, read and changed in one place.

A source's set-up is the four-way combination the setup route serves:
the source's name, the address and protocol version of its oldest
connection, and the sign-in of its newest credential (when that is a
basic one).  The proof walks the whole contract through the public
routes:

* the read answers the oldest address and the newest sign-in;
* a change that changes everything writes the three records at once —
  the same records get the new values, the other records are untouched,
  the egress picks the new sign-in up at the new address and sends none
  at the old one, and each changed record leaves exactly one audit
  entry naming the fields it wrote;
* the same set-up again writes nothing, and a new name alone writes the
  source alone;
* every refused payload 422s without writing anything, and a refused
  secret reference gets a fixed text that says what the name of a
  variable looks like — never the value that was sent, and never the raw
  exception text;
* the reference checks themselves still raise the same error with the
  same texts, and resolution still works;
* a non-admin is refused both routes (a missing token is unauthenticated,
  the reads a user may make still answer), and an unknown source 404s;
* a change whose last audit entry fails leaves every record as it was;
* taking the sign-in back removes every credential of a source that
  signs in, and giving it again makes a newest basic credential;
* a source without a connection reads with a null address and gets one;
* a source whose newest credential is not basic reads as one without a
  sign-in, keeps that credential, and gets a new basic row rather than
  its row changed.
* the new basic row is the newest even over a non-basic row dated in the
  future or tied with it on created_at;
* a refused 422 never repeats the principal that was refused.
"""

import uuid
from datetime import datetime, timezone

import pytest

import app.services.source_setup_service as setup_service
from app.db.connection import get_cursor
from app.egress import SecretRefInvalid
from app.egress.http import credential_for_url
from app.egress.secrets import check_secret_ref, resolve_secret

OLD_ENDPOINT = "http://old.example.com/api"
SECOND_ENDPOINT = "http://old.example.com/other"
NEW_ENDPOINT = "http://new.example.com/v2"
FINAL_ENDPOINT = "http://final.example.com/x"
BARE_ENDPOINT = "http://bare.example.com/api"
OAUTH_ENDPOINT = "http://oauth.example.com/api"
FUTURE_ENDPOINT = "http://future.example.com/api"
TIE_ENDPOINT = "http://tie.example.com/api"

OLD_REF = "SOURCE_SECRET_1196_OLD"
NEW_REF = "SOURCE_SECRET_1196_NEW"
C_REF = "SOURCE_SECRET_1196_C"
D_REF = "SOURCE_SECRET_1196_D"
E_REF = "SOURCE_SECRET_1196_E"
F_REF = "SOURCE_SECRET_1196_F"
G_REF = "SOURCE_SECRET_1196_G"
OAUTH_REF = "SOURCE_SECRET_1196_OAUTH"
OK_REF = "SOURCE_SECRET_1196_OK"
FUT_REF = "SOURCE_SECRET_1196_FUT"
TIE_REF = "SOURCE_SECRET_1196_TIE"
FUT_SIGNIN_REF = "SOURCE_SECRET_1196_FUT_SIGNIN"
TIE_SIGNIN_REF = "SOURCE_SECRET_1196_TIE_SIGNIN"


def _source_row(source_id: str) -> dict:
    with get_cursor() as cur:
        cur.execute("SELECT * FROM sources WHERE id = %s", (source_id,))
        row = cur.fetchone()
    return dict(row)


def _rows(table: str, ids: list) -> dict:
    with get_cursor() as cur:
        cur.execute(f"SELECT * FROM {table} WHERE id = ANY(%s)", (ids,))
        return {r["id"]: dict(r) for r in cur.fetchall()}


def _count(table: str, source_id: str) -> int:
    with get_cursor() as cur:
        cur.execute(
            f"SELECT COUNT(*) AS n FROM {table} WHERE source_id = %s",
            (source_id,),
        )
        return cur.fetchone()["n"]


def _audit_count() -> int:
    with get_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM audit_logs")
        return cur.fetchone()["n"]


def _audit_rows(entity_type: str, entity_id: str) -> list:
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, detail FROM audit_logs "
            "WHERE entity_type = %s AND entity_id = %s ORDER BY created_at, id",
            (entity_type, entity_id),
        )
        return [(r["action"], r["detail"]) for r in cur.fetchall()]


def _seed_connection(source_id: str, endpoint: str, protocol: str, when: str) -> str:
    conn_id = uuid.uuid4().hex
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO source_connections "
            "(id, name, endpoint, protocol_version, source_id, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s)",
            (conn_id, f"conn {when}", endpoint, protocol, source_id, when, when),
        )
    return conn_id


def _seed_credential(
    source_id: str, auth_scheme: str, principal, secret_ref: str, when: str
) -> str:
    cred_id = uuid.uuid4().hex
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO source_credentials "
            "(id, name, auth_scheme, principal, secret_ref, source_id, created_at, "
            "updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
            (
                cred_id,
                f"cred {when}",
                auth_scheme,
                principal,
                secret_ref,
                source_id,
                when,
                when,
            ),
        )
    return cred_id


def test_issue1196_freeform(client, admin_headers, user_headers, monkeypatch):
    monkeypatch.setenv("SECRET_REF_PREFIXES", "SOURCE_SECRET_")

    # --- The name of a secret: the two checks, same error, same texts ------
    monkeypatch.setenv(OK_REF, "ok-value")
    assert resolve_secret(OK_REF) == "ok-value"
    assert check_secret_ref(OK_REF) is None
    with pytest.raises(SecretRefInvalid) as pattern_exc:
        check_secret_ref("lower_case")
    assert str(pattern_exc.value) == (
        "Invalid secret reference: 'lower_case' does not match the required "
        "pattern ^[A-Z][A-Z0-9_]{2,63}$."
    )
    with pytest.raises(SecretRefInvalid) as prefix_exc:
        check_secret_ref("OTHER_START_1196")
    assert str(prefix_exc.value) == (
        "Invalid secret reference: 'OTHER_START_1196' does not start with an "
        "allowed prefix (see SECRET_REF_PREFIXES)."
    )
    monkeypatch.delenv(OK_REF)

    # --- A source with two connections and two credentials -----------------
    created = client.post(
        "/api/sources",
        json={"name": "issue1196 source", "type": "odata"},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    source_id = created.json()["id"]

    conn_old_id = _seed_connection(
        source_id, OLD_ENDPOINT, "v1", "2026-12-20 00:00:00+00"
    )
    conn_new_id = _seed_connection(
        source_id, SECOND_ENDPOINT, "v2", "2026-12-20 01:00:00+00"
    )
    cred_old_id = _seed_credential(
        source_id, "basic", "alice", OLD_REF, "2026-12-20 00:30:00+00"
    )
    cred_new_id = _seed_credential(
        source_id, "basic", "bob", NEW_REF, "2026-12-20 01:30:00+00"
    )

    setup_url = f"/api/sources/{source_id}/setup"
    got = client.get(setup_url, headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json() == {
        "name": "issue1196 source",
        "endpoint": OLD_ENDPOINT,  # the oldest connection's address
        "protocol_version": "v1",
        "sign_in": {"principal": "bob", "secret_ref": NEW_REF},  # the newest credential
    }

    # --- Everything changes at once ----------------------------------------
    before_audit = _audit_count()
    before_source = _source_row(source_id)
    before_conns = _rows("source_connections", [conn_old_id, conn_new_id])
    before_creds = _rows("source_credentials", [cred_old_id, cred_new_id])

    full_payload = {
        "name": "issue1196 renamed",
        "endpoint": NEW_ENDPOINT,
        "protocol_version": "v3",
        "sign_in": {"principal": "carol", "secret_ref": C_REF},
    }
    changed = client.put(setup_url, json=full_payload, headers=admin_headers)
    assert changed.status_code == 200, changed.text
    assert changed.json() == full_payload

    after_source = _source_row(source_id)
    assert after_source["name"] == "issue1196 renamed"
    assert after_source["updated_at"] != before_source["updated_at"]

    after_conns = _rows("source_connections", [conn_old_id, conn_new_id])
    # the oldest connection took the new address and version
    assert after_conns[conn_old_id]["endpoint"] == NEW_ENDPOINT
    assert after_conns[conn_old_id]["protocol_version"] == "v3"
    assert (
        after_conns[conn_old_id]["updated_at"]
        != before_conns[conn_old_id]["updated_at"]
    )
    # the other connection is untouched
    assert after_conns[conn_new_id] == before_conns[conn_new_id]

    after_creds = _rows("source_credentials", [cred_old_id, cred_new_id])
    # the newest credential took the new sign-in
    assert after_creds[cred_new_id]["principal"] == "carol"
    assert after_creds[cred_new_id]["secret_ref"] == C_REF
    assert after_creds[cred_new_id]["auth_scheme"] == "basic"
    # the older credential is untouched
    assert after_creds[cred_old_id] == before_creds[cred_old_id]

    # the egress signs in at the new address, and sends nothing at the old one
    cred = credential_for_url(f"{NEW_ENDPOINT}/Orders")
    assert cred is not None
    assert cred["principal"] == "carol" and cred["secret_ref"] == C_REF
    assert credential_for_url(f"{OLD_ENDPOINT}/Orders") is None

    # three audit entries: one per changed record, naming its fields
    assert _audit_count() == before_audit + 3
    assert _audit_rows("sources", source_id)[-1] == ("update", "name")
    assert _audit_rows("source_connections", conn_old_id) == [
        ("update", "endpoint, protocol_version"),
    ]
    assert _audit_rows("source_connections", conn_new_id) == []
    assert _audit_rows("source_credentials", cred_new_id) == [
        ("update", "principal, secret_ref"),
    ]
    assert _audit_rows("source_credentials", cred_old_id) == []

    # --- The same set-up again writes nothing -------------------------------
    again = client.put(setup_url, json=full_payload, headers=admin_headers)
    assert again.status_code == 200, again.text
    assert again.json() == full_payload
    assert _audit_count() == before_audit + 3
    assert _source_row(source_id) == after_source
    assert _rows("source_connections", [conn_old_id, conn_new_id]) == after_conns
    assert _rows("source_credentials", [cred_old_id, cred_new_id]) == after_creds

    # --- A new name alone writes the source alone ---------------------------
    audit_before = _audit_count()
    name_payload = dict(full_payload, name="issue1196 renamed again")
    renamed = client.put(setup_url, json=name_payload, headers=admin_headers)
    assert renamed.status_code == 200, renamed.text
    assert renamed.json() == name_payload
    assert _source_row(source_id)["name"] == "issue1196 renamed again"
    assert _rows("source_connections", [conn_old_id, conn_new_id]) == after_conns
    assert _rows("source_credentials", [cred_old_id, cred_new_id]) == after_creds
    assert _audit_count() == audit_before + 1
    assert _audit_rows("sources", source_id)[-1] == ("update", "name")

    # --- Refused with 422, and nothing changes ------------------------------
    audit_before = _audit_count()
    conn_snapshot = _rows("source_connections", [conn_old_id, conn_new_id])
    cred_snapshot = _rows("source_credentials", [cred_old_id, cred_new_id])
    source_snapshot = _source_row(source_id)

    def current_payload() -> dict:
        return {
            "name": "issue1196 renamed again",
            "endpoint": NEW_ENDPOINT,
            "protocol_version": "v3",
            "sign_in": {"principal": "carol", "secret_ref": C_REF},
        }

    # each field left out in turn
    for missing in ("name", "endpoint", "protocol_version", "sign_in"):
        broken = current_payload()
        broken.pop(missing)
        refused = client.put(setup_url, json=broken, headers=admin_headers)
        assert refused.status_code == 422, (missing, refused.text)

    # a blank name — whitespace-only is blank, min_length would not say so
    refused = client.put(
        setup_url, json=current_payload() | {"name": "   "}, headers=admin_headers
    )
    assert refused.status_code == 422, refused.text
    # no address
    refused = client.put(
        setup_url, json=current_payload() | {"endpoint": None}, headers=admin_headers
    )
    assert refused.status_code == 422, refused.text
    # an address without a scheme
    refused = client.put(
        setup_url,
        json=current_payload() | {"endpoint": "example.com/api"},
        headers=admin_headers,
    )
    assert refused.status_code == 422, refused.text
    # an address with ftp
    refused = client.put(
        setup_url,
        json=current_payload() | {"endpoint": "ftp://old.example.com/api"},
        headers=admin_headers,
    )
    assert refused.status_code == 422, refused.text
    # a blank user
    refused = client.put(
        setup_url,
        json=current_payload()
        | {"sign_in": {"principal": "  \t ", "secret_ref": C_REF}},
        headers=admin_headers,
    )
    assert refused.status_code == 422, refused.text
    # a variable with another start: the fixed text says what a name looks
    # like, and neither the value nor the raw exception text is repeated
    refused = client.put(
        setup_url,
        json=current_payload()
        | {"sign_in": {"principal": "carol", "secret_ref": "OTHER_START_1196"}},
        headers=admin_headers,
    )
    assert refused.status_code == 422, refused.text
    assert "OTHER_START_1196" not in refused.text
    assert "Invalid secret reference" not in refused.text
    assert "environment variable" in refused.text
    # a password in its place, which the answer does not repeat
    refused = client.put(
        setup_url,
        json=current_payload()
        | {
            "sign_in": {
                "principal": "wrong-field-user",
                "secret_ref": "hunter2 my secret",
            }
        },
        headers=admin_headers,
    )
    assert refused.status_code == 422, refused.text
    assert "hunter2 my secret" not in refused.text
    assert "wrong-field-user" not in refused.text
    assert "Invalid secret reference" not in refused.text
    assert "environment variable" in refused.text

    # a too-long principal: the 422 never repeats the submitted principal
    refused = client.put(
        setup_url,
        json=current_payload()
        | {
            "sign_in": {
                "principal": "hunter2 " + "x" * 300,
                "secret_ref": C_REF,
            }
        },
        headers=admin_headers,
    )
    assert refused.status_code == 422, refused.text
    assert "hunter2" not in refused.text

    # nothing changed
    assert _audit_count() == audit_before
    assert _source_row(source_id) == source_snapshot
    assert _rows("source_connections", [conn_old_id, conn_new_id]) == conn_snapshot
    assert _rows("source_credentials", [cred_old_id, cred_new_id]) == cred_snapshot

    # --- Identity: the non-admin (role 'user') and no token at all ----------
    assert client.get(setup_url, headers=user_headers).status_code == 403
    assert (
        client.put(setup_url, json=name_payload, headers=user_headers).status_code
        == 403
    )
    assert client.get(setup_url).status_code == 401
    # the reads a user may make still answer
    listing = client.get("/api/sources", headers=user_headers)
    assert listing.status_code == 200, listing.text
    assert any(s["id"] == source_id for s in listing.json())
    single = client.get(f"/api/sources/{source_id}", headers=user_headers)
    assert single.status_code == 200, single.text

    # an unknown source is a 404, with the detail the other routes use
    ghost_url = "/api/sources/does-not-exist/setup"
    ghost = client.get(ghost_url, headers=admin_headers)
    assert ghost.status_code == 404, ghost.text
    assert ghost.json()["detail"] == "Source 'does-not-exist' not found."
    ghost = client.put(ghost_url, json=name_payload, headers=admin_headers)
    assert ghost.status_code == 404, ghost.text
    assert ghost.json()["detail"] == "Source 'does-not-exist' not found."

    # --- A change whose last audit entry fails leaves every record as it was
    audit_before = _audit_count()
    before_source = _source_row(source_id)
    before_conns = _rows("source_connections", [conn_old_id, conn_new_id])
    before_creds = _rows("source_credentials", [cred_old_id, cred_new_id])

    doomed_payload = {
        "name": "issue1196 final",
        "endpoint": FINAL_ENDPOINT,
        "protocol_version": "v9",
        "sign_in": {"principal": "dave", "secret_ref": D_REF},
    }
    real_audit = setup_service.record_audit
    audit_calls = {"n": 0}

    def audit_that_fails_last(cur, actor, action, entity_type, entity_id, detail=None):
        audit_calls["n"] += 1
        if audit_calls["n"] == 3:  # the last entry of this change
            raise RuntimeError("the last audit entry fails")
        return real_audit(cur, actor, action, entity_type, entity_id, detail=detail)

    setup_service.record_audit = audit_that_fails_last
    try:
        doomed = client.put(setup_url, json=doomed_payload, headers=admin_headers)
    except Exception:
        doomed = None
    finally:
        setup_service.record_audit = real_audit
    assert doomed is None or doomed.status_code >= 500
    assert audit_calls["n"] == 3
    # one transaction: none of the writes, and none of the audit entries,
    # landed
    assert _audit_count() == audit_before
    assert _source_row(source_id) == before_source
    assert _rows("source_connections", [conn_old_id, conn_new_id]) == before_conns
    assert _rows("source_credentials", [cred_old_id, cred_new_id]) == before_creds
    assert _audit_rows("sources", source_id)[-1] == ("update", "name")

    # --- The sign-in is taken back ------------------------------------------
    audit_before = _audit_count()
    taken_back = client.put(
        setup_url,
        json={
            "name": "issue1196 renamed again",
            "endpoint": NEW_ENDPOINT,
            "protocol_version": "v3",
            "sign_in": None,
        },
        headers=admin_headers,
    )
    assert taken_back.status_code == 200, taken_back.text
    assert taken_back.json()["sign_in"] is None
    # both credentials are gone, each with an audit entry
    assert _count("source_credentials", source_id) == 0
    assert _audit_rows("source_credentials", cred_old_id)[-1] == ("delete", None)
    assert _audit_rows("source_credentials", cred_new_id)[-1] == ("delete", None)
    assert _audit_count() == audit_before + 2
    # and no request signs in
    assert credential_for_url(f"{NEW_ENDPOINT}/Orders") is None

    # ... and it is given again: a new row, the newest credential
    audit_before = _audit_count()
    given_again = client.put(
        setup_url,
        json={
            "name": "issue1196 renamed again",
            "endpoint": NEW_ENDPOINT,
            "protocol_version": "v3",
            "sign_in": {"principal": "erin", "secret_ref": E_REF},
        },
        headers=admin_headers,
    )
    assert given_again.status_code == 200, given_again.text
    assert given_again.json()["sign_in"] == {"principal": "erin", "secret_ref": E_REF}
    assert _count("source_credentials", source_id) == 1
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, auth_scheme, principal, secret_ref FROM source_credentials "
            "WHERE source_id = %s",
            (source_id,),
        )
        row = cur.fetchone()
    assert row["id"] not in (cred_old_id, cred_new_id)
    assert row["auth_scheme"] == "basic"
    assert row["principal"] == "erin" and row["secret_ref"] == E_REF
    assert _audit_rows("source_credentials", row["id"]) == [
        ("create", "principal, secret_ref"),
    ]
    assert _audit_count() == audit_before + 1
    cred = credential_for_url(f"{NEW_ENDPOINT}/Orders")
    assert cred is not None and cred["principal"] == "erin"
    got = client.get(setup_url, headers=admin_headers)
    assert got.status_code == 200 and got.json()["sign_in"] == {
        "principal": "erin",
        "secret_ref": E_REF,
    }

    # --- A source without a connection gets one ------------------------------
    bare = client.post(
        "/api/sources",
        json={"name": "issue1196 bare", "type": "odata"},
        headers=admin_headers,
    )
    assert bare.status_code == 201, bare.text
    bare_id = bare.json()["id"]
    got = client.get(f"/api/sources/{bare_id}/setup", headers=admin_headers)
    assert got.status_code == 200, got.text  # not a 404
    assert got.json() == {
        "name": "issue1196 bare",
        "endpoint": None,
        "protocol_version": None,
        "sign_in": None,
    }
    bare_payload = {
        "name": "issue1196 bare",
        "endpoint": BARE_ENDPOINT,
        "protocol_version": "v1",
        "sign_in": {"principal": "frank", "secret_ref": F_REF},
    }
    gave = client.put(
        f"/api/sources/{bare_id}/setup", json=bare_payload, headers=admin_headers
    )
    assert gave.status_code == 200, gave.text
    assert gave.json() == bare_payload
    assert _count("source_connections", bare_id) == 1
    assert _count("source_credentials", bare_id) == 1
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, endpoint, protocol_version FROM source_connections "
            "WHERE source_id = %s",
            (bare_id,),
        )
        row = cur.fetchone()
    assert row["endpoint"] == BARE_ENDPOINT and row["protocol_version"] == "v1"
    assert _audit_rows("source_connections", row["id"]) == [
        ("create", "endpoint, protocol_version"),
    ]
    cred = credential_for_url(f"{BARE_ENDPOINT}/x")
    assert cred is not None and cred["principal"] == "frank"

    # --- A source with an oauth2 credential ----------------------------------
    oauth = client.post(
        "/api/sources",
        json={"name": "issue1196 oauth", "type": "odata"},
        headers=admin_headers,
    )
    assert oauth.status_code == 201, oauth.text
    oauth_id = oauth.json()["id"]
    _seed_connection(oauth_id, OAUTH_ENDPOINT, "v1", "2026-12-20 02:00:00+00")
    oauth_cred_id = _seed_credential(
        oauth_id, "oauth2", "oauth-user", OAUTH_REF, "2026-12-20 02:30:00+00"
    )

    # it reads as one without a sign-in
    got = client.get(f"/api/sources/{oauth_id}/setup", headers=admin_headers)
    assert got.status_code == 200, got.text
    body = got.json()
    assert body["endpoint"] == OAUTH_ENDPOINT
    assert body["sign_in"] is None

    # sign-in null keeps the credential (it reads as no sign-in)
    oauth_payload = {
        "name": "issue1196 oauth",
        "endpoint": OAUTH_ENDPOINT,
        "protocol_version": "v1",
    }
    kept_before = _rows("source_credentials", [oauth_cred_id])
    kept = client.put(
        f"/api/sources/{oauth_id}/setup",
        json=oauth_payload | {"sign_in": None},
        headers=admin_headers,
    )
    assert kept.status_code == 200, kept.text
    assert kept.json()["sign_in"] is None
    assert _count("source_credentials", oauth_id) == 1
    assert _rows("source_credentials", [oauth_cred_id]) == kept_before
    assert _audit_rows("source_credentials", oauth_cred_id) == []

    # a basic sign-in makes a new newest row; the oauth2 row is not touched
    gave_basic = client.put(
        f"/api/sources/{oauth_id}/setup",
        json=oauth_payload | {"sign_in": {"principal": "grace", "secret_ref": G_REF}},
        headers=admin_headers,
    )
    assert gave_basic.status_code == 200, gave_basic.text
    assert gave_basic.json()["sign_in"] == {"principal": "grace", "secret_ref": G_REF}
    assert _count("source_credentials", oauth_id) == 2
    assert _rows("source_credentials", [oauth_cred_id]) == kept_before
    got = client.get(f"/api/sources/{oauth_id}/setup", headers=admin_headers)
    assert got.status_code == 200
    assert got.json()["sign_in"] == {"principal": "grace", "secret_ref": G_REF}
    cred = credential_for_url(f"{OAUTH_ENDPOINT}/x")
    assert cred is not None
    assert cred["auth_scheme"] == "basic" and cred["principal"] == "grace"

    # --- A new basic row is the newest over a future-dated non-basic row ----
    future = client.post(
        "/api/sources",
        json={"name": "issue1196 future", "type": "odata"},
        headers=admin_headers,
    )
    assert future.status_code == 201, future.text
    future_id = future.json()["id"]
    _seed_connection(future_id, FUTURE_ENDPOINT, "v1", "2026-12-20 03:00:00+00")
    future_oauth_id = _seed_credential(
        future_id, "oauth2", "future-oauth", FUT_REF, "2031-01-01 00:00:00+00"
    )

    gave_future = client.put(
        f"/api/sources/{future_id}/setup",
        json={
            "name": "issue1196 future",
            "endpoint": FUTURE_ENDPOINT,
            "protocol_version": "v1",
            "sign_in": {"principal": "heidi", "secret_ref": FUT_SIGNIN_REF},
        },
        headers=admin_headers,
    )
    assert gave_future.status_code == 200, gave_future.text
    assert gave_future.json()["sign_in"] == {
        "principal": "heidi",
        "secret_ref": FUT_SIGNIN_REF,
    }
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, auth_scheme, created_at FROM source_credentials "
            "WHERE source_id = %s",
            (future_id,),
        )
        future_creds = {r["id"]: dict(r) for r in cur.fetchall()}
    assert len(future_creds) == 2
    future_oauth = future_creds[future_oauth_id]
    future_new = next(
        row for row in future_creds.values() if row["id"] != future_oauth_id
    )
    assert future_new["auth_scheme"] == "basic"
    # stamped strictly after the future-dated row, so it is the newest
    assert future_new["created_at"] > future_oauth["created_at"]
    got = client.get(f"/api/sources/{future_id}/setup", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["sign_in"] == {
        "principal": "heidi",
        "secret_ref": FUT_SIGNIN_REF,
    }
    cred = credential_for_url(f"{FUTURE_ENDPOINT}/x")
    assert cred is not None
    assert cred["id"] == future_new["id"]
    assert cred["auth_scheme"] == "basic" and cred["principal"] == "heidi"

    # --- A new basic row wins a tie on created_at ----------------------------
    tie = client.post(
        "/api/sources",
        json={"name": "issue1196 tie", "type": "odata"},
        headers=admin_headers,
    )
    assert tie.status_code == 201, tie.text
    tie_id = tie.json()["id"]
    _seed_connection(tie_id, TIE_ENDPOINT, "v1", "2026-12-20 04:00:00+00")

    tie_instant = datetime(2026, 12, 21, 4, 0, 0, tzinfo=timezone.utc)

    class _tied_now(datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return tie_instant.replace(tzinfo=None)
            return tie_instant.astimezone(tz)

    monkeypatch.setattr(setup_service, "datetime", _tied_now)
    tie_oauth_id = _seed_credential(
        tie_id, "oauth2", "tie-oauth", TIE_REF, "2026-12-21 04:00:00+00"
    )

    gave_tie = client.put(
        f"/api/sources/{tie_id}/setup",
        json={
            "name": "issue1196 tie",
            "endpoint": TIE_ENDPOINT,
            "protocol_version": "v1",
            "sign_in": {"principal": "ivan", "secret_ref": TIE_SIGNIN_REF},
        },
        headers=admin_headers,
    )
    assert gave_tie.status_code == 200, gave_tie.text
    assert gave_tie.json()["sign_in"] == {
        "principal": "ivan",
        "secret_ref": TIE_SIGNIN_REF,
    }
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, auth_scheme, created_at FROM source_credentials "
            "WHERE source_id = %s",
            (tie_id,),
        )
        tie_creds = {r["id"]: dict(r) for r in cur.fetchall()}
    assert len(tie_creds) == 2
    tie_oauth = tie_creds[tie_oauth_id]
    tie_new = next(row for row in tie_creds.values() if row["id"] != tie_oauth_id)
    assert tie_new["auth_scheme"] == "basic"
    # the tied row cannot win: the new row is stamped strictly after it
    assert tie_new["created_at"] > tie_oauth["created_at"]
    got = client.get(f"/api/sources/{tie_id}/setup", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["sign_in"] == {
        "principal": "ivan",
        "secret_ref": TIE_SIGNIN_REF,
    }
    cred = credential_for_url(f"{TIE_ENDPOINT}/x")
    assert cred is not None
    assert cred["id"] == tie_new["id"]
    assert cred["auth_scheme"] == "basic" and cred["principal"] == "ivan"
