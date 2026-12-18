# Contributing to Outis

Thanks for helping. The project is moving quickly, so the best contributions are focused, easy to review, and easy to test.

## Branch model

- **`main`** is the default Outis product branch. Create a focused topic branch
  from it and open your Outis pull request back to `main`.
- Odysseus **`main`** is the stable upstream intake baseline.
- Odysseus **`dev`** is monitored for useful work and is the correct base for a
  contribution intended for Odysseus itself.

Do not merge the upstream development branch wholesale into an Outis topic
branch. See [FORK.md](FORK.md) for selection and upstreaming policy.

## Before You Start

- Search existing issues and pull requests before opening a new one.
- Prefer one bug fix or feature per pull request.
- Avoid broad rewrites, formatting-only changes, or moving many files unless the issue is specifically about structure.
- If you want to work on a large feature, open an issue first and describe the approach.
- Treat public issues as durable project documentation. Include enough context
  for a reader who has access only to this repository.
- Keep integrations generic at the Outis boundary. A public change must not
  require private source code, internal paths, or undocumented infrastructure
  to be understood or implemented.

## Setup

Docker is the recommended path for normal testing:

```bash
git clone https://github.com/corriander/outis.git
cd outis
cp .env.example .env
docker compose up -d --build
```

Manual development uses Python 3.11+:

```bash
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
python -m uvicorn app:app --host 127.0.0.1 --port 7000
```

Windows is not actively tested. Docker on Linux or a Linux/macOS manual install is the safer path for now.

## Running Checks

Run the smallest relevant checks for your change:

```bash
python -m pytest
python -m py_compile app.py routes/*.py src/*.py
node --check static/js/<file-you-changed>.js
```

For Docker-related changes:

```bash
docker compose config
docker compose up -d --build
docker compose logs --tail=120 odysseus
```

Mention what you ran in the pull request description. If you could not run a check, say so.

## Maintainer governance and review guidance

For repository roles, product decisions, risk-based approvals, issue triage, independent security reviews, CodeQL findings, and release handoffs, see the [Odysseus maintainer handbook](docs/maintainers/README.md). This complements the contributor requirements below and does not change the branch model or current PR template.

## Pull Requests

Good pull requests usually include:

- A short explanation of the bug or feature.
- The files or areas changed.
- Manual test steps or automated test results from running the actual app, not just the test suite.
- Screenshots or short recordings for UI changes.
- Links to related issues, for example `Fixes #123`.

Please keep PRs small. Large PRs that mix unrelated cleanup, formatting, refactors, and behavior changes are much harder to review.

> **Agent-assisted contributions.** Agent assistance is welcome, but the author
> remains responsible for scope, accuracy, tests, visual fit, and the public
> context included in the PR. Do not publish bulk speculative PRs or raw agent
> output. Large changes should start with a reviewed issue or design note.

## Style and visual changes

Outis inherits an intentional visual style from Odysseus. PRs that ignore it will be closed without merge, no matter how correct the underlying code is.

Before submitting any change that affects what the app looks like — buttons, icons, fonts, colors, spacing, layout, CSS, HTML, SVG, or any `static/js/` module that draws to the DOM — please:

1. **Run the app locally** and view the change in a browser. Type-checks and unit tests are not enough.
2. **Attach a screenshot or short clip** of the change in the running app. Add a mobile screenshot too if the change affects mobile.
3. **Match the existing visual language.** Specifically:
   - Reuse existing CSS variables (`--red`, `--fg`, `--bg`, `--card`, `--border`, …). Do not introduce new color values, font sizes, or spacing units.
   - Reuse existing button, input, card, and border classes. Don't invent parallel styling for similar widgets.
   - **No Unicode emoji in UI or code.** Use inline SVG (matching the monochrome icon style already in `static/index.html`) or plain text.
   - Monospaced font (`Fira Code`) for primary UI text. Don't override.
   - Dark theme is the default; any light-mode work goes through the existing theme system, not hard-coded.
4. **Don't add parallel components.** If a similar widget already exists in the app, extend it instead of writing a new one.

If you are unsure whether a change is "visual," it is. Default to attaching a screenshot.

## Code conventions

