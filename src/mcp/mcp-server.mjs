import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner } from '../coordinator/runner.mjs';
import { runFlakeHunt } from '../coordinator/flake-hunter.mjs';
import { collectGitChangedLines, computeDiffCoverage } from '../coordinator/diff-coverage.mjs';
import { diagnoseProject } from '../doctor.mjs';
import { assertPathInsideRoot, assertSafeGitRef } from '../daemon/daemon-server.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const TEST_FILE_PATTERN = /\.(test|spec)\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/;

const MCP_TOOLS = [
  {
    name: 'run_tests',
    description:
      'Run unit, integration, or React/DOM tests inside the persistent warm V8 Isolate pool (supports --hybrid, --coverage, --grep, --flake-hunt, and -u snapshot updates).',
    inputSchema: {
      type: 'object',
      properties: {
        targets: { type: 'array', items: { type: 'string' }, description: 'Optional test file paths or directories' },
        hybrid: { type: 'boolean', description: 'Enable zero-config fast/heavy lane routing' },
        coverage: { type: 'boolean', description: 'Collect V8 / unified hybrid coverage' },
        grep: { type: 'string', description: 'Regex filter for test names' },
        flakeHunt: { type: 'integer', description: 'Run N randomized iterations to detect flaky tests' },
        updateSnapshots: { type: 'boolean', description: 'Write/update .snap snapshot files' },
      },
    },
  },
  {
    name: 'run_impacted_tests',
    description:
      'Sub-100ms incremental test execution: resolves ONLY tests transitively impacted by changed files (or git diff) using the live warm V8 Isolate pool and reverse-dependency graph.',
    inputSchema: {
      type: 'object',
      properties: {
        changedFiles: { type: 'array', items: { type: 'string' }, description: 'Relative paths of edited files' },
        since: { type: 'string', description: 'Optional git ref (e.g. origin/main) to diff against' },
        targets: { type: 'array', items: { type: 'string' }, description: 'Optional target scope' },
        hybrid: { type: 'boolean', description: 'Enable hybrid routing' },
        coverage: { type: 'boolean', description: 'Collect coverage for impacted run' },
      },
    },
  },
  {
    name: 'test_speculative_edit',
    description:
      'Test a proposed code edit strictly in memory via Copy-on-Write (CoW) overlay WITHOUT modifying workspace disk. Returns pass/fail results in milliseconds.',
    inputSchema: {
      type: 'object',
      required: ['files'],
      properties: {
        files: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Map of relative file path -> full proposed file content',
        },
        deletedFiles: { type: 'array', items: { type: 'string' }, description: 'Optional deleted relative file paths' },
        targets: { type: 'array', items: { type: 'string' }, description: 'Optional test targets (defaults to impacted tests)' },
        hybrid: { type: 'boolean', description: 'Enable hybrid routing' },
      },
    },
  },
  {
    name: 'get_uncovered_lines',
    description:
      'Collect V8 (SourceMap v3) or PR diff coverage and return exact uncovered line numbers per source file so an agent knows what tests to add.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: { type: 'array', items: { type: 'string' }, description: 'Optional test paths' },
        since: { type: 'string', description: 'Optional git ref to restrict output to PR diff lines only' },
        hybrid: { type: 'boolean', description: 'Enable unified fast+heavy LCOV coverage' },
      },
    },
  },
  {
    name: 'diagnose_project',
    description:
      'Zero-cost dry-run diagnostic (`edge-test doctor`): inspects auto-discovered vitest/jest/tsconfig config, host DOM/transpiler capabilities, and exact fast-vs-heavy routing plan without executing tests.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: { type: 'array', items: { type: 'string' }, description: 'Optional test paths to inspect' },
      },
    },
  },
];

/**
 * Zero-dependency MCP (Model Context Protocol) stdio server backed by a persistent
 * warm `EdgeRunner` V8 Isolate pool + live reverse-dependency graph.
 *
 * Supports both Content-Length framed JSON-RPC and newline-delimited JSON-RPC so it
 * integrates cleanly with Antigravity, Claude Code, Cursor, Codex, and custom MCP hosts.
 */
export class EdgeMcpServer {
  constructor(overrides = {}) {
    this.overrides = { ...overrides };
    this.rootDir = path.resolve(overrides.rootDir || process.cwd());
    this.runner = null;
    this._bootPromise = null;
    this._closed = false;
  }

