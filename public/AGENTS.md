# AGENTS.md — `public/` (CRT Frontend)

Scoped guidance for agents modifying the client-side UI under `public/`. See the root [`../AGENTS.md`](../AGENTS.md) for backend APIs, sandboxing, and project-wide rules.

## 1. Scope & Zero-Build Architecture

`public/` is served statically from `/` by `serveStatic()` in [`../server.js`](../server.js) (`/` maps to `index.html`). Only allowlisted web asset extensions (`.html`, `.css`, `.js`, `.json`, `.svg`, `.png`) are served—requests to `public/AGENTS.md` return `404` over HTTP, and [`../.dockerignore`](../.dockerignore) excludes `**/AGENTS.md` from Docker builds. There is **no bundler, no preprocessor, and no JS framework**:

- [`index.html`](index.html): Physical CRT monitor bezel shell, 3-column workspace grid (editor, center topology + 5-tab inspector, right telemetry dashboard), and hardware bezel buttons. Loads Google Fonts (`VT323`, `Share Tech Mono`, `JetBrains Mono`) via CDN.
- [`styles.css`](styles.css): Phosphor green CSS custom properties, CRT scanline/vignette/bezel styling, layered code editor CSS, SVG containers, and responsive breakpoint at `@media (max-width: 1180px)`.
- [`app.js`](app.js): Single `'use strict'` IIFE managing presets, editor rendering/breakpoints, API/SSE calls, SVG pointer/heap topology, telemetry charts, keyboard shortcuts, and Web Audio SFX.

Preserve this zero-build, vanilla HTML/CSS/JS architecture unless explicitly instructed otherwise.

## 2. DOM & CSS Coupling Contracts

- **Fixed element IDs**: On startup, `app.js` binds ~55 element IDs (e.g., `codeEditor`, `codeHighlight`, `editorGutter`, `topologySvg`, `terminalOutput`, `varsTableBody`, `watchesList`, `hexDumpBox`, `disasmBox`, `callStackBox`, `registersBox`, `staticSafetyBox`, `dataUsageSvg`, `systemPieSvg`, `activitySvg`, `hwBtnContrast`, `hwBtnScanline`, `hwBtnSound`, `hwBtnReset`). Never rename or remove IDs in `index.html` without updating `app.js`.
- **Tab switching contract**: Every `.tab-btn[data-tab="<name>"]` must correspond to a `#tab-<name>` container (`terminal`, `variables`, `memory`, `disasm`, `stack`) in `switchTab()`.
- **Body FX classes**: `body.crt-fx-on` enables scanlines and phosphor text glow; `body.crt-high-contrast` applies contrast/brightness filtering on `.crt-screen-inner`.
- **Unused modal styles**: `.crt-modal*` rules in `styles.css` are currently unreferenced in `index.html`.

## 3. Critical Editor Overlay Alignment Invariant

The source editor overlays a transparent `<textarea id="codeEditor">` (`color: transparent; caret-color: var(--phosphor-bright); z-index: 2`) directly on top of `<pre id="codeHighlight">` (`pointer-events: none; z-index: 1`), aligned alongside `#editorGutter`.

- **Invariant**: `#codeEditor` and `#codeHighlight` MUST keep identical `padding: 8px 10px` (with extra bottom/right scroll-parity padding on `.code-highlight` and `.gutter`), `font-family: 'JetBrains Mono', monospace`, `font-size: 13px`, `font-weight: 400`, `font-style: normal`, `line-height: 20px`, `letter-spacing: 0`, `word-spacing: 0`, `font-kerning: none`, `font-variant-ligatures: none`, `tab-size: 4`, `white-space: pre`, `margin: 0`, `border: none`, and `wrap="off"` on `#codeEditor`.
- **Line & gutter alignment**: `renderEditor()` wraps lines inside `<div class="code-lines">` (`min-width: 100%; width: max-content;`) and joins line spans with `htmlLines.join('')` (never `\n`, which would add blank 20px lines between `display: block` spans inside `white-space: pre`). `.code-line-bg` must use fixed `width: 100%; height: 20px; line-height: 20px;`, `.gutter` (`padding: 8px 4px 28px`) and `.gutter-line` (`height: 20px`) must stay matched, and `syncEditorScroll()` (wired to `scroll`, `resize`, and `updateCursorInfo()`) must keep `codeHighlight` (`overflow: hidden`) and `editorGutter` synced with `codeEditor`.
- Changing any of these values in only one place will misalign the cursor, syntax colors, breakpoint dots (`●`), and active execution line highlight.

## 4. Execution Modes & Backend Endpoints Used

