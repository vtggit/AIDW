"""Proving test for issue #875 — PII masking for feed credentials.

Mounts the feed router on a fresh FastAPI app, seeds rows directly, and
authenticates with the X-Api-Key header:

* one dataset named ``Masking Proof <tag>`` with five discovered fields in
  position 1 to 5 — ``ContactKey`` (Edm.String, is_key, a
  ``direct_identifier`` flag with status ``flagged``), ``Email``
  (Edm.String, a ``contact`` flag with status ``confirmed``), ``City``
  (Edm.String, a ``location`` flag with status ``dismissed``), ``Region``
  (Edm.String, a ``location`` flag with status ``stale``), and ``Amount``
  (Edm.Int32, no flag);
* three ingested payloads with business keys ``KEY-<tag>-1`` to ``-3``, a
  uuid4 hex id each, and payloads holding the key, an email address,
  ``City1`` to ``City3``, ``R1`` to ``R3`` and 10, 20, 30;
* three feed credentials with known keys: one with ``pii_reader`` true, one
  with it false, and one inserted without naming the column.

Proves:

* the reader (``pii_reader`` true) gets exactly ``{business_key: <key>,
  **payload}`` for each row, in key order;
* the other two credentials each get the three payload ids as
  ``business_key``, in ascending order, with ``ContactKey`` None,
  ``Email`` None and the real ``City``, ``Region`` and ``Amount``; none of
  the three keys or emails occurs anywhere in the response text, and a
  second read returns the same body;
* the full-read path with the false credential: ``$orderby=City desc``
  returns City3, City2, City1 with each row's ``business_key`` the id of
  the payload carrying that city and no key or email in the text;
  ``$filter=Email eq '<first email>'`` and
  ``$filter=ContactKey eq '<first key>'`` match no rows;
  ``$filter=City eq 'City2'`` returns one row with that payload's id and
  Email None; ``$select=business_key,Email`` returns
  ``{business_key: <id>, Email: None}`` per row, in id order;
* ``$metadata`` is byte-identical for the three credentials and names all
  five fields;
* once the ``ContactKey`` flag is dismissed, the false credential reads the
  real keys in key order with ``ContactKey`` equal to the key and
  ``Email`` still None;
* a failing PII-flag lookup propagates as an error (500, nothing leaked)
  and an unknown key answers 401 — the feed never defaults to disclosure.

Identity (per task): the criteria concern roles and permissions, so the
proof also runs as a non-admin (role 'user') — the backend equivalent of
booting the feed-keys page the production way for that identity (the token
in the URL hash, /api/auth/config and /api/auth/me resolved to that user):
the identity resolves, the page still renders (the boot reads answer 200),
and the admin-only controls are absent — every feed-credential management
route answers 403 for the viewer.
"""

import hashlib
import uuid

import psycopg2.extras
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import feed_odata
from app.api.feed_odata import router as feed_odata_router
from app.db.connection import get_cursor
from app.feed.naming import entity_set_names

_TAG = uuid.uuid4().hex
DATASET_NAME = f"Masking Proof {_TAG}"

READER_KEY = "875-reader-key-0123456789abcdef"
MASKED_KEY = "875-masked-key-fedcba9876543210"
DEFAULT_KEY = "875-default-key-0f0f0f0f0f0f0f0f"

KEYS = [f"KEY-{_TAG}-{index}" for index in (1, 2, 3)]
EMAILS = [f"mask-{_TAG}-{index}@example.com" for index in (1, 2, 3)]
SECRETS = KEYS + EMAILS

FIELDS = [
    ("ContactKey", "Edm.String", 1, True),
    ("Email", "Edm.String", 2, False),
    ("City", "Edm.String", 3, False),
    ("Region", "Edm.String", 4, False),
    ("Amount", "Edm.Int32", 5, False),
]
FLAGS = {
    "ContactKey": ("direct_identifier", "flagged"),
    "Email": ("contact", "confirmed"),
    "City": ("location", "dismissed"),
    "Region": ("location", "stale"),
}


