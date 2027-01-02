#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { runTests } from '../src/coordinator/runner.mjs';
import { diagnoseProject, formatDoctorReport } from '../src/doctor.mjs';
import { startWatchMode } from '../src/watch.mjs';
import { startMcpServer } from '../src/mcp/mcp-server.mjs';
import { runWorkspaceSuite } from '../src/workspaces.mjs';
import { startDaemon } from '../src/daemon/daemon-server.mjs';
import {
  ensureDaemonStarted,
  getDaemonMetrics,
  getDaemonReady,
  getDaemonStatus,
  recycleDaemonIsolates,
  runViaDaemon,
  stopDaemon,
} from '../src/daemon/daemon-client.mjs';
import { formatSpecReport } from '../src/reporters/spec-reporter.mjs';
import { formatTapReport } from '../src/reporters/tap-reporter.mjs';
import { formatJsonReport } from '../src/reporters/json-reporter.mjs';
import { formatJunitReport } from '../src/reporters/junit-reporter.mjs';
import { formatHtmlReport } from '../src/reporters/html-reporter.mjs';
import { formatLcovReport } from '../src/coordinator/coverage.mjs';

function parseArgs(argv) {
  const targets = [];
  const opts = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('-')) {
      targets.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;
    const nextVal = () => (inlineVal !== null ? inlineVal : argv[++i]);

    switch (flag) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '-v':
      case '--version':
        opts.version = true;
        break;
      case '--isolates':
      case '-j':
        opts.isolates = Number.parseInt(nextVal(), 10);
        break;
      case '--isolation':
        opts.isolation = nextVal();
        break;
      case '--memory-limit':
        opts.memoryLimitMb = Number(nextVal());
        break;
      case '--cpu-limit':
        opts.cpuLimitMs = Number(nextVal());
        break;
      case '--timeout':
        opts.timeoutMs = Number(nextVal());
        break;
      case '--file-timeout':
        opts.fileTimeoutMs = Number(nextVal());
        break;
      case '--fs-mode':
        opts.fsMode = nextVal();
        break;
      case '--env':
      case '--environment':
        opts.environment = nextVal();
        break;
      case '--base-url':
        opts.baseUrl = nextVal();
        break;
      case '--cassette-dir':
        opts.cassetteDir = nextVal();
        break;
      case '--no-fast-dom':
        opts.fastDom = false;
        break;
      case '--network':
        opts.network = nextVal();
        break;
      case '--allow-host':
        opts.allowHosts = opts.allowHosts || [];
        opts.allowHosts.push(nextVal());
        break;
      case '--env-policy':
        opts.envPolicy = nextVal();
        break;
      case '--frozen-clock':
        opts.frozenClock = true;
        break;
      case '--strict-timers':
        opts.strictTimers = true;
        break;
      case '--no-bytecode-cache':
        opts.bytecodeCache = false;
        break;
      case '--no-disk-cache':
        opts.diskCache = false;
        break;
      case '--cache-dir':
        opts.cacheDir = nextVal();
        break;
      case '--no-isolated-storage':
        opts.isolatedStoragePerTest = false;
        break;
      case '--no-globals':
        opts.globals = false;
        break;
      case '--hybrid':
        opts.hybrid = true;
        break;
      case '--no-hybrid-fallback':
        opts.hybridFallback = false;
        break;
      case '--hybrid-parallel':
        opts.hybridParallel = true;
        break;
      case '--heavy-runner':
        opts.heavyRunner = nextVal();
        break;
      case '--heavy-pattern':
        opts.heavyPatterns = opts.heavyPatterns || [];
        opts.heavyPatterns.push(nextVal());
        break;
      case '--fast-pattern':
        opts.fastPatterns = opts.fastPatterns || [];
        opts.fastPatterns.push(nextVal());
        break;
      case '--transpiler':
        opts.transpiler = nextVal();
        break;
      case '--jsx':
        opts.jsx = nextVal();
        break;
      case '--jsx-import-source':
        opts.jsxImportSource = nextVal();
        break;
      case '--daemon-socket':
        opts.daemonSocket = nextVal();
        break;
      case '--daemon-port':
        opts.daemonPort = Number.parseInt(nextVal(), 10);
        break;
      case '--daemon-host':
        opts.daemonHost = nextVal();
        break;
      case '--remote':
        opts.daemonUrl = nextVal();
        break;
      case '--no-overlay':
        opts.syncOverlay = false;
        break;
      case '--daemon-token':
        opts.daemonToken = nextVal();
        break;
      case '--allow-unauthenticated':
        opts.daemonAllowUnauthenticated = true;
        break;
      case '--max-queue':
        opts.daemonMaxQueue = Number.parseInt(nextVal(), 10);
        break;
      case '--recycle-after':
        opts.daemonRecycleAfterContexts = Number.parseInt(nextVal(), 10);
        break;
      case '--idle-recycle-ms':
        opts.daemonIdleRecycleMs = Number.parseInt(nextVal(), 10);
        break;
      case '--foreground':
        opts.foreground = true;
        break;
      case '--warmup':
        opts.warmup = opts.warmup || [];
        opts.warmup.push(nextVal());
        break;
      case '--changed':
        opts.changed = true;
        break;
      case '--changed-file':
        opts.changedFiles = opts.changedFiles || [];
        opts.changedFiles.push(nextVal());
        break;
      case '--since':
        opts.since = nextVal();
        break;
      case '--full':
        opts.full = true;
        break;
      case '--auto-start':
        opts.autoStart = true;
        break;
      case '-g':
      case '--grep':
        opts.grep = nextVal();
        break;
      case '--bail':
        opts.bail = true;
        break;
      case '--repeat':
        opts.repeat = Number.parseInt(nextVal(), 10);
        break;
      case '--shard':
        opts.shard = nextVal();
        break;
      case '--coverage':
        opts.coverage = true;
        break;
      case '--coverage-lines':
        opts.coverage = true;
        opts.coverageThresholds = { ...(opts.coverageThresholds || {}), lines: Number(nextVal()) };
        break;
      case '--coverage-functions':
        opts.coverage = true;
        opts.coverageThresholds = { ...(opts.coverageThresholds || {}), functions: Number(nextVal()) };
        break;
      case '--coverage-branches':
        opts.coverage = true;
        opts.coverageThresholds = { ...(opts.coverageThresholds || {}), branches: Number(nextVal()) };
        break;
      case '--coverage-diff': {
        opts.coverage = true;
        if (inlineVal !== null) {
          opts.coverageDiff = Number(inlineVal);
        } else if (argv[i + 1] && /^\d+(?:\.\d+)?$/.test(argv[i + 1])) {
          opts.coverageDiff = Number(argv[++i]);
        } else {
          opts.coverageDiff = true;
        }
        break;
      }
      case '-u':
      case '--update-snapshots':
        opts.updateSnapshots = true;
        break;
      case '--forbid-only':
        opts.forbidOnly = true;
        break;
      case '--allow-only':
        opts.forbidOnly = false;
        break;
      case '--pass-with-no-tests':
        opts.passWithNoTests = true;
        break;
      case '--flake-hunt':
        opts.flakeHunt = Number.parseInt(nextVal(), 10);
        break;
      case '--flake-jitter':
        opts.flakeJitterMs = Number(nextVal());
        break;
      case '--workspaces':
        opts.workspaces = true;
        break;
      case '--affected':
        opts.workspaces = true;
        opts.affected = true;
        break;
      case '--explain':
        opts.explain = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--reporter':
        opts.reporter = nextVal();
        break;
      case '--report-file':
        opts.reportFile = nextVal();
        break;
      case '-w':
      case '--watch':
        opts.watch = true;
        break;
      case '--verbose':
        opts.verbose = true;
        break;
      case '--root':
        opts.rootDir = nextVal();
        break;
      default:
        console.error(`Unknown option: ${flag}`);
        process.exit(2);
    }
  }

  return { targets, opts };
}