- **Compile & Run (`compileAndRun`)**: Uses interactive SSE streaming (`POST /api/run/start` -> `EventSource` on `GET /api/run/stream?runId=...`, plus `POST /api/run/input` and `POST /api/run/stop`), **not** `/api/compile-run`.
- **Live Debug (`startLiveDebug`, `doLiveAction`)**: Uses `POST /api/debug/start` and `POST /api/debug/action`. Clicking `#editorGutter` lines while `debugSessionId` is active immediately syncs breakpoints via `action: 'breakpoints'`. Global shortcuts (`F10` next, `F11` step, `Shift+F11` finish, `F5` continue) are active only while `debugSessionId` is non-null.
- **Time-Travel Trace (`runTimeTravelTrace`)**: Calls `POST /api/debug/trace` (`maxSteps: 45`) and scrubs recorded states via `#ttSlider`, prev/next buttons, or a `520ms` `setInterval` playback calling `applyDebugState()`. During playback `debugSessionId` is `null`, so live `EVAL` and click-to-inspect memory requests do not query the backend.
- **Health check (`checkHealth`)**: Calls `GET /api/health` once at page load to populate `#toolchainInfo`, `#healthLedText`, and `#metricRam`.

## 5. SVG Visualization & Telemetry Modules

- **Pointer & Memory Topology (`renderPointerTopology`)**: Draws Stack cards (`x=24`) and Heap cards (`x=355`) with Bezier arrows (green: stack->stack, amber: stack->heap and heap->heap, dashed light-green: struct `memberLinks`, red dashed stub: `NULL`). Clicking any `.topo-node[data-addr]` or `#varsTableBody tr[data-addr]` calls `inspectMemoryAt(addr)`.
- **Telemetry Charts (`renderTelemetryCharts`)**:
  - `renderDataUsageChart`: 8-bar SVG chart + polyline overlay showing up to 8 stack variable sizes during debug, falling back to binary section metrics.
  - `renderSystemPieChart`: 4-slice SVG pie using SVG `<pattern>` hatching (`code`, `stack`, `heap`, `data`). Note: `CPU TEMP: 45°C` in `#sysMetrics` is static decorative markup.
  - `renderActivityWaveform`: Rolling 16-sample polyline updated on run exit or debug step.

## 6. Presets, Shortcuts & Audio

- **Presets**: `PRESETS` in `app.js` defines 5 built-in demos (`pointers`, `linkedlist`, `recursion`, `sorting`, `segfault`), matching `<select id="presetSelect">` values in `index.html`.
- **Keyboard shortcuts**: `Tab` inserts 4 spaces in `#codeEditor`; `Ctrl+Enter` triggers `compileAndRun()`; `Enter` in `#liveStdinInput` sends live stdin; `F5`/`F10`/`F11`/`Shift+F11` drive an active GDB session.
- **Audio**: `beep()` synthesizes retro tones via Web Audio API (`AudioContext` initialized lazily; autoplay blocks are silently caught).

## 7. Frontend Security & Known Pitfalls

- **XSS hygiene**: `app.js` builds DOM/SVG markup with template strings and `.innerHTML`. Always pass dynamic strings through `escapeHtml()`, or use `textContent` / `document.createTextNode()` (as done for SSE `stdout`/`stderr`).
- **Attribute-escaping caveat**: `escapeHtml()` currently escapes `&`, `<`, and `>` only (not `"` or `'`). Do not interpolate untrusted or quote-containing strings into double-quoted attributes (e.g., `data-remove-watch`, `title`, `data-addr`) without also escaping quotes.
- **Syntax highlighter limitation**: `highlightCppLine()` operates line-by-line; multi-line `/* ... */` block comments are not highlighted across line boundaries.
- **Preset switch vs. active run/debug**: Changing `#presetSelect` resets breakpoints, traces, and editor content, but does not automatically call `/api/debug/action` (`stop`) or `/api/run/stop` if a session or process is active.
- **Text selection rule**: `html, body` sets `user-select: none`. Any new interactive text area or output panel must explicitly opt in with `user-select: text`.

## 8. Verification Checklist for `public/` Changes

1. Start the server (`npm start` from repo root) and open `http://localhost:3000` with zero browser console errors.
2. Exercise all three modes: **Compile & Run** (including live `#liveStdinInput` + `[EOF]`/`[■ KILL]`), **Live Debug** (stepping, breakpoints, variable table/topology click-to-inspect RAM, `[EVAL]`), and **Time-Travel** (slider scrubbing + `[▶ PLAY]`).
3. Scroll and edit long C++ code to confirm caret, syntax highlight, line numbers, and execution line markers stay pixel-aligned.
4. Check responsive layout below `1180px` viewport width.
