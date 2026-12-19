"""Provider nodes: configuration, per-request selection, and browser-safe discovery."""

import json

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from starlette.requests import Request

_NODES = {
    "default_label": "phobos",
    "nodes": [
        {
            "key": "europa",
            "label": "europa",
            "url": "https://europa.example.test:8850",
            "roles": ["artifact_store", "profile_service", "runtime_controller"],
            "target": "llama-europa",
        },
        {
            "key": "inventory-only",
            "label": "Inventory box",
            "url": "http://inventory.example.test:7331",
            "roles": ["artifact_store"],
        },
    ],
}


@pytest.fixture
def nodes_env(tmp_path, monkeypatch):
    import provider_nodes.config as config

    monkeypatch.setattr(config, "PROVIDER_NODES_CONFIG_FILE", str(tmp_path / "nodes.json"))
    monkeypatch.setattr(
        config, "PROVIDER_NODES_CANDIDATE_FILE", str(tmp_path / "nodes.pending.json")
    )
    for name in (
        "OUTIS_ARTIFACT_STORE_URL",
        "OUTIS_PROFILE_SERVICE_URL",
        "OUTIS_RUNTIME_CONTROLLER_URL",
        "OUTIS_RUNTIME_CONTROLLER_TARGET",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("OUTIS_PROVIDER_NODES", json.dumps(_NODES))
    monkeypatch.setenv("OUTIS_PROVIDER_NODE_EUROPA_TOKEN", "europa-token")
    monkeypatch.setenv("OUTIS_PROVIDER_NODE_INVENTORY_ONLY_TOKEN", "inventory-token")
    monkeypatch.setenv("AUTH_ENABLED", "false")
    return config


def _request(path: str, node: str | None = None, method: str = "GET", body: bytes = b"") -> Request:
    headers = [(b"content-type", b"application/json")]
    if node is not None:
        headers.append((b"x-outis-node", node.encode()))

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    return Request(
        {"type": "http", "method": method, "path": path, "headers": headers, "app": FastAPI()},
        receive,
    )


# -- configuration -------------------------------------------------------


def test_environment_nodes_take_tokens_from_their_own_variables(nodes_env):
    configuration = nodes_env.environment_configuration()

    assert configuration.default_label == "phobos"
    europa = configuration.node("europa")
    assert europa.token == "europa-token"
    assert europa.target == "llama-europa"
    assert europa.roles == ("artifact_store", "profile_service", "runtime_controller")
    assert configuration.node("inventory-only").token == "inventory-token"
    assert configuration.node("inventory-only").target is None


def test_credentials_inside_the_node_document_are_refused(nodes_env, monkeypatch):
    document = json.loads(json.dumps(_NODES))
    document["nodes"][0]["token"] = "inline"
    monkeypatch.setenv("OUTIS_PROVIDER_NODES", json.dumps(document))

    with pytest.raises(nodes_env.ProviderNodesConfigurationError, match="_TOKEN"):
        nodes_env.environment_configuration()


@pytest.mark.parametrize(
    "mutate, message",
    [
        (lambda n: n.update(key="default"), "key"),
        (lambda n: n.update(key="Europa"), "key"),
        (lambda n: n.update(roles=["shell"]), "Unknown provider node role"),
        (lambda n: n.update(roles=[]), "non-empty"),
        (lambda n: n.pop("target"), "requires a target"),
        (lambda n: n.update(target="host/deployment"), "one opaque path segment"),
        (lambda n: n.update(url="https://user:pw@europa.example.test"), "credentials"),
        (lambda n: n.update(url="europa:8850"), "absolute"),
    ],
)
def test_invalid_nodes_are_refused(nodes_env, monkeypatch, mutate, message):
    document = json.loads(json.dumps(_NODES))
    mutate(document["nodes"][0])
    monkeypatch.setenv("OUTIS_PROVIDER_NODES", json.dumps(document))

    with pytest.raises(nodes_env.ProviderNodesConfigurationError, match=message):
        nodes_env.environment_configuration()


def test_duplicate_node_keys_are_refused(nodes_env, monkeypatch):
    document = json.loads(json.dumps(_NODES))
    document["nodes"][1]["key"] = "europa"
    monkeypatch.setenv("OUTIS_PROVIDER_NODES", json.dumps(document))

    with pytest.raises(nodes_env.ProviderNodesConfigurationError, match="Duplicate"):
        nodes_env.environment_configuration()


# -- selection ------------------------------------------------------------


def test_no_header_or_the_default_key_selects_the_default_node(nodes_env):
    from provider_nodes.client import selected_node

    assert selected_node({}) is None
    assert selected_node({"X-Outis-Node": "default"}) is None
    assert selected_node({"X-Outis-Node": "europa"}).key == "europa"


def test_an_unknown_node_key_is_refused(nodes_env):
    from provider_nodes.client import UnknownProviderNode, selected_node

    with pytest.raises(UnknownProviderNode):
        selected_node({"X-Outis-Node": "callisto"})


def test_node_clients_honour_declared_roles(nodes_env):
    from provider_nodes import client

    europa = client.selected_node({"X-Outis-Node": "europa"})
    inventory_only = client.selected_node({"X-Outis-Node": "inventory-only"})

    runtime = client.runtime_controller_client(europa)
    assert runtime.base_url == "https://europa.example.test:8850"
    assert runtime.target == "llama-europa"
    assert runtime.token == "europa-token"
    assert runtime.name == "europa"
    assert client.profile_service_client(europa).name == "europa"
    assert client.artifact_store_client(inventory_only).token == "inventory-token"
    assert client.profile_service_client(inventory_only) is None
    assert client.runtime_controller_client(inventory_only) is None


@pytest.mark.asyncio
async def test_inventory_route_reaches_the_selected_node(nodes_env, monkeypatch):
    import provider_nodes.client as client
    from routes.artifact_routes import setup_artifact_routes

    seen = []

    class FakeClient:
        def __init__(self, base_url, token=None):
            seen.append((base_url, token))

        async def list_artifacts(self):
            return {"artifacts": []}

    monkeypatch.setattr(client, "ArtifactStoreClient", FakeClient)
    endpoint = next(route.endpoint for route in setup_artifact_routes().routes)

    assert await endpoint(_request("/api/cookbook/artifacts", "europa")) == {"artifacts": []}
    assert seen == [("https://europa.example.test:8850", "europa-token")]

    with pytest.raises(HTTPException) as exc:
        await endpoint(_request("/api/cookbook/artifacts", "callisto"))
    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_apply_route_targets_the_selected_node_and_hides_it(nodes_env, monkeypatch):
    import routes.runtime_controller_routes as routes
    from runtime_controller.client import RuntimeControllerClient, RuntimeControllerResponse

    calls = []

    async def apply_profiles(self, *, allow_eviction):
        calls.append((self.base_url, self.target, self.token, allow_eviction))
        return RuntimeControllerResponse(
            200,
            {
                "data": {
                    "target": self.target,
                    "state": "available",
                    "configuration": "unchanged",
                    "verification": "verified",
                    "evicted": [],
                    "report": {},
                },
                "warnings": [],
            },
        )

    monkeypatch.setattr(RuntimeControllerClient, "apply_profiles", apply_profiles)
    endpoint = next(
        route.endpoint
        for route in routes.setup_runtime_controller_routes().routes
        if route.path == "/api/cookbook/runtime-controller/apply"
    )

    response = await endpoint(
        _request("/api/cookbook/runtime-controller/apply", "europa", "POST", b"{}")
    )

    assert response.status_code == 200
    assert calls == [("https://europa.example.test:8850", "llama-europa", "europa-token", False)]
    assert b"llama-europa" not in response.body

    missing = await endpoint(
        _request("/api/cookbook/runtime-controller/apply", "inventory-only", "POST", b"{}")
    )
    assert missing.status_code == 501


# -- discovery ------------------------------------------------------------


def _probe_transport():
    def handler(request):
        if request.url.host == "europa.example.test":
            assert request.headers["Authorization"] == "Bearer europa-token"
            return httpx.Response(200, json={"contract_version": 1})
        raise httpx.ConnectError("refused", request=request)

    return httpx.MockTransport(handler)


@pytest.mark.asyncio
async def test_node_document_greys_out_unreachable_nodes_without_leaking(nodes_env):
    from provider_nodes.client import describe_nodes

    document = await describe_nodes(transport=_probe_transport())

    assert document["default"] == "default"
    by_key = {node["key"]: node for node in document["nodes"]}
    assert by_key["default"]["label"] == "phobos"
    assert by_key["default"]["status"] == "unknown"
    assert by_key["europa"]["status"] == "ok"
    assert by_key["europa"]["roles"]["runtime_controller"] is True
    assert by_key["inventory-only"]["status"] == "unreachable"
    assert by_key["inventory-only"]["roles"]["profile_service"] is False
    text = json.dumps(document)
    for secret in ("example.test", "europa-token", "inventory-token", "llama-europa"):
        assert secret not in text


@pytest.mark.asyncio
async def test_a_rejected_token_is_reported_distinctly():
    from provider_nodes.client import probe_service

    transport = httpx.MockTransport(lambda request: httpx.Response(401))

    assert await probe_service("http://node.test", "bad", transport=transport) == "unauthorized"


def test_capabilities_offer_a_group_any_node_implements(nodes_env, monkeypatch):
    monkeypatch.setenv("OUTIS_COOKBOOK_MODE", "native")
    from src.cookbook_capabilities import cookbook_capabilities

    capabilities = cookbook_capabilities()["capabilities"]

    assert capabilities["runtime_controller"]["apply_profiles"] is True
    assert capabilities["runtime_controller"]["provider"] == "europa"
    assert capabilities["profile_service"]["external"] is True
    assert capabilities["artifact_store"]["list"] is True


def test_broken_node_configuration_never_breaks_capabilities(nodes_env, monkeypatch):
    monkeypatch.setenv("OUTIS_PROVIDER_NODES", "{not json")
    monkeypatch.setenv("OUTIS_COOKBOOK_MODE", "external")
    from src.cookbook_capabilities import cookbook_capabilities

    capabilities = cookbook_capabilities()["capabilities"]

    assert capabilities["runtime_controller"]["apply_profiles"] is False
