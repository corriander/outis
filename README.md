# Outis

> **Downstream fork notice (19 July 2026):** Outis is a modified fork of
> [Odysseus](https://github.com/odysseus-dev/odysseus), initially based on
> Odysseus v1.0.2 (`9844a2f`). It remains licensed under
> [AGPL-3.0-or-later](LICENSE). See [FORK.md](FORK.md) for the product and
> upstream-tracking policy, and [LICENSING.md](LICENSING.md) for the source-offer
> and integration rules.

<p align="center">
  A self-hosted AI workspace and client for chat, agents, research, documents, email, notes, calendar, and externally managed local models.
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="website/setup.md">Setup Guide</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="https://github.com/corriander/outis">Source</a>
</p>

<p align="center">
  <img src="assets/branding/odysseus-browser.jpg" alt="Odysseus interface">
</p>

---

## Quick Start

`main` is Outis' product and default branch. It starts from a stable upstream
`main` baseline, then carries deliberate Outis changes. Some interface text and
assets still use the Odysseus name while the identity transition proceeds without
a wholesale rebrand. Docker Compose and [Varlock](https://varlock.dev/) are
required for the canonical container workflow.

```bash
git clone https://github.com/corriander/outis.git
cd outis
./scripts/outis deploy
```

The wrapper validates configuration through Varlock, pulls the published
`ghcr.io/corriander/outis` image, and recreates the Outis container. Add
`--build` to deploy your working tree instead of the published image. Open
`http://localhost:7000` when the containers are healthy. The first admin
password is printed by `./scripts/outis logs`.

The compose files pull the official multi-arch image `ghcr.io/odysseus-dev/odysseus` (published by CI on every push to `main` and `dev`) and only build locally if the pull fails — so this also works on hosts without a build toolchain, e.g. as a [Portainer](https://www.portainer.io/) stack.

**Production deployments:** pin the immutable tag instead of `:latest`. `:latest` and bare `:X.Y.Z` tags move on every push to `main`, but `:X.Y.Z-<sha>` (e.g. `1.0.2-7c8070f`) always refers to one specific build:

```bash
ODYSSEUS_IMAGE=ghcr.io/odysseus-dev/odysseus:1.0.2-7c8070f docker compose up -d
```

Native installs, GPU notes, Windows/macOS instructions, HTTPS, and configuration live in the [setup guide](website/setup.md).

## Features

The current feature set is inherited from Odysseus. Outis will preserve useful
workspace primitives while progressively moving model acquisition, profiles,
runtime lifecycle, and other replaceable capabilities behind explicit service
interfaces.

- **Chat + Agents** — local/API models, tools, MCP, files, shell, skills, and memory.
- **Cookbook** — the inherited hardware-aware model browser, extended with
  broad Hugging Face search merged into the same list, over an explicit
  artifact/profile/runtime capability boundary for provider-owned deployments.
- **Deep Research** — multi-step web research with source reading and report generation.
- **Compare** — blind side-by-side model testing and synthesis.
- **Documents** — writing-first editor with AI edits, suggestions, Markdown, HTML, CSV, and syntax highlighting.
- **Email** — IMAP/SMTP inbox with triage, tags, summaries, reminders, and reply drafts.
- **Notes, Tasks + Calendar** — reminders, todos, scheduled agent tasks, and CalDAV sync.
- **Extras** — gallery/image editor, themes, uploads, web search, presets, sessions, and 2FA.

## Demo

A full hover-to-play tour lives on the [Odysseus landing page](https://odysseus-dev.github.io/odysseus/). Its source lives under [`website/`](website/).

## Contributing

Help is welcome. Outis keeps its public issue and pull-request corpus curated,
and contributions should preserve generic interfaces rather than require an
inaccessible private service. See [CONTRIBUTING.md](CONTRIBUTING.md),
[FORK.md](FORK.md), and [ROADMAP.md](ROADMAP.md).

## Security

Outis is a self-hosted workspace with powerful local tools. Keep auth enabled,
keep private data out of Git, and do not expose raw model/service ports
publicly.

- Keep `AUTH_ENABLED=true` for any network-accessible deployment.
- Keep `LOCALHOST_BYPASS=false` outside local development.

Deployment details are in the [setup guide](website/setup.md#security-notes).

## Relationship to Odysseus

Outis tracks Odysseus softly: upstream remains a valuable source of fixes and
features, but Outis is allowed to diverge where its client-first product
boundary requires it. Generic fixes may be prepared for upstream separately.
Outis does not promise drop-in compatibility with every future Odysseus release.
The operational rules are recorded in [FORK.md](FORK.md).

## License

Outis is AGPL-3.0-or-later. The visible **Source** link in the application is
configurable so modified network deployments can identify the corresponding
source for the version they run. See [LICENSE](LICENSE),
[LICENSING.md](LICENSING.md), and [ACKNOWLEDGMENTS.md](ACKNOWLEDGMENTS.md).
