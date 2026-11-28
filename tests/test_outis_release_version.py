"""The version the app reports is the one release-please manages.

release-please rewrites the annotated ``APP_VERSION`` literal in
``src/constants.py`` and records the same value in
``.release-please-manifest.json``. Upstream Odysseus keeps its own
``APP_VERSION`` assignment in the same module, so an upstream merge can bring a
second assignment back in below the managed one. The later line then wins at
import time and the app reports the upstream version, while release-please
keeps bumping a value nothing reads.
"""

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _manifest_version() -> str:
    manifest = json.loads((ROOT / ".release-please-manifest.json").read_text(encoding="utf-8"))
    return manifest["."]


def test_app_version_is_the_released_version():
    from src.constants import APP_VERSION

    assert APP_VERSION == _manifest_version()


def test_app_version_is_assigned_once():
    source = (ROOT / "src" / "constants.py").read_text(encoding="utf-8")
    assignments = re.findall(r"^APP_VERSION\s*=.*$", source, re.M)

    assert assignments == [
        f'APP_VERSION = "{_manifest_version()}"  # {{x-release-please-version}}'
    ]
