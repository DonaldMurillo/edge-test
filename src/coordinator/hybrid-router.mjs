import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { discoverTestFiles } from '../discovery.mjs';
import { resolveHostTranspiler } from '../compiler/transformer.mjs';
import { resolveHostDom } from '../sandbox/dom-env.mjs';
import { buildSandboxEnv } from '../sandbox/realm.mjs';
import { summarizeResults } from './runner.mjs';
import {
  parseLcovReport,
  mergeCoverageReports,
  checkCoverageThresholds,
} from './coverage.mjs';
import { collectGitChangedLines, computeDiffCoverage } from './diff-coverage.mjs';

const COMPAT_FALLBACK_PATTERNS = [
  /document is not defined/i,
  /window is not defined/i,
  /HTMLElement is not defined/i,
  /does not provide an export named/i,
  /Export '.*' is not defined in module/i,
  /Cannot assign to read only property .* of object '\[object Module\]'/i,
  /Cannot redefine property:/i,
  /Cannot resolve package/i,
  /requires a transpiler/i,
  /Unexpected token '<'/i,
  /specifier\.startsWith is not a function/i,
  /ERR_EDGE_MEMORY_LIMIT/i,
];

function compilePatternList(patterns = []) {
  return (patterns || []).map((pat) => {
    if (pat instanceof RegExp) return (rel) => pat.test(rel);
    const rawPat = String(pat);
    const hasLeadingDoubleStar = rawPat.startsWith('**/');
    const s = hasLeadingDoubleStar ? rawPat.slice(3) : rawPat;
    if (s.includes('*')) {
      const prefix = hasLeadingDoubleStar ? '(?:^|.*/)' : '^';
      const re = new RegExp(
        prefix +
          s
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*\*/g, '.*')
            .replace(/\*/g, '[^/]*') +
          '$'
      );
      return (rel) => re.test(rel) || re.test(path.basename(rel));
    }
    return (rel) => rel === s || rel.endsWith('/' + s) || rel.includes('/' + s + '/') || path.basename(rel) === s;
  });
}

/**
 * Load remembered dynamic fallback files from `.edge-test-cache/hybrid-heavy-cache.json`.
 */
export function loadHybridFallbackCache(cacheDir) {
  const file = path.join(cacheDir, 'hybrid-heavy-cache.json');
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed.files === 'object') return parsed.files;
    }
  } catch {
    // ignore corrupt cache
  }
  return {};
}

export function saveHybridFallbackCache(cacheDir, entries) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, 'hybrid-heavy-cache.json'),
      JSON.stringify({ updatedAt: new Date().toISOString(), files: entries }, null, 2)
    );
  } catch {
    // ignore write failures
  }
}

/**
 * Classify a discovered test file into `fast` (edge-test V8 Isolate pool)
 * or `heavy` (Vitest / Jest / Node fallback lane) with a clear, inspectable reason.
 */
