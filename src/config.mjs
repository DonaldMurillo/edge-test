import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { discoverProjectConfig } from './auto-config.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  rootDir: process.cwd(),
  autoConfig: 'hybrid', // 'hybrid' (auto-discover vitest/jest/tsconfig when --hybrid) | true | false
  include: ['**/*.test.{js,mjs,cjs,ts,mts,cts}', '**/*.spec.{js,mjs,cjs,ts,mts,cts}'],
  exclude: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**', '**/.edge-test-cache/**'],

  // Pool sizing & isolation architecture
  isolates: Math.max(1, Math.min(os.availableParallelism ? os.availableParallelism() : os.cpus().length, 8)),
  isolation: 'context', // 'context' (per-file realm) | 'test' (per-test realm) | 'isolate' (dedicated fresh v8::Isolate)
  isolatedStoragePerTest: true, // Snapshot & restore VFS + KV bindings between tests in a file

  // Cloudflare Workers-style resource limits per isolate / invocation
  memoryLimitMb: 128, // V8 maxOldGenerationSizeMb + external memory ceiling
  recycleMemoryThreshold: 0.78, // Gracefully evict & respawn isolate when heap > 78% of limit
  maxContextsPerIsolate: 250, // Prevent long-tail hidden-class fragmentation
  cpuLimitMs: 1000, // Active CPU time budget per test (ms)
  timeoutMs: 5000, // Wall-clock timeout per test (ms)
  fileTimeoutMs: 30000, // Wall-clock timeout per test file (ms)
  watchdogIntervalMs: 10, // Coordinator SAB watchdog polling granularity

  // Capability sandbox defaults
  environment: 'node', // 'node' | 'dom' (auto happy-dom/jsdom) | 'happy-dom' | 'jsdom'
  baseUrl: 'http://localhost:3000', // Base URL for relative fetch('/api/...') & DOM location
  fsMode: 'cow', // 'cow' (copy-on-write overlay) | 'memory' | 'readonly' | 'passthrough'
  fsAllowedRoots: null, // null => [rootDir, os.tmpdir()]
  network: 'deny', // 'deny' | 'allow' | 'allowlist' | 'record' (VCR) | 'replay' (VCR)
  allowHosts: ['localhost', '127.0.0.1', '::1'],
  cassetteDir: '.edge-test-cassettes', // Directory for deterministic VCR HTTP cassettes
  envPolicy: 'sanitize', // 'sanitize' (default: strip tokens/secrets) | 'minimal' | 'inherit'
  frozenClock: false, // Cloudflare Workers Spectre-mitigation deterministic frozen Date.now() between I/O
  strictTimers: false, // When true, fail tests that leave dangling timers/intervals at teardown
  globals: true, // Inject describe/it/test/expect/beforeEach/afterEach/vi/edge globals
  env: {}, // Extra capability env bindings passed into every test context
  define: {}, // Compile-time / global constants injected into every fresh v8::Context (e.g. __DEV__)
  alias: {}, // Module specifier aliases (e.g. { '@vue/shared': '/abs/path/to/index.ts' })
  setupFiles: [], // Setup modules evaluated inside every fresh v8::Context before each test file

  // Bytecode & source caches (bounded LRU for always-on production daemons)
  bytecodeCache: true,
  diskCache: true,
  cacheDir: '.edge-test-cache',
  maxSharedBytecodeEntries: 2000,
  maxSharedBytecodeBytes: 64 * 1024 * 1024,
  maxSourceCacheEntries: 2000,

  // Hybrid auto-routing (fast V8 Isolate pool vs heavy Vitest/Node lane)
  hybrid: false,
  hybridFallback: true, // Auto-retry VM/TS-strip incompatibility failures on heavy lane & memoize
  hybridParallel: false, // Run fast & heavy lanes concurrently when true
  fastDom: true, // When true in hybrid mode, run DOM/React tests in fast V8 Isolate pool if host happy-dom + esbuild exist
  heavyRunner: 'auto', // 'auto' (vitest if present else node:test) | 'vitest' | 'node'
  heavyRunnerArgs: [], // Extra CLI flags passed to heavy runner (e.g. ['--no-typecheck'])
  heavyPatterns: [], // Glob/regex patterns forced to heavy lane
  fastPatterns: [], // Glob/regex patterns forced to fast lane

  // Optional zero-dep host transpiler bridge (uses host repo's esbuild if installed)
  transpiler: 'native', // 'native' (Node 22 stripTypeScriptTypes) | 'auto' (esbuild for JSX/TSX) | 'esbuild'
  jsx: 'automatic', // 'automatic' | 'transform' | 'preserve'
  jsxImportSource: null, // e.g. 'react' or 'hono/jsx'

  // Always-on dedicated warm isolate daemon & remote offloading settings
  daemonSocket: null, // Default: <cacheDir>/daemon.sock
  daemonPort: null, // Optional HTTP port instead of Unix socket
  daemonHost: '127.0.0.1',
  daemonUrl: null, // Remote HTTP/HTTPS URL for offloading local runs (or EDGE_TEST_REMOTE)
  daemonToken: null, // Bearer token for HTTP daemon auth (or EDGE_TEST_TOKEN)
  daemonAllowUnauthenticated: false, // Must be true to bind non-loopback host without daemonToken
  daemonMaxQueue: 32, // Max queued runs before returning HTTP 429
  daemonMaxBodyBytes: 16 * 1024 * 1024,
  daemonMaxOverlayBytes: 8 * 1024 * 1024, // Max remote CoW overlay payload size
  daemonMaxOverlayFiles: 200,
  daemonRequestTimeoutMs: 300000,
  daemonIdleRecycleMs: 30000, // Rolling background recycle check interval while idle
  daemonRecycleAfterContexts: 120, // Proactively rotate an idle isolate after N contexts

  // Execution controls
  grep: null,
  bail: false,
  repeat: 1,
  shard: null, // e.g. { index: 1, total: 4 }
  coverage: false,
  coverageDir: 'coverage',
  coverageThresholds: { lines: null, functions: null, branches: null },
  coverageDiff: null, // true (report PR diff coverage) or number 0-100 (enforce threshold)
  since: null, // git ref for --coverage-diff / --affected
  updateSnapshots: false, // -u / --update-snapshots
  forbidOnly: Boolean(process.env.CI), // Fail if .only is left in tests (default true in CI)
  passWithNoTests: false, // Fail if a test file registers 0 tests (prevents silent empty-suite false positives)
  flakeHunt: 0, // N randomized iterations (>1 enables Flake Hunter)
  flakeJitterMs: 0,
  workspaces: false,
  affected: false,
  watch: false,
  reporter: 'spec', // 'spec' | 'tap' | 'json' | 'junit' | 'html'
  reportFile: null,
  verbose: false,
  captureConsole: true,
});

export async function loadConfig(overrides = {}) {
  const rootDir = path.resolve(overrides.rootDir || process.cwd());
  let fileConfig = {};

  const candidates = [
    path.join(rootDir, 'edge-test.config.mjs'),
    path.join(rootDir, 'edge-test.config.js'),
    path.join(rootDir, 'edge-test.config.json'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      if (candidate.endsWith('.json')) {
        fileConfig = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      } else {
        const mod = await import(pathToFileURL(candidate).href);
        fileConfig = mod.default || mod;
      }
      break;
    }
  }

  const cleanOverrides = stripUndefined(overrides);
  const autoSetting = cleanOverrides.autoConfig ?? fileConfig.autoConfig ?? DEFAULT_CONFIG.autoConfig;
  const wantHybrid = Boolean(cleanOverrides.hybrid ?? fileConfig.hybrid ?? DEFAULT_CONFIG.hybrid);
  const shouldAutoDiscover = autoSetting === true || (autoSetting === 'hybrid' && wantHybrid);

  let autoDetected = null;
  const autoPatch = {};
  if (shouldAutoDiscover) {
    autoDetected = discoverProjectConfig(rootDir);
    if (autoDetected.environment) autoPatch.environment = autoDetected.environment;
    if (autoDetected.transpiler) autoPatch.transpiler = autoDetected.transpiler;
    if (autoDetected.globals !== undefined) autoPatch.globals = autoDetected.globals;
    if (autoDetected.heavyRunner) autoPatch.heavyRunner = autoDetected.heavyRunner;
    if (autoDetected.setupFiles.length > 0) autoPatch.setupFiles = autoDetected.setupFiles;
    if (Object.keys(autoDetected.alias).length > 0) autoPatch.alias = autoDetected.alias;
    if (autoDetected.exclude.length > 0) {
      autoPatch.exclude = Array.from(new Set([...DEFAULT_CONFIG.exclude, ...autoDetected.exclude]));
    }
    if (autoDetected.targets.length > 0) autoPatch.autoTargets = autoDetected.targets;
    if (autoDetected.browserMode) autoPatch.autoBrowserMode = true;
    if (autoDetected.customVirtualPrefixes.length > 0) {
      autoPatch.autoVirtualPrefixes = autoDetected.customVirtualPrefixes;
    }
  }

  const merged = {
    ...DEFAULT_CONFIG,
    ...autoPatch,
    ...fileConfig,
    ...cleanOverrides,
    alias: {
      ...(autoPatch.alias || {}),
      ...(fileConfig.alias || {}),
      ...(cleanOverrides.alias || {}),
    },
    coverageThresholds: {
      ...DEFAULT_CONFIG.coverageThresholds,
      ...(fileConfig.coverageThresholds || {}),
      ...(cleanOverrides.coverageThresholds || {}),
    },
    rootDir,
  };
  if (
    merged.coverageDiff ||
    (merged.coverageThresholds &&
      Object.values(merged.coverageThresholds).some((v) => typeof v === 'number' && Number.isFinite(v) && v > 0))
  ) {
    merged.coverage = true;
  }
  if (autoDetected) {
    merged._autoConfigSources = autoDetected.sources;
  }

  // Sensible auto-budgets when DOM (jsdom/happy-dom) or V8 Inspector coverage is active,
  // unless the user explicitly configured memoryLimitMb or cpuLimitMs.
  const hasExplicitMem = cleanOverrides.memoryLimitMb !== undefined || fileConfig.memoryLimitMb !== undefined;
  const hasExplicitCpu = cleanOverrides.cpuLimitMs !== undefined || fileConfig.cpuLimitMs !== undefined;
  const usesDom = merged.environment !== 'node' || Boolean(merged.hybrid && merged.fastDom !== false && autoDetected?.environment && autoDetected.environment !== 'node');
  if (!hasExplicitMem && (usesDom || merged.coverage)) {
    merged.memoryLimitMb = Math.max(merged.memoryLimitMb, usesDom ? 256 : 192);
  }
  if (!hasExplicitCpu && (usesDom || merged.coverage)) {
    merged.cpuLimitMs = Math.max(merged.cpuLimitMs, usesDom && merged.coverage ? 5000 : usesDom ? 3000 : 2500);
  }

  if (!merged.daemonToken && process.env.EDGE_TEST_TOKEN) {
    merged.daemonToken = process.env.EDGE_TEST_TOKEN;
  }
  if (!merged.daemonUrl && process.env.EDGE_TEST_REMOTE) {
    merged.daemonUrl = process.env.EDGE_TEST_REMOTE;
  }
  if (!overrides.cacheDir && !fileConfig.cacheDir && process.env.EDGE_TEST_CACHE_DIR) {
    merged.cacheDir = process.env.EDGE_TEST_CACHE_DIR;
  }

  if (!merged.fsAllowedRoots) {
    merged.fsAllowedRoots = [rootDir, os.tmpdir()];
  }
  if (!path.isAbsolute(merged.cacheDir)) {
    merged.cacheDir = path.join(rootDir, merged.cacheDir);
  }
  if (merged.cassetteDir && !path.isAbsolute(merged.cassetteDir)) {
    merged.cassetteDir = path.join(rootDir, merged.cassetteDir);
  }
  if (!merged.daemonSocket) {
    merged.daemonSocket = path.join(merged.cacheDir, 'daemon.sock');
  } else if (!path.isAbsolute(merged.daemonSocket)) {
    merged.daemonSocket = path.resolve(rootDir, merged.daemonSocket);
  }
  if (typeof merged.shard === 'string') {
    const [idxStr, totalStr] = merged.shard.split('/');
    const index = Number.parseInt(idxStr, 10);
    const total = Number.parseInt(totalStr, 10);
    if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || index > total) {
      throw new Error(`Invalid --shard value "${merged.shard}". Expected format "1/4".`);
    }
    merged.shard = { index, total };
  }

  return merged;
}

/**
 * Parse inline file-level Edge directives from the first 40 lines of a test file:
 *   // @edge-env node | dom | happy-dom | jsdom
 *   // @edge-base-url http://localhost:3000
 *   // @edge-isolation isolate | context | test
 *   // @edge-lane fast | heavy
 *   // @edge-cpu-limit 200
 *   // @edge-timeout 2000
 *   // @edge-memory-limit 48
 *   // @edge-network deny | allow | allowlist | record | replay
 *   // @edge-fs cow | memory | readonly | passthrough
 *   // @edge-frozen-clock true
 *   // @edge-strict-timers true
 */