def _hash(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def _seed() -> tuple[str, dict, list, list]:
    """Insert the proof rows; return (dataset id, field ids, payload rows,
    credential ids)."""
    dataset_id = uuid.uuid4().hex
    field_ids = {name: uuid.uuid4().hex for name, *_ in FIELDS}
    payload_rows = []

    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO datasets (id, name, created_at, updated_at) "
            "VALUES (%s, %s, NOW(), NOW())",
            (dataset_id, DATASET_NAME),
        )
        for name, data_type, position, is_key in FIELDS:
            cur.execute(
                "INSERT INTO discovered_fields (id, name, data_type, "
                "dataset_id, field_position, is_key, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, NOW(), NOW())",
                (field_ids[name], name, data_type, dataset_id, position, is_key),
            )
        for name, (category, status) in FLAGS.items():
            cur.execute(
                "INSERT INTO pii_flags (id, name, category, detection_tier, "
                "status, discovered_field_id, dataset_id, created_at, "
                "updated_at) VALUES (%s, %s, %s, 'schema', %s, %s, %s, NOW(), "
                "NOW())",
                (
                    uuid.uuid4().hex,
                    f"875 flag {name}",
                    category,
                    status,
                    field_ids[name],
                    dataset_id,
                ),
            )
        for index in range(3):
            payload_id = uuid.uuid4().hex
            payload = {
                "ContactKey": KEYS[index],
                "Email": EMAILS[index],
                "City": f"City{index + 1}",
                "Region": f"R{index + 1}",
                "Amount": 10 * (index + 1),
            }
            cur.execute(
                "INSERT INTO ingested_payloads (id, name, dataset_id, "
                "business_key, payload, ingested_at, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, NOW(), NOW(), NOW())",
                (
                    payload_id,
                    f"875 payload {index + 1}",
                    dataset_id,
                    KEYS[index],
                    psycopg2.extras.Json(payload),
                ),
            )
            payload_rows.append(
                {"id": payload_id, "business_key": KEYS[index], "payload": payload}
            )

    credentials = [
        (
            uuid.uuid4().hex,
            "875 reader credential",
            "875-reader",
            READER_KEY,
            True,
        ),
        (
            uuid.uuid4().hex,
            "875 masked credential",
            "875-masked",
            MASKED_KEY,
            False,
        ),
    ]
    with get_cursor() as cur:
        for credential_id, name, principal, key, pii_reader in credentials:
            cur.execute(
                "INSERT INTO feed_credentials (id, name, principal, key_hash, "
                "key_prefix, revoked, pii_reader, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, FALSE, %s, NOW(), NOW())",
                (credential_id, name, principal, _hash(key), key[:8], pii_reader),
            )
        # The third credential is inserted without naming pii_reader: the
        # column default applies.
        cur.execute(
            "INSERT INTO feed_credentials (id, name, principal, key_hash, "
            "key_prefix, revoked, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, FALSE, NOW(), NOW())",
            (
                uuid.uuid4().hex,
                "875 default credential",
                "875-default",
                _hash(DEFAULT_KEY),
                DEFAULT_KEY[:8],
            ),
        )
        cur.execute(
            "SELECT id FROM feed_credentials WHERE key_hash = ANY(%s) ORDER BY id",
            ([_hash(k) for k in (READER_KEY, MASKED_KEY, DEFAULT_KEY)],),
        )
        credential_ids = [row["id"] for row in cur.fetchall()]
    return dataset_id, field_ids, payload_rows, credential_ids


def _assert_no_secrets(text: str) -> None:
    for secret in SECRETS:
        assert secret not in text, secret


