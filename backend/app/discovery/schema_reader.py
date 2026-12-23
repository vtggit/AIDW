"""Deterministic schema discovery — read a source's structure into normalized datasets/fields.

A SchemaReader is chosen by ``sources.type`` (the connector type). OData is the first reader; DB
(information_schema), JDBC/ODBC (catalog), and SQL-dump (DDL) readers slot in behind the same
interface later, all producing the SAME DiscoveredDataset/DiscoveredField shape — so everything
downstream (persistence, profiling, dashboard suggestion) is connector-agnostic.

Pure + stdlib-only (xml.etree): no network, no DB — the caller fetches the metadata and persists
the result. This keeps the reader exhaustively testable against checked-in AND live fixtures.
"""

from __future__ import annotations

import dataclasses
import re
import xml.etree.ElementTree as ET

# The two elements a service description is made of, as tag names: ``Edmx``
# in any case, or ``Schema`` written just so, each with or without a
# namespace prefix.  Only a tag occurrence counts — the name right after
# ``<`` or ``</`` and ending at whitespace, ``/`` or ``>`` — so the name
# inside a namespace URI or in text does not match.  ``xs:schema`` of an
# XML schema file is lowercase and does not count; some sources leave the
# outer ``Edmx`` out, so a lone ``Schema`` is a description.
_EDMX_TAG = re.compile(rb"</?(?:[A-Za-z_][A-Za-z0-9_.-]*:)?[Ee][Dd][Mm][Xx](?=[\s/>])")
_SCHEMA_TAG = re.compile(rb"</?(?:[A-Za-z_][A-Za-z0-9_.-]*:)?Schema(?=[\s/>])")


def holds_description(document: bytes) -> bool:
    """Say, without parsing, whether the document holds a service description.

    True when the document holds a tag ``Edmx`` in any case, or a tag
    ``Schema`` written just so, each with or without a prefix.  A document
    in UTF-16 has a NUL byte beside every letter, so the check looks past
    them.
    """
    text = document.replace(b"\x00", b"")
    return bool(_EDMX_TAG.search(text) or _SCHEMA_TAG.search(text))


class NotAServiceDescription(ValueError):
    """The fetched document is not an OData service description.

    The message is fixed: "the address did not answer with an OData service
    description; check the endpoint URL".
    """

    def __init__(self) -> None:
        super().__init__(
            "the address did not answer with an OData service description; "
            "check the endpoint URL"
        )


@dataclasses.dataclass(frozen=True)
class DiscoveredField:
    name: str
    data_type: str  # source-native type (e.g. OData "Edm.String")
    nullable: bool
    is_key: bool
    field_position: int  # 0-based position within the dataset


@dataclasses.dataclass(frozen=True)
class DiscoveredLink:
    name: str
    dataset: str  # name of the dataset it leads to
    fields: tuple[tuple[str, str], ...]  # (field here, key field there)


@dataclasses.dataclass(frozen=True)
class DiscoveredDataset:
    name: str  # the source object name (OData EntitySet)
    object_type: str  # e.g. "EntitySet"
    fields: tuple[DiscoveredField, ...]
    links: tuple[DiscoveredLink, ...] = ()


class SchemaReader:
    """Turn a source's raw schema document into normalized datasets. One subclass per connector."""

    def read(self, metadata: bytes) -> list[DiscoveredDataset]:
        raise NotImplementedError


def _local(tag: str) -> str:
    """Strip the XML namespace so V2/V3/V4 EDMX (which differ only in their namespace URIs) parse
    with one code path."""
    return tag.rsplit("}", 1)[-1]


def _nullable(prop: ET.Element) -> bool:
    v = prop.get("Nullable")
    if v is None:
        return True  # OData default: a property is nullable unless stated
    return v.strip().lower() == "true"


