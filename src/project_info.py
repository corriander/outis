"""Public project and corresponding-source metadata for Outis clients."""

from src.constants import (
    APP_SOURCE_COMMIT,
    APP_VERSION,
    OUTIS_LICENSE,
    OUTIS_LICENSE_URL,
    OUTIS_PROJECT_NAME,
    OUTIS_UPSTREAM_NAME,
    outis_build_ref,
    outis_source_url,
)


def project_metadata() -> dict[str, str]:
    """Describe the running build for visible UI attribution and source links.

    Every value is a non-empty string: clients treat an empty or missing key as
    absent, so an unset build reference is left out rather than sent empty.
    """

    metadata = {
        "version": APP_VERSION,
        # Upstream fills `build` with its separate harness version. Outis ships
        # one version for the whole app, so the build is that release.
        "build": APP_VERSION,
        "source_commit": APP_SOURCE_COMMIT,
        "project": OUTIS_PROJECT_NAME,
        "upstream": OUTIS_UPSTREAM_NAME,
        "license": OUTIS_LICENSE,
        "license_url": OUTIS_LICENSE_URL,
        "source_url": outis_source_url(),
    }
    build_ref = outis_build_ref()
    if build_ref:
        metadata["build_ref"] = build_ref
    return metadata
