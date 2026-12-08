# AGENTS.md — CRT-CPP // TERMINAL OS

Guidance for AI coding agents working anywhere in the `crt-cpp-terminal` repository. Subdirectory-specific instructions live in [`public/AGENTS.md`](public/AGENTS.md) and [`docs/AGENTS.md`](docs/AGENTS.md).

## 1. Project Overview & Core Constraints

- **Product**: **CRT-CPP // TERMINAL OS** (`crt-cpp-cyber-terminal`, v1.0.0) — a retro Phosphor Green CRT web-based C++ IDE, compiler (`g++`), live interactive debugger (`gdb --interpreter=mi2`), time-travel execution recorder, SVG pointer/heap visualizer, hex RAM dumper, and x86_64 disassembly viewer (`objdump`).
- **Zero-dependency constraint**:
  - **Backend**: Pure Node.js CommonJS (`>= 18.0.0`) using built-in modules only (`http`, `fs`, `path`, `os`, `crypto`, `child_process`). There are no `dependencies` or `devDependencies` in `package.json`.
  - **Frontend**: Vanilla HTML5/CSS3/ES2020+ without any bundler, transpiler, or UI framework (external CDN usage is limited to Google Fonts in `public/index.html`).
  - Preserve this zero-dependency architecture unless explicitly instructed otherwise.
- **Required system binaries in `PATH`**: `g++`, `gdb`, `objdump` (`binutils`), and optionally `/usr/bin/prlimit` (`util-linux`, Linux only).

## 2. Repository Map & Scoped Guides

| Path | Role |
| --- | --- |
| [`server.js`](server.js) | Single-file Node HTTP server, static file server, `g++` compiler wrapper, static C++ analyzer, `objdump` parser, GDB MI2 parser + `GdbSession` controller, and interactive SSE runner. |
| [`test-suite.js`](test-suite.js) | Automated Node `assert` API integration test suite. |
| [`public/`](public/AGENTS.md) | Frontend UI (`index.html`, `styles.css`, `app.js`). See [`public/AGENTS.md`](public/AGENTS.md). |
| [`docs/`](docs/AGENTS.md) | Documentation assets (`preview.png`). See [`docs/AGENTS.md`](docs/AGENTS.md). |
| [`package.json`](package.json) | Zero-dependency manifest (`npm start`, `npm test`). |
| [`Dockerfile`](Dockerfile) | Production container (`node:20-bookworm-slim` + `build-essential`, `g++`, `gdb`, `binutils`, `util-linux`). |
| [`render.yaml`](render.yaml) | Render Blueprint Docker service config (`healthCheckPath: /api/health`). |
| [`README.md`](README.md) | Project overview and local setup instructions. |

## 3. Commands & Environment

- **Start server locally**:
  ```bash
  npm start
  ```
  Runs `node server.js`, listening on `HOST` (default `0.0.0.0`) and `PORT` (default `3000`).
- **Run backend tests**:
  ```bash
  npm test
  ```
  Runs `node test-suite.js`, which imports `{ server }` from `./server` and binds to `127.0.0.1:0`.
- **Docker / Render deployment**:
  - `Dockerfile` runs as non-root `crtuser` (UID `10001`), sets `NODE_ENV=production` and `PORT=10000`, exposes `10000`, and copies only `package.json`, `server.js`, and `public/` (`.dockerignore` excludes `.git`, `**/AGENTS.md`, `docs`, `test-suite.js`, and `node_modules`).
  - **Deployment rule**: If you split backend logic into new files or directories, update `Dockerfile` `COPY` instructions (and `.dockerignore` if needed) accordingly.

## 4. Backend Architecture (`server.js`)