class ODataSchemaReader(SchemaReader):
    """Parse an OData ``$metadata`` (EDMX) document — namespace-agnostic, works for OData V2/V3/V4.

    EntitySets become datasets; each resolves to its EntityType, whose Properties become fields
    (name, native type, nullable, is_key). NavigationProperties become links when they lead to
    one row of a known entity set and name that set's whole key.

    Raises:
        NotAServiceDescription: when the document is not XML, when it holds
            neither the ``Edmx`` nor the ``Schema`` element a description is
            made of, or when it holds one but fails to parse.
    """

    def read(self, metadata: bytes) -> list[DiscoveredDataset]:
        if not holds_description(metadata):
            raise NotAServiceDescription()
        try:
            root = ET.fromstring(metadata)
        except ET.ParseError as exc:
            raise NotAServiceDescription() from exc

        # 1) index EntityTypes by BOTH short name and Namespace-qualified name (EntitySets
        #    reference the qualified form, e.g. "NorthwindModel.Customer").
        types: dict[str, dict] = {}
        for schema in (e for e in root.iter() if _local(e.tag) == "Schema"):
            ns = schema.get("Namespace") or ""
            for et in (e for e in schema if _local(e.tag) == "EntityType"):
                name = et.get("Name")
                if not name:
                    continue
                keys: set[str] = set()
                props: list[dict] = []
                navs: list[dict] = []
                for child in et:
                    lt = _local(child.tag)
                    if lt == "Key":
                        keys.update(
                            pr.get("Name")
                            for pr in child
                            if _local(pr.tag) == "PropertyRef" and pr.get("Name")
                        )
                    elif lt == "Property" and child.get("Name"):
                        props.append(
                            {
                                "name": child.get("Name"),
                                "type": child.get("Type") or "",
                                "nullable": _nullable(child),
                            }
                        )
                    elif lt == "NavigationProperty" and child.get("Name"):
                        constraints = [
                            (rc.get("Property"), rc.get("ReferencedProperty"))
                            for rc in child
                            if _local(rc.tag) == "ReferentialConstraint"
                        ]
                        navs.append(
                            {
                                "name": child.get("Name"),
                                "type": child.get("Type") or "",
                                "relationship": child.get("Relationship") or "",
                                "to_role": child.get("ToRole") or "",
                                "from_role": child.get("FromRole") or "",
                                "constraints": constraints,
                            }
                        )
                entry = {"name": name, "props": props, "keys": keys, "navs": navs}
                types[name] = entry
                if ns:
                    types[f"{ns}.{name}"] = entry

        # 1b) Bindings, associations and association sets resolve navigation
        # properties to the entity sets they lead to.
        bindings: list[dict] = []

        def _collect_bindings(el: ET.Element, owner: str | None) -> None:
            local = _local(el.tag)
            if local == "EntitySet":
                owner = el.get("Name") or owner
            if local == "NavigationPropertyBinding":
                bindings.append(
                    {
                        "path": el.get("Path") or "",
                        "target": el.get("Target") or "",
                        "owner": owner,
                    }
                )
            for child in el:
                _collect_bindings(child, owner)

        _collect_bindings(root, None)

        associations: dict[str, dict] = {}
        for el in (e for e in root.iter() if _local(e.tag) == "Association"):
            assoc_name = el.get("Name")
            if not assoc_name:
                continue
            ends: list[dict] = []
            constraints_v2: list[list[dict]] = []
            for child in el:
                lt = _local(child.tag)
                if lt == "End":
                    ends.append(
                        {
                            "role": child.get("Role") or "",
                            "type": child.get("Type") or "",
                            "multiplicity": child.get("Multiplicity") or "",
                        }
                    )
                elif lt == "ReferentialConstraint":
                    refs: list[dict] = []
                    for pr in child:
                        if _local(pr.tag) == "PropertyRef":
                            refs.append(
                                {
                                    "name": pr.get("PropertyName")
                                    or pr.get("Name")
                                    or "",
                                    "entity_set": pr.get("EntitySet") or "",
                                    "role": pr.get("Role") or "",
                                }
                            )
                    constraints_v2.append(refs)
            entry_assoc = {
                "name": assoc_name,
                "ends": ends,
                "constraints": constraints_v2,
            }
            associations[assoc_name] = entry_assoc
            associations[assoc_name.rsplit(".", 1)[-1]] = entry_assoc

        association_sets: list[dict] = []
        for el in (e for e in root.iter() if _local(e.tag) == "AssociationSet"):
            ends_as: list[dict] = []
            for child in el:
                if _local(child.tag) == "End":
                    ends_as.append(
                        {
                            "role": child.get("Role") or "",
                            "entity_set": child.get("EntitySet") or "",
                        }
                    )
            association_sets.append(
                {"association": el.get("Association") or "", "ends": ends_as}
            )

        # 2) EntitySets -> datasets (resolve the referenced EntityType by qualified or short name)
        set_entries: list[dict] = []
        pending: list[tuple[str, dict, tuple]] = []
        seen: set[str] = set()
        for es in (e for e in root.iter() if _local(e.tag) == "EntitySet"):
            es_name = es.get("Name")
            if not es_name or es_name in seen:
                continue
            ref = es.get("EntityType") or ""
            t = types.get(ref) or types.get(ref.rsplit(".", 1)[-1])
            if t is None:
                continue  # unresolved type — skip rather than emit a hollow dataset
            seen.add(es_name)
            set_entries.append({"name": es_name, "type_entry": t})
            fields = tuple(
                DiscoveredField(
                    name=p["name"],
                    data_type=p["type"],
                    nullable=p["nullable"],
                    is_key=p["name"] in t["keys"],
                    field_position=i,
                )
                for i, p in enumerate(t["props"])
            )
            pending.append((es_name, t, fields))
        # Links resolve against every entity set, so they are computed
        # only once all of them have been collected.
        out: list[DiscoveredDataset] = []
        for es_name, t, fields in pending:
            links = _compute_links(
                es_name,
                t,
                set_entries,
                types,
                bindings,
                associations,
                association_sets,
            )
            out.append(
                DiscoveredDataset(
                    name=es_name, object_type="EntitySet", fields=fields, links=links
                )
            )
        return out


