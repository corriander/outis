"""Reachability probes and per-request provider selection for provider nodes.

The browser selects a node by its opaque key (``X-Outis-Node``) and learns only
keys, labels, declared roles, and a coarse reachability status. URLs, bearer
credentials, and runtime targets never leave the server.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from typing import Any

import httpx

from artifact_store.client import ArtifactStoreClient, artifact_store_configured
from profile_service.client import ProfileServiceClient, profile_service_configured
from profile_service.config import (
    ProfileServiceConfigurationError,
    resolve_profile_service_configuration,
)
from provider_nodes.config import (
    DEFAULT_NODE_KEY,
    DEFAULT_NODE_LABEL,
    ROLE_KEYS,
    ProviderNode,
    ProviderNodesConfiguration,
    ProviderNodesConfigurationError,
    resolve_provider_nodes_configuration,
)
from runtime_controller.client import RuntimeControllerClient, runtime_controller_configured
from runtime_controller.config import (
    RuntimeControllerConfigurationError,
    resolve_runtime_controller_configuration,
)

NODE_HEADER = "X-Outis-Node"
PROBE_TIMEOUT_SECONDS = 3.0

STATUS_OK = "ok"
STATUS_UNAUTHORIZED = "unauthorized"
STATUS_UNREACHABLE = "unreachable"
STATUS_INVALID = "invalid"
STATUS_UNKNOWN = "unknown"


class ProviderNodesError(RuntimeError):
    """A provider node could not be used as configured."""


class UnknownProviderNode(ProviderNodesError):
    """The browser selected a node key that is not configured."""


def configured_nodes() -> ProviderNodesConfiguration | None:
    """The configured node set, or None. A broken configuration counts as none.

    Capability discovery must never fail because optional extra nodes are
    misconfigured; the default node keeps working regardless.
    """
    try:
        return resolve_provider_nodes_configuration()
    except ProviderNodesConfigurationError:
        return None


def nodes_providing(role: str) -> list[ProviderNode]:
    configuration = configured_nodes()
    if not configuration:
        return []
    return [node for node in configuration.nodes if node.provides(role)]


def selected_node(headers: Any) -> ProviderNode | None:
    """Resolve the request's node selection; None selects the default node."""
    key = str(headers.get(NODE_HEADER) or "").strip()
    if not key or key == DEFAULT_NODE_KEY:
        return None
    try:
        configuration = resolve_provider_nodes_configuration()
    except ProviderNodesConfigurationError as exc:
        raise ProviderNodesError(str(exc)) from exc
    node = configuration.node(key) if configuration else None
    if node is None:
        raise UnknownProviderNode(f"Unknown provider node: {key}")
    return node


def artifact_store_client(node: ProviderNode | None) -> ArtifactStoreClient | None:
    if node is None:
        return ArtifactStoreClient.from_config()
    if not node.provides("artifact_store"):
        return None
    return ArtifactStoreClient(node.base_url, token=node.token)


def profile_service_client(node: ProviderNode | None) -> ProfileServiceClient | None:
    if node is None:
        return ProfileServiceClient.from_config()
    if not node.provides("profile_service"):
        return None
    return ProfileServiceClient(node.base_url, token=node.token, name=node.label)


def runtime_controller_client(node: ProviderNode | None) -> RuntimeControllerClient | None:
    if node is None:
        return RuntimeControllerClient.from_config()
    if not node.provides("runtime_controller") or not node.target:
        return None
    return RuntimeControllerClient(
        node.base_url, node.target, token=node.token, name=node.label
    )


async def probe_service(
    base_url: str,
    token: str | None,
    *,
    timeout_seconds: float = PROBE_TIMEOUT_SECONDS,
    transport: httpx.AsyncBaseTransport | None = None,
) -> str:
    """Classify a provider root by its authenticated discovery document."""
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        async with httpx.AsyncClient(
            timeout=timeout_seconds,
            follow_redirects=False,
            trust_env=False,
            transport=transport,
        ) as client:
            response = await client.get(f"{base_url}/v1/service", headers=headers)
    except httpx.HTTPError:
        return STATUS_UNREACHABLE
    if response.status_code == 401:
        return STATUS_UNAUTHORIZED
    if response.status_code != 200:
        return STATUS_INVALID
    try:
        body = response.json()
    except ValueError:
        return STATUS_INVALID
    if not isinstance(body, dict) or body.get("contract_version") != 1:
        return STATUS_INVALID
    return STATUS_OK


def _default_roles() -> dict[str, bool]:
    return {
        "artifact_store": artifact_store_configured(),
        "profile_service": profile_service_configured(),
        "runtime_controller": runtime_controller_configured(),
    }


def _default_probe_target() -> tuple[str, str | None] | None:
    """The default node's discovery root: the first role that advertises one.

    Only ProfileService and RuntimeController contracts promise ``/v1/service``;
    an ArtifactStore-only default node has no honest probe and reports
    ``unknown`` (selectable) rather than a guessed failure.
    """
    for resolve, error in (
        (resolve_runtime_controller_configuration, RuntimeControllerConfigurationError),
        (resolve_profile_service_configuration, ProfileServiceConfigurationError),
    ):
        try:
            configuration = resolve()
        except error:
            continue
        if configuration is not None:
            return configuration.base_url, configuration.token
    return None


async def describe_nodes(
    *, transport: httpx.AsyncBaseTransport | None = None
) -> dict[str, Any]:
    """The browser-safe node document, with a live status for every node."""
    configuration = configured_nodes()
    default_label = configuration.default_label if configuration else DEFAULT_NODE_LABEL
    entries: list[dict[str, Any]] = [
        {
            "key": DEFAULT_NODE_KEY,
            "label": default_label,
            "default": True,
            "roles": _default_roles(),
        }
    ]
    targets: list[tuple[str, str | None] | None] = [_default_probe_target()]
    for node in configuration.nodes if configuration else ():
        entries.append(
            {
                "key": node.key,
                "label": node.label,
                "default": False,
                "roles": {role: node.provides(role) for role in ROLE_KEYS},
            }
        )
        targets.append((node.base_url, node.token))

    async def status_for(target: tuple[str, str | None] | None) -> str:
        if target is None:
            return STATUS_UNKNOWN
        return await probe_service(target[0], target[1], transport=transport)

    statuses = await asyncio.gather(*(status_for(target) for target in targets))
    for entry, status in zip(entries, statuses):
        entry["status"] = status
    return {"schema_version": 1, "default": DEFAULT_NODE_KEY, "nodes": entries}


class ProviderNodesProbe:
    """Managed-bootstrap probe: every node must answer its discovery document."""

    def __init__(
        self,
        nodes: Iterable[ProviderNode],
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.nodes = tuple(nodes)
        self._transport = transport

    @classmethod
    def from_configuration(
        cls,
        configuration: ProviderNodesConfiguration | None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> ProviderNodesProbe | None:
        if configuration is None:
            return None
        return cls(configuration.nodes, transport=transport)

    async def verify(self) -> None:
        statuses = await asyncio.gather(
            *(
                probe_service(node.base_url, node.token, transport=self._transport)
                for node in self.nodes
            )
        )
        failed = [
            f"{node.key} ({status})"
            for node, status in zip(self.nodes, statuses)
            if status != STATUS_OK
        ]
        if failed:
            raise ProviderNodesError("provider nodes not verified: " + ", ".join(failed))