- **Exports & entrypoint guard**: Exports `{ server, compileCpp, analyzeCppSource, parseMiRecord }`. `server.listen(PORT, HOST, ...)` is guarded by `if (require.main === module)` so `test-suite.js` can import `server` without auto-binding `PORT`.
- **Temp job workspace & unbuffered I/O**:
  - On startup, creates `JOBS_ROOT` (`path.join(os.tmpdir(), 'crt_cpp_jobs')`) and writes `crt_unbuf.h` (`__attribute__((constructor))` setting `_IONBF` on `stdout` and `stderr`), force-included via `g++ -include`.
  - `compileCpp()` creates an isolated 16-hex-char directory under `JOBS_ROOT` containing `main.cpp` and `program` (`program.exe` on Windows). Callers must clean up job directories via `cleanupDir()` on completion or error.
  - Allowed standards: `ALLOWED_STDS` (`c++11`, `c++14`, `c++17`, `c++20`, `c++23`; defaults to `c++20`). Allowed opts: `ALLOWED_OPTS` (`-O0`, `-O1`, `-O2`, `-O3`, `-Os`).
- **Static C++ analysis (`analyzeCppSource`)**: Regex-based pass over comment/string-stripped C++ tracking `new`/`delete`, `malloc|calloc|realloc`/`free`, pointer declarations, uninitialized pointers, raw arrays, cyclomatic complexity, function names, and direct self-recursion.
- **Disassembly & sections (`extractDisassemblyAndSections`)**: Runs `objdump -d -S -C --no-show-raw-insn` and `objdump -h`; sums `.text`, `.data`, `.rodata`/`.rdata`, and `.bss`; extracts up to 12 user functions (capped at 420 total lines), filtering runtime/STL/CRT stubs while preserving `main`.
- **GDB MI2 engine (`parseMiRecord`, `parseMiLine`, `GdbSession`)**:
  - Spawns `gdb --interpreter=mi2 -nx -q <exe>` with a token-correlated `pending` map and `execWaiter`. Inferior I/O is redirected via `inferior_stdin.txt` and `inferior_stdout.txt` inside the job directory.
  - `init()` configures print settings (`elements 48`, `array on`, `pretty off`, `breakpoint pending on`), syncs user breakpoints, inserts an entry breakpoint on `main`, runs the inferior, and deletes the temporary `main` breakpoint if the user did not place one on that line.
  - `stepAction()` automatically skips non-user frames (up to 4 iterations) using `isUserFrame()` (`main.cpp` suffix check), issuing `-exec-finish` when a user frame exists on the stack or `-exec-continue` otherwise (while preserving real crash locations when `signalName` is set).
  - `buildState()` collects the call stack (filtering CRT startup frames), local variables (type, value, `&var`, `sizeof`, `*ptr` dereference, per-variable `changed` flag via `prevVarValues`), pointer-to-stack address range matching (`BigInt`), recursive heap graph traversal (`followHeapNode`, capped at 10 nodes, deduped by address) plus struct `memberLinks`, up to 12 watch expressions, 7 CPU registers (`PC`, `SP`, `FP`, `RAX`, `RBX`, `RCX`, `RDX`), and a 64-byte hex RAM dump anchored at the first variable's address or `$sp`.

## 5. HTTP & SSE API Contract

| Endpoint | Behavior |
| --- | --- |
| `GET /api/health` | Returns `{ status: 'ONLINE', platform, arch, nodeVersion, ramFreeMb, ramTotalMb, tools: { gpp, gdb, objdump } }`. |
| `POST /api/compile-run` | Batch compile + run (5s timeout, upfront `stdin`). Used by `test-suite.js`; frontend uses `/api/run/*`. |
| `POST /api/run/start` | Compiles and spawns an interactive sandboxed process; returns `{ ok, runId, compileTimeMs, compileStderr, diagnostics, disassembly, sections, staticAnalysis }`. Buffers up to 500 SSE frames and retains the `activeRuns` entry for 30s post-exit. |
| `GET /api/run/stream?runId=<id>` | SSE (`text/event-stream`) emitting `stdout` (`{ text }`), `stderr` (`{ text }`), and `exit` (`{ exitCode, signal?, timedOut, runTimeMs }`). |
| `POST /api/run/input` | Writes `{ runId, input }` (appends `\n` if missing) or `{ runId, eof: true }` to `stdin`. |
| `POST /api/run/stop` | Sends `SIGKILL` to an active interactive run process. |
| `POST /api/debug/start` | Compiles (`-g -O0 -fno-omit-frame-pointer`) and starts a `GdbSession`; returns initial `state`. |
| `POST /api/debug/action` | Operates on `sessionId`: `next`, `step`, `finish`, `continue`, `stop`, `eval` (expression <= 200 chars), `memory` (`length` clamped 16–256, default 64), `breakpoints`, `watches` (max 12). Auto-kills session on `exited` or `timeout`. |
| `POST /api/debug/trace` | Runs an ephemeral `GdbSession` auto-stepping (`step`) up to `maxSteps` (clamped 5–60, default 45); always kills the session in `finally`. |
| `GET /*` | Static file serving from `public/` (`/` -> `public/index.html`), enforcing a `path.sep` boundary and serving only allowlisted web extensions (`.html`, `.css`, `.js`, `.json`, `.svg`, `.png`); requests for `.md` (such as `/AGENTS.md`) return `404`. |

