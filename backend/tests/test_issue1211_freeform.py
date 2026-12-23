"""Proving test for issue #1211 — discovered dataset links."""

from app.db.connection import get_cursor
from tests.test_issue885_freeform import _alembic

_V4_TEXT = """<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Shop" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Customer">
        <Key><PropertyRef Name="CustomerID"/></Key>
        <Property Name="CustomerID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Name" Type="Edm.String"/>
        <Property Name="ManagerID" Type="Edm.Int32"/>
        <Property Name="FavoriteOrderID" Type="Edm.Int32"/>
        <Property Name="ProductID" Type="Edm.Int32"/>
        <Property Name="WidgetID" Type="Edm.Int32"/>
        <NavigationProperty Name="FavoriteOrder" Type="Shop.Order">
          <ReferentialConstraint Property="FavoriteOrderID" ReferencedProperty="OrderID"/>
        </NavigationProperty>
        <NavigationProperty Name="Manager" Type="Shop.Customer">
          <ReferentialConstraint Property="ManagerID" ReferencedProperty="CustomerID"/>
        </NavigationProperty>
        <NavigationProperty Name="FavoriteProduct" Type="Shop.Product"/>
        <NavigationProperty Name="PreferredProduct" Type="Shop.Product"/>
        <NavigationProperty Name="Widget" Type="Shop.Widget"/>
        <NavigationProperty Name="AllOrders" Type="Collection(Shop.Order)"/>
      </EntityType>
      <EntityType Name="Order">
        <Key><PropertyRef Name="OrderID"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="CustomerID" Type="Edm.Int32"/>
        <Property Name="ProductID" Type="Edm.Int32"/>
        <Property Name="LineNo" Type="Edm.Int32"/>
        <Property Name="VendorID" Type="Edm.Int32"/>
        <NavigationProperty Name="Customer" Type="Shop.Customer">
          <ReferentialConstraint Property="CustomerID" ReferencedProperty="CustomerID"/>
        </NavigationProperty>
        <NavigationProperty Name="Product" Type="Shop.Product"/>
        <NavigationProperty Name="Lines" Type="Shop.OrderLine">
          <ReferentialConstraint Property="LineNo" ReferencedProperty="LineNo"/>
          <ReferentialConstraint Property="OrderID" ReferencedProperty="OrderID"/>
        </NavigationProperty>
        <NavigationProperty Name="Shipment" Type="Shop.Shipment">
          <ReferentialConstraint Property="OrderID" ReferencedProperty="OrderID"/>
        </NavigationProperty>
        <NavigationProperty Name="BogusProduct" Type="Shop.Product">
          <ReferentialConstraint Property="NoSuchField" ReferencedProperty="ProductID"/>
        </NavigationProperty>
        <NavigationProperty Name="Vendor" Type="Shop.Vendor"/>
      </EntityType>
      <EntityType Name="Product">
        <Key><PropertyRef Name="ProductID"/></Key>
        <Property Name="ProductID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Name" Type="Edm.String"/>
        <NavigationProperty Name="RelatedProduct" Type="Shop.Product"/>
      </EntityType>
      <EntityType Name="OrderLine">
        <Key><PropertyRef Name="OrderID"/><PropertyRef Name="LineNo"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="LineNo" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Description" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Shipment">
        <Key><PropertyRef Name="OrderID"/><PropertyRef Name="ShipmentNo"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ShipmentNo" Type="Edm.String" Nullable="false"/>
        <Property Name="Carrier" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Vendor">
        <Key><PropertyRef Name="VendorID"/></Key>
        <Property Name="VendorID" Type="Edm.String" Nullable="false"/>
        <Property Name="Name" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Widget">
        <Key><PropertyRef Name="WidgetID"/></Key>
        <Property Name="WidgetID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Name" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Holder">
        <Key><PropertyRef Name="HolderID"/></Key>
        <Property Name="HolderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="RefID" Type="Edm.Int32"/>
        <NavigationProperty Name="Ref" Type="Shop.Ref"/>
      </EntityType>
      <EntityType Name="Ref">
        <Key><PropertyRef Name="RefID"/></Key>
        <Property Name="RefID" Type="Edm.Int32" Nullable="false"/>
      </EntityType>
      <EntityType Name="Invoice">
        <Key><PropertyRef Name="InvoiceID"/></Key>
        <Property Name="InvoiceID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="AltOrderID" Type="Edm.Int32"/>
        <NavigationProperty Name="AltOrder" Type="Alt.Order"/>
      </EntityType>
      <EntityType Name="Warehouse">
        <Key><PropertyRef Name="WarehouseID"/></Key>
        <Property Name="WarehouseID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ZoneID" Type="Edm.Int32"/>
        <NavigationProperty Name="Zones" Type="Collection(Shop.Zone)"/>
      </EntityType>
      <EntityType Name="Zone">
        <Key><PropertyRef Name="ZoneID"/></Key>
        <Property Name="ZoneID" Type="Edm.Int32" Nullable="false"/>
      </EntityType>
      <EntityContainer Name="Container">
        <EntitySet Name="Customers" EntityType="Shop.Customer">
          <NavigationPropertyBinding Path="FavoriteOrder" Target="Orders"/>
        </EntitySet>
        <EntitySet Name="Orders" EntityType="Shop.Order">
          <NavigationPropertyBinding Path="Customer" Target="Container/Customers"/>
        </EntitySet>
        <EntitySet Name="Products" EntityType="Shop.Product"/>
        <EntitySet Name="OrderLines" EntityType="Shop.OrderLine"/>
        <EntitySet Name="Shipments" EntityType="Shop.Shipment"/>
        <EntitySet Name="Vendors" EntityType="Shop.Vendor"/>
        <EntitySet Name="Widgets" EntityType="Shop.Widget"/>
        <EntitySet Name="Gadgets" EntityType="Shop.Widget"/>
        <EntitySet Name="Holders" EntityType="Shop.Holder">
          <NavigationPropertyBinding Path="Ref" Target="Refs"/>
        </EntitySet>
        <EntitySet Name="AltHolders" EntityType="Shop.Holder">
          <NavigationPropertyBinding Path="Ref" Target="AltRefs"/>
        </EntitySet>
        <EntitySet Name="Refs" EntityType="Shop.Ref"/>
        <EntitySet Name="AltRefs" EntityType="Shop.Ref"/>
        <EntitySet Name="Invoices" EntityType="Shop.Invoice"/>
        <EntitySet Name="AltOrders" EntityType="Alt.Order"/>
        <EntitySet Name="Warehouses" EntityType="Shop.Warehouse">
          <NavigationPropertyBinding Path="Zones" Target="Zones"/>
        </EntitySet>
        <EntitySet Name="Zones" EntityType="Shop.Zone"/>
        <Singleton Name="TopCustomer" Type="Shop.Customer">
          <NavigationPropertyBinding Path="Widget" Target="Widgets"/>
        </Singleton>
      </EntityContainer>
    </Schema>
    <Schema Namespace="Alt" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Order">
        <Key><PropertyRef Name="AltOrderID"/></Key>
        <Property Name="AltOrderID" Type="Edm.Int32" Nullable="false"/>
      </EntityType>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>
"""
_V4 = _V4_TEXT.encode()

