# Running `edge-test` Locally — Step-by-Step Guide

This guide walks through installing, running, and tuning `edge-test` on your local machine—whether you're trying it out on its own test suite or wiring it into an existing JavaScript/TypeScript repository.

---

## 1. Prerequisites

`edge-test` has **zero npm dependencies**, so the only requirement is **Node.js `>= 22.12.0`** (for native TypeScript type stripping and `vm.SourceTextModule`).

Check your Node version:

```bash
node -v
# Expected: v22.12.0 or newer (e.g. v22.23.x)
```

If you are on an older Node version:

```bash
# Using nvm
nvm install 22 && nvm use 22

# Using fnm
fnm install 22 && fnm use 22

# Using Homebrew (macOS)
brew install node@22
```

---

## 2. Install or Link `edge-test` Locally

Pick whichever workflow fits you best:

### Option A: Clone and link globally (recommended for trying across multiple repos)

```bash
git clone https://github.com/DonaldMurillo/edge-test.git
cd edge-test
npm test        # verify everything works on your machine (~1–5s)
npm link        # puts the `edge-test` command on your PATH
```

Now you can run `edge-test` from **any** repository on your laptop. (Run `npm unlink -g edge-test` anytime to remove the global symlink.)

### Option B: Run directly without installing globally

```bash
git clone https://github.com/DonaldMurillo/edge-test.git ~/tools/edge-test

# From inside any project directory:
node ~/tools/edge-test/bin/edge-test.mjs
```

### Option C: Add to a project as a `devDependency` from GitHub

```bash
npm install --save-dev github:DonaldMurillo/edge-test
npx edge-test
```

---

## 3. Running Tests Locally (Three Workflows)

### Workflow 1: Standard One-Shot Runs

Run all discovered `*.test.*` and `*.spec.*` files in the current directory:

```bash
edge-test
```

Run specific folders or files:

```bash
edge-test src/utils
edge-test src/math.test.ts src/parser.spec.ts
```

Handy everyday flags:

```bash
# Filter tests by name (regex)
edge-test -g "should parse"

# Stop on first failing file
edge-test --bail

# Show every passing test line and captured console.log output
edge-test --verbose

# Collect V8 Inspector line/function/branch coverage
edge-test --coverage

# Generate a self-contained interactive HTML telemetry & swimlane report
edge-test --coverage --reporter=html --report-file=edge-report.html

# Watch mode: keeps V8 isolates warm and re-runs only impacted tests on save
edge-test --watch
```

---

### Workflow 2: Zero-Config Hybrid Mode on Existing Vitest / Jest / Node Repos (`--hybrid`)

`edge-test --hybrid` statically auto-discovers your existing `vitest.config.*`, `vite.config.*`, `jest.config.*`, `package.json#jest`, `playwright.config.*`, and `tsconfig.json` (extracting `paths`/`alias`, `setupFiles`, `environment`, test `dir`, and heavy runner) with **zero manual flags**.

Start with an instant zero-cost dry-run using `doctor`:

```bash
# Dry-run: shows auto-discovered config, host DOM/transpiler/coverage capabilities, and fast/heavy split
edge-test doctor

# Per-file routing explanation without executing any tests
edge-test --hybrid --explain

# Run both lanes in parallel (pure JS/TS + pooled jsdom/happy-dom in V8 isolates || Vitest/Jest heavy lane)
edge-test --hybrid --hybrid-parallel

# Collect unified fast+heavy LCOV coverage and enforce CI thresholds
edge-test --hybrid --hybrid-parallel --coverage --coverage-lines 80 --coverage-branches 75

# Interactive warm watch mode (re-runs impacted React/DOM & pure tests in ~55–90 ms on save; keys: [a] all, [f] failed, [r] rerun, [q] quit)
edge-test --watch --hybrid
```

#### Pinning individual files to a lane

You can override auto-routing per file by putting a comment in the first 40 lines:

```ts
// @edge-lane fast
```
or
```ts
// @edge-lane heavy
```