def _resolve_type(types: dict, ref: str) -> dict | None:
    if not ref:
        return None
    return types.get(ref) or types.get(ref.rsplit(".", 1)[-1])


def _pair_v2_constraint(
    refs: list[dict],
    ends: list[dict],
    from_role: str,
    to_role: str,
    source_name: str,
    target_name: str,
) -> list[tuple[str, str]] | None:
    if not refs:
        return None
    here: list[str] = []
    there: list[str] = []
    unidentified: list[dict] = []
    for ref in refs:
        if ref["role"] and ref["role"] == from_role:
            here.append(ref["name"])
        elif ref["role"] and ref["role"] == to_role:
            there.append(ref["name"])
        elif source_name != target_name and ref["entity_set"] == source_name:
            here.append(ref["name"])
        elif source_name != target_name and ref["entity_set"] == target_name:
            there.append(ref["name"])
        else:
            unidentified.append(ref)
    if here or there:
        if not unidentified:
            if not here or not there or len(here) != len(there):
                return None
            return list(zip(here, there))
        if source_name != target_name:
            return None
        # A self-association names the same set on both ends, so an
        # unidentified ref is placed by position below, not by set.
    if len(refs) == len(ends) and ends:
        here = []
        there = []
        for ref, end in zip(refs, ends):
            if end["role"] == from_role:
                here.append(ref["name"])
            elif end["role"] == to_role:
                there.append(ref["name"])
        if here and there and len(here) == len(there):
            return list(zip(here, there))
        return None
    if len(ends) == 2 and len(refs) % 2 == 0 and len(refs) > len(ends):
        half = len(refs) // 2
        groups = (refs[:half], refs[half:])
        here = []
        there = []
        for group, end in zip(groups, ends):
            names = [ref["name"] for ref in group]
            if end["role"] == from_role:
                here = names
            elif end["role"] == to_role:
                there = names
        if here and there and len(here) == len(there):
            return list(zip(here, there))
    return None


