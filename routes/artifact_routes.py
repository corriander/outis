"""Outis-side routes for external model-artifact inventory providers."""

from fastapi import APIRouter, HTTPException, Request

from artifact_store.client import ArtifactStoreClient, ArtifactStoreError, ArtifactStoreUnavailable  # noqa: F401  (test seam)
from core.middleware import require_admin
from provider_nodes.client import (
    ProviderNodesError,
    UnknownProviderNode,
    artifact_store_client,
    selected_node,
)
from src.cookbook_capabilities import require_cookbook_capability


def setup_artifact_routes() -> APIRouter:
    router = APIRouter()

    @router.get("/api/cookbook/artifacts")
    async def list_artifacts(request: Request):
        require_admin(request)
        require_cookbook_capability("artifact_store", "list")
        try:
            client = artifact_store_client(selected_node(request.headers))
            if client is None:
                raise HTTPException(501, "No external ArtifactStore provider is configured")
            return await client.list_artifacts()
        except UnknownProviderNode as exc:
            raise HTTPException(400, "The selected node is not configured") from exc
        except ProviderNodesError as exc:
            raise HTTPException(502, "The provider node configuration is misconfigured") from exc
        except ArtifactStoreUnavailable as exc:
            raise HTTPException(502, str(exc)) from exc
        except ArtifactStoreError as exc:
            raise HTTPException(502, str(exc)) from exc

    return router
