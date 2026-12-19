"""Persistent and environment-backed provider-node configuration.

A provider node is an alternative set of external Cookbook providers: one
service root that explicitly declares which provider roles it implements
(ArtifactStore, ProfileService, RuntimeController), the bearer credential it
accepts, and, when it implements RuntimeController, the opaque target to
restart. The independently configured roles (``artifact_store``,
``profile_service``, ``runtime_controller``) remain the *default node*; this
module only adds further nodes beside it, so a deployment with no nodes
configured behaves exactly as before.

A node never infers a role from another role's configuration, and the default
node's configuration is never merged into a node's. Roles are declared, not
guessed: a node that omits ``runtime_controller`` has no Apply operation even if
its service happens to implement one.

The two sources mirror the other provider roles. Standalone deployments set
``OUTIS_PROVIDER_NODES`` (a JSON document with no credentials) and one
``OUTIS_PROVIDER_NODE_<KEY>_TOKEN`` per node. A managed bootstrap reads the same
variables once and persists them encrypted; a persisted configuration is then
authoritative as a whole and the environment is ignored.
"""

from __future__ import annotations

import json
import os
import re
import secrets
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from core.atomic_io import atomic_write_json
from src.constants import PROVIDER_NODES_CANDIDATE_FILE, PROVIDER_NODES_CONFIG_FILE
from src.managed_transaction import ManagedTransactionError, load_transaction
from src.secret_storage import decrypt, encrypt

CONFIG_SCHEMA_VERSION = 1
DEFAULT_NODE_KEY = "default"
DEFAULT_NODE_LABEL = "Default"
PROVIDER_NAME = "provider-nodes"
ROLE_KEYS = ("artifact_store", "profile_service", "runtime_controller")
MAX_NODES = 16
_KEY_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
_TOKEN_PAYLOAD_PREFIX = "provider-node-token:"


class ProviderNodesConfigurationError(RuntimeError):
    """Stored or supplied provider-node configuration is invalid."""


@dataclass(frozen=True)
class ProviderNode:
    key: str
    label: str
    base_url: str
    token: str | None
    roles: tuple[str, ...]
    target: str | None = None

    def provides(self, role: str) -> bool:
        return role in self.roles


@dataclass(frozen=True)
class ProviderNodesConfiguration:
    nodes: tuple[ProviderNode, ...]
    default_label: str = DEFAULT_NODE_LABEL
    name: str = PROVIDER_NAME
    source: str = "environment"
    revision: str | None = None
    verified: bool = False
    verified_at: str | None = None
    managed_admin_username: str | None = None
    # Managed bootstrap reports ``token`` presence per role; for a node set the
    # credential is present only when every node carries one.
    token: str | None = field(default=None, compare=False)

    def node(self, key: str) -> ProviderNode | None:
        return next((node for node in self.nodes if node.key == key), None)


def _token_env_name(key: str) -> str:
    return f"OUTIS_PROVIDER_NODE_{key.upper().replace('-', '_')}_TOKEN"


def validated_base_url(value: object) -> str:
    raw = str(value or "").strip().rstrip("/")
    try:
        parsed = urlsplit(raw)
    except ValueError as exc:
        raise ProviderNodesConfigurationError("Provider node URL is invalid") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ProviderNodesConfigurationError("Provider node URL must be an absolute HTTP(S) URL")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ProviderNodesConfigurationError(
            "Provider node URL must not contain credentials, query, or fragment"
        )
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path.rstrip("/"), "", ""))


def _validated_label(value: object, fallback: str) -> str:
    label = " ".join(str(value or "").split())[:64]
    return label or fallback


def _validated_key(value: object) -> str:
    key = str(value or "").strip()
    if not _KEY_PATTERN.match(key) or key == DEFAULT_NODE_KEY:
        raise ProviderNodesConfigurationError(
            "Provider node key must be 1-32 lowercase letters, digits, or hyphens, "
            f"and must not be {DEFAULT_NODE_KEY!r}"
        )
    return key


def _validated_target(value: object) -> str:
    target = str(value or "").strip()
    if not target:
        raise ProviderNodesConfigurationError(
            "A provider node with the runtime_controller role requires a target"
        )
    if any(character in target for character in ("/", "\\", "?", "#")):
        raise ProviderNodesConfigurationError(
            "Provider node target must be one opaque path segment"
        )
    return target