  async ensureRunner() {
    if (this.runner) return this.runner;
    if (!this._bootPromise) {
      this._bootPromise = (async () => {
        const r = await createEdgeRunner({
          ...this.overrides,
          rootDir: this.rootDir,
        });
        await r.start();
        this.runner = r;
        return r;
      })();
    }
    return this._bootPromise;
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;

    // JSON-RPC notification (no id -> no response required)
    if (id === undefined || id === null) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'edge-test', version: '1.0.0' },
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments || {};
        const data = await this.callTool(toolName, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            isError: false,
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2) }],
          isError: true,
        },
      };
    }
  }

  async callTool(name, args = {}) {
    switch (name) {
      case 'diagnose_project':
        return this.#toolDiagnose(args);
      case 'run_tests':
        return this.#toolRunTests(args);
      case 'run_impacted_tests':
        return this.#toolRunImpacted(args);
      case 'test_speculative_edit':
        return this.#toolSpeculativeEdit(args);
      case 'get_uncovered_lines':
        return this.#toolUncoveredLines(args);
      default:
        throw new Error(`Unknown MCP tool: "${name}"`);
    }
  }

  async #toolDiagnose(args) {
    const targets = this.#safeTargets(args.targets);
    const report = await diagnoseProject(targets, {
      ...this.overrides,
      rootDir: this.rootDir,
    });
    return {
      ok: report.ok,
      autoConfig: report.autoConfig,
      capabilities: report.capabilities,
      routing: report.routing,
      recommendations: report.recommendations,
      heavyFiles: report.files.filter((f) => f.lane === 'heavy').slice(0, 30),
    };
  }

  async #toolRunTests(args) {
    const runner = await this.ensureRunner();
    const targets = this.#safeTargets(args.targets);
    const t0 = performance.now();

    return this.#withRunnerConfig(
      runner,
      {
        hybrid: typeof args.hybrid === 'boolean' ? args.hybrid : undefined,
        coverage: typeof args.coverage === 'boolean' ? args.coverage : undefined,
        grep: typeof args.grep === 'string' ? args.grep : undefined,
        updateSnapshots: typeof args.updateSnapshots === 'boolean' ? args.updateSnapshots : undefined,
      },
      async () => {
        runner.invalidateFiles([]);
        const res =
          args.flakeHunt && Number(args.flakeHunt) >= 2
            ? await runFlakeHunt(runner, targets, { iterations: Number(args.flakeHunt) })
            : await runner.run(targets);
        return formatCompactAgentResult(res, performance.now() - t0);
      }
    );
  }

  async #toolRunImpacted(args) {
    const runner = await this.ensureRunner();
    const targets = this.#safeTargets(args.targets);
    const t0 = performance.now();

    const changedAbs = new Set();
    for (const f of Array.isArray(args.changedFiles) ? args.changedFiles : []) {
      changedAbs.add(assertPathInsideRoot(this.rootDir, f, 'changedFiles'));
    }
    if (args.since || changedAbs.size === 0) {
      const gitChanged = detectGitChanged(this.rootDir, args.since || null);
      for (const rel of gitChanged) {
        changedAbs.add(path.resolve(this.rootDir, rel));
      }
    }

    const changedList = Array.from(changedAbs);
    if (changedList.length > 0) {
      runner.invalidateFiles(changedList);
    }

    return this.#withRunnerConfig(
      runner,
      {
        hybrid: typeof args.hybrid === 'boolean' ? args.hybrid : undefined,
        coverage: typeof args.coverage === 'boolean' ? args.coverage : undefined,
      },
      async () => {
        const FULL_CONFIG_FILES = new Set([
          'package.json',
          'package-lock.json',
          'pnpm-lock.yaml',
          'yarn.lock',
          'tsconfig.json',
          'vitest.config.ts',
          'vitest.config.mts',
          'vitest.config.js',
          'jest.config.js',
          'jest.config.ts',
          'edge-test.config.mjs',
        ]);
        const hasConfigChange = changedList.some((p) => FULL_CONFIG_FILES.has(path.basename(p)));

        // If catalog hasn't been warmed yet or a config/lockfile changed, run full targets
        if (runner.fileCatalog.size === 0 || hasConfigChange) {
          const warm = await runner.run(targets);
          return {
            ...formatCompactAgentResult(warm, performance.now() - t0),
            incremental: false,
            testsExecuted: (warm.summary?.totalTests || 0) > 0,
            note: hasConfigChange
              ? 'Config/lockfile change detected; executed full target suite.'
              : 'Initial run warmed reverse-dependency graph; subsequent calls will run impacted files only.',
          };
        }

        const impacted = new Set();
        for (const abs of changedList) {
          for (const tf of runner.getImpactedTestFiles(abs)) {
            if (fs.existsSync(tf)) impacted.add(tf);
          }
          if (TEST_FILE_PATTERN.test(abs) && fs.existsSync(abs)) {
            impacted.add(abs);
          }
        }

        if (impacted.size === 0) {
          const changedRels = changedList.map((p) => path.relative(this.rootDir, p));
          const touchedCode = changedRels.some((r) => /\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/.test(r));
          return {
            ok: true,
            incremental: true,
            testsExecuted: false,
            wallMs: Number((performance.now() - t0).toFixed(1)),
            changedFiles: changedRels,
            impactedFiles: 0,
            summary: { totalFiles: 0, passedFiles: 0, failedFiles: 0, totalTests: 0, passedTests: 0, failedTests: 0 },
            failures: [],
            ...(touchedCode
              ? {
                  warning:
                    '0 tests executed: no tracked test imports the changed source file(s). Do not treat this as verification — run `run_tests` or add unit tests for these files.',
                }
              : {}),
          };
        }

        const res = await runner.run(Array.from(impacted));
        return {
          ...formatCompactAgentResult(res, performance.now() - t0),
          incremental: true,
          testsExecuted: (res.summary?.totalTests || 0) > 0,
          changedFiles: changedList.map((p) => path.relative(this.rootDir, p)),
          impactedFiles: impacted.size,
        };
      }
    );
  }

  async #toolSpeculativeEdit(args) {
    const runner = await this.ensureRunner();
    const t0 = performance.now();
    const rawFiles = args.files;
    if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
      throw new Error('test_speculative_edit requires a "files" map of relativePath -> content');
    }

    const overlayFiles = new Map();
    const changedAbs = [];
    for (const [rel, content] of Object.entries(rawFiles)) {
      const abs = assertPathInsideRoot(this.rootDir, rel, 'files');
      overlayFiles.set(abs, String(content));
      changedAbs.push(abs);
    }

    const deletedSet = new Set();
    for (const rel of Array.isArray(args.deletedFiles) ? args.deletedFiles : []) {
      const abs = assertPathInsideRoot(this.rootDir, rel, 'deletedFiles');
      deletedSet.add(abs);
      changedAbs.push(abs);
    }

    const overlay = { files: overlayFiles, deleted: deletedSet };
    const explicitTargets = this.#safeTargets(args.targets);

    return this.#withRunnerConfig(
      runner,
      { hybrid: typeof args.hybrid === 'boolean' ? args.hybrid : undefined },
      async () => {
        let runTargets = explicitTargets;
        if (runTargets.length === 0 && runner.fileCatalog.size > 0) {
          const impacted = new Set();
          for (const abs of changedAbs) {
            for (const tf of runner.getImpactedTestFiles(abs)) {
              if (!deletedSet.has(tf) && (overlayFiles.has(tf) || fs.existsSync(tf))) {
                impacted.add(tf);
              }
            }
            if (TEST_FILE_PATTERN.test(abs) && !deletedSet.has(abs)) {
              impacted.add(abs);
            }
          }
          if (impacted.size > 0) runTargets = Array.from(impacted);
        }

        const res = await runner.run(runTargets, { overlay });
        return {
          ...formatCompactAgentResult(res, performance.now() - t0),
          speculativeOverlay: {
            files: overlayFiles.size,
            deleted: deletedSet.size,
            diskUntouched: true,
          },
        };
      }
    );
  }

  async #toolUncoveredLines(args) {
    const runner = await this.ensureRunner();
    const targets = this.#safeTargets(args.targets);
    const t0 = performance.now();

    return this.#withRunnerConfig(
      runner,
      {
        hybrid: typeof args.hybrid === 'boolean' ? args.hybrid : undefined,
        coverage: true,
      },
      async () => {
        const res = await runner.run(targets);
        let diffCov = null;
        if (args.since) {
          const safeRef = assertSafeGitRef(args.since);
          const changedMap = collectGitChangedLines(this.rootDir, { since: safeRef });
          diffCov = computeDiffCoverage(res.coverage, changedMap, { since: safeRef });
        }
        return {
          ok: res.ok,
          wallMs: Number((performance.now() - t0).toFixed(1)),
          summary: res.coverage?.summary || null,
          ...(diffCov ? { diffCoverage: diffCov } : {}),
          uncoveredByFile: (diffCov ? diffCov.files : res.coverage?.files || [])
            .filter((f) => (f.uncoveredLines || []).length > 0)
            .map((f) => ({
              file: f.file,
              linePct: f.lines?.pct,
              uncoveredLines: f.uncoveredLines,
            })),
        };
      }
    );
  }

  #safeTargets(targets) {
    if (!Array.isArray(targets) || targets.length === 0) return [];
    return targets.map((t) => assertPathInsideRoot(this.rootDir, t, 'targets'));
  }

  async #withRunnerConfig(runner, patch, fn) {
    const prev = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        prev[k] = runner.config[k];
        runner.config[k] = v;
      }
    }
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        runner.config[k] = v;
      }
    }
  }

  /**
   * Attach to process stdin/stdout and serve JSON-RPC 2.0 MCP messages until EOF/signal.
   */
  startStdio({ input = process.stdin, output = process.stdout } = {}) {
    let buffer = Buffer.alloc(0);
    let useContentLength = false;

    const sendResponse = (obj) => {
      if (!obj || this._closed) return;
      const json = JSON.stringify(obj);
      if (useContentLength) {
        output.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
      } else {
        output.write(`${json}\n`);
      }
    };

    const dispatchRaw = (rawJson) => {
      let msg;
      try {
        msg = JSON.parse(rawJson);
      } catch {
        return;
      }
      this.handleMessage(msg)
        .then((resp) => {
          if (resp) sendResponse(resp);
        })
        .catch((err) => {
          if (msg?.id !== undefined) {
            sendResponse({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err?.message || String(err) } });
          }
        });
    };

    const processBuffer = () => {
      while (buffer.length > 0) {
        // Trim leading whitespace/newlines for newline-delimited mode
        const headStr = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
        if (/^Content-Length:/i.test(headStr)) {
          useContentLength = true;
          const sepIdx = buffer.indexOf('\r\n\r\n');
          if (sepIdx === -1) return;
          const headerText = buffer.subarray(0, sepIdx).toString('utf8');
          const m = headerText.match(/Content-Length:\s*(\d+)/i);
          if (!m) {
            buffer = buffer.subarray(sepIdx + 4);
            continue;
          }
          const bodyLen = Number.parseInt(m[1], 10);
          const totalLen = sepIdx + 4 + bodyLen;
          if (buffer.length < totalLen) return;
          const body = buffer.subarray(sepIdx + 4, totalLen).toString('utf8');
          buffer = buffer.subarray(totalLen);
          dispatchRaw(body);
        } else {
          const nlIdx = buffer.indexOf(10); // '\n'
          if (nlIdx === -1) return;
          const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
          buffer = buffer.subarray(nlIdx + 1);
          if (line) dispatchRaw(line);
        }
      }
    };

    input.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
      processBuffer();
    });

    const shutdown = () => {
      this.close().catch(() => {});
    };
    input.on('end', shutdown);
    return { shutdown };
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    if (this.runner) {
      await this.runner.close();
      this.runner = null;
    }
  }
}

