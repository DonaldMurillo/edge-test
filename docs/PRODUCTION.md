# `edge-test` Production Deployment & Security Guide

This document covers deploying `edge-test` as an always-on dedicated warm V8 Isolate daemon, consuming it from CI/CD pipelines, offloading local laptop runs to deployed cloud runners via Copy-on-Write (CoW) overlays, and operating it safely in production.

---

## 1. Architecture Overview

`edge-test` combines three runtime layers modeled after Cloudflare Edge's `workerd` V8 Isolate architecture:

1. **Warm V8 Isolate Pool (`IsolatePool`)**: `N` persistent `worker_threads` V8 isolates (`--isolates`) with hard per-isolate V8 heap ceilings (`--memory-limit`), sub-millisecond fresh `v8::Context` realms per test file/test, a two-tier L1 (bounded LRU RAM) + L2 (persistent disk) V8 bytecode cache, and a 64-byte `SharedArrayBuffer` Watchdog.
2. **Hybrid Auto-Router (`--hybrid`)**: Static + dynamic classification routes pure JS/TS tests to the warm V8 Isolate **fast lane** and DOM/JSX/SFC/`jsdom`/`proxyquire` tests to auto-detected `vitest` (or `node --test`) in the **heavy lane**, optionally overlapping both lanes (`--hybrid-parallel`) into a unified report (`spec`, `json`, `tap`, `junit`, `html`).
3. **Always-On Dedicated Warm Daemon (`edge-test daemon` / `edge-test client`)**: Keeps the V8 Isolate pool, L1 bytecode cache, and live reverse-dependency graph hot across runs with background rolling isolate rotation (`--recycle-after`, `--idle-recycle-ms`) and ephemeral per-request **Remote CoW Overlays** (`--remote <url>`).

---

## 2. Security Model & Hardening Controls

### Built-In Runtime Controls

| Layer | Protection | Default |
| :--- | :--- | :--- |
| **Daemon Auth** | Constant-time Bearer token comparison (`crypto.timingSafeEqual` over SHA-256) via `EDGE_TEST_TOKEN` or `--daemon-token` | **Required** whenever binding non-loopback hosts (`0.0.0.0`, etc.); override requires explicit `--allow-unauthenticated` |
| **Secret Isolation** | `buildSandboxEnv()` strips `EDGE_TEST_TOKEN`, `GITHUB_TOKEN`, `AWS_SECRET_*`, `*_API_KEY`, `*_PASSWORD`, `*_SECRET*`, `CLOUDSDK_AUTH_*` from sandboxed `process.env` and heavy-lane subprocesses | `--env-policy=sanitize` (`minimal` and `inherit` also supported; explicit `config.env` grants pass through) |
| **Response Redaction** | `POST /run` strips `daemonToken` and `env` from serialized `config` before returning JSON | Always enforced |
| **Process Arg Hygiene** | Background auto-start passes `EDGE_TEST_TOKEN` via child environment, never CLI argv (hidden from `ps aux`) | Always enforced |
| **VFS & Path Validation** | `EdgeVFS` enforces `allowedRoots` AND walks nearest existing ancestor with `fs.realpathSync` to block symlink escapes; daemon HTTP endpoints reject path traversal (`..` / absolute paths escaping `rootDir`) with `HTTP 400` | Always enforced |
| **Git Ref Injection Guard** | `--since` rejects refs starting with `-` or containing whitespace/control chars and always invokes `git diff --name-only <ref> --` | Always enforced |
| **Network Egress** | Default-deny outbound `fetch`, `http`, `https` (`ERR_EDGE_NETWORK_BLOCKED`) | `--network=deny` |
| **DoS / Backpressure** | Bounded request body (`16 MB`), bounded remote overlay (`8 MB` / `200` files), bounded queue (`--max-queue=32` → `HTTP 429`), HTTP `headersTimeout` / `requestTimeout`, and bounded LRU coordinator/worker caches (`maxSharedBytecodeBytes=64 MB`, `maxSourceCacheEntries=2000`) | Always enforced |