def _compute_links(
    source_name: str,
    source_entry: dict,
    set_entries: list[dict],
    types: dict,
    bindings: list[dict],
    associations: dict,
    association_sets: list[dict],
) -> tuple[DiscoveredLink, ...]:
    by_name = {entry["name"]: entry for entry in set_entries}
    candidates: list[dict] = []
    for nav in source_entry.get("navs", []):
        nav_name = nav["name"]
        if nav["relationship"] or nav["to_role"] or nav["from_role"]:
            assoc = associations.get(nav["relationship"]) or (
                associations.get(nav["relationship"].rsplit(".", 1)[-1])
                if nav["relationship"]
                else None
            )
            if assoc is None:
                continue
            to_end = next(
                (e for e in assoc["ends"] if e["role"] == nav["to_role"]), None
            )
            if to_end is None or to_end["multiplicity"] not in ("1", "0..1"):
                continue
            assoc_set = None
            for candidate_set in association_sets:
                assoc_name = candidate_set["association"]
                if assoc_name.rsplit(".", 1)[-1] != assoc["name"].rsplit(".", 1)[-1]:
                    continue
                if any(
                    e["role"] == nav["from_role"] and e["entity_set"] == source_name
                    for e in candidate_set["ends"]
                ):
                    assoc_set = candidate_set
                    break
            if assoc_set is None:
                continue
            to_assoc_end = next(
                (e for e in assoc_set["ends"] if e["role"] == nav["to_role"]), None
            )
            if to_assoc_end is None:
                continue
            target_entry = by_name.get(to_assoc_end["entity_set"])
            if target_entry is None:
                continue
            stated = None
            if assoc["constraints"]:
                stated = _pair_v2_constraint(
                    assoc["constraints"][0],
                    assoc["ends"],
                    nav["from_role"],
                    nav["to_role"],
                    source_name,
                    to_assoc_end["entity_set"],
                )
                if stated is None:
                    continue
            candidates.append(
                {
                    "name": nav_name,
                    "dataset": to_assoc_end["entity_set"],
                    "target": target_entry["type_entry"],
                    "stated": stated,
                }
            )
            continue
        if nav["type"].strip().split("(", 1)[0].strip() == "Collection":
            continue
        bound = None
        has_binding = False
        for binding in bindings:
            parts = binding["path"].split("/")
            owner = binding.get("owner")
            if owner and owner != source_name:
                continue
            if not (
                (len(parts) == 1 and parts[0] == nav_name)
                or (
                    len(parts) >= 2
                    and parts[0] == source_name
                    and parts[-1] == nav_name
                )
            ):
                continue
            has_binding = True
            bound = binding["target"].rsplit("/", 1)[-1] if binding["target"] else None
            break
        if has_binding:
            target_entry = by_name.get(bound) if bound else None
            if target_entry is None:
                continue
        else:
            raw_type = nav["type"].strip()
            nav_type = types.get(raw_type)
            if nav_type is not None and "." not in raw_type:
                if (
                    len(
                        {
                            id(entry)
                            for entry in types.values()
                            if entry["name"] == raw_type
                        }
                    )
                    != 1
                ):
                    continue
            if nav_type is None:
                nav_type = _resolve_type(types, raw_type)
            if nav_type is None:
                continue
            matching = [
                entry for entry in set_entries if entry["type_entry"] is nav_type
            ]
            if len(matching) != 1:
                continue
            target_entry = matching[0]
        stated = None
        if nav["constraints"]:
            stated = [(prop, referenced) for prop, referenced in nav["constraints"]]
        candidates.append(
            {
                "name": nav_name,
                "dataset": target_entry["name"],
                "target": target_entry["type_entry"],
                "stated": stated,
            }
        )
    target_counts: dict[str, int] = {}
    source_props = {p["name"]: p["type"] for p in source_entry["props"]}
    links: list[DiscoveredLink] = []
    # Stated candidates are settled first: only a stated candidate that
    # names the whole key counts as another link for an unstated one.
    stated_fields: dict[int, tuple[tuple[str, str], ...]] = {}
    for index, candidate in enumerate(candidates):
        if candidate["stated"] is None:
            continue
        target = candidate["target"]
        key_names = [p["name"] for p in target["props"] if p["name"] in target["keys"]]
        if not key_names:
            continue
        by_there: dict[str, str] = {}
        valid = True
        for here_name, there_name in candidate["stated"]:
            if not here_name or not there_name or here_name not in source_props:
                valid = False
                break
            if there_name not in target["keys"]:
                valid = False
                break
            by_there.setdefault(there_name, here_name)
        if valid and set(by_there) == set(key_names):
            stated_fields[index] = tuple(
                (by_there[key_name], key_name) for key_name in key_names
            )
            target_counts[candidate["dataset"]] = (
                target_counts.get(candidate["dataset"], 0) + 1
            )
    for index, candidate in enumerate(candidates):
        if candidate["stated"] is None:
            target_counts[candidate["dataset"]] = (
                target_counts.get(candidate["dataset"], 0) + 1
            )
    for index, candidate in enumerate(candidates):
        if index in stated_fields:
            links.append(
                DiscoveredLink(
                    name=candidate["name"],
                    dataset=candidate["dataset"],
                    fields=stated_fields[index],
                )
            )
            continue
        if candidate["stated"] is not None:
            continue
        target = candidate["target"]
        key_names = [p["name"] for p in target["props"] if p["name"] in target["keys"]]
        if not key_names:
            continue
        if candidate["dataset"] == source_name:
            continue
        if target_counts.get(candidate["dataset"], 0) > 1:
            continue
        fields_list: list[tuple[str, str]] = []
        valid = True
        for prop in target["props"]:
            if prop["name"] not in target["keys"]:
                continue
            if source_props.get(prop["name"]) != prop["type"]:
                valid = False
                break
            fields_list.append((prop["name"], prop["name"]))
        if not valid or len(fields_list) != len(key_names):
            continue
        links.append(
            DiscoveredLink(
                name=candidate["name"],
                dataset=candidate["dataset"],
                fields=tuple(fields_list),
            )
        )
    return tuple(links)


# connector-type registry (sources.type -> reader). Grows as new connectors land.
_READERS: dict[str, SchemaReader] = {"odata": ODataSchemaReader()}


def get_reader(connector_type: str) -> SchemaReader:
    """Return the SchemaReader for a connector type, or raise for an unsupported one (fail closed —
    never silently discover nothing)."""
    reader = _READERS.get((connector_type or "").strip().lower())
    if reader is None:
        raise ValueError(
            f"no schema reader for connector type {connector_type!r} "
            f"(have: {', '.join(sorted(_READERS))})"
        )
    return reader
