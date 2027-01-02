<div align="center">

# `edge-test`

**An experimental Node.js 22+ test runner built on Cloudflare Edge's V8 Isolate architecture.**

Zero npm dependencies · Warm `v8::Isolate` pools · Sub-ms `v8::Context` realms · Hybrid Vitest/Node auto-routing · Always-on incremental daemon & remote CoW offloading

[![Status: Experimental](https://img.shields.io/badge/status-experimental-orange.svg)](#experimental-status--caveats)
[![Node.js >= 22.12](https://img.shields.io/badge/node-%3E%3D22.12-339933.svg)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

</div>

---

> [!WARNING]
> **Experimental Research Project**
> `edge-test` is an experimental proof-of-concept exploring what happens when you apply **Cloudflare Workers' (`workerd`) V8 Isolate execution model** to Node.js test runners.
>
> - It relies on Node 22's experimental `vm.SourceTextModule` (`--experimental-vm-modules`) and native `stripTypeScriptTypes`.
> - It is **not** a drop-in replacement for every Vitest/Jest/Playwright setup (see [Where It Shines vs. Known Limitations](#where-it-shines-vs-known-limitations)).
> - V8 isolates provide strong **logical isolation** (clean globals, CoW filesystem, default-deny network, CPU/memory watchdogs), **not** an OS kernel security sandbox against actively malicious code. For untrusted third-party PRs, wrap the runner in a container/microVM (see [`docs/PRODUCTION.md`](./docs/PRODUCTION.md)).

---

## Table of Contents

- [Why Build This? (In Plain English)](#why-build-this-in-plain-english)
- [Quick Start](#quick-start)
- [Where It Shines vs. Known Limitations](#where-it-shines-vs-known-limitations)
- [How the Architecture Works](#how-the-architecture-works)
- [Benchmarks (16 Real Open-Source Repos)](#benchmarks-16-real-open-source-repos)
- [Hybrid Auto-Router (`--hybrid`) & Zero-Config Auto-Discovery](#hybrid-auto-router---hybrid--zero-config-auto-discovery)
- [Always-On Warm Daemon, `--watch` & Remote Offloading (`--remote`)](#always-on-warm-daemon---watch--remote-offloading---remote)
- [Writing Tests & Inline Directives](#writing-tests--inline-directives)
- [CLI Reference & Programmatic API](#cli-reference--programmatic-api)
- [Deployment, Security & CI/CD](#deployment-security--cicd)
- [License](#license)

---

## Why Build This? (In Plain English)

Traditional Node.js test runners force an awkward trade-off:

- **Spawn a fresh OS process or worker per test file** (`node --test`, Jest, Vitest `forks`/`threads`): rock-solid isolation, but every file pays a **30–150 ms** cold start and **35–80 MB** RAM tax just to boot Node, parse TypeScript, and load modules.
- **Turn off isolation** (`vitest --no-isolate`): fast, until tests leak `globalThis`, `process.env`, singletons, timers, mocks, or temp files into each other—and one infinite loop or OOM crashes the entire run.

Cloudflare solved a nearly identical problem at global scale in `workerd`: keep a small pool of **warm V8 Isolates** alive, and multiplex **sub-millisecond fresh `v8::Context` realms** inside them with pre-compiled V8 bytecode caches, capability-based sandboxes, and preemptive CPU/memory eviction.

`edge-test` tests that exact architecture on Node.js 22 with **zero external packages**:

| Problem | Traditional Runners | `edge-test` |
|---|---|---|
| Per-file cold start | 30–150 ms process/worker boot | **~1 ms** fresh `v8::Context` inside a warm `v8::Isolate` |
| TypeScript & module parsing | Re-parsed every worker boot | **L1 RAM + L2 Disk V8 bytecode cache** (up to 100% hit rate) |
| Test pollution (globals, `fs`, env, timers) | Off (`--no-isolate`) or expensive OS proc | **Clean JS intrinsics + CoW VFS + `IoContext` teardown** |
| Runaway `while(true){}` or OOM | Hangs or kills sibling tests | **64-byte `SharedArrayBuffer` Watchdog** evicts & auto-respawns only that isolate |
| Incremental dev / CI runs | Cold-boots runner every push | **Always-on warm daemon** with live reverse-dep graph (**~23 ms** leaf edits) |

---

## Quick Start

Requires **Node.js >= 22.12.0**. No `npm install` needed. For a full walkthrough (global `npm link`, `edge-test.config.mjs`, `package.json` scripts, and troubleshooting), see **[`docs/LOCAL_GUIDE.md`](./docs/LOCAL_GUIDE.md)**.

```bash
# 1. Clone and verify the self-hosted + integration + security suites
git clone https://github.com/DonaldMurillo/edge-test.git
cd edge-test
npm test

# 2. Run any folder or test file directly (ESM, CJS, and native TypeScript)
node ./bin/edge-test.mjs test/unit test/isolation test/compat

# 3. Run with V8 Inspector coverage or CI-ready JUnit XML / interactive HTML telemetry
node ./bin/edge-test.mjs test/unit --coverage
node ./bin/edge-test.mjs test/unit --reporter=junit --report-file=reports/junit.xml
node ./bin/edge-test.mjs test/unit --reporter=html --report-file=report.html
```

### Run on Another Repo (Hybrid + Always-On Daemon)

```bash
# Hybrid mode: auto-routes pure JS/TS -> warm V8 isolates, jsdom/JSX/SFC -> Vitest (or node:test)
node /path/to/edge-test/bin/edge-test.mjs --hybrid --hybrid-parallel --transpiler=auto

# Always-on warm daemon: sub-second incremental runs on changed files
node /path/to/edge-test/bin/edge-test.mjs client --auto-start --changed
node /path/to/edge-test/bin/edge-test.mjs client --since origin/main
node /path/to/edge-test/bin/edge-test.mjs daemon status
node /path/to/edge-test/bin/edge-test.mjs daemon stop
```

---

## Where It Shines vs. Known Limitations

To keep expectations honest, here is exactly where this architecture wins—and where standard runners still belong:

| Category | Fit | Why |
|---|---|---|
| **Pure JS / TS unit & domain suites** (`date-fns`, `valibot`, `zod`, `es-toolkit`, `rxjs`, `faker`, `yaml`, `hono`) | **Best fit (2×–16× faster)** | Startup + TS compilation dominate runtime; warm isolates + bytecode cache erase both while keeping full isolation. |
| **Mixed pure-Node + `jsdom` repos** (`vuejs/core`, full-stack apps) | **Great with `--hybrid --hybrid-parallel`** | Fast lane chews through pure logic while Vitest handles real `jsdom` concurrently (**1.85× faster** on Vue 3 Core). |
| **Always-on dev / AI agent / self-hosted CI loops** | **Huge win (14×–886× faster)** | Warm isolate daemon + reverse-dep graph runs single-file leaf edits in **~23 ms** and full suites in **~1.4 s**. |
| **Socket / timer / I/O-bound integration suites** (`fastify`, live DB tests) | **Modest (1.2×–1.9×)** | Amdahl's Law: most wall time is spent waiting on sockets/timers, not booting V8. |
| **Tiny suites (<20 heavy files)** (`cheerio`) | **Break-even (~0.9×)** | Not enough files to amortize initial isolate pool boot. |
| **Browser DOM, Vue/Svelte SFCs, React/Flow, Bazel/Ivy, `proxyquire`, `vi.hoisted`, bare TS type re-exports** | **Use heavy lane (`--hybrid`) or native runner** | Native Node 22 TS stripping & `vm.SourceTextModule` don't run full bundler pipelines, browser DOMs, or CJS `Module._load` monkey-patching. |

> **Known `vm.SourceTextModule` / Node 22 edges observed in testing:**
> - Circular dynamic `import()` combined with Top-Level Await can deadlock native `vm.SourceTextModule` (observed in 6 Svelte fixture suites; caught cleanly by the Watchdog).
> - Pre-`verbatimModuleSyntax` bare type re-exports (e.g. `export { Draft } from './internal'` in `immer`) fail native ESM linking even with single-file `esbuild` transforms—`--hybrid` auto-fallback handles these via Vitest.

---

## How the Architecture Works

```
┌────────────────────────────────────────────────────────────────────────────┐
│                        Coordinator (Control Plane)                         │
│  Discovery · Affinity Work-Stealing Scheduler · Bounded L1/L2 Bytecode     │
│  64B SharedArrayBuffer Watchdog · Reverse-Dep Graph · Hybrid Auto-Router   │
│  Always-On Daemon HTTP/Unix Server · Remote CoW Overlay · Prometheus/JUnit │
└───────────┬─────────────────────┬─────────────────────┬────────────────────┘
            │ MessagePort + 64B   │ MessagePort + 64B   │ On-Demand Trust
            │ SAB Control Block   │ SAB Control Block   │ Cordon Isolate
     ┌──────▼───────┐      ┌──────▼───────┐      ┌──────▼───────────┐
     │  V8 Isolate  │      │  V8 Isolate  │      │  Cordon Isolate  │
     │  (iso-1)     │      │  (iso-2)     │      │  (cordon-N)      │
     │ 128 MB cap   │      │ 128 MB cap   │      │ Custom MB cap    │
     │ GCProfiler   │      │ GCProfiler   │      │ Single-use       │
     │ L1 Bytecode  │      │ L1 Bytecode  │      │ Auto-evicted     │
     ├──────────────┤      ├──────────────┤      └──────────────────┘
     │ v8::Context  │      │ v8::Context  │
     │ • Fresh V8   │      │ • Fresh V8   │  Sub-millisecond fresh realm
     │   intrinsics │      │   intrinsics │  per file (or per test!)
     │ • IoContext  │      │ • IoContext  │
     │ • CoW VFS    │      │ • CoW VFS    │  Real disk is NEVER mutated
     │ • Net Policy │      │ • Net Policy │  Default-deny outbound fetch
     │ • KV/Queue   │      │ • KV/Queue   │  Transactional per-test rollback
     │ • ESM/CJS/TS │      │ • ESM/CJS/TS │  + Optional host esbuild JSX/TSX
     └──────────────┘      └──────────────┘
```

<details>
<summary><strong>Cloudflare Workers (<code>workerd</code>) ↔ <code>edge-test</code> Primitive Mapping</strong></summary>

| Cloudflare Workers Primitive | `edge-test` Implementation |
|---|---|
| **V8 Isolates + Context Multiplexing** | Fixed pool of `worker_threads` (`v8::Isolate`s with `resourceLimits`) multiplexing fresh `vm.createContext()` realms (~960 µs p50) |
| **Trust Cordons** | Dedicated single-use isolates for `// @edge-isolation isolate` or custom `// @edge-memory-limit <mb>` |
| **Pre-compiled V8 Bytecode** | Bounded L1 RAM LRU + L2 disk `cachedData` for ESM (`SourceTextModule`) & CJS (`compileFunction`), keyed by `v8.cachedDataVersionTag()` + SHA-256 |
| **Consistent-Hash Affinity** | Directory-cluster affinity scheduling keeping warm L1 bytecode hot per isolate, with work-stealing |
| **`IoContext` & `ctx.waitUntil()`** | Per-context tracked timers/intervals/immediates with automatic teardown, leak warnings (`--strict-timers`), and `waitUntil()` draining |
| **Active CPU vs. Wall Budgets** | `process.threadCpuUsage()` active CPU accounting + 64-byte `SharedArrayBuffer` Watchdog terminating sync `while(true){}` stalls |
| **128 MB Heap Cap & Rolling Eviction** | Hard `maxOldGenerationSizeMb` V8 trap (`ERR_WORKER_OUT_OF_MEMORY`) + background rolling isolate rotation |
| **`globalOutbound: null` & Service Bindings** | Default-deny outbound `fetch` & `node:http/s`, declarative `t.fetch.mock()`, and zero-socket `https://<svc>.internal` Service Bindings |
| **Isolated Transactional Storage** | OverlayFS-style Copy-on-Write VFS (`node:fs`, `node:fs/promises`) + transactional `KV`, `QUEUE`, `CACHE` with per-test `snapshot()` / `restore()` |
| **Frozen Clock (Spectre Mitigation)** | Optional `--frozen-clock` freezing `Date.now()` across sync CPU turns, plus full virtual `t.clock` fake timers |

</details>

---

## Benchmarks (16 Real Open-Source Repos)

All benchmarks were run sequentially on the same **4-core Linux VM, Node.js v22.23.5**, executing identical file lists with fair `--maxWorkers=4` parallelism for Vitest. Reproducible scripts live in [`benchmarks/`](./benchmarks).

### Headline Highlights

| Workload | `edge-test` | Baseline (`Vitest` / `node:test`) | Speedup | Parity / Notes |
|---|---:|---:|---:|---|
| **Always-on Daemon: `date-fns` leaf edit** (1 impacted / 245 files) | **22.7 ms** | 20.07 s (cold Vitest `threads`) | **886×** | Incremental reverse-dep graph (4 tests) |
| **Always-on Daemon: `date-fns` full suite** (245 files · 3,136 tests) | **1.41 s** | 20.07 s (cold Vitest `threads`) | **14.2×** | 3,114/3,117 non-skipped (99.90%) |
| **`date-fns/pkgs/core`** (Cold pool L2 / Warm) | **1.95 s / 1.27 s** | 20.07 s (Vitest `threads`) | **10.3×–15.8×** | Faster than Vitest `--no-isolate` (3.71 s) |
| **`fabian-hiller/valibot`** (283 files · 3,316 tests) | **4.44 s / 4.06 s** | 38.22 s (`forks`) / 35.01 s (`threads`) | **8.6×–9.4×** | 3,315/3,316 (identical to Vitest `node`) |
| **`toss/es-toolkit`** (711 files · 5,373 tests) | **9.73 s / 9.37 s** | 59.91 s (Vitest `threads`) | **6.2×–6.4×** | 5,356/5,373 (99.76% parity) |
| **`ReactiveX/rxjs`** (`ported/cold`, 147 files · 2,338 tests) | **3.33 s / 2.72 s** | 16.54 s (Vitest `threads`) | **5.0×–6.1×** | 99.96% parity; half the RAM of `vmThreads` |
| **`colinhacks/zod` v4** (198 files · 2,669 tests) | **8.80 s** | 42.44 s (Vitest `threads`) | **4.82×** | **1.57 GB less RAM** than `vmThreads` |
| **`faker-js/faker`** (303 files · 13,169 tests) | **15.62 s / 14.53 s** | 47.54 s (`threads`) / 28.03 s (`--no-isolate`) | **3.0×–3.3×** | 13,155/13,169 (99.89%) |
| **React 19 + Testing Library + Mocked APIs** (50 `.test.tsx` · 200 tests) | **4.06 s L2 / 3.59 s warm / 269 ms inc** | 21.80 s (`threads`) / 6.44 s (`vmThreads`) | **5.4×–6.1×** *(81× inc)* | **200/200**; Vitest `--no-isolate` fails 184/200 |
| **`vuejs/core` Hybrid** (120 Node + 11 `jsdom` files) | **17.62 s** | 32.55 s (Vitest `threads` all 131) | **1.85×** | 100% real `jsdom` via `--hybrid-parallel` |

<details>
<summary><strong>Full Benchmark Tables (Synthetic + All 16 Open-Source Repos + Failures & Boundaries)</strong></summary>

#### Synthetic Isolation Benchmark (`npm run bench` — 120 files · 600 tests)

| Runner Architecture | Total Wall | ms / file | Speedup vs `node --test` |
|---|---:|---:|---:|
| **`edge-test` (Warm Isolates + L1 Cache)** | **192.1 ms** | **1.60 ms** | **18.55×** |
| **`edge-test` (Cold Pool + L2 Disk Cache)** | **344.5 ms** | **2.87 ms** | **10.35×** |
| **`edge-test` (Cold Pool + Cold Cache)** | **396.6 ms** | **3.31 ms** | **8.99×** |
| Cold `worker_threads` (1 fresh isolate / file) | 2,806.2 ms | 23.39 ms | 1.27× |
| `node --test` (OS child process / file) | 3,563.8 ms | 29.70 ms | 1.00× |

#### 10-Repo Stress Gauntlet + Wave 1 Repos (Exact Measured Results)

| Repo | Scope | `edge-test` (L2 / Warm) | Vitest `threads` | Vitest `vmThreads` | Vitest `--no-isolate` | Speedup vs `threads` | Parity & Boundary Notes |
|---|---|---:|---:|---:|---:|---:|---|
| **`date-fns`** | 245 files · 3,136 tests | **1.95 s / 1.27 s** (342 MB) | 20.07 s (262 MB) | 7.30 s (700 MB) | 3.71 s (143 MB) | **10.3×–15.8×** | 3,114/3,117 non-skipped (99.90%) |
| **`valibot`** | 283 files · 3,316 tests | **4.44 s / 4.06 s** (543 MB) | 35.01 s (293 MB) | 21.23 s (1,300 MB) | 7.25 s (180 MB) | **7.9×–8.6×** | 3,315/3,316 (100% `node` parity) |
| **`es-toolkit`** | 711 files · 5,373 tests | **9.73 s / 9.37 s** (586 MB) | 59.91 s (381 MB) | 23.22 s (1,049 MB) | 11.94 s *(18 bleed fails)* | **6.2×–6.4×** | 5,356/5,373 (99.76% parity) |
| **`rxjs` (`cold`)** | 147 files · 2,338 tests | **3.33 s / 2.72 s** (417 MB) | 16.54 s (269 MB) | 8.69 s (833 MB) | 6.58 s (239 MB) | **5.0×–6.1×** | 2,298/2,338 (99.96% parity; 39 upstream WIP fails) |
| **`rxjs` (`src`)** | 106 files · 750 tests | **4.03 s / 3.64 s** (623 MB) | 14.06 s (545 MB) | 7.85 s (1,037 MB) | 4.44 s (198 MB) | **3.5×–3.9×** | 736/750 (98.1%) |
| **`zod` v4** | 198 files · 2,669 tests | **8.80 s / 9.11 s** (904 MB) | 42.44 s (766 MB) | 25.38 s (2,473 MB) | 9.52 s *(46 bleed fails)* | **4.82×** | 2,607/2,669 (97.7%); 1.57 GB less RAM than `vmThreads` |
| **`faker`** | 303 files · 13,169 tests | **15.62 s / 14.53 s** (1,019 MB) | 47.54 s (457 MB) | 26.13 s (1,102 MB) | 28.03 s (Faker default) | **3.0×–3.3×** | 13,155/13,169 (99.89%) |
| **`yaml`** | 24 files · 991 tests | **1.58 s / 0.91 s** (284 MB) | 4.59 s (356 MB) | 3.56 s (527 MB) | 3.01 s (228 MB) | **2.9×–5.0×** | 980/991 (98.9%) |
| **`hono`** | 87 files · 4,440 tests | **6.45 s / 5.44 s** (400 MB) | 13.57 s (483 MB) | 8.67 s (822 MB) | 10.49 s (376 MB) | **2.1×–2.5×** | 4,211/4,439 (94.9%); half the RAM of `vmThreads` |
| **`vuejs/core`** | 120 pure-Node files · 2,666 tests | **10.70 s** (713 MB) | 23.39 s (744 MB) | 15.50 s (1,334 MB) | 12.70 s *(3 bleed fails)* | **2.19×** | 2,590/2,666 (97.3%; 11 `jsdom` files run via `--hybrid`) |
| **`unjs/h3`** | 75 HTTP files · 3,467 tests | **8.91 s / 7.68 s** (362 MB) | 14.63 s (330 MB) | 8.98 s (674 MB) | 10.40 s (237 MB) | **1.6×–1.9×** | 3,349/3,411 non-skipped (98.2%; `--network=allowlist`) |
| **`Effect-TS`** | 137 files · 5,252 tests | **28.25 s** (1,421 MB) | 45.32 s (712 MB) | 27.66 s (1,622 MB) | 23.69 s (564 MB) | **1.60×** | 5,216/5,250 non-skipped (99.35%) |
| **`fastify`** | 201 CJS files · 1,655 tests | **52.90 s** (469 MB) | 65.09 s (`borp`/`node:test`) | — | — | **1.23×** | 1,581/1,655 (95.5%); socket/timer-bound + `proxyquire` |
| **`cheerio`** | 15 HTML files · 934 tests | **4.75 s / 4.50 s** (412 MB) | **4.21 s** (338 MB) | 4.33 s (442 MB) | 4.35 s (209 MB) | **0.89×–0.94×** | 934/934 (100%); too few files to amortize pool boot |
| **`svelte`** | 12 core suites | *6/12 ok (191/191)* | **9.82 s** | 12.43 s | 12.69 s | *Wall hit* | 6 fixture suites hit TLA circular dynamic-`import()` deadlock in `vm.SourceTextModule` |
| **`immer`** | 36 TS files | *1/36 loaded* | — | — | — | *Wall hit* | Bare TS type re-exports (`export { Draft }`) fail native ESM linking; use `--hybrid` fallback |

</details>

---

## React Components & Mocked API Integration Engine (`--env=dom`)

`edge-test` runs full **React 18/19 + `@testing-library/react` + mocked API integration suites** inside warm V8 Isolates while staying **zero npm dependencies** itself:

- **Zero-Dep Host DOM Bridge (`--env=dom|happy-dom|jsdom` / `// @edge-env dom`)**: lazily borrows `happy-dom` (recommended) or `jsdom` from the target repo's `node_modules` once per warm isolate and mounts a fresh per-realm `Window`/`document`/`localStorage` with automatic per-test DOM/storage rollback.
- **Built-In MSW-Style API Mocking & Fault Injection (`t.fetch`)**: relative URLs (`fetch('/api/orders')`), Express `:param` routes (`t.fetch.get/post/put/patch/delete`), one-shot fault injection (`t.fetch.failOnce('/api/checkout', 503)`), virtual-clock latency (`t.fetch.delay`), call spies (`expect(t.fetch).toHaveFetched(...)`), and full-stack in-process backend mounting (`t.fetch.mount('/api', handler)` + transactional `t.env.KV`).
- **Deterministic VCR Record/Replay (`--network=record` / `--network=replay`)**: captures real staging/sandbox API calls once into secret-scrubbed `.edge-test-cassettes/*.cassette.json` and replays them from RAM in `<0.2 ms`.
- **Built-In DOM Matchers**: `toBeInTheDocument()`, `toHaveTextContent()`, `toHaveAttribute()`, `toHaveValue()`, `toBeDisabled()`, `toBeEnabled()`, `toBeVisible()`, `toHaveClass()`, and `toHaveFetched()`.

**Measured on 50 React 19.3 + `@testing-library/react` + Mocked API `.test.tsx` files (200 async tests, `happy-dom`, 4 cores, [`benchmarks/react-integration-bench.mjs`](./benchmarks/react-integration-bench.mjs)):**

| Runner / Mode | Isolation | Wall Time | Tests Passed | Speedup vs. Vitest `threads` |
|---|---|---:|---|---:|
| **`edge-test` Warm Daemon (1-File Incremental)** | **V8 Context + `happy-dom` + CoW VFS/Net** | **269 ms** | **4 / 4** (1 file) | **81.0×** |
| **`edge-test` Warm Daemon (All 50 Files)** | **V8 Context + `happy-dom` + CoW VFS/Net** | **3.59 s** | **200 / 200** (100% cache) | **6.07×** |
| **`edge-test` (Cold Pool + L2 Disk Cache)** | **V8 Context + `happy-dom` + CoW VFS/Net** | **4.06 s** | **200 / 200** (`4.94 ms` p50 realm) | **5.37×** |
| **`edge-test` (Cold Pool + Cold Cache)** | **V8 Context + `happy-dom` + CoW VFS/Net** | **4.36 s** | **200 / 200** (`76.1 MB` peak heap) | **5.00×** |
| **`edge-test --hybrid --transpiler=auto`** | **Auto-promoted 50/50 `fast:dom-isolate`** | **4.49 s** | **200 / 200** | **4.85×** |
| Vitest (`--pool=vmThreads --isolate`) | VM Context only | 6.44 s | 200 / 200 | 3.39× |
| Vitest (`--pool=forks --isolate`) | OS Child Process / file | 17.66 s | 200 / 200 | 1.23× |
| Vitest (`--pool=threads --isolate`) | Worker Thread / file | 21.80 s | 200 / 200 | 1.00× |
| Vitest (`--no-isolate`) | None (shared global `fetch` & DOM) | *38.91 s (FAILED)* | *16 / 200 (184 bleed fails)* | *Broken* |

#### Real-World Open-Source React Gauntlet (5 Repos · 6 Suites · 346 Files · Repo-Native `jsdom`)

Tested directly against each project's unmodified `jsdom` + `@testing-library/react` suite with **zero extra installs** (auto-resolving `esbuild` / `@swc/core` / `typescript` and `jsdom` from pnpm/npm `node_modules`, warm-isolate pooled `jsdom` reset + stateless vendor CJS caching, 4 cores, [`benchmarks/real-react-gauntlet.mjs`](./benchmarks/real-react-gauntlet.mjs)):

| Repo / Suite | Files | Native Baseline (`jsdom`) | `edge-test` (`jsdom`, Cold / L2) | Speedup | Test Parity | Remaining Real-World Edges |
|---|---:|---:|---:|---:|---:|---|
| **`pmndrs/jotai`** *(React 19)* | 43 | 29.45 s *(Vitest)* | **10.49 s / 9.38 s** | **3.14×** | **392 / 399 (98.2%)** | `toHaveReturnedTimes` matcher, 2 inline snapshots, 1 file >256 MB heap |
| **`TanStack/react-query`** | 25 | 25.72 s *(Vitest)* | **10.99 s / 10.46 s** | **2.46×** | **371 / 423 (87.7%)** | Immutable native ESM namespace `spyOn` (`hydrate`), async retry timings |
| **`reduxjs/redux-toolkit`** *(RTK + React + MSW)* | 82 | 50.92 s *(Vitest)* | **24.30 s / 24.04 s** | **2.12×** | **1,548 / 1,579 (98.0%)** | Non-configurable `jsdom` `window.document` stub (5 fails) |
| **`vercel/swr`** *(non-e2e)* | 36 | 12.98 s *(Jest)* | **9.16 s / 7.59 s** | **1.71×** | **215 / 230 (93.5%)** | Bare TS type re-exports (`@swc/core`), `require` inside `isolateModules` |
| **`react-hook-form`** *(2,096 tests)* | 138 | 23.36 s *(Jest)* | 31.86 s / 32.46 s | 0.72× | **2,009 / 2,096 (95.8%)** | Per-realm `react-dom` CJS eval across 138 files, hoisted factory `jest.mock`, `.snap` diffs |
| **`TanStack/query-core`** | 22 | 10.57 s *(Vitest)* | 22.82 s / 22.73 s | 0.46× | **394 / 422 (93.4%)** | 1 file hit 20s wall cap (compile itself was only 226 ms across 347 modules) |

> **Honest takeaway on real-world React repos:** With warm-isolate pooled `jsdom` reset (`~2–3 ms` per file vs `~150–300 ms` fresh `new JSDOM()`), stateless vendor CJS caching, and React 19 `act()`-compatible fake timers, `edge-test` passes **4,929 / 5,149 tests (95.7%)** across 5 flagship React repos and beats Vitest/Jest by **1.71×–3.14×** on 4 of 6 `jsdom` suites (**51.47 s vs 119.07 s combined**). On `happy-dom` React suites it reaches **5.4×–6.1×** (**81×** warm incremental). The remaining ceiling on massive 138-file Jest UI suites like `react-hook-form` is re-evaluating stateful `react`/`react-dom`/`scheduler` CJS per isolated realm plus immutable native ESM `spyOn` / hoisted factory `jest.mock` — use `--hybrid` to route those specific files to Jest/Vitest.

#### Blind 6-Repo Gauntlet + V8 `--coverage` (Unseen Open-Source Repos · 258 Files)

Thrown completely blind at 6 additional repos spanning React state, browser DOM hooks, data grids, headless forms, and accessible UI widgets ([`benchmarks/blind-6-gauntlet.mjs`](./benchmarks/blind-6-gauntlet.mjs)):

| Unseen Repo / Suite | Files | Native Baseline | `edge-test` (L2) | Speedup | Test Parity | V8 `--coverage` / Boundary Notes |
|---|---:|---:|---:|---:|---:|---|
| **`TanStack/form-core`** | 11 | 8.18 s *(Vitest+cov)* | **1.15 s** | **7.12×** | **410 / 440 (93.2%)** | `--coverage`: **1.42 s (5.76×)** · 90.2% funcs / 85.8% br / 38.8 KB `lcov.info` |
| **`juliencrn/usehooks-ts`** | 29 | 16.60 s *(Vitest `jsdom`)* | **2.54 s** | **6.53×** | **158 / 164 (96.3%)** | 27/29 files pass blind (`useLocalStorage` / `useSessionStorage` edge) |
| **`TanStack/table-core`** | 85 | 43.55 s *(Vitest `jsdom`)* | **10.09 s** | **4.31×** | **1,718 / 1,721 (99.8%)** | 83/85 files pass blind; Vitest spent 88.5 s creating `jsdom` 85 times |
| **`pmndrs/zustand`** | 14 | 9.76 s *(Vitest `jsdom`)* | **2.47 s** | **3.95×** | **260 / 298 (87.2%)** | `--coverage`: **3.13 s (3.01×)** · 95.2% lines / 96.4% funcs / 13 KB `lcov.info` |
| **`pmndrs/valtio`** | 49 | 33.91 s *(Vitest `jsdom`)* | **8.99 s** | **3.77×** | **971 / 982 (98.9%)** | 39/49 files (`compiler:*` custom Vite plugin -> use `--hybrid`: 1,034/1,035) |
| **`downshift-js/downshift`** | 70 | 22.56 s *(Jest `jsdom`)* | 3.31 s *(19 loaded)* | *Babel wall* | **97 / 100 (97.0%)** *on loaded* | 29 files use Babel `is.macro`, 10 `.js` files contain raw JSX |

---

## Hybrid Auto-Router (`--hybrid`) & Zero-Config Auto-Discovery

Real repositories rarely consist of 100% pure JS/TS — and developers shouldn't have to rewrite their existing config just to try `edge-test`. In `--hybrid` mode (enabled by default via `autoConfig: 'hybrid'`), `edge-test` statically discovers your project's `vitest.config.*`, `vite.config.*`, `jest.config.*`, `package.json#jest`, and `tsconfig.json`/`jsconfig.json` (extracting `paths`/`alias`, `setupFiles`, `environment`, test `dir`, custom Vite virtual prefixes, and heavy runner) with **zero manual flags**, then partitions files into two lanes and merges them into one unified report:

- **Fast Lane (`edge-test` warm V8 Isolate pool)**: pure JS/TS unit & logic tests, `.tsx`/`.jsx` (via host `esbuild`/`@swc/core`), and React Component/DOM integration tests using **warm-pooled `jsdom` or `happy-dom`** (`fast:dom-isolate`, ~2–3 ms per-file DOM reset; opt out with `--no-fast-dom`).
- **Heavy Lane (auto-detected `vitest`, `jest`, or `node --test`)**: files that hit true bundler or spec boundaries — Babel macros (`*.macro`), custom Vite virtual modules/asset imports (`?raw`, `?inline`, custom plugin prefixes), raw JSX inside `.js` files, hoisted factory `vi.mock`/`jest.mock`, Vitest Browser Mode, `.vue`/`.svelte`, `playwright`, `proxyquire`, `vi.hoisted`, or explicit `// @edge-lane heavy` directives.
- **Dynamic Auto-Fallback**: unexpected compatibility errors in the fast lane automatically re-run in the heavy lane and are memoized in `.edge-test-cache/hybrid-heavy-cache.json` so subsequent runs skip retries.
- **Unified Hybrid Coverage (`--coverage`) & CI Thresholds**: merges fast-lane V8 Precise Coverage (with zero-dependency SourceMap v3 VLQ remapping for `.tsx`/`.jsx`/`.ts`) and heavy-lane Vitest/Jest LCOV (`@vitest/coverage-v8`/`istanbul` or built-in Jest coverage) into **one unified `coverage/lcov.info` & summary**, with CI gate flags `--coverage-lines`, `--coverage-functions`, and `--coverage-branches`.
- **Instant Dry-Run Diagnostics (`edge-test doctor` / `--hybrid --explain`)**: inspects auto-discovered config, host transpiler/DOM/heavy-runner/coverage capabilities, and exact per-file fast-vs-heavy routing reasons without executing any tests.

**Zero-Config `--hybrid --hybrid-parallel` Drop-In Results (zero `targets`, `alias`, `setupFiles`, or `environment` flags passed):**

| Repo (Existing Config Auto-Discovered) | Native Baseline | Auto-Split (Fast / Heavy) | `edge-test --hybrid` (Hybrid Wall / Total) | Speedup | Test Parity & Unified Coverage |
|---|---:|---|---:|---:|---|
| **`juliencrn/usehooks-ts`** *(Vitest `jsdom`)* | 16.60 s | **29 fast** (`dom-isolate`) / 0 heavy | **3.39 s / 4.80 s** | **3.46×–4.90×** | **158 / 164 (96.3%)** |
| **`pmndrs/zustand` + `--coverage`** *(Vitest + `tsconfig`)* | 9.76 s | **13 fast** / 1 heavy (`vitest`) | **4.42 s / 6.35 s** | **1.54×–2.21×** | **263 / 298 (88.3%)** · 95.3% line cov |
| **`pmndrs/valtio` + `--coverage`** *(Vitest + `tsconfig` + `compiler:`)* | 33.91 s | **45 fast** / 4 heavy (`vitest`) | **17.29 s** *(21.77 s w/ unified cov)* | **1.56×–1.96×** | **1,029 / 1,035 (99.4%)** · **91.8% lines / 98.1% funcs** (`fast+heavy:vitest` LCOV) |
| **`downshift-js/downshift` + `--coverage`** *(Jest + Babel `is.macro`)* | 22.56 s | **25 fast** (3.81 s) / 60 heavy (`jest`) | 26.65 s *(w/ unified cov)* | 0.85× | **968 / 968 (100.0%)** · **84 files merged** (`fast+heavy:jest` LCOV) |

**Measured on `vuejs/core` (131 mixed files: 120 pure-Node + 11 `@vitest-environment jsdom`):**

| Mode | Fast Lane (V8 Pool) | Heavy Lane (Vitest `jsdom`) | Total Wall | Speedup |
|---|---|---|---:|---:|
| **`edge-test --hybrid --hybrid-parallel`** | 120 files (17.40 s) | 11 `jsdom` files (16.33 s) | **17.62 s** | **1.85×** |
| **`edge-test --hybrid` (sequential)** | 120 files (10.76 s) | 11 `jsdom` files (11.19 s) | **22.21 s** | **1.47×** |
| Vitest (`--pool=threads --isolate`, all 131) | — | 131 files | 32.55 s | 1.00× |

---

## Always-On Warm Daemon, `--watch` & Remote Offloading (`--remote`)

Keep a dedicated warm V8 Isolate pool (including pooled `jsdom`/`happy-dom` and `--hybrid` dual-lane reverse-dependency tracking), L1 bytecode cache, and live reverse-dependency graph running continuously—with background **Cloudflare-style rolling isolate rotation** and interactive `--watch --hybrid` (`[a]` all, `[f]` failed, `[r]` rerun, `[q]` quit).

**Measured on `date-fns/pkgs/core` (245 pure TS files · 3,136 tests · 568 tracked module nodes):**

| Operation | Impacted Scope | Wall Time | vs. Cold Vitest (`20.07 s`) |
|---|---|---:|---:|
| **Daemon Cold Boot** (4 warm isolates) | Pool startup | **180 ms** | — |
| **Warm Full Suite** | 245 files · 3,136 tests | **1.41 s** | **14.2× faster** |
| **Leaf Edit** (`src/daysToWeeks/index.ts`) | 1 file · 4 tests | **22.7 ms** | **886× faster** |
| **Mid-Level Edit** (`src/addDays/index.ts`) | 35 files · 873 tests | **371.2 ms** | **54× faster** |
| **Shared-Core Edit** (`src/toDate/index.ts`) | 201 files · 2,798 tests | **1.20 s** | **16.8× faster** |
| **Rolling Isolate Recycle** (4 slots live) | All 4 isolates swapped | **611 ms** | Next leaf run: **101.4 ms** |

**Measured on `juliencrn/usehooks-ts` (29 React `jsdom` hook suites · zero-config `--hybrid` warm daemon):**

| Operation | Impacted Scope | Wall Time | vs. Cold Vitest (`16.60 s`) |
|---|---|---:|---:|
| **Daemon Cold Boot** | Warm V8 + pooled `jsdom` | **184.3 ms** | — |
| **Warm Full Suite** | 29 React `jsdom` files · 158 tests | **3.08 s** | **5.38× faster** |
| **Edit `useCounter/index.ts`** | 1 file · 10 tests (`0 heavy`) | **86.5 ms** | **192× faster** |
| **Edit `useToggle/useToggle.ts`** | 1 file · 4 tests (`0 heavy`) | **55.3 ms** | **300× faster** |

### Local → Deployed Remote CoW Offloading

Offload local uncommitted edits to a deployed always-on warm daemon without `rsync` or Docker rebuilds:

```bash
export EDGE_TEST_REMOTE="https://tests.internal.example.com"
export EDGE_TEST_TOKEN="<your-bearer-token>"

# Uploads ONLY locally modified/untracked/deleted files as an ephemeral in-memory CoW overlay
edge-test client --changed --hybrid
```

- The deployed daemon mounts your uploaded dirty files **strictly in memory** into `IsolatedModuleLoader` and `EdgeVFS`—**the remote server's disk is never modified**, so multiple developers can offload different uncommitted branches to the same warm pool simultaneously.
- *Caveat:* If you add a brand-new npm package locally (`package.json` / lockfile change), the remote container's `node_modules` must be updated (or run locally until pushed).

---

## AI Agent MCP Server, Diff Coverage, Flake Hunter & Monorepo Workspaces

Built-in zero-dependency workflows that leverage warm V8 Isolates and Copy-on-Write overlays in ways cold process runners cannot:

- **MCP Server for AI Coding Agents (`edge-test mcp`)**: stdio JSON-RPC 2.0 server exposing 5 warm-pool tools (`run_tests`, `run_impacted_tests`, `test_speculative_edit`, `get_uncovered_lines`, `diagnose_project`). Verified on `usehooks-ts`: an agent can speculatively test an edit to `useToggle.ts` strictly **in memory via CoW overlay** (`diskUntouched: true`) and get structured React `jsdom` failures back in **59 ms**.
  ```json
  {
    "mcpServers": {
      "edge-test": {
        "command": "npx",
        "args": ["edge-test", "mcp", "--hybrid"]
      }
    }
  }
  ```
- **PR Diff-Only Coverage (`--coverage-diff`)**: intersects V8 / unified hybrid coverage with `git diff -U0` changed lines only (`edge-test --hybrid --since origin/main --coverage-diff 90`), enforcing high coverage on new/edited code even in legacy repos.
- **Deterministic Flake Hunter (`--flake-hunt <n>`)**: runs `N` shuffled fresh-realm iterations inside warm isolates (`edge-test test/unit --flake-hunt 20` runs 20 iterations / 100 realms in **2.0 s** at **37 ms/iter** warm) to surface intermittent race conditions before merge.
- **Monorepo Workspaces (`--workspaces` / `--affected`)**: zero-dep `pnpm-workspace.yaml` & `package.json#workspaces` discovery (verified on `TanStack/form`'s 59 packages) with transitive affected-graph resolution running all affected packages inside **one shared warm V8 Isolate pool**.
- **Hoisted Factory Mocks, Mutable ESM `spyOn`, & `.snap` Updates (`-u`)**: top-level `vi.mock(spec, async (importOriginal) => ...)` hoisting before ESM linking (comment/string-safe), live-binding Proxy wrapping for `vi.spyOn(ns, 'fn')` on native `import * as ns` modules, and Jest/Vitest Snapshot v1 `.snap` writing via `-u` / `--update-snapshots`.
- **Strict Zero-False-Positive Engine**: enforces `expect.assertions(n)` & `expect.hasAssertions()`, per-test `unhandledRejection` / `uncaughtException` traps (catching unawaited `.resolves`/`.rejects`), strict `.rejects.not` & `.resolves.toThrow()` semantics, exact snapshot matching, strict `vi.spyOn` target validation, CI `.only` guard (`--forbid-only` on by default when `CI=true`), empty 0-test file rejection (`ERR_EDGE_NO_TESTS`), 0/0 coverage threshold guard, real seeded `--flake-jitter` timer injection, strict `node:test` TAP parsing, and zero-test MCP agent warnings.

---

## Writing Tests & Inline Directives

Drop-in support for `edge:test`, `node:test`, and Vitest-style globals (`describe`, `it`, `test`, `expect`, `vi`, `beforeEach`, `afterEach`) across `.ts`, `.mts`, `.cts`, `.mjs`, `.js`, and `.cjs` (plus `.tsx`/`.jsx` with `--transpiler=auto`):

```ts
// @edge-isolation context
// @edge-cpu-limit 200
// @edge-network deny
import { describe, test, expect } from 'edge:test';
import fs from 'node:fs/promises';

describe('Order Service', () => {
  test('uses CoW VFS, KV bindings, virtual clock, and Service Bindings', async (t) => {
    // 1. Copy-on-Write VFS: never mutates real disk; rolled back automatically after test
    await fs.writeFile('draft-order.json', JSON.stringify({ id: 1, total: 99 }));

    // 2. Transactional KV + deterministic virtual clock TTL
    t.clock.install(Date.UTC(2026, 0, 1));
    await t.env.KV.put('session:1', 'active', { expirationTtl: 60 });
    t.clock.tick(61_000);
    expect(await t.env.KV.get('session:1')).toBeNull();

    // 3. Zero-socket Service Binding
    t.env.SERVICES.register('billing', () => ({ status: 200, json: { ok: true } }));
    const res = await fetch('https://billing.internal/charge');
    expect(await res.json()).toEqual({ ok: true });

    // 4. Background work tracked & drained before teardown
    t.ctx.waitUntil(t.env.QUEUE.send({ event: 'order_created', id: 1 }));
  });
});
```

**Per-File Inline Directives** (first 40 lines):
`// @edge-isolation context|test|isolate` · `// @edge-lane fast|heavy` · `// @edge-cpu-limit <ms>` · `// @edge-timeout <ms>` · `// @edge-memory-limit <mb>` · `// @edge-network deny|allowlist|allow` · `// @edge-fs cow|memory|readonly|passthrough` · `// @edge-frozen-clock true` · `// @edge-strict-timers true`

---

## CLI Reference & Programmatic API

<details>
<summary><strong>Full CLI Flags & Commands</strong></summary>

```text
Usage:
  edge-test [paths...] [options]
  edge-test doctor [paths...] [--json] [--verbose]
  edge-test mcp [--root <dir>] [--hybrid] [--isolates <n>]
  edge-test daemon <start|status|ready|metrics|stop|recycle> [options]
  edge-test client [paths...] [--remote <url>] [--changed|--changed-file <f>|--since <ref>|--auto-start]

Isolate & Sandbox:
  --isolates, -j <n>       Warm V8 Isolate pool size (default: CPU count, max 8)
  --isolation <mode>       context (default) | test | isolate
  --memory-limit <mb>      Per-isolate V8 heap ceiling in MB (default: 128; auto-256 for DOM)
  --cpu-limit <ms>         Active CPU budget per test in ms (default: 1000; auto-3000/5000 for DOM/cov)
  --timeout <ms>           Wall-clock timeout per test in ms (default: 5000)
  --fs-mode <mode>         cow (default) | memory | readonly | passthrough
  --network <policy>       deny (default) | allowlist | allow
  --allow-host <host>      Allow specific host under --network=allowlist
  --env-policy <mode>      sanitize (default: strip host secrets) | minimal | inherit
  --frozen-clock           Freeze Date.now() between I/O turns
  --strict-timers          Fail tests that leave dangling timers/intervals
  --cache-dir <path>       Custom L2 bytecode cache dir (or EDGE_TEST_CACHE_DIR)

Hybrid & Transpiler:
  --hybrid                 Zero-config auto-discovery + fast/heavy lane routing
  --explain                Dry-run hybrid routing breakdown without executing tests
  --hybrid-parallel        Run fast lane and heavy lane concurrently
  --heavy-runner <kind>    auto (vitest/jest/node:test) | vitest | jest | node
  --transpiler <mode>      native (default) | auto | esbuild | swc
  --jsx-import-source <p>  JSX import source for .tsx/.jsx (e.g. react, hono/jsx)

Daemon & Remote Offloading:
  --daemon-socket <path>   Unix socket path (0600, default: <cacheDir>/daemon.sock)
  --daemon-port <port>     Listen/connect over TCP HTTP
  --daemon-host <host>     Bind host (default: 127.0.0.1; non-loopback requires token)
  --daemon-token <tok>     Bearer auth token (prefer EDGE_TEST_TOKEN env var)
  --allow-unauthenticated  Explicitly allow non-loopback bind without a token
  --max-queue <n>          Max queued runs before HTTP 429 (default: 32)
  --remote <url>           Offload client run to deployed HTTP/HTTPS daemon (or EDGE_TEST_REMOTE)
  --no-overlay             Skip local uncommitted CoW overlay upload with --remote
  --foreground             Run daemon in foreground (Docker / systemd / Cloud Run / GKE)
  --changed / --since <r>  Run only tests impacted by working-tree or git diff changes

Execution, Coverage & Reporting:
  --grep, -g <pattern>     Filter tests by regex
  --bail                   Stop after first failure
  --repeat <n>             Repeat discovered files N times
  --shard <idx/total>      Deterministic sharding (e.g. --shard 1/4)
  --coverage               Unified V8 (SourceMap v3) + heavy-lane LCOV coverage
  --coverage-lines <pct>   Fail run if line coverage is below threshold (0-100)
  --coverage-functions <p> Fail run if function coverage is below threshold (0-100)
  --coverage-branches <p>  Fail run if branch coverage is below threshold (0-100)
  --coverage-diff [pct]    Report (or enforce threshold on) PR diff changed lines only
  --update-snapshots, -u   Write or update Jest/Vitest .snap snapshot files
  --forbid-only            Fail run if any test/suite uses .only (default: on when CI=true)
  --allow-only             Allow .only even when running under CI
  --pass-with-no-tests     Allow test files that register 0 tests to pass
  --flake-hunt <n>         Run N shuffled fresh-realm iterations to catch flaky tests
  --flake-jitter <ms>      Add seeded async timer jitter during --flake-hunt
  --workspaces / --affected Run pnpm/npm/yarn monorepo workspaces in 1 shared warm pool
  --reporter <type>        spec (default) | tap | json | junit | html
  --report-file <path>     Write report output to file
  --watch, -w              Warm-pool (+ pooled jsdom) watch mode with reverse-dep invalidation
```

</details>

```js
import { runTests, createEdgeRunner, startDaemon, runViaDaemon } from 'edge-test';

// One-shot run
const result = await runTests(['test/unit'], {
  isolates: 4,
  isolation: 'context',
  memoryLimitMb: 128,
  cpuLimitMs: 500,
  coverage: true,
});

// Persistent warm V8 Isolate Pool
const runner = await createEdgeRunner({ isolates: 4 });
await runner.run(['test/unit']);
const impacted = runner.getImpactedTestFiles('./src/sandbox/vfs.mjs');
await runner.run(impacted);
await runner.close();
```

---

## Deployment, Security & CI/CD

Even as an experimental runner, the daemon and sandbox ship with hardened defaults and ready-to-use deployment templates:

- **Security controls**: constant-time Bearer token auth (`crypto.timingSafeEqual`), non-loopback bind guard, host `process.env` secret sanitization (`--env-policy=sanitize`), VFS `realpath` symlink-escape protection, path-traversal & git-ref injection rejection, response config secret redaction, bounded LRU caches, queue backpressure (`429`), and graceful `SIGTERM` connection draining.
- **Ops endpoints**: `GET /health` (liveness), `GET /ready` (readiness), `GET /status` (telemetry), and `GET /metrics` (Prometheus text exposition).
- **Included templates & docs**:
  - [`action.yml`](./action.yml) — reusable Composite GitHub Action (`uses: DonaldMurillo/edge-test@main`) with automatic L2 V8 bytecode caching, Job Summary `doctor` breakdown, JUnit XML, and unified LCOV coverage gates
  - [`docs/PRODUCTION.md`](./docs/PRODUCTION.md) — full architecture, multi-tenant security boundaries, and VM / Cloud Run / GKE guides
  - [`Dockerfile`](./Dockerfile) — slim non-root `node:22-slim` image with `/health` check and dedicated `EDGE_TEST_CACHE_DIR`
  - [`deploy/docker-compose.yml`](./deploy/docker-compose.yml) — read-only repo mount (`:ro`), persistent L2 bytecode volume, `cap_drop: [ALL]`
  - [`deploy/github-actions-hybrid.yml`](./deploy/github-actions-hybrid.yml) — GitHub Actions workflow for Hybrid CI + Remote Daemon offloading + JUnit XML & LCOV upload

---

## License

MIT