### Multi-Tenant / Untrusted PR Security Boundary

> **Important:** V8 isolates (`worker_threads` + `vm.Context`) provide strong **logical isolation** (separate JS intrinsics, CoW VFS, default-deny network, CPU/memory watchdogs), **not** a hard OS kernel security boundary against actively malicious code (such as untrusted third-party fork PRs attempting V8 zero-days or side channels).

* **Trusted internal repos / same team:** A single warm VM or container running `edge-test daemon` behind TLS + `EDGE_TEST_TOKEN` is safe and gives maximum warm cache hit rates.
* **Untrusted external PRs / multi-tenant SaaS:** Isolate each untrusted tenant/repo inside its own OS container or microVM (**gVisor**, **Firecracker**, **Cloud Run**, or **GKE Sandbox**), mount the repo read-only (`:ro`), drop all Linux capabilities (`cap_drop: [ALL]`), and inject zero production secrets into the container environment.

---

## 3. Infrastructure & Deployment Recipes

Because `edge-test`'s performance comes from **warm V8 memory + local `node_modules` + live reverse-dependency graph**, prefer **stateful, repo-sticky compute** over stateless random load balancing.

### Option A: Single Linux VM + Docker Compose (Simplest, 1–3 Repos)

Recommended sizing: **4–8 vCPU (high single-core clock), 8–16 GB RAM, SSD**.

```bash
export EDGE_TEST_TOKEN="$(openssl rand -hex 32)"
export TARGET_REPO_PATH="/srv/repos/my-app"
docker compose -f deploy/docker-compose.yml up -d --build
```

Put Caddy, nginx, or a cloud HTTPS load balancer in front of `127.0.0.1:4242` for TLS termination. The included [deploy/docker-compose.yml](../deploy/docker-compose.yml) mounts `/workspace` **read-only (`:ro`)** and stores the persistent L2 V8 bytecode cache on a separate writable volume at `/var/cache/edge-test` (`EDGE_TEST_CACHE_DIR`).

### Option B: Cloud Run (Managed Container, Zero VM Ops)

* Use a **Cloud Run Service** with `--min-instances=1`, `--max-instances=1` (per repo so L1 memory stays sticky), and `--no-cpu-throttling` (CPU always allocated), OR **Cloud Run Instances** for long-lived singleton containers.
* Bake the repository + `node_modules` into your container image (or mount from a fast workspace volume) and set `EDGE_TEST_TOKEN` via Secret Manager.
* Configure probes:
  * **Liveness:** `GET /health`
  * **Readiness:** `GET /ready`

### Option C: GKE / Kubernetes `StatefulSet` (Multi-Repo / Org Scale)

* Deploy **1 warm pod per repo** (with a local SSD/PVC for `node_modules` + `/var/cache/edge-test`) behind a thin repo-affinity router (`/repos/<name>/...`).
* Configure Kubernetes probes:
  ```yaml
  livenessProbe:
    httpGet:
      path: /health
      port: 4242
    periodSeconds: 15
  readinessProbe:
    httpGet:
      path: /ready
      port: 4242
    periodSeconds: 10
  ```
* `SIGTERM` triggers graceful draining: `/ready` immediately flips to `503`, new `/run` requests receive `503`, and in-flight test runs complete cleanly (up to 10s) before the V8 Isolate pool shuts down.

---

## 4. Offloading from Local Laptop → Deployed Daemon (`--remote`)

Developers can keep their laptop quiet and offload execution to a deployed warm daemon without `rsync` or Docker rebuilds:

```bash
export EDGE_TEST_REMOTE="https://tests.internal.company.com"
export EDGE_TEST_TOKEN="<your-bearer-token>"

# Uploads ONLY locally modified/untracked/deleted files as an ephemeral in-memory CoW overlay
edge-test client --changed
edge-test client --since origin/main --hybrid
```