function printHelp() {
  console.log(`
edge-test v1.0.0 — Cloudflare Edge V8 Isolate Architecture for Node.js Test Runners

Usage:
  edge-test [paths...] [options]
  edge-test doctor [paths...] [--json] [--verbose]
  edge-test mcp [--root <dir>] [--hybrid] [--isolates <n>]
  edge-test daemon <start|status|ready|metrics|stop|recycle> [options]
  edge-test client [paths...] [--remote <url>] [--changed|--changed-file <f>|--since <ref>|--auto-start]

Isolate & Sandbox Options:
  --isolates, -j <n>       Warm V8 Isolate pool size (default: CPU count, max 8)
  --isolation <mode>       context (default) | test (per-test realm) | isolate (trust cordon)
  --memory-limit <mb>      Per-isolate V8 memory ceiling in MB (default: 128)
  --cpu-limit <ms>         Active CPU budget per test in ms (default: 1000)
  --timeout <ms>           Wall-clock timeout per test in ms (default: 5000)
  --file-timeout <ms>      Wall-clock timeout per file in ms (default: 30000)
  --fs-mode <mode>         cow (default) | memory | readonly | passthrough
  --env <mode>             node (default) | dom (auto happy-dom/jsdom) | happy-dom | jsdom
  --base-url <url>         Base URL for relative fetch('/api/...') & DOM location (default: http://localhost:3000)
  --network <policy>       deny (default) | allowlist | allow | record (VCR) | replay (VCR)
  --allow-host <host>      Add allowed host when --network=allowlist
  --cassette-dir <path>    Directory for deterministic VCR HTTP cassettes (default: .edge-test-cassettes)
  --env-policy <mode>      sanitize (default: strip host secrets) | minimal | inherit
  --frozen-clock           Enable Cloudflare-style frozen Date.now() between I/O turns
  --strict-timers          Fail tests that leave dangling timers/intervals at teardown
  --no-isolated-storage    Disable per-test transactional VFS/KV/DOM snapshot rollback
  --no-bytecode-cache      Disable V8 bytecode caching
  --no-disk-cache          Disable persistent L2 disk bytecode cache

Hybrid Auto-Router & Transpiler Options:
  --hybrid                 Zero-config auto-discovery + fast/heavy lane routing
  --explain                Dry-run hybrid routing breakdown without executing tests
  --no-hybrid-fallback     Disable automatic fallback of VM-incompatible files to heavy lane
  --hybrid-parallel        Run fast lane and heavy lane concurrently
  --no-fast-dom            Force DOM/React tests to heavy lane instead of fast V8 Isolate DOM lane
  --heavy-runner <kind>    auto (vitest/jest/node:test) | vitest | jest | node
  --heavy-pattern <glob>   Force matching files into heavy lane (repeatable)
  --fast-pattern <glob>    Force matching files into fast lane (repeatable)
  --transpiler <mode>      native (default) | auto (host esbuild/swc for JSX/TSX) | esbuild | swc
  --jsx-import-source <p>  JSX import source when transpiling .tsx/.jsx (e.g. react, hono/jsx)

Always-On Dedicated Daemon & Remote Offload Options:
  --daemon-socket <path>   Unix domain socket path (default: <cacheDir>/daemon.sock)
  --daemon-port <port>     Listen/connect over TCP HTTP instead of Unix socket
  --daemon-host <host>     Bind/connect host (default: 127.0.0.1; non-loopback requires token)
  --daemon-token <tok>     Bearer token for HTTP auth (prefer EDGE_TEST_TOKEN env var)
  --allow-unauthenticated  Explicitly allow non-loopback daemon bind without a token
  --max-queue <n>          Max queued runs before HTTP 429 backpressure (default: 32)
  --remote <url>           Offload client run to deployed HTTP/HTTPS daemon (or EDGE_TEST_REMOTE)
  --no-overlay             Client: skip uploading local uncommitted CoW overlay to --remote
  --foreground             Run daemon in foreground (for systemd / Docker / Cloud Run / GKE)
  --warmup <path>          Pre-warm dependency graph & L1 bytecode cache on daemon boot
  --recycle-after <n>      Rolling-recycle idle isolates after N contexts (default: 120)
  --idle-recycle-ms <ms>   Background rolling recycler interval in ms (default: 30000)
  --changed                Client: run only tests impacted by git working-tree changes
  --changed-file <path>    Client: explicitly mark file as changed (repeatable)
  --since <git-ref>        Client: run tests impacted since git ref (e.g. origin/main)
  --full                   Client: force full target suite even when --changed is passed
  --auto-start             Client: automatically boot background daemon if not running

Execution, Coverage & Reporting Options:
  --grep, -g <pattern>     Run only tests matching regex pattern
  --bail                   Stop dispatching remaining files after first failure
  --repeat <n>             Repeat discovered test files N times
  --shard <idx/total>      Run deterministic shard (e.g. --shard 1/4)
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
  --workspaces             Discover & run pnpm/npm/yarn monorepo workspaces in 1 shared pool
  --affected               Run only workspace packages affected by git diff (--since <ref>)
  --reporter <type>        spec (default) | tap | json | junit | html
  --report-file <path>     Write formatted report to file (or JUnit XML / HTML telemetry)
  --watch, -w              Keep V8 Isolate Pool (+ pooled jsdom) warm and re-run impacted files on save
  --verbose                Show every individual test line & captured console output
  --help, -h               Show this help message
`);
}