def _validated_roles(value: object) -> tuple[str, ...]:
    if not isinstance(value, list) or not value:
        raise ProviderNodesConfigurationError("Provider node roles must be a non-empty list")
    roles = []
    for role in value:
        if role not in ROLE_KEYS:
            raise ProviderNodesConfigurationError(f"Unknown provider node role: {role!r}")
        if role not in roles:
            roles.append(role)
    # Canonical order keeps equality independent of how the roles were listed.
    return tuple(role for role in ROLE_KEYS if role in roles)


def _node_from_entry(entry: object, token: str | None) -> ProviderNode:
    if not isinstance(entry, dict):
        raise ProviderNodesConfigurationError("Each provider node must be an object")
    key = _validated_key(entry.get("key"))
    roles = _validated_roles(entry.get("roles"))
    target = (
        _validated_target(entry.get("target")) if "runtime_controller" in roles else None
    )
    return ProviderNode(
        key=key,
        label=_validated_label(entry.get("label"), key),
        base_url=validated_base_url(entry.get("url")),
        token=(token or "").strip() or None,
        roles=roles,
        target=target,
    )


def _parse(
    document: object, token_for: Callable[[object, object], str | None], **extra
) -> ProviderNodesConfiguration:
    if not isinstance(document, dict):
        raise ProviderNodesConfigurationError("Provider node configuration must be an object")
    entries = document.get("nodes")
    if not isinstance(entries, list):
        raise ProviderNodesConfigurationError("Provider node configuration needs a nodes list")
    if len(entries) > MAX_NODES:
        raise ProviderNodesConfigurationError(f"At most {MAX_NODES} provider nodes are supported")
    nodes: list[ProviderNode] = []
    for entry in entries:
        key = entry.get("key") if isinstance(entry, dict) else None
        node = _node_from_entry(entry, token_for(entry, key))
        if any(existing.key == node.key for existing in nodes):
            raise ProviderNodesConfigurationError(f"Duplicate provider node key: {node.key!r}")
        nodes.append(node)
    complete = bool(nodes) and all(node.token for node in nodes)
    return ProviderNodesConfiguration(
        nodes=tuple(nodes),
        default_label=_validated_label(document.get("default_label"), DEFAULT_NODE_LABEL),
        token="present" if complete else None,
        **extra,
    )


def environment_configuration() -> ProviderNodesConfiguration | None:
    raw = os.getenv("OUTIS_PROVIDER_NODES", "").strip()
    if not raw:
        return None
    try:
        document = json.loads(raw)
    except ValueError as exc:
        raise ProviderNodesConfigurationError("OUTIS_PROVIDER_NODES is not valid JSON") from exc
    if isinstance(document, dict):
        for entry in document.get("nodes") or []:
            if isinstance(entry, dict) and "token" in entry:
                raise ProviderNodesConfigurationError(
                    "Provider node credentials belong in OUTIS_PROVIDER_NODE_<KEY>_TOKEN, "
                    "not in OUTIS_PROVIDER_NODES"
                )

    def token_for(_entry: object, key: object) -> str | None:
        if not isinstance(key, str) or not _KEY_PATTERN.match(key):
            return None
        return os.getenv(_token_env_name(key), "").strip() or None

    return _parse(document, token_for)