## 6. Resource Limits, Rate Limiting & Security Boundaries

- **Rate & concurrency limits** (enforced on `POST` `/api/compile-run`, `/api/run/start`, `/api/debug/start`, `/api/debug/trace`):
  - Per-IP limit: `RATE_MAX_COMPILE = 25` requests per `RATE_WINDOW_MS = 60s` (client IP read from first entry of `X-Forwarded-For` or `req.socket.remoteAddress`).
  - Global concurrency cap: `MAX_CONCURRENT_JOBS = 8` (`activeSessions.size + activeRuns.size`).
- **Payload & output caps**: `MAX_CODE_BYTES = 128 KB`, JSON body `512 KB`, CLI args max `20`, stdout/stderr capture `64 KB`.
- **Timeouts & TTL**: Compile `12s`, batch run `5s`, interactive run idle `60s`, debug step `4.5s`, debug session TTL `10m` (swept every `60s` with `.unref()`).
- **Child process isolation**:
  - `getSafeChildEnv()` strips parent environment variables (preventing secret leakage, verified by `test-suite.js`).
  - On Linux when `/usr/bin/prlimit` exists, `spawnSandboxedBinary()` enforces `--cpu=8 --as=268435456 --fsize=5242880 --nofile=32 --nproc=32`.
- **Security headers**: All responses set `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; JSON responses also set `Cache-Control: no-store`.

## 7. Known Pitfalls & Quirk Inventory

- **Toolchain stepping variance in `test-suite.js`**: Test #3 (`POST /api/debug/start` + 3x `next`) assumes `-break-insert main` lands directly on the first statement inside `main()`. On newer toolchains (such as Ubuntu GCC 15.2 + GDB 17.1 with `-fno-omit-frame-pointer`), GDB pauses on the `int main() {` line first, so 3 `next` steps stop before `Node* head = new Node{99, nullptr};` executes and `*p + head->val` evaluates uninitialized memory instead of `141`. Keep this toolchain sensitivity in mind when running or diagnosing `npm test`.
- **Optimization flag overridden during Run**: `compileCpp()` forces `-O0` whenever `debug: true`, and `/api/compile-run` and `/api/run/start` both pass `debug: true` (to populate `objdump -d -S`), so user-selected `-O2`/`-O3` options are effectively ignored unless `compileCpp()` decouples `-g` from optimization level.
- **`GdbSession` args & sandboxing**: `GdbSession.init()` interpolates `this.argsText` directly into GDB's `run` command and spawns `gdb` without `prlimit`. Handle `argsText` carefully if hardening debug execution.
- **`/api/run/input` idle timer reset**: `/api/run/input` resets `run.timer` with a bare `SIGKILL` callback instead of calling `resetIdleTimer()`, so an idle timeout triggered after stdin input emits `timedOut: false` from the `close` listener rather than `timedOut: true`.
- **Frontend/backend contract sync**: Keep JSON fields returned by `buildState()`, `/api/run/*`, `/api/health`, and `ALLOWED_STDS`/`ALLOWED_OPTS` synchronized with `public/app.js`, `public/index.html`, and `test-suite.js`.