function renderReport(result, opts) {
  const reporter = opts.reporter || result.config?.reporter || 'spec';
  let output;
  switch (reporter) {
    case 'tap':
      output = formatTapReport(result);
      break;
    case 'json':
      output = formatJsonReport(result);
      break;
    case 'junit':
      output = formatJunitReport(result);
      break;
    case 'html':
      output = formatHtmlReport(result);
      break;
    case 'spec':
    default:
      output = formatSpecReport(result, { verbose: Boolean(opts.verbose || result.config?.verbose) });
      break;
  }

  const reportFile = opts.reportFile || result.config?.reportFile;
  if (reportFile) {
    const abs = path.resolve(opts.rootDir || process.cwd(), reportFile);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, output, 'utf8');
    if (reporter === 'html') {
      process.stdout.write(formatSpecReport(result, { verbose: Boolean(opts.verbose) }));
      process.stdout.write(`HTML Edge Telemetry Report written to ${abs}\n`);
    } else if (reporter === 'junit') {
      process.stdout.write(formatSpecReport(result, { verbose: Boolean(opts.verbose) }));
      process.stdout.write(`JUnit XML Report written to ${abs}\n`);
    } else {
      process.stdout.write(`Report written to ${abs}\n`);
    }
  } else {
    process.stdout.write(output);
  }

  if (result?.coverage && opts.coverage !== false) {
    try {
      const covDir = path.resolve(result.config?.rootDir || process.cwd(), result.config?.coverageDir || 'coverage');
      fs.mkdirSync(covDir, { recursive: true });
      const lcovContent = typeof result.lcov === 'string' ? result.lcov : formatLcovReport(result.coverage);
      fs.writeFileSync(path.join(covDir, 'lcov.info'), lcovContent, 'utf8');
      fs.writeFileSync(
        path.join(covDir, 'coverage-summary.json'),
        JSON.stringify(result.coverage, null, 2),
        'utf8'
      );
    } catch {
      // ignore non-writable coverageDir
    }
  }
}