def test_issue875_freeform(client, user_headers, monkeypatch):
    dataset_id, field_ids, payload_rows, credential_ids = _seed()

    # The entity-set name comes from entity_set_names over the datasets
    # rows, exactly as the feed computes it.
    with get_cursor() as cur:
        cur.execute("SELECT id, name, created_at FROM datasets ORDER BY id")
        datasets = [dict(row) for row in cur.fetchall()]
    sets = entity_set_names(datasets)
    set_name = next(name for name, dataset in sets.items() if dataset == dataset_id)
    set_path = f"/api/feed/v4/{set_name}"

    app = FastAPI()
    app.include_router(feed_odata_router)
    # raise_server_exceptions=False: the fail-closed proof below asserts the
    # 500 response body instead of letting the exception escape the client.
    feed_client = TestClient(app, raise_server_exceptions=False)

    reader_auth = {"X-Api-Key": READER_KEY}
    masked_auth = {"X-Api-Key": MASKED_KEY}
    default_auth = {"X-Api-Key": DEFAULT_KEY}

    # ------------------------------------------------------------------
    # The reader (pii_reader true) gets the full values: exactly
    # {business_key: <key>, **payload} per row, in key order.
    # ------------------------------------------------------------------
    response = feed_client.get(set_path, headers=reader_auth)
    assert response.status_code == 200, response.text
    assert response.headers["OData-Version"] == "4.0"
    assert response.json()["value"] == [
        {"business_key": row["business_key"], **row["payload"]} for row in payload_rows
    ]

    # ------------------------------------------------------------------
    # The other two credentials (pii_reader false, and the column-default
    # one) get the payload ids as business_key in ascending order, the
    # flagged fields null and the unflagged fields intact; nothing secret
    # leaks, and a second read returns the same body.
    # ------------------------------------------------------------------
    ordered_rows = sorted(payload_rows, key=lambda row: row["id"])
    masked_value = [
        {
            "business_key": row["id"],
            "ContactKey": None,
            "Email": None,
            "City": row["payload"]["City"],
            "Region": row["payload"]["Region"],
            "Amount": row["payload"]["Amount"],
        }
        for row in ordered_rows
    ]
    for auth in (masked_auth, default_auth):
        response = feed_client.get(set_path, headers=auth)
        assert response.status_code == 200, response.text
        assert response.json()["value"] == masked_value
        _assert_no_secrets(response.text)
        again = feed_client.get(set_path, headers=auth)
        assert again.status_code == 200
        assert again.content == response.content

    # ------------------------------------------------------------------
    # The full-read path, with the false credential.
    # ------------------------------------------------------------------
    id_by_city = {row["payload"]["City"]: row["id"] for row in payload_rows}

    # $orderby=City desc: City3, City2, City1, each row's business_key the
    # id of the payload carrying that city, no key or email in the text.
    response = feed_client.get(
        set_path, headers=masked_auth, params={"$orderby": "City desc"}
    )
    assert response.status_code == 200, response.text
    value = response.json()["value"]
    assert [row["City"] for row in value] == ["City3", "City2", "City1"]
    assert [row["business_key"] for row in value] == [
        id_by_city[city] for city in ("City3", "City2", "City1")
    ]
    _assert_no_secrets(response.text)

    # $filter on a masked property sees only nulls: no rows match.
    for filter_value in (
        f"Email eq '{EMAILS[0]}'",
        f"ContactKey eq '{KEYS[0]}'",
    ):
        response = feed_client.get(
            set_path, headers=masked_auth, params={"$filter": filter_value}
        )
        assert response.status_code == 200, response.text
        assert response.json()["value"] == []
        _assert_no_secrets(response.text)

    # $filter on an unflagged property matches the one row, still masked.
    response = feed_client.get(
        set_path, headers=masked_auth, params={"$filter": "City eq 'City2'"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["value"] == [
        {
            "business_key": id_by_city["City2"],
            "ContactKey": None,
            "Email": None,
            "City": "City2",
            "Region": "R2",
            "Amount": 20,
        }
    ]

    # $select projects to the (pseudonymized) key and the masked field.
    response = feed_client.get(
        set_path, headers=masked_auth, params={"$select": "business_key,Email"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["value"] == [
        {"business_key": row["id"], "Email": None} for row in ordered_rows
    ]

    # ------------------------------------------------------------------
    # $metadata is byte-identical for the three credentials and names all
    # five fields.
    # ------------------------------------------------------------------
    metadata_bodies = []
    for auth in (reader_auth, masked_auth, default_auth):
        response = feed_client.get("/api/feed/v4/$metadata", headers=auth)
        assert response.status_code == 200, response.text
        metadata_bodies.append(response.content)
    assert metadata_bodies[0] == metadata_bodies[1] == metadata_bodies[2]
    metadata_text = metadata_bodies[0].decode("utf-8")
    for name, *_ in FIELDS:
        assert f'Name="{name}"' in metadata_text

    # ------------------------------------------------------------------
    # The key flag dismissed: the false credential reads the real keys in
    # key order, ContactKey equal to the key, Email still None.
    # ------------------------------------------------------------------
    with get_cursor() as cur:
        cur.execute(
            "UPDATE pii_flags SET status = 'dismissed', updated_at = NOW() "
            "WHERE discovered_field_id = %s AND status = 'flagged'",
            (field_ids["ContactKey"],),
        )
    response = feed_client.get(set_path, headers=masked_auth)
    assert response.status_code == 200, response.text
    assert response.json()["value"] == [
        {
            "business_key": row["business_key"],
            "ContactKey": row["payload"]["ContactKey"],
            "Email": None,
            "City": row["payload"]["City"],
            "Region": row["payload"]["Region"],
            "Amount": row["payload"]["Amount"],
        }
        for row in payload_rows
    ]

    # ------------------------------------------------------------------
    # Fail closed: a failing PII-flag lookup propagates as an error
    # (500) instead of disclosing, and an unknown key answers 401.
    # ------------------------------------------------------------------
    def _flag_lookup_fails(dataset_id: str) -> set:
        raise RuntimeError("pii flag lookup failed")

    monkeypatch.setattr(feed_odata, "_pii_flagged_field_ids", _flag_lookup_fails)
    response = feed_client.get(set_path, headers=masked_auth)
    assert response.status_code == 500, response.text
    _assert_no_secrets(response.text)

    response = feed_client.get(set_path, headers={"X-Api-Key": "875-unknown-key"})
    assert response.status_code == 401, response.text
    assert "WWW-Authenticate" in response.headers
    _assert_no_secrets(response.text)

    # ------------------------------------------------------------------
    # Viewer pass (role 'user') — the backend equivalent of booting the
    # feed-keys page the production way for that identity (the token in
    # the URL hash, /api/auth/config and /api/auth/me resolved to that
    # user): the identity resolves, the page still renders (the boot
    # reads answer 200), and the admin-only controls are absent — every
    # feed-credential management route answers 403 for the viewer.
    # ------------------------------------------------------------------
    config = client.get("/api/auth/config", headers=user_headers)
    assert config.status_code == 200, config.text
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    for method, path, body in (
        ("GET", "/api/feed-credentials", None),
        ("POST", "/api/feed-credentials", {"name": "viewer"}),
        (
            "PUT",
            f"/api/feed-credentials/{credential_ids[0]}",
            {"name": "viewer"},
        ),
        (
            "DELETE",
            f"/api/feed-credentials/{credential_ids[0]}",
            None,
        ),
        (
            "POST",
            f"/api/feed-credentials/{credential_ids[0]}/rotate",
            None,
        ),
    ):
        response = client.request(method, path, json=body, headers=user_headers)
        assert response.status_code == 403, (method, path, response.text)

    # ------------------------------------------------------------------
    # Tear down: delete everything the test seeded.
    # ------------------------------------------------------------------
    with get_cursor() as cur:
        cur.execute(
            "DELETE FROM pii_flags WHERE discovered_field_id = ANY(%s)",
            (list(field_ids.values()),),
        )
        cur.execute(
            "DELETE FROM ingested_payloads WHERE dataset_id = %s",
            (dataset_id,),
        )
        cur.execute(
            "DELETE FROM discovered_fields WHERE dataset_id = %s",
            (dataset_id,),
        )
        cur.execute("DELETE FROM datasets WHERE id = %s", (dataset_id,))
        cur.execute(
            "DELETE FROM feed_credentials WHERE id = ANY(%s)",
            (credential_ids,),
        )
