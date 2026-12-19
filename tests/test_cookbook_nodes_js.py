"""Pure frontend behavior for the Cookbook provider-node picker."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / "static" / "js" / "cookbookNodes.js"
HAS_NODE = shutil.which("node") is not None

DOCUMENT = {
    "schema_version": 1,
    "default": "default",
    "nodes": [
        {
            "key": "default",
            "label": "phobos",
            "default": True,
            "status": "ok",
            "roles": {"artifact_store": True, "profile_service": True, "runtime_controller": True},
        },
        {
            "key": "europa",
            "label": "europa",
            "default": False,
            "status": "ok",
            "roles": {"artifact_store": True, "profile_service": True, "runtime_controller": True},
        },
        {
            "key": "callisto",
            "label": "callisto",
            "default": False,
            "status": "unreachable",
            "roles": {"artifact_store": True, "profile_service": False, "runtime_controller": False},
        },
    ],
}


def _run(expression: str):
    script = (
        "import * as nodes from "
        f"'{MODULE.as_uri()}';"
        f"const doc = nodes.parseNodeDocument({json.dumps(DOCUMENT)});"
        f"console.log(JSON.stringify({expression}));"
    )
    proc = subprocess.run(
        ["node", "--input-type=module"],
        input=script,
        capture_output=True,
        text=True,
        cwd=str(ROOT),
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


pytestmark = pytest.mark.skipif(not HAS_NODE, reason="node binary not on PATH")


def test_a_document_without_the_default_node_is_rejected():
    assert _run("nodes.parseNodeDocument({schema_version: 1, nodes: [{key: 'europa'}]})") is None


def test_stored_selection_survives_while_reachable():
    assert _run("nodes.resolveSelection(doc, 'europa')") == {"key": "europa", "notice": ""}


def test_an_unreachable_stored_node_falls_back_to_the_default_with_a_notice():
    result = _run("nodes.resolveSelection(doc, 'callisto')")

    assert result["key"] == "default"
    assert "callisto is unreachable" in result["notice"]


def test_a_forgotten_node_falls_back_silently():
    assert _run("nodes.resolveSelection(doc, 'io')") == {"key": "default", "notice": ""}


def test_picker_greys_out_unreachable_nodes_and_marks_the_selection():
    html = _run("(nodes._setNodeStateForTest(doc, 'europa'), nodes.nodePickerHtml())")

    assert '<option value="europa" selected>europa</option>' in html
    assert '<option value="callisto" disabled>callisto (unreachable)</option>' in html


def test_no_picker_and_no_header_for_a_single_node_deployment():
    single = {"nodes": [DOCUMENT["nodes"][0]], "schema_version": 1}
    expression = (
        f"(nodes._setNodeStateForTest(nodes.parseNodeDocument({json.dumps(single)})),"
        " [nodes.nodePickerHtml(), nodes.nodeHeaders()])"
    )

    assert _run(expression) == ["", {}]


def test_only_a_non_default_selection_sends_the_node_header():
    assert _run("(nodes._setNodeStateForTest(doc, 'europa'), nodes.nodeHeaders())") == {
        "X-Outis-Node": "europa"
    }
    assert _run("(nodes._setNodeStateForTest(doc, 'default'), nodes.nodeHeaders())") == {}


def test_policy_narrows_to_the_roles_the_selected_node_declares():
    policy = {
        "inventory": True,
        "inventoryProvider": "phobos inventory",
        "profileEditor": True,
        "profileProvider": "phobos profiles",
        "profileApply": True,
        "runtimeProvider": "phobos runtime",
    }
    callisto = _run(f"nodes.nodeProviderPolicy({json.dumps(policy)}, doc.nodes[2])")
    europa = _run(f"nodes.nodeProviderPolicy({json.dumps(policy)}, doc.nodes[1])")
    unchanged = _run(f"nodes.nodeProviderPolicy({json.dumps(policy)}, null)")

    assert callisto["inventory"] is True
    assert callisto["inventoryProvider"] == "callisto"
    assert callisto["profileEditor"] is False
    assert callisto["profileApply"] is False
    assert europa["runtimeProvider"] == "europa"
    assert unchanged == policy
