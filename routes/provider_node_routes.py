"""Admin-gated discovery of the provider nodes the Cookbook can switch between.

The document carries opaque node keys, display labels, declared roles, and a
live reachability status per node. URLs, credentials, and runtime targets stay
server-side; the browser selects a node only by sending its key back in the
``X-Outis-Node`` header.
"""

from fastapi import APIRouter, Request

from core.middleware import require_admin
from provider_nodes.client import describe_nodes


def setup_provider_node_routes() -> APIRouter:
    router = APIRouter()

    @router.get("/api/cookbook/nodes")
    async def list_nodes(request: Request):
        require_admin(request)
        return await describe_nodes()

    return router