How it works:
1. The local CLI gathers dirty/untracked/deleted files via `git status --porcelain` (typically 1–20 KB) and sends them as `overlayFiles` / `deletedFiles` to `POST /run`.
2. The deployed daemon validates every path stays inside `rootDir`, resolves impacted test files using its live reverse-dependency graph, and mounts the overlay **strictly in memory** into both `IsolatedModuleLoader` and `EdgeVFS`.
3. **The server's disk is never mutated.** Multiple teammates can offload different uncommitted branches to the same warm daemon without cross-branch contamination, while 99.9% of unmodified modules still hit the warm L1 V8 bytecode cache.
4. **Lockfile caveat:** If you locally install a brand-new npm dependency (`package.json` / lockfile change) not yet present in the deployed container's `node_modules`, run locally or rebuild/sync the deployed container's `node_modules`.

---

## 5. CI/CD Consumption & Observability

### Reusable GitHub Action (`action.yml`) & JUnit / Unified LCOV Reports

Drop `uses: DonaldMurillo/edge-test@main` into any Node 22 GitHub Actions workflow — no `npm install edge-test` required. It automatically caches `.edge-test-cache` (L2 V8 bytecode + hybrid memo), appends a `doctor` routing breakdown to the GitHub Job Summary, emits JUnit XML, and merges fast-lane V8 SourceMap v3 + heavy-lane Vitest/Jest LCOV into `coverage/lcov.info`:

```yaml
- uses: DonaldMurillo/edge-test@main
  with:
    hybrid: "true"
    hybrid-parallel: "true"
    coverage: "true"
    coverage-lines: "80"
    reporter: junit
    report-file: reports/junit.xml
```

Or invoke directly from any CI system (GitLab CI, Jenkins, Buildkite, Cloud Build):

```bash
edge-test --hybrid --hybrid-parallel --coverage --coverage-lines 80 --reporter=junit --report-file=reports/junit.xml
```

See [deploy/github-actions-hybrid.yml](../deploy/github-actions-hybrid.yml) for a complete workflow covering both direct Hybrid CI and thin Remote Daemon offloading (note: `POST /run` includes pre-serialized `lcov` in JSON responses so `edge-test client --remote ... --coverage` writes a full local `coverage/lcov.info`).

### HTTP Operations & Prometheus Metrics

| Endpoint | Auth Required | Purpose |
| :--- | :---: | :--- |
| `GET /health` | No | Liveness probe (`200` when alive; never leaks `rootDir` or `pid` to unauthenticated callers) |
| `GET /ready` | No | Readiness probe (`200` when warm isolates are ready & not draining; `503` otherwise) |
| `GET /status` | Yes | Detailed JSON telemetry (uptime, environment, autoConfigSources, queue depth, per-isolate heap & context counts, bytecode cache) |
| `GET /metrics` | Yes | Prometheus text exposition format (`edge_test_runs_total`, `edge_test_incremental_runs_total`, `edge_test_remote_overlay_runs_total`, `edge_test_fast_files_executed_total`, `edge_test_heavy_files_executed_total`, `edge_test_isolates_ready`, `edge_test_isolates_recycled_total`, `edge_test_shared_bytecode_bytes`, `edge_test_process_rss_bytes`, etc.) |
| `POST /run` | Yes | Execute full, incremental, hybrid, or remote CoW overlay test runs (with optional unified `coverage`, `lcov`, and `coverageThresholds`) |
| `POST /invalidate` | Yes | Invalidate cached sources after a local git pull/checkout |
| `POST /recycle` | Yes | Trigger live rolling V8 Isolate slot rotation |
| `POST /shutdown` | Yes | Graceful drain and daemon exit |

CLI helpers:
```bash
edge-test daemon ready --remote "$EDGE_TEST_REMOTE"
edge-test daemon metrics --remote "$EDGE_TEST_REMOTE"
edge-test daemon status --remote "$EDGE_TEST_REMOTE"
edge-test daemon recycle --remote "$EDGE_TEST_REMOTE"
```
