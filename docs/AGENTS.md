# AGENTS.md — `docs/` (Documentation & Visual Assets)

Scoped guidance for agents updating files under `docs/`. See the root [`../AGENTS.md`](../AGENTS.md) for system architecture and [`../public/AGENTS.md`](../public/AGENTS.md) for UI implementation details.

## 1. Scope & Contents

- `docs/` holds repository documentation and visual assets. Currently it contains [`preview.png`](preview.png) (`1917 x 1027` RGBA PNG screenshot of the CRT desktop UI).
- `docs/` is **not** copied into the production Docker image ([`../Dockerfile`](../Dockerfile) only copies `package.json`, `server.js`, and `public/`) and is **not** served at runtime by [`../server.js`](../server.js).

## 2. Contracts & External References

- [`../README.md`](../README.md) embeds `docs/preview.png` directly at the top (`![CRT-CPP // TERMINAL OS Preview](docs/preview.png)`).
- Do not rename, move, or delete `preview.png` without updating [`../README.md`](../README.md) in the same change.

## 3. Guidelines for Updating Assets & Adding Docs

- **Refreshing `preview.png`**: Update the screenshot after major visual or layout changes to [`../public/index.html`](../public/index.html) or [`../public/styles.css`](../public/styles.css). Capture at a desktop widescreen viewport (`> 1180px` wide) so the 3-column CRT monitor layout, SVG pointer/heap topology, and right-hand telemetry charts are visible—ideally during an active debug or time-travel session.
- **Asset hygiene**: Keep binary images reasonably compressed and avoid committing temporary captures or duplicate screenshots.
- **Adding Markdown docs**: If you add documentation files under `docs/`, link them from [`../README.md`](../README.md) (and [`../AGENTS.md`](../AGENTS.md) if relevant to agent workflows) and verify all documented CLI commands, API endpoints, and UI controls match [`../server.js`](../server.js) and [`../public/`](../public/AGENTS.md).
