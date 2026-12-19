"""Issue #1230 — freeform proof: the CSDL container's place, name, and the $select context.

With the suite's ``client``:

* a feed credential is created through the admin API (a known key whose
  SHA-256 digest is the stored ``key_hash``), and two datasets are seeded in
  the database, four discovered fields each — "Sales Orders" (Note
  Edm.String, Amount Edm.Decimal, Region Edm.String, Status Edm.String) with
  three ingested payloads, and "Payroll Runs" (Employee Edm.String, Gross
  Edm.Decimal, Tax Edm.Double, Period Edm.String) with none;
* the page size is set to 2, so a read of the populated set spans two pages.

Proves, in a single node:

* **The description** — the ``$metadata`` XML is parsed the way a strict
  reader does it: the root is ``Edmx`` with one ``DataServices`` whose
  children are all ``Schema`` (exactly one), no two direct children of the
  schema share a name, the whole document carries exactly one
  ``EntityContainer`` — the schema's last child, after the entity types — and
  each entity set leads to an entity type whose key property cannot be null.
  The sets are the service document's, in its order, and each carries its
  five properties with their types.
* **The name** — adding a dataset "Container" moves the container to
  ``Container_2``, adding "Container 2" moves it to ``Container_3``, and both
  datasets are still found under their own names.
* **The address** — every page of a read carries the right
  ``@odata.context``: the bare set without ``$select``; the set with the
  selected properties in parentheses, commas and no spaces, for
  ``$select=Note``, for ``$select=Note, business_key`` (a space in the
  option), and for ``$select=Note`` together with ``$orderby=Amount``.
"""

import base64
import hashlib
import os
import uuid
import xml.etree.ElementTree as ET

import psycopg2.extras

from app.api import feed_odata
from app.db.connection import get_cursor

_FEED_KEY = "1230-proof-key-fedcba9876543210"
_PRINCIPAL = "issue-1230-consumer"

_ORDERS_SET = "Sales_Orders"
_PAYROLL_SET = "Payroll_Runs"

_DATASETS = [
    (
        "Sales Orders",
        [
            ("Note", "Edm.String", 1),
            ("Amount", "Edm.Decimal", 2),
            ("Region", "Edm.String", 3),
            ("Status", "Edm.String", 4),
        ],
        [
            (
                "SO-1",
                {"Note": "first", "Amount": 15, "Region": "EMEA", "Status": "open"},
            ),
            (
                "SO-2",
                {"Note": "second", "Amount": 42, "Region": "APAC", "Status": "open"},
            ),
            (
                "SO-3",
                {"Note": "third", "Amount": 7, "Region": "AMER", "Status": "closed"},
            ),
        ],
    ),
    (
        "Payroll Runs",
        [
            ("Employee", "Edm.String", 1),
            ("Gross", "Edm.Decimal", 2),
            ("Tax", "Edm.Double", 3),
            ("Period", "Edm.String", 4),
        ],
        [],
    ),
]

_EDMX = "{http://docs.oasis-open.org/odata/ns/edmx}"
_EDM = "{http://docs.oasis-open.org/odata/ns/edm}"


def _feed_headers() -> dict:
    token = base64.b64encode(f"{_PRINCIPAL}:{_FEED_KEY}".encode()).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def _seed_datasets() -> None:
    with get_cursor() as cur:
        for name, fields, rows in _DATASETS:
            dataset_id = uuid.uuid4().hex
            cur.execute(
                "INSERT INTO datasets (id, name, created_at, updated_at) "
                "VALUES (%s, %s, NOW(), NOW())",
                (dataset_id, name),
            )
            for field_name, data_type, position in fields:
                cur.execute(
                    "INSERT INTO discovered_fields (id, name, data_type, "
                    "dataset_id, field_position, created_at, updated_at) "
                    "VALUES (%s, %s, %s, %s, %s, NOW(), NOW())",
                    (uuid.uuid4().hex, field_name, data_type, dataset_id, position),
                )
            if rows:
                cur.executemany(
                    "INSERT INTO ingested_payloads (id, name, dataset_id, "
                    "business_key, payload, ingested_at, created_at, updated_at) "
                    "VALUES (%s, %s, %s, %s, %s, NOW(), NOW(), NOW())",
                    [
                        (
                            uuid.uuid4().hex,
                            f"{name} Payload",
                            dataset_id,
                            business_key,
                            psycopg2.extras.Json(payload),
                        )
                        for business_key, payload in rows
                    ],
                )


def _add_dataset(name: str) -> None:
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO datasets (id, name, created_at, updated_at) "
            "VALUES (%s, %s, NOW(), NOW())",
            (uuid.uuid4().hex, name),
        )


def _strict_schema(client) -> tuple[ET.Element, ET.Element]:
    """Fetch ``$metadata`` and keep the schemas a strict reader would.

    A strict reader takes only the schemas out of ``edmx:DataServices``: the
    root must be ``Edmx`` with exactly one ``DataServices``, and every child
    of that element must be a ``Schema`` — exactly one of them. Returns the
    document root and that schema.
    """
    response = client.get("/api/feed/v4/$metadata", headers=_feed_headers())
    assert response.status_code == 200
    assert response.headers["OData-Version"] == "4.0"
    assert response.headers["content-type"].startswith("application/xml")
    root = ET.fromstring(response.text)
    assert root.tag == _EDMX + "Edmx"
    data_services = list(root)
    assert len(data_services) == 1, [child.tag for child in data_services]
    assert data_services[0].tag == _EDMX + "DataServices"
    schemas = list(data_services[0])
    assert schemas, "the data services element carries no schema"
    assert all(child.tag == _EDM + "Schema" for child in schemas), [
        child.tag for child in schemas
    ]
    assert len(schemas) == 1
    return root, schemas[0]


