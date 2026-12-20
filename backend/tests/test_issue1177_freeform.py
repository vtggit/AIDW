"""Issue #1177 — freeform proof: the form a value of each kind has in the feed.

With the suite's ``client`` and the database:

* one dataset is stored with one field of each kind above — the five integer
  types, ``Edm.Decimal``, ``Edm.Double``, ``Edm.Single``,
  ``Edm.DateTimeOffset``, ``Edm.Date``, ``Edm.TimeOfDay``, ``Edm.Boolean``,
  two ``Edm.String`` fields and one other type (``Edm.Guid``) — four rows
  and a feed credential in the tables;
* the four rows: one as a V2 source writes it, one as a V4 source does,
  one with the spellings in between (a whole number as ``5.0``, ``"true"``
  as a text, a number in a text column, a nested list), and one whose
  values fit no type (a number beyond its range, a text that is no date,
  a decimal with a comma).

Proves, in a single node:

* the entity set read with the key returns the four rows, and every value
  of every row is compared as JSON text, so that ``5``, ``5.0`` and
  ``"5"`` differ: the V2 spellings come back in the same forms as the V4
  ones, the 38-digit whole number comes back with every digit as a JSON
  number, the ``5.0`` and the text ``"5.0"`` come back as ``5``,
  ``"true"`` comes back as ``true``, the number and the nested list come
  back as their JSON text, and every value of the fourth row that fits no
  type comes back as null;
* ``$filter`` finds the right rows by a date, by true and by null, and a
  filtered answer has the same forms;
* ``$orderby`` sorts by a date and by a decimal, a value without a form
  sorts last in both directions, as a null does.
"""

import base64
import hashlib
import json
import uuid

import psycopg2.extras

from app.db.connection import get_cursor

_FEED_KEY = "1177-proof-key-fedcba9876543210"
_PRINCIPAL = "issue-1177-consumer"
_DATASET_NAME = "Freeform Values"
_SET_PATH = "/api/feed/v4/Freeform_Values"

_FIELDS = [
    ("Int8", "Edm.SByte"),
    ("UInt8", "Edm.Byte"),
    ("Int16", "Edm.Int16"),
    ("Int32", "Edm.Int32"),
    ("Int64", "Edm.Int64"),
    ("Amount", "Edm.Decimal"),
    ("Rate", "Edm.Double"),
    ("Ratio", "Edm.Single"),
    ("Stamp", "Edm.DateTimeOffset"),
    ("Day", "Edm.Date"),
    ("Clock", "Edm.TimeOfDay"),
    ("Flag", "Edm.Boolean"),
    ("Note", "Edm.String"),
    ("Tag", "Edm.String"),
    ("Guid", "Edm.Guid"),
]