def _read_document(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as handle:
            document = json.load(handle)
    except (OSError, ValueError) as exc:
        raise ProviderNodesConfigurationError(
            "Provider node configuration could not be read"
        ) from exc
    if not isinstance(document, dict) or document.get("schema_version") != CONFIG_SCHEMA_VERSION:
        raise ProviderNodesConfigurationError(
            "Provider node configuration has an unsupported schema"
        )
    return document


def _configuration_from_document(document: dict, *, source: str) -> ProviderNodesConfiguration:
    entry = document.get("configuration")
    if not isinstance(entry, dict):
        raise ProviderNodesConfigurationError("Provider node configuration is missing")

    def token_for(node_entry: object, _key: object) -> str | None:
        payload = decrypt(str(node_entry.get("token") or "")) if isinstance(node_entry, dict) else ""
        if not payload.startswith(_TOKEN_PAYLOAD_PREFIX):
            return None
        return payload[len(_TOKEN_PAYLOAD_PREFIX) :] or None

    try:
        transaction = load_transaction()
    except ManagedTransactionError as exc:
        raise ProviderNodesConfigurationError(str(exc)) from exc
    return _parse(
        entry,
        token_for,
        source=source,
        revision=transaction.revision if transaction else None,
        verified=bool(document.get("verified")),
        verified_at=str(document.get("verified_at") or "").strip() or None,
        managed_admin_username=transaction.managed_admin_username if transaction else None,
    )


def persisted_configuration_present() -> bool:
    return os.path.exists(PROVIDER_NODES_CONFIG_FILE)


def load_persisted_configuration() -> ProviderNodesConfiguration | None:
    if not persisted_configuration_present():
        return None
    configuration = _configuration_from_document(
        _read_document(PROVIDER_NODES_CONFIG_FILE), source="persisted"
    )
    if not configuration.revision:
        raise ProviderNodesConfigurationError(
            "Persisted provider node configuration is missing its revision"
        )
    if not configuration.token:
        raise ProviderNodesConfigurationError(
            "Persisted provider node credentials could not be read"
        )
    return configuration


def resolve_provider_nodes_configuration() -> ProviderNodesConfiguration | None:
    if persisted_configuration_present():
        return load_persisted_configuration()
    return environment_configuration()


def _serialised(configuration: ProviderNodesConfiguration) -> dict:
    nodes = []
    for node in configuration.nodes:
        entry = {
            "key": node.key,
            "label": node.label,
            "url": node.base_url,
            "roles": list(node.roles),
            "token": encrypt(f"{_TOKEN_PAYLOAD_PREFIX}{node.token or ''}"),
        }
        if node.target:
            entry["target"] = node.target
        nodes.append(entry)
    return {"default_label": configuration.default_label, "nodes": nodes}


def write_candidate(configuration: ProviderNodesConfiguration) -> None:
    if not configuration.token:
        raise ProviderNodesConfigurationError(
            "Every provider node needs a bearer credential for managed bootstrap"
        )
    document = {
        "schema_version": CONFIG_SCHEMA_VERSION,
        "configuration": _serialised(configuration),
    }
    atomic_write_json(PROVIDER_NODES_CANDIDATE_FILE, document, indent=2)


def load_candidate() -> ProviderNodesConfiguration:
    configuration = _configuration_from_document(
        _read_document(PROVIDER_NODES_CANDIDATE_FILE), source="candidate"
    )
    if not configuration.token:
        raise ProviderNodesConfigurationError(
            "Every provider node needs a bearer credential for managed bootstrap"
        )
    return configuration


def discard_candidate() -> None:
    try:
        Path(PROVIDER_NODES_CANDIDATE_FILE).unlink()
    except FileNotFoundError:
        pass


def same_provider_configuration(
    left: ProviderNodesConfiguration | None,
    right: ProviderNodesConfiguration,
) -> bool:
    if not left or left.default_label != right.default_label:
        return False
    if len(left.nodes) != len(right.nodes):
        return False
    for a, b in zip(left.nodes, right.nodes):
        if (a.key, a.label, a.base_url, a.roles, a.target) != (
            b.key,
            b.label,
            b.base_url,
            b.roles,
            b.target,
        ):
            return False
        if not secrets.compare_digest(a.token or "", b.token or ""):
            return False
    return True


def activate_candidate(
    configuration: ProviderNodesConfiguration,
    *,
    revision: str,
    managed_admin_username: str,
    verified: bool,
    verified_at: str | None = None,
) -> ProviderNodesConfiguration:
    if verified and not verified_at:
        verified_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    if not verified:
        verified_at = None
    document = {
        "schema_version": CONFIG_SCHEMA_VERSION,
        "verified": verified,
        "verified_at": verified_at,
        "configuration": _serialised(configuration),
    }
    atomic_write_json(PROVIDER_NODES_CONFIG_FILE, document, indent=2)
    discard_candidate()
    return replace(
        configuration,
        source="persisted",
        revision=revision,
        verified=verified,
        verified_at=verified_at,
        managed_admin_username=managed_admin_username,
    )