Or pass patterns on the CLI:

```bash
edge-test --hybrid --heavy-pattern "**/dom/**" --fast-pattern "**/pure/**"
```

> **Tip:** When a fast-lane file hits a compatibility error, `--hybrid` retries it in the heavy lane and remembers it in `.edge-test-cache/hybrid-heavy-cache.json`. Delete `.edge-test-cache/` if you want to clear remembered routing decisions.

---

### Workflow 3: Always-On Local Warm Daemon (Sub-Second Feedback)

Instead of booting V8 isolates on every command, keep a local warm daemon running over a private `0600` Unix socket (`.edge-test-cache/daemon.sock`). After the first warmup run, single-file edits typically finish in **20–90 ms** — even for React `jsdom` hook suites:

```bash
# 1. Start the background daemon automatically (with --hybrid auto-discovery & pooled jsdom) and warm the reverse-dep graph
edge-test client --auto-start --full --hybrid

# 2. Edit a file, then run ONLY transitively impacted tests (uses `git status` / working-tree diff)
edge-test client --changed --hybrid

# 3. Run only tests impacted since a branch or commit (with unified LCOV coverage + thresholds)
edge-test client --since main --hybrid --coverage --coverage-lines 80

# 4. Run tests impacted by one specific file (great for editor save hooks or AI coding agents)
edge-test client --changed-file src/pricing/tax.ts --hybrid
```

Inspect, rotate, or stop the local daemon anytime:

```bash
edge-test daemon status    # shows PID, uptime, per-isolate RAM/contexts, tracked modules
edge-test daemon recycle   # live rolling rotation of all warm isolate slots
edge-test daemon stop      # gracefully drains and shuts down the daemon
```

---

### Workflow 4: React Components + Mocked APIs (`--env=dom`)

To run React 18/19 + `@testing-library/react` component integration tests inside `edge-test`'s warm V8 isolates, make sure your target React repo has `happy-dom` (recommended) and `esbuild` in its `devDependencies`:

```bash
npm install -D happy-dom esbuild
edge-test --env=dom --transpiler=auto
```

Or add `// @edge-env dom` at the top of any `.test.tsx` file and use the built-in MSW-style `t.fetch` helpers (with automatic per-test DOM, `localStorage`, and mock rollback):

```tsx
// @edge-env dom
import React from 'react';
import { test, expect } from 'edge:test';
import { render, screen, fireEvent } from '@testing-library/react';
import { CheckoutWidget } from './CheckoutWidget';

test('retries after a 503 API fault and confirms order', async (t) => {
  t.fetch.get('/api/carts/:id', ({ params }) => ({
    json: { id: params.id, items: [{ id: '1', name: 'Pro', priceCents: 2500 }] },
  }));
  t.fetch.post('/api/checkout', async ({ json }) => ({
    status: 201,
    json: { orderId: 'ord_42', ...(await json()) },
  }));
  t.fetch.failOnce('/api/checkout', 503);

  render(<CheckoutWidget cartId="c1" />);
  await screen.findByText(/Pro/);

  fireEvent.click(screen.getByRole('button', { name: /place order/i }));
  expect(await screen.findByRole('alert')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: /retry/i }));
  expect(await screen.findByText(/ord_42/)).toBeInTheDocument();
  expect(t.fetch).toHaveFetched('/api/checkout', { method: 'POST', times: 2 });
});
```

Need deterministic offline replay of real staging APIs? Record cassettes once, then replay in `<0.2 ms`:

```bash
edge-test --network=record   # captures secret-scrubbed cassettes into .edge-test-cassettes/
edge-test --network=replay   # replays offline from RAM; fails loudly on unrecorded calls
```

---

## 4. Optional Project Config (`edge-test.config.mjs`)

For repos that use path aliases, compile-time globals (`__DEV__`), or setup files, drop an `edge-test.config.mjs` (or `.json`) in your project root:

```js
// edge-test.config.mjs
import path from 'node:path';

export default {
  // Warm V8 isolate pool size (default: CPU cores, max 8)
  isolates: 4,

  // Isolation granularity: 'context' (per-file realm), 'test' (per-test realm), 'isolate' (fresh isolate)
  isolation: 'context',

  // Hybrid auto-routing + optional host esbuild bridge for TSX/JSX
  hybrid: true,
  hybridParallel: true,
  transpiler: 'auto',

  // Capability sandbox policies
  network: 'deny',          // 'deny' | 'allowlist' | 'allow'
  allowHosts: ['localhost', '127.0.0.1', '::1'],
  fsMode: 'cow',            // 'cow' | 'memory' | 'readonly' | 'passthrough'
  envPolicy: 'sanitize',    // 'sanitize' | 'minimal' | 'inherit'

  // Path aliases (point to the package entry file; subpath imports resolve from its directory) & defines
  alias: {
    '@app': path.resolve('src/index.ts'),
  },
  define: {
    __DEV__: true,
  },
  setupFiles: [],

  // Optional explicit lane patterns
  heavyPatterns: ['**/e2e/**', '**/browser/**'],
  exclude: ['**/node_modules/**', '**/dist/**', '**/.edge-test-cache/**'],
};
```

---

## 5. Recommended `package.json` Scripts

Add these alongside your existing test script so you can try `edge-test` without breaking your team's default workflow:

```json
{
  "scripts": {
    "test:edge": "edge-test --hybrid --hybrid-parallel",
    "test:fast": "edge-test client --auto-start --changed --hybrid",
    "test:watch": "edge-test --watch",
    "test:daemon:stop": "edge-test daemon stop"
  }
}
```

Remember to add `.edge-test-cache/` to your project's `.gitignore` so L2 V8 bytecode files and the local daemon socket stay untracked.

---

## 6. Common Local Gotchas & Quick Fixes

| Symptom | Cause | Fix |
|---|---|---|
| `ERR_EDGE_NETWORK_BLOCKED` on `localhost` tests | Outbound network is default-deny (`--network=deny`) | Pass `--network=allowlist` (allows `localhost`, `127.0.0.1`, `::1` by default) or `--allow-host <host>` |
| Tests calling `child_process.spawn` or expecting real temp files fail | Copy-on-Write VFS keeps writes in memory so host disk is untouched | Pass `--fs-mode=passthrough` (or add `// @edge-fs passthrough` to that file) |
| Test reads a secret env var (`*_API_KEY`, `*_TOKEN`) and gets `undefined` | Sandbox strips secret-looking host env vars by default (`--env-policy=sanitize`) | Pass `--env-policy=inherit` for trusted local runs, or pass explicit values via `config.env` |
| `document is not defined` / `window is not defined` | Test expects a browser DOM (`jsdom` / `happy-dom`) | Run with `--hybrid` so DOM tests route to Vitest automatically, or mark the file `// @edge-lane heavy` |
| `.tsx` / `.jsx` syntax error | Node 22 native TS stripping doesn't compile JSX | Install `esbuild` in the target repo and pass `--transpiler=auto` (or use `--hybrid`) |
| `ERR_EDGE_CPU_LIMIT` or `ERR_EDGE_WALL_TIMEOUT` on a slow integration test | Default limits are `1000 ms` active CPU / `5000 ms` wall per test | Raise with `--cpu-limit=5000 --timeout=15000` or add `// @edge-timeout 15000` to that file |
| Upgraded Node version or stale cache behavior | Bytecode cache is version-tagged automatically, but routing memos persist | Run `rm -rf .edge-test-cache` and restart any running daemon (`edge-test daemon stop`) |

---

## 7. Next Steps

- **Want to offload local runs to a cloud VM / container?** See [`docs/PRODUCTION.md`](./PRODUCTION.md#4-offloading-from-local-laptop--deployed-daemon---remote).
- **Want to reproduce the benchmarks locally?** Run `npm run bench` inside the `edge-test` repository.