_V4_SECOND_TEXT = (
    _V4_TEXT.replace(
        '<NavigationProperty Name="FavoriteOrder"',
        '<NavigationProperty Name="Purchases"',
    )
    .replace(
        '<NavigationPropertyBinding Path="FavoriteOrder"',
        '<NavigationPropertyBinding Path="Purchases"',
    )
    .replace(
        '<Property Name="ManagerID" Type="Edm.Int32"/>',
        '<Property Name="ManagerID" Type="Edm.Int32"/>'
        '<Property Name="SupervisorID" Type="Edm.Int32"/>',
    )
    .replace(
        '<ReferentialConstraint Property="ManagerID" ReferencedProperty="CustomerID"/>',
        '<ReferentialConstraint Property="SupervisorID" ReferencedProperty="CustomerID"/>',
    )
)
_V4_SECOND = _V4_SECOND_TEXT.encode()

_V2 = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="2.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/08/edmx">
  <edmx:DataServices>
    <Schema Namespace="Shop" xmlns="http://schemas.microsoft.com/ado/2009/02/edm">
      <EntityType Name="Person">
        <Key><PropertyRef Name="PersonID"/></Key>
        <Property Name="PersonID" Type="Edm.String" Nullable="false"/>
        <Property Name="Name" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Deal">
        <Key><PropertyRef Name="DealID"/></Key>
        <Property Name="DealID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="BuyerID" Type="Edm.String"/>
        <Property Name="SellerID" Type="Edm.String"/>
        <Property Name="PersonID" Type="Edm.String"/>
        <NavigationProperty Name="buyer" Relationship="Shop.Deal_Buyer" ToRole="Buyer" FromRole="Deal"/>
        <NavigationProperty Name="Seller" Relationship="Shop.Deal_Seller" ToRole="Seller" FromRole="Deal"/>
        <NavigationProperty Name="Auditor" Relationship="Shop.Deal_Auditor" ToRole="Auditor" FromRole="Deal"/>
      </EntityType>
      <EntityType Name="Employee">
        <Key><PropertyRef Name="EmployeeID"/></Key>
        <Property Name="EmployeeID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ManagerID" Type="Edm.Int32"/>
        <NavigationProperty Name="Manager" Relationship="Shop.Employee_Manager" ToRole="Manager" FromRole="Employee"/>
      </EntityType>
      <Association Name="Deal_Buyer">
        <End Role="Buyer" Type="Shop.Person" Multiplicity="1"/>
        <End Role="Deal" Type="Shop.Deal" Multiplicity="*"/>
        <ReferentialConstraint>
          <Principal Role="Buyer"><PropertyRef Name="PersonID"/></Principal>
          <Dependent Role="Deal"><PropertyRef Name="BuyerID"/></Dependent>
        </ReferentialConstraint>
      </Association>
      <Association Name="Deal_Seller">
        <End Role="Seller" Type="Shop.Person" Multiplicity="1"/>
        <End Role="Deal" Type="Shop.Deal" Multiplicity="*"/>
        <ReferentialConstraint>
          <Principal Role="Seller"><PropertyRef Name="PersonID"/></Principal>
          <Dependent Role="Deal"><PropertyRef Name="SellerID"/></Dependent>
        </ReferentialConstraint>
      </Association>
      <Association Name="Deal_Auditor">
        <End Role="Auditor" Type="Shop.Person" Multiplicity="1"/>
        <End Role="Deal" Type="Shop.Deal" Multiplicity="*"/>
      </Association>
      <Association Name="Employee_Manager">
        <End Role="Employee" Type="Shop.Employee" Multiplicity="*"/>
        <End Role="Manager" Type="Shop.Employee" Multiplicity="1"/>
        <ReferentialConstraint>
          <Principal Role="Manager"><PropertyRef Name="EmployeeID"/></Principal>
          <Dependent Role="Employee"><PropertyRef Name="ManagerID"/></Dependent>
        </ReferentialConstraint>
      </Association>
      <EntityContainer Name="Container">
        <EntitySet Name="Buyers" EntityType="Shop.Person"/>
        <EntitySet Name="Sellers" EntityType="Shop.Person"/>
        <EntitySet Name="Auditors" EntityType="Shop.Person"/>
        <EntitySet Name="Deals" EntityType="Shop.Deal"/>
        <EntitySet Name="OldBuyers" EntityType="Shop.Person"/>
        <EntitySet Name="OldDeals" EntityType="Shop.Deal"/>
        <EntitySet Name="Employees" EntityType="Shop.Employee"/>
        <AssociationSet Name="Old_Deal_Buyer_Set" Association="Shop.Deal_Buyer">
          <End Role="Buyer" EntitySet="OldBuyers"/>
          <End Role="Deal" EntitySet="OldDeals"/>
        </AssociationSet>
        <AssociationSet Name="Deal_Buyer_Set" Association="Shop.Deal_Buyer">
          <End Role="Buyer" EntitySet="Buyers"/>
          <End Role="Deal" EntitySet="Deals"/>
        </AssociationSet>
        <AssociationSet Name="Deal_Seller_Set" Association="Shop.Deal_Seller">
          <End Role="Seller" EntitySet="Sellers"/>
          <End Role="Deal" EntitySet="Deals"/>
        </AssociationSet>
        <AssociationSet Name="Deal_Auditor_Set" Association="Shop.Deal_Auditor">
          <End Role="Auditor" EntitySet="Auditors"/>
          <End Role="Deal" EntitySet="Deals"/>
        </AssociationSet>
        <AssociationSet Name="Employee_Manager_Set" Association="Shop.Employee_Manager">
          <End Role="Employee" EntitySet="Employees"/>
          <End Role="Manager" EntitySet="Employees"/>
        </AssociationSet>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>