export function parseFileDirectives(sourceText) {
  const directives = {};
  const head = sourceText.split('\n', 40).join('\n');
  const regex = /@edge-([a-z-]+)\s+([^\s*\/]+)/g;
  let match;
  while ((match = regex.exec(head)) !== null) {
    const [, key, rawVal] = match;
    switch (key) {
      case 'env':
      case 'environment':
        if (['node', 'dom', 'happy-dom', 'jsdom'].includes(rawVal)) directives.environment = rawVal;
        break;
      case 'base-url':
        directives.baseUrl = rawVal;
        break;
      case 'isolation':
        if (['context', 'test', 'isolate'].includes(rawVal)) directives.isolation = rawVal;
        break;
      case 'lane':
        if (['fast', 'heavy'].includes(rawVal)) directives.lane = rawVal;
        break;
      case 'cpu-limit':
        directives.cpuLimitMs = Number(rawVal);
        break;
      case 'timeout':
        directives.timeoutMs = Number(rawVal);
        break;
      case 'file-timeout':
        directives.fileTimeoutMs = Number(rawVal);
        break;
      case 'memory-limit':
        directives.memoryLimitMb = Number(rawVal);
        break;
      case 'network':
        if (['deny', 'allow', 'allowlist', 'record', 'replay'].includes(rawVal)) directives.network = rawVal;
        break;
      case 'fs':
        if (['cow', 'memory', 'readonly', 'passthrough'].includes(rawVal)) directives.fsMode = rawVal;
        break;
      case 'frozen-clock':
        directives.frozenClock = rawVal === 'true';
        break;
      case 'strict-timers':
        directives.strictTimers = rawVal === 'true';
        break;
      default:
        break;
    }
  }
  return directives;
}

function stripUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}