# (business_key, stored payload, the forms the payload's values have in the
# answer) per row, in business_key order.
_ROWS = [
    # Row 1 — as a V2 source writes it.
    (
        "BK-1",
        {
            "Int8": -8,
            "UInt8": 200,
            "Int16": -300,
            "Int32": 70000,
            "Int64": 9007199254740993,
            "Amount": 12.5,
            "Rate": 1.5,
            "Ratio": 2.5,
            "Stamp": "/Date(836438400000)/",
            "Day": "/Date(837648000000)/",
            "Clock": "PT13H20M05S",
            "Flag": True,
            "Note": "hello",
            "Tag": "v2",
            "Guid": "01234567-89ab-cdef-0123-456789abcdef",
        },
        {
            "Int8": -8,
            "UInt8": 200,
            "Int16": -300,
            "Int32": 70000,
            "Int64": 9007199254740993,
            "Amount": 12.5,
            "Rate": 1.5,
            "Ratio": 2.5,
            "Stamp": "1996-07-04T00:00:00Z",
            "Day": "1996-07-18",
            "Clock": "13:20:05",
            "Flag": True,
            "Note": "hello",
            "Tag": "v2",
            "Guid": "01234567-89ab-cdef-0123-456789abcdef",
        },
    ),
    # Row 2 — as a V4 source writes it.
    (
        "BK-2",
        {
            "Int8": 1,
            "UInt8": 2,
            "Int16": 3,
            "Int32": 4,
            "Int64": 5,
            "Amount": 10,
            "Rate": 20,
            "Ratio": 30,
            "Stamp": "2020-01-02T03:04:05+02:00",
            # This day names an offset: its instant is 1994-12-31 in UTC,
            # yet the form is the day the text names.
            "Day": "1995-01-01T01:30:00+02:00",
            "Clock": "07:30:00",
            "Flag": False,
            "Note": "wörld",
            "Tag": "v4",
            "Guid": "abcdefab-cdef-4321-abcd-efabcdefabcd",
        },
        {
            "Int8": 1,
            "UInt8": 2,
            "Int16": 3,
            "Int32": 4,
            "Int64": 5,
            "Amount": 10,
            "Rate": 20,
            "Ratio": 30,
            "Stamp": "2020-01-02T03:04:05+02:00",
            "Day": "1995-01-01",
            "Clock": "07:30:00",
            "Flag": False,
            "Note": "wörld",
            "Tag": "v4",
            "Guid": "abcdefab-cdef-4321-abcd-efabcdefabcd",
        },
    ),
    # Row 3 — the spellings in between.
    (
        "BK-3",
        {
            "Int8": -128,
            "UInt8": 255,
            "Int16": 5.0,
            "Int32": "70000",
            "Int64": "9007199254740993",
            "Amount": "12345678901234567890123456789012345678",
            "Rate": "5.0",
            "Ratio": "3.5",
            "Stamp": "1996-07-04T00:00:00",
            "Day": "1996-07-18T00:00:00",
            "Clock": "07:30",
            "Flag": "true",
            "Note": 42,
            "Tag": [1, "a"],
            "Guid": "third",
        },
        {
            "Int8": -128,
            "UInt8": 255,
            "Int16": 5,
            "Int32": 70000,
            "Int64": 9007199254740993,
            "Amount": 12345678901234567890123456789012345678,
            "Rate": 5,
            "Ratio": 3.5,
            "Stamp": "1996-07-04T00:00:00Z",
            "Day": "1996-07-18",
            "Clock": "07:30:00",
            "Flag": True,
            "Note": "42",
            "Tag": '[1, "a"]',
            "Guid": "third",
        },
    ),
    # Row 4 — values that fit no type.
    (
        "BK-4",
        {
            "Int8": 200,
            "UInt8": -1,
            "Int16": 40000,
            "Int32": 5.5,
            "Int64": 9223372036854775808,
            "Amount": "12,50",
            "Rate": "1E+400",
            "Ratio": [1],
            "Stamp": "not a date",
            "Day": "1996-13-40",
            "Clock": "PT24H",
            "Flag": 1,
            "Note": {"a": [1, 2]},
            "Tag": None,
            "Guid": 5,
        },
        {
            "Int8": None,
            "UInt8": None,
            "Int16": None,
            "Int32": None,
            "Int64": None,
            "Amount": None,
            "Rate": None,
            "Ratio": None,
            "Stamp": None,
            "Day": None,
            "Clock": None,
            "Flag": None,
            "Note": '{"a": [1, 2]}',
            "Tag": None,
            "Guid": None,
        },
    ),
]

_FORMS = {business_key: forms for business_key, _payload, forms in _ROWS}


def _feed_headers() -> dict:
    token = base64.b64encode(f"{_PRINCIPAL}:{_FEED_KEY}".encode()).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def _seed() -> None:
    with get_cursor() as cur:
        dataset_id = uuid.uuid4().hex
        cur.execute(
            "INSERT INTO datasets (id, name, created_at, updated_at) "
            "VALUES (%s, %s, NOW(), NOW())",
            (dataset_id, _DATASET_NAME),
        )
        for position, (field_name, data_type) in enumerate(_FIELDS, start=1):
            cur.execute(
                "INSERT INTO discovered_fields (id, name, data_type, "
                "dataset_id, field_position, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, NOW(), NOW())",
                (uuid.uuid4().hex, field_name, data_type, dataset_id, position),
            )
        cur.execute(
            "INSERT INTO feed_credentials (id, name, principal, key_hash, "
            "key_prefix, revoked, pii_reader, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, FALSE, FALSE, NOW(), NOW())",
            (
                uuid.uuid4().hex,
                "Issue 1177 Proof Credential",
                _PRINCIPAL,
                hashlib.sha256(_FEED_KEY.encode("utf-8")).hexdigest(),
                _FEED_KEY[:8],
            ),
        )
        cur.executemany(
            "INSERT INTO ingested_payloads (id, name, dataset_id, "
            "business_key, payload, ingested_at, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, NOW(), NOW(), NOW())",
            [
                (
                    uuid.uuid4().hex,
                    "Issue 1177 Payload",
                    dataset_id,
                    business_key,
                    psycopg2.extras.Json(payload),
                )
                for business_key, payload, _forms in _ROWS
            ],
        )