export async function startMcpServer(overrides = {}) {
  const server = new EdgeMcpServer(overrides);
  server.startStdio();
  const cleanup = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  return server;
}

function formatCompactAgentResult(res, wallMs) {
  const failures = [];
  for (const f of res.files || []) {
    if (f.fileError) {
      failures.push({
        file: f.relPath,
        test: null,
        code: f.fileError.code || null,
        message: String(f.fileError.message || '').slice(0, 600),
      });
    }
    for (const t of f.tests || []) {
      if (t.status === 'failed') {
        failures.push({
          file: f.relPath,
          test: t.fullName || t.name,
          message: String(t.error?.message || '').slice(0, 600),
          expected: t.error?.expected,
          actual: t.error?.actual,
        });
      }
    }
  }

  return {
    ok: res.ok,
    wallMs: Number(wallMs.toFixed(1)),
    summary: res.summary,
    ...(res.hybrid ? { hybrid: { fastFiles: res.hybrid.fastFiles, heavyFiles: res.hybrid.heavyFiles, heavyRunner: res.hybrid.heavyRunner } } : {}),
    ...(res.flakeHunt ? { flakeHunt: { iterations: res.flakeHunt.iterations, flakyCount: res.flakeHunt.flakyCount, flakyTests: res.flakeHunt.flakyTests.slice(0, 20) } } : {}),
    ...(res.coverage ? { coverage: res.coverage.summary } : {}),
    failures: failures.slice(0, 30),
    ...(failures.length > 30 ? { truncatedFailures: failures.length - 30 } : {}),
  };
}

function detectGitChanged(rootDir, sinceRef = null) {
  const out = new Set();
  try {
    if (sinceRef) {
      const safe = assertSafeGitRef(sinceRef);
      const diff = execFileSync('git', ['diff', '--name-only', safe, '--'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const l of diff.split('\n')) {
        if (l.trim()) out.add(l.trim());
      }
    }
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const l of status.split('\n')) {
      if (l.length < 4) continue;
      const entry = l.slice(3).trim();
      const fp = (entry.includes(' -> ') ? entry.split(' -> ').pop() : entry).replace(/^"|"$/g, '');
      if (fp) out.add(fp);
    }
  } catch {
    // ignore non-git
  }
  return Array.from(out);
}