def _entity_container(schema: ET.Element) -> ET.Element:
    containers = [child for child in schema if child.tag == _EDM + "EntityContainer"]
    assert len(containers) == 1, [child.tag for child in schema]
    return containers[0]


def test_issue1230_freeform(client, admin_headers, monkeypatch):
    # The expected contexts are built against the TestClient base URL, so
    # the feed must not be configured with an external base URL here.
    assert feed_odata.FEED_EXTERNAL_BASE_URL == ""
    assert not os.environ.get("FEED_EXTERNAL_BASE_URL")

    # The feed key is made through the admin API; the known key's digest is
    # the stored key_hash, so the feed routes accept Basic auth with it.
    response = client.post(
        "/api/feed-credentials",
        headers=admin_headers,
        json={
            "name": "Issue 1230 Proof Credential",
            "principal": _PRINCIPAL,
            "key_hash": hashlib.sha256(_FEED_KEY.encode("utf-8")).hexdigest(),
            "key_prefix": _FEED_KEY[:8],
        },
    )
    assert response.status_code == 201, response.text

    _seed_datasets()
    monkeypatch.setenv("FEED_PAGE_SIZE", "2")
    auth = _feed_headers()
    base_url = str(client.base_url).rstrip("/")
    context_base = f"{base_url}/api/feed/v4/$metadata"

    # --- The description: a strict reader over the CSDL -------------------
    root, schema = _strict_schema(client)
    children = list(schema)
    names = [child.get("Name") for child in children]
    assert len(names) == len(set(names)), names

    # Exactly one EntityContainer in the whole document: the schema's last
    # child, after the entity types.
    assert sum(1 for _ in root.iter(_EDM + "EntityContainer")) == 1
    container = _entity_container(schema)
    assert container is children[-1]
    assert all(
        child.tag == _EDM + "EntityType" for child in children if child is not container
    )
    entity_types = {
        child.get("Name"): child
        for child in children
        if child.tag == _EDM + "EntityType"
    }

    # The sets are the service document's, in its order; each leads to an
    # entity type whose key property cannot be null.
    service = client.get("/api/feed/v4/", headers=auth)
    assert service.status_code == 200
    service_names = [entry["name"] for entry in service.json()["value"]]
    set_elements = list(container)
    assert all(element.tag == _EDM + "EntitySet" for element in set_elements)
    assert [element.get("Name") for element in set_elements] == service_names
    for element in set_elements:
        set_name = element.get("Name")
        assert element.get("EntityType") == f"AIDW.{set_name}"
        type_element = entity_types.get(set_name)
        assert type_element is not None, set_name
        properties = {
            property.get("Name"): property
            for property in type_element.findall(_EDM + "Property")
        }
        key_names = [
            ref.get("Name")
            for key in type_element.findall(_EDM + "Key")
            for ref in key.findall(_EDM + "PropertyRef")
        ]
        assert key_names, set_name
        for key_name in key_names:
            assert properties[key_name].get("Nullable") == "false", set_name

    # Each set carries its five properties with their types.
    def _property_types(set_name: str) -> list[tuple[str, str]]:
        return [
            (property.get("Name"), property.get("Type"))
            for property in entity_types[set_name].findall(_EDM + "Property")
        ]

    assert _property_types(_ORDERS_SET) == [
        ("business_key", "Edm.String"),
        ("Note", "Edm.String"),
        ("Amount", "Edm.Decimal"),
        ("Region", "Edm.String"),
        ("Status", "Edm.String"),
    ]
    assert _property_types(_PAYROLL_SET) == [
        ("business_key", "Edm.String"),
        ("Employee", "Edm.String"),
        ("Gross", "Edm.Decimal"),
        ("Tax", "Edm.Double"),
        ("Period", "Edm.String"),
    ]

    # --- The name: the container yields to a dataset of its name ----------
    assert container.get("Name") == "Container"

    _add_dataset("Container")
    _, schema = _strict_schema(client)
    assert _entity_container(schema).get("Name") == "Container_2"

    _add_dataset("Container 2")
    _, schema = _strict_schema(client)
    assert _entity_container(schema).get("Name") == "Container_3"

    # Both datasets are still found under their own names.
    service = client.get("/api/feed/v4/", headers=auth)
    service_names = [entry["name"] for entry in service.json()["value"]]
    assert "Container" in service_names and "Container_2" in service_names
    for set_name in ("Container", "Container_2"):
        response = client.get(f"/api/feed/v4/{set_name}", headers=auth)
        assert response.status_code == 200, set_name
        assert response.json()["value"] == []

    # --- The address: every page names its selected properties ------------
    def _pages(params) -> list[dict]:
        pages = []
        response = client.get(
            f"/api/feed/v4/{_ORDERS_SET}", headers=auth, params=params
        )
        assert response.status_code == 200
        while True:
            body = response.json()
            pages.append(body)
            next_link = body.get("@odata.nextLink")
            if next_link is None:
                return pages
            response = client.get(next_link[len(base_url) :], headers=auth)
            assert response.status_code == 200

    for params, suffix in (
        (None, "#Sales_Orders"),
        ({"$select": "Note"}, "#Sales_Orders(Note)"),
        ({"$select": "Note, business_key"}, "#Sales_Orders(Note,business_key)"),
        ({"$select": "Note", "$orderby": "Amount"}, "#Sales_Orders(Note)"),
    ):
        pages = _pages(params)
        assert len(pages) == 2, params
        for body in pages:
            assert body["@odata.context"] == context_base + suffix, (
                params,
                body["@odata.context"],
            )