Don't hardcode values that the project already exposes through a constant or a helper. Hardcoded literals drift out of sync, break on non-default deployments, and reintroduce bugs we've already fixed.

- **Filesystem paths:** never build writable paths from `Path(__file__)...` into the source tree, hardcode `/app/...`, or use a relative `"data/..."` string. Every persisted file and directory has a named constant in `src/constants.py` (for example `AUTH_FILE`, `USER_PREFS_FILE`, `SETTINGS_FILE`, `TTS_CACHE_DIR`, `CHROMA_DIR`). Import and use that named constant; do not re-derive the path locally with `os.path.join(DATA_DIR, "x.json")` or `DATA_DIR / "x.json"`. `DATA_DIR` is the single place that reads `ODYSSEUS_DATA_DIR`, so use it directly only for dynamic paths that have no fixed name (for example per-owner files). If a data file or directory has no constant yet, add one to `src/constants.py`. The source tree is read-only in Docker and `/app/...` does not exist on native runs; guard directory creation so an unwritable path degrades gracefully instead of crashing at import.
- **Internal API / loopback URLs:** don't hardcode `http://localhost:7000`. Use `internal_api_base()` from `src.constants` (it honors `ODYSSEUS_INTERNAL_BASE` / `APP_PORT`).
- **Ports, limits, model lists, and similar:** reuse the existing constant if one exists; if it doesn't and the value is used in more than one place, add a constant rather than copying the literal.

If you need a value that has no constant or helper yet, add it to `src/constants.py` (the single source of truth for paths and config; `core/constants.py` only re-exports it for backward compatibility) and import it, rather than repeating a literal across files.

**Commits:** use [Conventional Commits](https://www.conventionalcommits.org), `type(scope): summary` (e.g. `fix(search): ...`, `feat(notes): ...`, `docs(contributing): ...`). Common types: `fix`, `feat`, `refactor`, `docs`, `test`, `chore`, `ci`. Keep the subject short and imperative; put the "why" in the body when it isn't obvious.

Commit subjects are not cosmetic here: they are the input to the release
automation below. A change landed under `chore:` will not appear in the
changelog and will not move the version.

## Releases

Releases are automated with
[release-please](https://github.com/googleapis/release-please). Nobody edits a
version number by hand.

- Every push to `main` refreshes an open **release PR** listing the
  Conventional Commits accumulated since the last release and the version they
  imply. Nothing ships while that PR is open.
- Merging the release PR bumps `APP_VERSION` in `src/constants.py`, updates
  `CHANGELOG.md`, tags `outis-vX.Y.Z`, publishes the GitHub release, publishes
  the matching `ghcr.io/corriander/outis:X.Y.Z` image, and repoints `:latest`
  at it.

While the project is on a `0.x` stream, `feat` bumps the minor version and
`fix` bumps the patch. A commit marked breaking (`feat!:` or a
`BREAKING CHANGE:` footer) also bumps the minor — the `0.x` contract is that
anything may move, and no commit type cuts `1.0.0`. That release will be a
deliberate, maintainer-initiated cut when the project is ready to stand on
its own.

`APP_VERSION` carries an `{x-release-please-version}` annotation. Leave both
the annotation and the value alone; the release PR rewrites the literal.

## Issue Reports

For bugs, include:

- Install method: Docker, manual Python, WSL, etc.
- OS, browser, and device if relevant.
- Exact steps to reproduce.
- Expected behavior and actual behavior.
- Logs, screenshots, or terminal output.

For model-serving issues, include:

- Backend: Ollama, vLLM, SGLang, llama.cpp, LM Studio, etc.
- Model name.
- GPU/CPU and operating system.
- Cookbook task logs or server logs.

Issues with only "help", "does not work", or a screenshot without context may be closed as not actionable.

## Security

Do not post secrets, API keys, private logs, personal documents, or public IPs in issues or pull requests.

For security reports, follow [SECURITY.md](SECURITY.md).

## Licence

By contributing, you agree that your contribution may be distributed under the
project's `AGPL-3.0-or-later` licence. Do not submit code or assets whose terms
are incompatible with that licence. See [LICENSING.md](LICENSING.md).