async function handleDoctorCommand(targets, opts, { explain = false } = {}) {
  const report = await diagnoseProject(targets, opts);
  if (opts.json || opts.reporter === 'json') {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatDoctorReport(report, { verbose: Boolean(opts.verbose), explain }));
  }
  process.exit(report.ok ? 0 : 1);
}

async function handleDaemonCommand(subArgs, opts) {
  const action = subArgs[0] || 'status';
  const config = await loadConfig(opts);

  if (action === 'start') {
    if (!opts.foreground) {
      const info = await ensureDaemonStarted(config);
      console.log(
        `[edge-test daemon] Started warm isolate daemon (pid=${info.pid || 'remote'}) on ${
          config.daemonUrl ||
          (config.daemonPort ? `http://${config.daemonHost}:${config.daemonPort}` : config.daemonSocket)
        }`
      );
      process.exit(0);
    }

    const daemon = await startDaemon(config, {
      warmupTargets: Array.isArray(opts.warmup) ? opts.warmup : null,
    });
    const addr = daemon.listeningAddress;
    console.log(
      `[edge-test daemon] Warm V8 Isolate Pool ready (pid=${process.pid}, isolates=${config.isolates}, env=${config.environment}, hybrid=${config.hybrid}, auth=${Boolean(config.daemonToken)}) listening on ${
        addr.kind === 'tcp' ? `http://${addr.host}:${addr.port}` : addr.socketPath
      }`
    );

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await daemon.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (action === 'ready') {
    const ready = await getDaemonReady(config);
    console.log(JSON.stringify(ready, null, 2));
    process.exit(ready?.ready ? 0 : 1);
  }

  if (action === 'metrics') {
    const metricsText = await getDaemonMetrics(config);
    process.stdout.write(metricsText);
    process.exit(0);
  }

  if (action === 'status') {
    const status = await getDaemonStatus(config);
    console.log(JSON.stringify(status, null, 2));
    process.exit(0);
  }

  if (action === 'recycle') {
    const res = await recycleDaemonIsolates(config, { force: true });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }

  if (action === 'stop') {
    const res = await stopDaemon(config);
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  }

  console.error(`Unknown daemon action "${action}". Expected start | status | ready | metrics | stop | recycle.`);
  process.exit(2);
}

async function handleClientCommand(targets, opts) {
  const config = await loadConfig(opts);
  const result = await runViaDaemon(
    config,
    {
      targets,
      changed: Boolean(opts.changed),
      changedFiles: opts.changedFiles || [],
      since: opts.since || null,
      full: Boolean(opts.full),
      hybrid: opts.hybrid,
      hybridParallel: opts.hybridParallel,
      coverage: opts.coverage,
      coverageThresholds: opts.coverageThresholds,
      grep: opts.grep,
      bail: opts.bail,
      repeat: opts.repeat,
    },
    {
      autoStart: Boolean(opts.autoStart),
      syncOverlay: opts.syncOverlay !== false,
    }
  );
  renderReport(result, opts);
  process.exit(result.ok ? 0 : 1);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === 'doctor') {
    const { targets, opts } = parseArgs(rawArgs.slice(1));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    await handleDoctorCommand(targets, opts, { explain: false });
    return;
  }

  if (rawArgs[0] === 'mcp') {
    const { opts } = parseArgs(rawArgs.slice(1));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    await startMcpServer(opts);
    return;
  }

  if (rawArgs[0] === 'daemon') {
    const { targets, opts } = parseArgs(rawArgs.slice(1));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    await handleDaemonCommand(targets, opts);
    return;
  }

  if (rawArgs[0] === 'client') {
    const { targets, opts } = parseArgs(rawArgs.slice(1));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    await handleClientCommand(targets, opts);
    return;
  }

  const { targets, opts } = parseArgs(rawArgs);

  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.version) {
    console.log('edge-test v1.0.0');
    process.exit(0);
  }

  if (opts.explain) {
    await handleDoctorCommand(targets, opts, { explain: true });
    return;
  }

  if (opts.watch) {
    await startWatchMode(targets, opts, { renderReport });
    return;
  }

  const result = opts.workspaces ? await runWorkspaceSuite(targets, opts) : await runTests(targets, opts);
  renderReport(result, opts);
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  console.error('edge-test fatal error:', err);
  process.exit(1);
});
