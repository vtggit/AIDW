"""Proving test for Issue #956: free-form step names and flow conditions.

Drives two processes through build_ir -> layout -> emit_bpmn: one with names
and a condition expression full of XML metacharacters, one with two gateways
where each gateway owns its own default flow. Every value must round-trip
exactly, escaped exactly once. A default flow keeps no condition, even one
stored with it: Flowable refuses to deploy a process whose default flow has one.
"""

import xml.etree.ElementTree as ET

from app.bpmn.ir import build_ir
from app.bpmn.layout import layout
from app.bpmn.xml_emit import emit_bpmn

BPMN = "{http://www.omg.org/spec/BPMN/20100524/MODEL}"
FLOWABLE = "{http://flowable.org/bpmn}"

REVIEW_NAME = 'R&D review <draft> "v2" isn\'t final'
SERVICE_NAME = "Load & check <all>"
GATEWAY_NAME = "Amount > 1000?"
CONDITION = "${amount > 1000 && approved}"
DFLT_CONDITION = "${d & f}"


def _process_xml() -> str:
    process = {"process_key": "proc_freeform", "name": "Freeform", "version": 1}
    steps = [
        {"step_key": "start_1", "ordinal": 0, "step_type": "start", "name": "Start"},
        {
            "step_key": "review_1",
            "ordinal": 1,
            "step_type": "user",
            "name": REVIEW_NAME,
            "candidate_groups": ["reviewers"],
        },
        {"step_key": "blank_1", "ordinal": 2, "step_type": "user", "name": None},
        {
            "step_key": "svc_1",
            "ordinal": 3,
            "step_type": "service",
            "name": SERVICE_NAME,
            "service_impl": "${loader}",
        },
        {
            "step_key": "gw_1",
            "ordinal": 4,
            "step_type": "gateway",
            "name": GATEWAY_NAME,
        },
        {"step_key": "end_hi", "ordinal": 5, "step_type": "end", "name": "End High"},
        {"step_key": "end_lo", "ordinal": 6, "step_type": "end", "name": "End Low"},
    ]
    flows = [
        {"flow_key": "f1", "source_step": "start_1", "target_step": "review_1"},
        {"flow_key": "f2", "source_step": "review_1", "target_step": "blank_1"},
        {"flow_key": "f3", "source_step": "blank_1", "target_step": "svc_1"},
        {"flow_key": "f4", "source_step": "svc_1", "target_step": "gw_1"},
        {
            "flow_key": "f5",
            "source_step": "gw_1",
            "target_step": "end_hi",
            "condition_expression": CONDITION,
        },
        {
            "flow_key": "f6",
            "source_step": "gw_1",
            "target_step": "end_lo",
            "is_default": True,
        },
    ]
    process_ir = build_ir(process, steps, flows)
    return emit_bpmn(process_ir, layout(process_ir))


def _two_gateway_xml() -> str:
    process = {"process_key": "proc_twogw", "name": "Two Gateways", "version": 1}
    steps = [
        {"step_key": "start_1", "ordinal": 0, "step_type": "start", "name": "Start"},
        {"step_key": "gw_a", "ordinal": 1, "step_type": "gateway", "name": "Gate A"},
        {"step_key": "gw_b", "ordinal": 2, "step_type": "gateway", "name": "Gate B"},
        {"step_key": "end_a", "ordinal": 3, "step_type": "end", "name": "End A"},
        {"step_key": "end_b", "ordinal": 4, "step_type": "end", "name": "End B"},
    ]
    flows = [
        {"flow_key": "f_in_a", "source_step": "start_1", "target_step": "gw_a"},
        {
            "flow_key": "f_a_b",
            "source_step": "gw_a",
            "target_step": "gw_b",
            "condition_expression": "${a}",
        },
        {
            "flow_key": "f_a_d",
            "source_step": "gw_a",
            "target_step": "end_a",
            "is_default": True,
        },
        {
            "flow_key": "f_b_c",
            "source_step": "gw_b",
            "target_step": "end_b",
            "condition_expression": "${b}",
        },
        {
            "flow_key": "f_b_d",
            "source_step": "gw_b",
            "target_step": "end_a",
            "is_default": True,
            "condition_expression": DFLT_CONDITION,
        },
    ]
    process_ir = build_ir(process, steps, flows)
    return emit_bpmn(process_ir, layout(process_ir))


def _element(proc, tag: str, elem_id: str):
    node = proc.find(f".//{BPMN}{tag}[@id='{elem_id}']")
    assert node is not None, f"{tag} with id {elem_id!r} missing from process body"
    return node


def test_issue956_freeform():
    xml = _process_xml()
    root = ET.fromstring(xml)
    proc = root.find(f"{BPMN}process")
    assert proc is not None, "no <bpmn:process> in emitted document"

    review = _element(proc, "userTask", "review_1")
    assert review.get("name") == REVIEW_NAME
    assert review.get(f"{FLOWABLE}candidateGroups") == "reviewers"

    blank = _element(proc, "userTask", "blank_1")
    assert "name" not in blank.attrib

    service = _element(proc, "serviceTask", "svc_1")
    assert service.get("name") == SERVICE_NAME
    assert service.get(f"{FLOWABLE}delegateExpression") == "${loader}"

    gateway = _element(proc, "exclusiveGateway", "gw_1")
    assert gateway.get("name") == GATEWAY_NAME
    assert gateway.get("default") == "f6"

    conditional = _element(proc, "sequenceFlow", "f5")
    cond = conditional.find(f"{BPMN}conditionExpression")
    assert cond is not None, "conditioned flow has no conditionExpression"
    assert cond.text == CONDITION

    default = _element(proc, "sequenceFlow", "f6")
    assert default.find(f"{BPMN}conditionExpression") is None

    assert 'name="R&amp;D review &lt;draft&gt; &quot;v2&quot; isn&#x27;t final"' in xml
    assert "${amount &gt; 1000 &amp;&amp; approved}" in xml
    for double in ("&amp;amp;", "&amp;lt;", "&amp;gt;", "&amp;quot;", "&amp;#x27;"):
        assert double not in xml, f"double-escaped entity {double!r} in emitted XML"

    xml = _two_gateway_xml()
    root = ET.fromstring(xml)
    proc = root.find(f"{BPMN}process")
    assert proc is not None, "no <bpmn:process> in emitted document"

    gw_a = _element(proc, "exclusiveGateway", "gw_a")
    gw_b = _element(proc, "exclusiveGateway", "gw_b")
    assert gw_a.get("default") == "f_a_d"
    assert gw_b.get("default") == "f_b_d", "gateway got another gateway's default flow"

    dflt = _element(proc, "sequenceFlow", "f_b_d")
    dflt_cond = dflt.find(f"{BPMN}conditionExpression")
    assert dflt_cond is None, "a default flow keeps no condition: Flowable refuses one"