def _assert_forms(actual: dict, expected: dict) -> None:
    """Compare every value of an entity as JSON text, so 5, 5.0 and "5" differ."""
    actual = {name: value for name, value in actual.items() if name != "business_key"}
    assert set(actual) == set(expected), (sorted(actual), sorted(expected))
    for name, want in expected.items():
        got = json.dumps(actual[name], ensure_ascii=False)
        want_text = json.dumps(want, ensure_ascii=False)
        assert got == want_text, f"{name}: {got} != {want_text}"


def _keys(body: dict) -> list:
    return [row["business_key"] for row in body["value"]]


def test_issue1177_freeform(client):
    _seed()
    auth = _feed_headers()

    # --- the read: every value of every row, compared as JSON text --------
    response = client.get(_SET_PATH, headers=auth)
    assert response.status_code == 200, response.text
    assert response.headers["OData-Version"] == "4.0"
    rows = response.json()["value"]
    assert [row["business_key"] for row in rows] == ["BK-1", "BK-2", "BK-3", "BK-4"]
    for row in rows:
        _assert_forms(row, _FORMS[row["business_key"]])
    # The 38-digit whole number comes back with every digit, as a JSON
    # number rather than a text.
    assert "12345678901234567890123456789012345678" in response.text
    assert '"12345678901234567890123456789012345678"' not in response.text

    # --- $filter finds the right rows, and a filtered answer has the forms -
    response = client.get(
        _SET_PATH, params={"$filter": "Day eq 1996-07-18"}, headers=auth
    )
    assert response.status_code == 200, response.text
    assert _keys(response.json()) == ["BK-1", "BK-3"]
    for row in response.json()["value"]:
        _assert_forms(row, _FORMS[row["business_key"]])

    response = client.get(_SET_PATH, params={"$filter": "Flag eq true"}, headers=auth)
    assert response.status_code == 200, response.text
    assert _keys(response.json()) == ["BK-1", "BK-3"]
    for row in response.json()["value"]:
        _assert_forms(row, _FORMS[row["business_key"]])

    response = client.get(_SET_PATH, params={"$filter": "Flag eq null"}, headers=auth)
    assert response.status_code == 200, response.text
    assert _keys(response.json()) == ["BK-4"]
    _assert_forms(response.json()["value"][0], _FORMS["BK-4"])

    # --- $orderby sorts by a date and by a decimal -------------------------
    response = client.get(_SET_PATH, params={"$orderby": "Day"}, headers=auth)
    assert response.status_code == 200, response.text
    assert _keys(response.json()) == ["BK-2", "BK-1", "BK-3", "BK-4"]

    # descending, the value without a form still sorts last
    response = client.get(_SET_PATH, params={"$orderby": "Day desc"}, headers=auth)
    assert response.status_code == 200, response.text
    assert _keys(response.json()) == ["BK-1", "BK-3", "BK-2", "BK-4"]

    # by the decimal, the 38-digit whole number last of the values
    response = client.get(_SET_PATH, params={"$orderby": "Amount"}, headers=auth)
    assert response.status_code == 200, response.text
    assert _keys(response.json()) == ["BK-2", "BK-1", "BK-3", "BK-4"]
    for row in response.json()["value"]:
        _assert_forms(row, _FORMS[row["business_key"]])

    # descending, the value without a form still sorts last
    response = client.get(_SET_PATH, params={"$orderby": "Amount desc"}, headers=auth)
    assert response.status_code == 200, response.text
    assert _keys(response.json()) == ["BK-3", "BK-1", "BK-2", "BK-4"]