"""


def _make_source(client, admin_headers, name):
    sid = client.post(
        "/api/sources", json={"name": name, "type": "odata"}, headers=admin_headers
    ).json()["id"]
    r1 = client.post(
        "/api/source-connections",
        json={
            "name": f"conn-{name}",
            "endpoint": "https://svc.example/odata",
            "protocol_version": "V4",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    assert r1.status_code == 201, r1.text
    r2 = client.post(
        "/api/odata-service-configs",
        json={
            "name": f"cfg-{name}",
            "metadata_path": "$metadata",
            "default_entity_set": "Orders",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    assert r2.status_code == 201, r2.text
    return sid


def _discover(client, admin_headers, monkeypatch, source_id, document, body=None):
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.discovery.service._fetch_metadata", lambda url, doc=document: doc
    )
    if body is None:
        r = client.post(f"/api/sources/{source_id}/discover", headers=admin_headers)
    else:
        r = client.post(
            f"/api/sources/{source_id}/discover", json=body, headers=admin_headers
        )
    assert r.status_code == 200, r.text
    return r


def _dataset_ids(client, admin_headers, source_id):
    return {
        d["name"]: d["id"]
        for d in client.get("/api/datasets", headers=admin_headers).json()
        if d.get("source_id") == source_id
    }


def _links(client, headers, dataset_id):
    r = client.get(f"/api/datasets/{dataset_id}/links", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


def _table_exists(table_name):
    with get_cursor() as cur:
        cur.execute("SELECT 1 FROM pg_tables WHERE tablename = %s", (table_name,))
        return cur.fetchone() is not None


def test_issue1211_freeform(client, admin_headers, user_headers, monkeypatch):
    # Admin-only discovery refuses a non-admin; the links read does not.
    sid_v4 = _make_source(client, admin_headers, "shop-v4")
    assert (
        client.post(f"/api/sources/{sid_v4}/discover", headers=user_headers).status_code
        == 403
    )
    assert _V4_SECOND != _V4 and b"Purchases" in _V4_SECOND

    # A discovery of two sets keeps the link between them only: Orders
    # to Products is kept, links to sets not read are left out.
    _discover(
        client,
        admin_headers,
        monkeypatch,
        sid_v4,
        _V4,
        body={"entity_sets": ["Orders", "Products"]},
    )
    ids = _dataset_ids(client, admin_headers, sid_v4)
    partial = _links(client, admin_headers, ids["Orders"])
    assert partial == [
        {
            "id": partial[0]["id"],
            "name": "Product",
            "dataset": {"id": ids["Products"], "name": "Products"},
            "fields": [{"field": "ProductID", "linked_field": "ProductID"}],
        }
    ]
    product_link_id = partial[0]["id"]
    assert _links(client, admin_headers, ids["Products"]) == []

    # The whole source answers every link of every dataset; the first
    # link keeps its id.
    _discover(client, admin_headers, monkeypatch, sid_v4, _V4)
    ids = _dataset_ids(client, admin_headers, sid_v4)
    customers = _links(client, admin_headers, ids["Customers"])
    # The TopCustomer singleton binds its Widget to Widgets. That binding
    # is its own: Customers, whose Widget may lead to Widgets or Gadgets,
    # has no Widget link.
    assert [link["name"] for link in customers] == ["FavoriteOrder", "Manager"]
    assert customers[0]["dataset"] == {"id": ids["Orders"], "name": "Orders"}
    assert customers[0]["fields"] == [
        {"field": "FavoriteOrderID", "linked_field": "OrderID"}
    ]
    assert customers[1]["fields"] == [
        {"field": "ManagerID", "linked_field": "CustomerID"}
    ]
    favorite_link_id = customers[0]["id"]
    manager_link_id = customers[1]["id"]
    orders = _links(client, admin_headers, ids["Orders"])
    assert [link["name"] for link in orders] == ["Customer", "Lines", "Product"]
    assert orders[0]["dataset"] == {"id": ids["Customers"], "name": "Customers"}
    assert orders[0]["fields"] == [
        {"field": "CustomerID", "linked_field": "CustomerID"}
    ]
    assert orders[1]["fields"] == [
        {"field": "OrderID", "linked_field": "OrderID"},
        {"field": "LineNo", "linked_field": "LineNo"},
    ]
    assert orders[2]["id"] == product_link_id
    # EntitySet-level bindings keep their owning set: the two Holder
    # sets share a navigation name but lead to different sets, and an
    # unbound navigation naming a qualified type leads only to the set
    # of that type, not to the set of a same-named type.
    holders = _links(client, admin_headers, ids["Holders"])
    assert [link["name"] for link in holders] == ["Ref"]
    assert holders[0]["dataset"] == {"id": ids["Refs"], "name": "Refs"}
    assert holders[0]["fields"] == [{"field": "RefID", "linked_field": "RefID"}]
    alt_holders = _links(client, admin_headers, ids["AltHolders"])
    assert [link["name"] for link in alt_holders] == ["Ref"]
    assert alt_holders[0]["dataset"] == {"id": ids["AltRefs"], "name": "AltRefs"}
    assert alt_holders[0]["fields"] == [{"field": "RefID", "linked_field": "RefID"}]
    invoices = _links(client, admin_headers, ids["Invoices"])
    assert [link["name"] for link in invoices] == ["AltOrder"]
    assert invoices[0]["dataset"] == {"id": ids["AltOrders"], "name": "AltOrders"}
    assert invoices[0]["fields"] == [
        {"field": "AltOrderID", "linked_field": "AltOrderID"}
    ]
    # Warehouses: its ZoneID names one zone and its Zones is bound to
    # the Zones set, but Zones leads to many rows, so it is no link.
    for name in (
        "Products",
        "OrderLines",
        "Shipments",
        "Vendors",
        "Widgets",
        "Gadgets",
        "Warehouses",
        "Zones",
    ):
        assert _links(client, admin_headers, ids[name]) == [], name
    # A signed-in non-admin may read links.
    assert _links(client, user_headers, ids["Orders"]) == orders

    # V2: two sets share a type and each is tied to its own set; a field
    # with another name than the key, and an association without a
    # constraint. The lowercase name proves case-insensitive ordering.
    sid_v2 = _make_source(client, admin_headers, "shop-v2")
    _discover(client, admin_headers, monkeypatch, sid_v2, _V2)
    ids_v2 = _dataset_ids(client, admin_headers, sid_v2)
    deals = _links(client, admin_headers, ids_v2["Deals"])
    assert [link["name"] for link in deals] == ["Auditor", "buyer", "Seller"]
    assert deals[0]["dataset"] == {"id": ids_v2["Auditors"], "name": "Auditors"}
    assert deals[0]["fields"] == [{"field": "PersonID", "linked_field": "PersonID"}]
    assert deals[1]["dataset"] == {"id": ids_v2["Buyers"], "name": "Buyers"}
    assert deals[1]["fields"] == [{"field": "BuyerID", "linked_field": "PersonID"}]
    assert deals[2]["dataset"] == {"id": ids_v2["Sellers"], "name": "Sellers"}
    assert deals[2]["fields"] == [{"field": "SellerID", "linked_field": "PersonID"}]
    # A stated self-association keeps its fields, each end found by its role.
    employees = _links(client, admin_headers, ids_v2["Employees"])
    assert len(employees) == 1
    assert employees[0]["name"] == "Manager"
    assert employees[0]["dataset"] == {
        "id": ids_v2["Employees"],
        "name": "Employees",
    }
    assert employees[0]["fields"] == [
        {"field": "ManagerID", "linked_field": "EmployeeID"}
    ]
    # OldDeals has the type of Deals and its own set of the buyer
    # association, listed first: its buyer leads to OldBuyers, and the
    # seller and auditor associations have no set for it.
    old_deals = _links(client, admin_headers, ids_v2["OldDeals"])
    assert [link["name"] for link in old_deals] == ["buyer"]
    assert old_deals[0]["dataset"] == {"id": ids_v2["OldBuyers"], "name": "OldBuyers"}
    assert old_deals[0]["fields"] == [{"field": "BuyerID", "linked_field": "PersonID"}]
    for name in ("Buyers", "Sellers", "Auditors", "OldBuyers"):
        assert _links(client, admin_headers, ids_v2[name]) == [], name

    # Unknown and unauthenticated requests.
    unknown = client.get("/api/datasets/no-such-id/links", headers=admin_headers)
    assert unknown.status_code == 404, unknown.text
    assert unknown.json()["detail"] == "Dataset 'no-such-id' not found."
    assert client.get(f"/api/datasets/{ids['Orders']}/links").status_code == 401

    # Rename one link and change the fields of another: the answer
    # follows, the changed one keeps its id, and the old name is gone.
    _discover(client, admin_headers, monkeypatch, sid_v4, _V4_SECOND)
    ids = _dataset_ids(client, admin_headers, sid_v4)
    renamed = _links(client, admin_headers, ids["Customers"])
    assert [link["name"] for link in renamed] == ["Manager", "Purchases"]
    assert renamed[0]["id"] == manager_link_id
    assert renamed[0]["fields"] == [
        {"field": "SupervisorID", "linked_field": "CustomerID"}
    ]
    assert renamed[1]["dataset"] == {"id": ids["Orders"], "name": "Orders"}

    # The first document again: the old name gets its old id back.
    _discover(client, admin_headers, monkeypatch, sid_v4, _V4)
    ids = _dataset_ids(client, admin_headers, sid_v4)
    restored = _links(client, admin_headers, ids["Customers"])
    assert [link["name"] for link in restored] == ["FavoriteOrder", "Manager"]
    assert restored[0]["id"] == favorite_link_id
    assert restored[1]["id"] == manager_link_id
    assert restored[1]["fields"] == [
        {"field": "ManagerID", "linked_field": "CustomerID"}
    ]

    # Removing a dataset removes the links from it and to it. A
    # non-admin cannot delete it.
    assert (
        client.delete(
            f"/api/datasets/{ids['Orders']}", headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.delete(
            f"/api/datasets/{ids['Orders']}", headers=admin_headers
        ).status_code
        == 204
    )
    assert (
        client.get(
            f"/api/datasets/{ids['Orders']}/links", headers=admin_headers
        ).status_code
        == 404
    )
    assert [
        link["name"] for link in _links(client, admin_headers, ids["Customers"])
    ] == ["Manager"]
    # The rows go, not only the answer: no row names Orders on either
    # side, and the link of Customers to it is gone.
    with get_cursor() as cur:
        cur.execute(
            "SELECT name FROM dataset_links"
            " WHERE dataset_id = %s OR linked_dataset_id = %s",
            (ids["Orders"], ids["Orders"]),
        )
        assert cur.fetchall() == []
        cur.execute(
            "SELECT name FROM dataset_links WHERE dataset_id = %s ORDER BY name",
            (ids["Customers"],),
        )
        assert [row["name"] for row in cur.fetchall()] == ["Manager"]

    # Only the two run columns may be empty.
    with get_cursor() as cur:
        cur.execute(
            "SELECT column_name FROM information_schema.columns"
            " WHERE table_schema = current_schema()"
            " AND table_name = 'dataset_links' AND is_nullable = 'YES'"
            " ORDER BY column_name"
        )
        assert [row["column_name"] for row in cur.fetchall()] == [
            "first_seen_run_id",
            "last_seen_run_id",
        ]

    # The table goes and comes back with the migration.
    assert _table_exists("dataset_links")
    try:
        _alembic("downgrade", "0121_idx_runs_newest_finished")
        assert not _table_exists("dataset_links")
    finally:
        _alembic("upgrade", "head")
    assert _table_exists("dataset_links")

    # Discovery is functional again after the migration round-trip.
    _discover(client, admin_headers, monkeypatch, sid_v4, _V4)
    ids = _dataset_ids(client, admin_headers, sid_v4)
    assert [
        link["name"] for link in _links(client, admin_headers, ids["Customers"])
    ] == [
        "FavoriteOrder",
        "Manager",
    ]
    assert [link["name"] for link in _links(client, admin_headers, ids["Orders"])] == [
        "Customer",
        "Lines",
        "Product",
    ]