export function classifyTestFile(
  entry,
  config,
  { heavyMatchers = [], fastMatchers = [], fallbackMemo = {}, hasEsbuild = false, hasDom = false, domKind = null, overlay = null } = {}
) {
  const rel = entry.relPath.replace(/\\/g, '/');

  // 1. Explicit file-level directive: `// @edge-lane fast|heavy`
  if (entry.directives?.lane === 'fast') {
    return { lane: 'fast', reason: 'directive:@edge-lane fast' };
  }
  if (entry.directives?.lane === 'heavy') {
    return { lane: 'heavy', reason: 'directive:@edge-lane heavy' };
  }

  // 2. Explicit config patterns
  if (heavyMatchers.some((fn) => fn(rel))) {
    return { lane: 'heavy', reason: 'config:heavyPatterns' };
  }
  if (fastMatchers.some((fn) => fn(rel))) {
    return { lane: 'fast', reason: 'config:fastPatterns' };
  }

  // Vitest Browser Mode (real Chromium/Playwright) always delegates to Vitest
  if (config.autoBrowserMode) {
    return { lane: 'heavy', reason: 'vitest:browser-mode' };
  }

  const ext = path.extname(entry.filePath).toLowerCase();
  if (ext === '.vue' || ext === '.svelte') {
    return { lane: 'heavy', reason: `ext:${ext}` };
  }

  // Remembered fallback from a previous run takes precedence before fast DOM promotion
  if (fallbackMemo && fallbackMemo[rel]) {
    return { lane: 'heavy', reason: `memo:${fallbackMemo[rel]}` };
  }

  let source = '';
  try {
    const abs = path.resolve(entry.filePath);
    if (overlay?.files instanceof Map && overlay.files.has(abs)) {
      source = overlay.files.get(abs);
    } else if (overlay?.files && Object.prototype.hasOwnProperty.call(overlay.files, abs)) {
      source = String(overlay.files[abs]);
    } else {
      source = fs.readFileSync(entry.filePath, 'utf8');
    }
  } catch {
    return { lane: 'fast', reason: 'unreadable-default-fast' };
  }

  const head = source.split('\n', 50).join('\n');
  const isJsx = ext === '.tsx' || ext === '.jsx';
  const canTranspile = !isJsx || ((config.transpiler === 'esbuild' || config.transpiler === 'auto') && hasEsbuild);
  const canFastDom = config.fastDom !== false && hasDom && canTranspile;

  // 3. Deep CJS loader patching, E2E Playwright, Babel macros, and custom Vite virtual plugins -> heavy lane
  if (/from\s+['"](?:@playwright\/test|playwright|@vue\/test-utils)/.test(source)) {
    return { lane: 'heavy', reason: 'import:browser-dom' };
  }
  if (/\brequire\s*\(\s*['"](?:proxyquire|rewire)['"]\s*\)|from\s+['"](?:proxyquire|rewire)['"]/.test(source)) {
    return { lane: 'heavy', reason: 'import:cjs-loader-hook' };
  }
  if (/(?:from|import\s*\()\s*['"][^'"]+\.macro(?:\.[a-z]+)?['"]/.test(source)) {
    return { lane: 'heavy', reason: 'bundler:babel-macro' };
  }
  if (/(?:from|import\s*\()\s*['"](?:virtual:[^'"]+|[^'"]+\?(?:raw|inline|url|worker)|[^'"]+\.(?:css|scss|sass|less|svg|png|jpg|webp))['"]/.test(source)) {
    return { lane: 'heavy', reason: 'bundler:virtual-import' };
  }
  if (Array.isArray(config.autoVirtualPrefixes) && config.autoVirtualPrefixes.length > 0) {
    for (const prefix of config.autoVirtualPrefixes) {
      if (source.includes(`'${prefix}`) || source.includes(`"${prefix}`)) {
        return { lane: 'heavy', reason: 'bundler:virtual-import' };
      }
    }
  }
  if (ext === '.js' && /<[A-Z][A-Za-z0-9]*(?:\s+[^>]*|\/?)>/.test(source) && !/^\s*\/\//m.test('')) {
    // Raw JSX inside a plain .js file requires Babel/Jest JSX-in-.js transform
    if (/(?:return\s*\(?\s*<[A-Za-z]|render\(\s*<[A-Za-z])/.test(source)) {
      return { lane: 'heavy', reason: 'ext:.js:raw-jsx' };
    }
  }
  if (/\bvi\.hoisted\s*\(/.test(source) && /\bvi\.mock\s*\(/.test(source)) {
    return { lane: 'heavy', reason: 'vitest:hoisted-mock' };
  }
  // Hoisted factory module mocks alongside static ESM imports need bundler AST hoisting
  if (
    /^\s*import\s+/m.test(source) &&
    /(?:^|[\n;])\s*(?:vi|jest)\.mock\s*\(\s*['"][^'"]+['"]\s*,/m.test(source)
  ) {
    return { lane: 'heavy', reason: 'bundler:hoisted-factory-mock' };
  }

  // 4. Explicit `@edge-env dom|happy-dom|jsdom` directive
  if (entry.directives?.environment && entry.directives.environment !== 'node') {
    if (canFastDom) {
      return { lane: 'fast', reason: 'fast:dom-isolate', environment: entry.directives.environment };
    }
    return { lane: 'heavy', reason: `directive:@edge-env:${entry.directives.environment}` };
  }

  // 5. Browser / DOM environment pragmas (`@vitest-environment happy-dom|jsdom`)
  const envPragma = head.match(/@(?:vitest|jest)-environment\s+([a-zA-Z0-9_-]+)/);
  if (envPragma && envPragma[1] !== 'node') {
    const reqEnv = envPragma[1];
    if ((reqEnv === 'happy-dom' || reqEnv === 'jsdom') && canFastDom) {
      return { lane: 'fast', reason: 'fast:dom-isolate', environment: reqEnv };
    }
    return { lane: 'heavy', reason: `pragma:${reqEnv}` };
  }

  // 6. React Testing Library / DOM imports: promote to fast pooled-DOM isolate lane when happy-dom or jsdom + transpiler exist
  if (/from\s+['"](?:@testing-library\/|jsdom|happy-dom)/.test(source)) {
    if (canFastDom && /from\s+['"]@testing-library\//.test(source)) {
      const targetEnv =
        config.environment && config.environment !== 'node' ? config.environment : domKind || 'dom';
      return { lane: 'fast', reason: 'fast:dom-isolate', environment: targetEnv };
    }
    return { lane: 'heavy', reason: 'import:browser-dom' };
  }

  // 7. JSX / TSX handling: route to heavy unless host transpiler is active
  if (isJsx) {
    if (!canTranspile) {
      return { lane: 'heavy', reason: `ext:${ext}:no-transpiler` };
    }
    const targetEnv =
      config.environment && config.environment !== 'node' && canFastDom ? config.environment : undefined;
    return {
      lane: 'fast',
      reason: targetEnv ? 'fast:dom-isolate' : `fast:esbuild-${ext.slice(1)}`,
      ...(targetEnv ? { environment: targetEnv } : {}),
    };
  }

  return { lane: 'fast', reason: 'pure-js-ts' };
}

/**
 * Classify a full list of discovered entries into fastLane and heavyLane buckets.
 */
export function partitionTestFiles(entries, config, fallbackMemo = {}, { overlay = null } = {}) {
  const heavyMatchers = compilePatternList(config.heavyPatterns);
  const fastMatchers = compilePatternList(config.fastPatterns);
  const hasEsbuild = Boolean(
    (config.transpiler === 'esbuild' || config.transpiler === 'auto') && resolveHostTranspiler(config.rootDir)
  );
  const resolvedDom =
    config.fastDom !== false
      ? resolveHostDom(config.rootDir, config.environment && config.environment !== 'node' ? config.environment : 'dom')
      : null;
  const hasDom = Boolean(resolvedDom);
  const domKind = resolvedDom?.kind || null;

  const fast = [];
  const heavy = [];
  const routingReasons = {};

  for (const entry of entries) {
    const decision = classifyTestFile(entry, config, {
      heavyMatchers,
      fastMatchers,
      fallbackMemo,
      hasEsbuild,
      hasDom,
      domKind,
      overlay,
    });
    routingReasons[decision.reason] = (routingReasons[decision.reason] || 0) + 1;
    const directives = decision.environment
      ? { ...(entry.directives || {}), environment: decision.environment }
      : entry.directives;
    const annotated = { ...entry, directives, lane: decision.lane, laneReason: decision.reason };
    if (decision.lane === 'heavy') heavy.push(annotated);
    else fast.push(annotated);
  }

  return { fast, heavy, routingReasons };
}

function findBinWalkingUp(rootDir, binName) {
  let dir = path.resolve(rootDir);
  while (true) {
    const candidate = path.join(dir, 'node_modules', '.bin', binName);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Locate the heavy-lane runner binary (`vitest`, `jest`, or fallback `node --test`).
 */
export function detectHeavyRunner(rootDir, config = {}) {
  const preferred = config.heavyRunner || 'auto';
  if (preferred === 'node') {
    return { kind: 'node', bin: process.execPath };
  }

  if (preferred === 'vitest') {
    const bin = findBinWalkingUp(rootDir, 'vitest');
    if (bin) return { kind: 'vitest', bin };
    throw new Error(`Heavy runner "vitest" was requested, but no node_modules/.bin/vitest was found from "${rootDir}".`);
  }

  if (preferred === 'jest') {
    const bin = findBinWalkingUp(rootDir, 'jest');
    if (bin) return { kind: 'jest', bin };
    throw new Error(`Heavy runner "jest" was requested, but no node_modules/.bin/jest was found from "${rootDir}".`);
  }

  // 'auto': check vitest first, then jest, then node:test
  const vitestBin = findBinWalkingUp(rootDir, 'vitest');
  if (vitestBin) return { kind: 'vitest', bin: vitestBin };
  const jestBin = findBinWalkingUp(rootDir, 'jest');
  if (jestBin) return { kind: 'jest', bin: jestBin };

  return { kind: 'node', bin: process.execPath };
}

/**
 * Determine whether a fast-lane failure looks like a known VM/native-stripper compatibility wall
 * worth auto-falling back to the heavy lane.
 */
export function isCompatFallbackCandidate(fileResult) {
  if (!fileResult) return false;
  const messages = [];
  if (fileResult.fileError?.message) messages.push(String(fileResult.fileError.message));
  for (const t of fileResult.tests || []) {
    if (t.status === 'failed' && t.error?.message) {
      messages.push(String(t.error.message));
    }
  }
  for (const msg of messages) {
    for (const pat of COMPAT_FALLBACK_PATTERNS) {
      if (pat.test(msg)) return msg.split('\n')[0].slice(0, 80);
    }
  }
  return null;
}

function findPackageWalkingUp(rootDir, pkgName) {
  let dir = path.resolve(rootDir);
  while (true) {
    const candidate = path.join(dir, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function detectVitestCoverageProvider(rootDir) {
  if (findPackageWalkingUp(rootDir, '@vitest/coverage-v8')) return 'v8';
  if (findPackageWalkingUp(rootDir, '@vitest/coverage-istanbul')) return 'istanbul';
  return null;
}

/**
 * Lightweight zero-dependency static import scanner for heavy-lane test files
 * so `--watch` and `edge-test daemon --changed` accurately track reverse dependencies
 * across BOTH fast-lane and heavy-lane tests.
 */
function scanStaticDeps(entryFile, rootDir, alias = {}, maxDepth = 2) {
  const absRoot = path.resolve(rootDir);
  const visited = new Set();
  const deps = new Set();
  const queue = [{ file: path.resolve(entryFile), depth: 0 }];
  const exts = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];

  const tryResolve = (baseDir, spec) => {
    let target = null;
    if (spec.startsWith('./') || spec.startsWith('../')) {
      target = path.resolve(baseDir, spec);
    } else if (alias && typeof alias === 'object') {
      for (const [k, v] of Object.entries(alias)) {
        if (spec === k) {
          target = path.resolve(absRoot, v);
          break;
        }
        if (spec.startsWith(`${k}/`)) {
          const base = fs.existsSync(v) && fs.statSync(v).isDirectory() ? v : path.dirname(v);
          target = path.resolve(base, spec.slice(k.length + 1));
          break;
        }
      }
    }
    if (!target) return null;
    for (const ext of exts) {
      const candidate = ext ? (target.endsWith(ext) ? target : target + ext) : target;
      if (candidate.startsWith(absRoot + path.sep) && !candidate.includes(`${path.sep}node_modules${path.sep}`)) {
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // ignore
        }
      }
    }
    return null;
  };

  const importRe = /(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+(?:[\s\S]*?\s+from\s+)?|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/g;

  while (queue.length > 0) {
    const { file, depth } = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    deps.add(file);
    if (depth >= maxDepth) continue;

    let src = '';
    try {
      src = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const dir = path.dirname(file);
    let m;
    importRe.lastIndex = 0;
    while ((m = importRe.exec(src)) !== null) {
      const resolved = tryResolve(dir, m[1]);
      if (resolved && !visited.has(resolved)) {
        deps.add(resolved);
        queue.push({ file: resolved, depth: depth + 1 });
      }
    }
  }
  return Array.from(deps);
}

/**
 * Execute heavy-lane files via Vitest/Jest (JSON reporter + optional LCOV coverage)
 * or `node --test` and normalize into the exact `edge-test` FileResult schema so
 * all reporters and unified LCOV coverage merge seamlessly.
 */
export async function runHeavyLane(heavyEntries, config) {
  if (!heavyEntries || heavyEntries.length === 0) {
    return { files: [], wallMs: 0, runner: 'none', coverage: null, coverageNote: null };
  }

  const detected = detectHeavyRunner(config.rootDir, config);
  const t0 = performance.now();

  if (detected.kind === 'vitest' || detected.kind === 'jest') {
    const token = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const outFile = path.join(os.tmpdir(), `edge-test-heavy-${token}.json`);
    const covDir = config.coverage ? path.join(os.tmpdir(), `edge-test-heavy-cov-${token}`) : null;
    const relFiles = heavyEntries.map((e) => e.relPath);

    let enableHeavyCov = false;
    let coverageNote = null;
    if (config.coverage) {
      if (detected.kind === 'jest') {
        enableHeavyCov = true;
      } else {
        const provider = detectVitestCoverageProvider(config.rootDir);
        if (provider) {
          enableHeavyCov = true;
        } else {
          coverageNote = 'Vitest heavy-lane coverage skipped (install @vitest/coverage-v8 or @vitest/coverage-istanbul for unified heavy-lane LCOV).';
        }
      }
    }

    const args =
      detected.kind === 'vitest'
        ? [
            'run',
            '--reporter=json',
            `--outputFile=${outFile}`,
            `--maxWorkers=${Math.max(1, config.isolates || 2)}`,
            ...(enableHeavyCov
              ? ['--coverage.enabled=true', '--coverage.reporter=lcovonly', `--coverage.reportsDirectory=${covDir}`]
              : []),
            ...(Array.isArray(config.heavyRunnerArgs) ? config.heavyRunnerArgs : []),
            ...relFiles,
          ]
        : [
            '--json',
            `--outputFile=${outFile}`,
            ...(enableHeavyCov
              ? ['--coverage', '--coverageReporters=lcovonly', `--coverageDirectory=${covDir}`]
              : ['--no-coverage']),
            `--maxWorkers=${Math.max(1, config.isolates || 2)}`,
            '--runTestsByPath',
            ...(Array.isArray(config.heavyRunnerArgs) ? config.heavyRunnerArgs : []),
            ...relFiles,
          ];

    const heavyEnv = buildSandboxEnv(process.env, {
      policy: config.envPolicy || 'sanitize',
      userEnv: config.env || {},
    });

    const execRes = await spawnCapture(detected.bin, args, {
      cwd: config.rootDir,
      env: heavyEnv,
      timeoutMs: Math.max(60000, (config.fileTimeoutMs || 30000) * Math.min(heavyEntries.length, 6)),
    });
    const wallMs = performance.now() - t0;

    let parsed = null;
    try {
      if (fs.existsSync(outFile)) {
        parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      }
    } catch {
      parsed = null;
    } finally {
      try {
        fs.unlinkSync(outFile);
      } catch {
        // ignore
      }
    }

    let heavyCoverage = null;
    if (enableHeavyCov && covDir) {
      try {
        const lcovPath = path.join(covDir, 'lcov.info');
        if (fs.existsSync(lcovPath)) {
          const lcovText = fs.readFileSync(lcovPath, 'utf8');
          heavyCoverage = parseLcovReport(lcovText, {
            rootDir: config.rootDir,
            lane: `heavy:${detected.kind}`,
          });
        }
      } catch {
        // ignore unreadable heavy coverage
      } finally {
        try {
          fs.rmSync(covDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    const files = normalizeVitestJson(parsed, heavyEntries, config.rootDir, execRes, detected.kind);
    return {
      files,
      wallMs,
      runner: detected.kind,
      exitCode: execRes.exitCode,
      coverage: heavyCoverage,
      coverageNote,
    };
  }

  // Fallback: Node 22 built-in `node --test`
  const absFiles = heavyEntries.map((e) => e.filePath);
  const heavyEnv = buildSandboxEnv(process.env, {
    policy: config.envPolicy || 'sanitize',
    userEnv: config.env || {},
  });
  const execRes = await spawnCapture(detected.bin, ['--test', '--test-reporter=tap', ...absFiles], {
    cwd: config.rootDir,
    env: heavyEnv,
    timeoutMs: Math.max(60000, (config.fileTimeoutMs || 30000) * Math.min(heavyEntries.length, 6)),
  });
  const wallMs = performance.now() - t0;
  const files = normalizeNodeTapOutput(execRes, heavyEntries, wallMs, config);
  return {
    files,
    wallMs,
    runner: 'node:test',
    exitCode: execRes.exitCode,
    coverage: null,
    coverageNote: config.coverage ? 'node:test heavy lane does not emit LCOV coverage.' : null,
  };
}

/**
 * Full Hybrid Runner execution:
 *   1. Discover all test files (including .tsx/.jsx).
 *   2. Partition into `fast` (V8 Isolate Pool) vs `heavy` (Vitest / Jest / node:test).
 *   3. Run `fast` through `EdgeRunner` and `heavy` through `runHeavyLane`.
 *   4. Optionally auto-fallback compatibility failures to `heavy` and memoize them.
 *   5. Merge results, reverse-deps, and unified multi-lane LCOV coverage.
 */
export async function runHybridSuite(runner, targets = [], options = {}) {
  const config = runner.config;
  const totalStart = performance.now();
  const overlay = options.overlay || null;
  const discovered = discoverTestFiles(targets, config, { overlay });
  const fallbackMemo = config.hybridFallback !== false ? loadHybridFallbackCache(config.cacheDir) : {};
  const { fast, heavy, routingReasons } = partitionTestFiles(discovered, config, fallbackMemo, { overlay });

  // Register all discovered test files (both fast and heavy) into the runner catalog for daemon/watch incremental lookup
  if (!overlay) {
    for (const entry of discovered) {
      runner.fileCatalog.set(entry.filePath, entry);
    }
  }

  let fastResult = null;
  let fastWallMs = 0;
  let heavyRes = { files: [], wallMs: 0, runner: 'none', coverage: null, coverageNote: null };

  const fastOptions = {
    ...options,
    runOverrides: { ...(options.runOverrides || {}), _skipThresholds: true },
  };

  const execFast = async () => {
    if (fast.length === 0) return null;
    const t0 = performance.now();
    const res = await runner.runDiscovered(fast, fastOptions);
    fastWallMs = performance.now() - t0;
    return res;
  };

  const execHeavy = async () => {
    if (heavy.length === 0) return { files: [], wallMs: 0, runner: 'none', coverage: null, coverageNote: null };
    return runHeavyLane(heavy, config);
  };

  if (config.hybridParallel && fast.length > 0 && heavy.length > 0) {
    [fastResult, heavyRes] = await Promise.all([execFast(), execHeavy()]);
  } else {
    fastResult = await execFast();
    heavyRes = await execHeavy();
  }

  let fastFiles = (fastResult?.files || []).map((f) => ({
    ...f,
    lane: 'fast',
    laneReason: fast.find((e) => e.filePath === f.filePath)?.laneReason || 'pure-js-ts',
  }));
  let heavyFiles = heavyRes.files || [];
  let fallbackCount = 0;
  let fallbackWallMs = 0;
  let fallbackCoverage = null;
  let heavyCoverageNote = heavyRes.coverageNote || null;

  // Dynamic auto-fallback for compatibility walls hit in fast lane
  if (config.hybridFallback !== false && fastFiles.length > 0) {
    const toFallback = [];
    const entryByPath = new Map(fast.map((e) => [e.filePath, e]));
    for (const f of fastFiles) {
      const reason = isCompatFallbackCandidate(f);
      if (reason) {
        const entry = entryByPath.get(f.filePath);
        if (entry) {
          toFallback.push({ ...entry, lane: 'heavy', laneReason: `auto-fallback:${reason}` });
          fallbackMemo[entry.relPath.replace(/\\/g, '/')] = reason;
        }
      }
    }

    if (toFallback.length > 0) {
      fallbackCount = toFallback.length;
      const fbRes = await runHeavyLane(toFallback, config);
      fallbackWallMs = fbRes.wallMs;
      fallbackCoverage = fbRes.coverage || null;
      if (!heavyCoverageNote && fbRes.coverageNote) heavyCoverageNote = fbRes.coverageNote;
      if (heavyRes.runner === 'none') heavyRes.runner = fbRes.runner;
      const fbPaths = new Set(toFallback.map((e) => e.filePath));
      fastFiles = fastFiles.filter((f) => !fbPaths.has(f.filePath));
      heavyFiles = [...heavyFiles, ...fbRes.files];
      saveHybridFallbackCache(config.cacheDir, fallbackMemo);
    }
  }

  // Register static reverse-dependencies for heavy-lane files so daemon/watch catches edits impacting heavy tests
  if (!overlay && heavyFiles.length > 0) {
    for (const hf of heavyFiles) {
      const staticDeps = scanStaticDeps(hf.filePath, config.rootDir, config.alias);
      hf.dependencies = staticDeps;
      for (const dep of staticDeps) {
        const absDep = path.resolve(dep);
        if (!runner.reverseDeps.has(absDep)) {
          runner.reverseDeps.set(absDep, new Set());
        }
        runner.reverseDeps.get(absDep).add(hf.filePath);
      }
    }
  }

  // Merge fast-lane V8 coverage + heavy-lane LCOV coverage into one unified report
  const covParts = [fastResult?.coverage, heavyRes.coverage, fallbackCoverage].filter(Boolean);
  const unifiedCoverage =
    covParts.length > 0 ? mergeCoverageReports(covParts, { rootDir: config.rootDir }) : null;

  const thresholdResult = config.coverage
    ? checkCoverageThresholds(unifiedCoverage, config.coverageThresholds)
    : null;

  let diffCoverage = null;
  if (config.coverage && config.coverageDiff) {
    const changedLines = collectGitChangedLines(config.rootDir, { since: config.since || null });
    const diffThreshold = typeof config.coverageDiff === 'number' ? config.coverageDiff : null;
    diffCoverage = computeDiffCoverage(unifiedCoverage, changedLines, {
      threshold: diffThreshold,
      since: config.since || null,
    });
  }

  const allFiles = [...fastFiles, ...heavyFiles].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const summary = summarizeResults(allFiles);
  const totalWallMs = Number((performance.now() - totalStart).toFixed(2));

  return {
    ok:
      summary.failedTests === 0 &&
      summary.failedFiles === 0 &&
      (!thresholdResult || thresholdResult.ok) &&
      (!diffCoverage || diffCoverage.ok),
    summary,
    files: allFiles,
    telemetry: fastResult?.telemetry || null,
    coverage: unifiedCoverage,
    ...(thresholdResult && thresholdResult.thresholds ? { coverageThresholds: thresholdResult } : {}),
    ...(diffCoverage ? { diffCoverage } : {}),
    config,
    hybrid: {
      enabled: true,
      heavyRunner: heavyRes.runner,
      fastFiles: fastFiles.length,
      heavyFiles: heavyFiles.length,
      fallbackFiles: fallbackCount,
      fastWallMs: Number(fastWallMs.toFixed(1)),
      heavyWallMs: Number((heavyRes.wallMs + fallbackWallMs).toFixed(1)),
      totalWallMs,
      routingReasons,
      ...(heavyCoverageNote ? { heavyCoverageNote } : {}),
    },
  };
}

function spawnCapture(cmd, args, { cwd, env, timeoutMs = 120000 }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

function normalizeVitestJson(parsed, heavyEntries, rootDir, execRes, runnerLabel = 'vitest') {
  const byAbs = new Map();
  if (parsed && Array.isArray(parsed.testResults)) {
    for (const tr of parsed.testResults) {
      byAbs.set(path.resolve(tr.name), tr);
    }
  }

  return heavyEntries.map((entry) => {
    const tr = byAbs.get(path.resolve(entry.filePath));
    if (!tr) {
      if (parsed && parsed.success === true && execRes.exitCode === 0 && !execRes.timedOut) {
        return {
          jobId: `heavy_${entry.relPath}`,
          isolateId: `heavy:${runnerLabel}`,
          filePath: entry.filePath,
          relPath: entry.relPath,
          isolationMode: 'heavy-lane',
          lane: 'heavy',
          laneReason: entry.laneReason || 'heavy',
          skippedByHeavyRunner: true,
          tests: [],
          fileError: null,
          console: [],
          dependencies: [entry.filePath],
          metrics: { wallTimeUs: 0, cpuTimeUs: 0, bootTimeUs: 0, compileTimeUs: 0, modulesLoaded: 0, contextsCreated: 0 },
        };
      }
      return {
        jobId: `heavy_${entry.relPath}`,
        isolateId: `heavy:${runnerLabel}`,
        filePath: entry.filePath,
        relPath: entry.relPath,
        isolationMode: 'heavy-lane',
        lane: 'heavy',
        laneReason: entry.laneReason || 'heavy',
        tests: [],
        fileError: {
          name: 'HeavyLaneError',
          code: 'ERR_HEAVY_RUNNER',
          message: execRes.timedOut
            ? `Heavy lane (${runnerLabel}) timed out`
            : `Heavy lane (${runnerLabel}) produced no JSON result (exit=${execRes.exitCode}): ${(execRes.stderr || execRes.stdout).slice(-300).trim()}`,
          stack: '',
        },
        console: [],
        dependencies: [entry.filePath],
        metrics: { wallTimeUs: 0, cpuTimeUs: 0, bootTimeUs: 0, compileTimeUs: 0, modulesLoaded: 0, contextsCreated: 0 },
      };
    }

    const wallMs = Math.max(0, (tr.endTime || 0) - (tr.startTime || 0));
    const tests = (tr.assertionResults || []).map((a) => {
      const status =
        a.status === 'passed'
          ? 'passed'
          : a.status === 'pending' || a.status === 'skipped'
            ? 'skipped'
            : a.status === 'todo'
              ? 'todo'
              : 'failed';
      return {
        name: a.title || a.fullName || 'test',
        fullName: a.fullName || a.title || 'test',
        status,
        wallTimeUs: (a.duration || 0) * 1000,
        cpuTimeUs: 0,
        error:
          status === 'failed'
            ? {
                name: 'AssertionError',
                message: (a.failureMessages || []).join('\n').slice(0, 1200) || 'Test failed in heavy lane',
                stack: '',
              }
            : null,
        diagnostics: [],
        console: [],
        leakedHandles: null,
      };
    });

    const fileError =
      tr.status === 'failed' && tests.every((t) => t.status !== 'failed')
        ? {
            name: 'HeavyLaneFileError',
            message: String(tr.message || `File failed to load in heavy lane (${runnerLabel})`).slice(0, 1200),
            stack: '',
          }
        : null;

    return {
      jobId: `heavy_${entry.relPath}`,
      isolateId: `heavy:${runnerLabel}`,
      filePath: entry.filePath,
      relPath: entry.relPath,
      isolationMode: 'heavy-lane',
      lane: 'heavy',
      laneReason: entry.laneReason || 'heavy',
      tests,
      fileError,
      console: [],
      dependencies: [entry.filePath],
      metrics: {
        wallTimeUs: wallMs * 1000,
        cpuTimeUs: 0,
        bootTimeUs: 0,
        compileTimeUs: 0,
        modulesLoaded: 0,
        contextsCreated: 0,
      },
    };
  });
}

function normalizeNodeTapOutput(execRes, heavyEntries, totalWallMs, config = {}) {
  const perFileWallUs = (totalWallMs * 1000) / Math.max(1, heavyEntries.length);
  const stdout = String(execRes.stdout || '');
  const testsMatch = stdout.match(/^#\s+tests\s+(\d+)/m);
  const failMatch = stdout.match(/^#\s+fail\s+(\d+)/m);
  const tapTests = testsMatch ? Number.parseInt(testsMatch[1], 10) : null;
  const tapFails = failMatch ? Number.parseInt(failMatch[1], 10) : 0;
  const hasTapNotOk = /^not ok\b/m.test(stdout);
  const emptyFail = tapTests === 0 && heavyEntries.length > 0 && !config.passWithNoTests;

  const ok = execRes.exitCode === 0 && !execRes.timedOut && tapFails === 0 && !hasTapNotOk && !emptyFail;
  const failMsg = emptyFail
    ? 'node --test executed 0 tests (pass --pass-with-no-tests to allow empty heavy-lane files)'
    : (execRes.stderr || stdout || 'node --test failed').slice(-800).trim();

  return heavyEntries.map((entry) => ({
    jobId: `heavy_${entry.relPath}`,
    isolateId: 'heavy:node-test',
    filePath: entry.filePath,
    relPath: entry.relPath,
    isolationMode: 'heavy-lane',
    lane: 'heavy',
    laneReason: entry.laneReason || 'heavy',
    tests: [
      {
        name: entry.relPath,
        fullName: `${entry.relPath} (node --test)`,
        status: ok ? 'passed' : 'failed',
        wallTimeUs: perFileWallUs,
        cpuTimeUs: 0,
        error: ok
          ? null
          : {
              name: 'HeavyLaneError',
              message: failMsg,
              stack: '',
            },
        diagnostics: [],
        console: [],
        leakedHandles: null,
      },
    ],
    fileError: null,
    console: [],
    dependencies: [entry.filePath],
    metrics: {
      wallTimeUs: perFileWallUs,
      cpuTimeUs: 0,
      bootTimeUs: 0,
      compileTimeUs: 0,
      modulesLoaded: 0,
      contextsCreated: 0,
    },
  }));
}
