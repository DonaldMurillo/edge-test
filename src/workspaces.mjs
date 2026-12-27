import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner, summarizeResults } from './coordinator/runner.mjs';
import { discoverProjectConfig } from './auto-config.mjs';
import { discoverTestFiles } from './discovery.mjs';
import { mergeCoverageReports, checkCoverageThresholds } from './coordinator/coverage.mjs';
import { assertSafeGitRef } from './daemon/daemon-server.mjs';

const ROOT_INVALIDATION_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'tsconfig.json',
]);

/**
 * Zero-dependency monorepo workspace discovery.
 * Supports `pnpm-workspace.yaml` and `package.json#workspaces` (array or `{ packages: [...] }`)
 * and computes the internal workspace dependency graph (`deps` & reverse `dependents`).
 */
export function discoverWorkspaces(rootDir) {
  const absRoot = path.resolve(rootDir || process.cwd());
  let patterns = [];
  let source = null;

  const pnpmYaml = path.join(absRoot, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpmYaml)) {
    patterns = parsePnpmWorkspaceYaml(fs.readFileSync(pnpmYaml, 'utf8'));
    if (patterns.length > 0) source = 'pnpm-workspace.yaml';
  }

  if (patterns.length === 0) {
    const pkgPath = path.join(absRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (Array.isArray(pkg.workspaces)) {
          patterns = pkg.workspaces;
          source = 'package.json#workspaces';
        } else if (Array.isArray(pkg.workspaces?.packages)) {
          patterns = pkg.workspaces.packages;
          source = 'package.json#workspaces.packages';
        }
      } catch {
        // ignore invalid package.json
      }
    }
  }

  if (patterns.length === 0) {
    return { rootDir: absRoot, source: null, packages: [] };
  }

  const includes = patterns.filter((p) => typeof p === 'string' && !p.startsWith('!'));
  const excludes = patterns
    .filter((p) => typeof p === 'string' && p.startsWith('!'))
    .map((p) => globToRegex(p.slice(1).replace(/\/+$/, '')));

  const dirSet = new Set();
  for (const inc of includes) {
    for (const dir of expandWorkspaceGlob(absRoot, inc)) {
      const rel = path.relative(absRoot, dir).replace(/\\/g, '/');
      if (excludes.some((re) => re.test(rel))) continue;
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        dirSet.add(dir);
      }
    }
  }

  const packages = [];
  const byName = new Map();

  for (const dir of Array.from(dirSet).sort()) {
    try {
      const pkgJson = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const relDir = path.relative(absRoot, dir).replace(/\\/g, '/');
      const name = pkgJson.name || relDir;
      const rawDeps = {
        ...(pkgJson.dependencies || {}),
        ...(pkgJson.devDependencies || {}),
        ...(pkgJson.peerDependencies || {}),
        ...(pkgJson.optionalDependencies || {}),
      };
      const entry = {
        name,
        dir,
        relDir,
        private: Boolean(pkgJson.private),
        rawDeps: Object.keys(rawDeps),
        internalDeps: [],
        dependents: [],
      };
      packages.push(entry);
      byName.set(name, entry);
    } catch {
      // ignore invalid package.json
    }
  }

  // Link internal workspace dependencies & reverse dependents
  for (const pkg of packages) {
    for (const depName of pkg.rawDeps) {
      const target = byName.get(depName);
      if (target && target.name !== pkg.name) {
        pkg.internalDeps.push(target.name);
        target.dependents.push(pkg.name);
      }
    }
    delete pkg.rawDeps;
  }

  return { rootDir: absRoot, source, packages };
}

/**
 * Resolve which workspace packages are affected by changed files (directly OR transitively
 * via internal workspace dependencies).
 */
export function resolveAffectedWorkspaces(workspaceInfo, { since = null, changedFiles = [] } = {}) {
  const { rootDir, packages } = workspaceInfo;
  if (packages.length === 0) return { affected: [], directlyChanged: [], changedFiles: [] };

  const relChanged = new Set();
  for (const f of changedFiles || []) {
    const rel = path.relative(rootDir, path.resolve(rootDir, f)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..')) relChanged.add(rel);
  }

  try {
    if (since) {
      const safe = assertSafeGitRef(since);
      const diff = execFileSync('git', ['diff', '--name-only', safe, '--'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const l of diff.split('\n')) {
        if (l.trim()) relChanged.add(l.trim().replace(/\\/g, '/'));
      }
    }
    if (relChanged.size === 0) {
      const status = execFileSync('git', ['status', '--porcelain'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const l of status.split('\n')) {
        if (l.length < 4) continue;
        const entry = l.slice(3).trim();
        const fp = (entry.includes(' -> ') ? entry.split(' -> ').pop() : entry).replace(/^"|"$/g, '');
        if (fp) relChanged.add(fp.replace(/\\/g, '/'));
      }
    }
  } catch {
    // non-git repo
  }

  const changedList = Array.from(relChanged);
  // Root config/lockfile change affects all packages
  if (changedList.some((rel) => !rel.includes('/') && ROOT_INVALIDATION_FILES.has(rel))) {
    return {
      affected: packages,
      directlyChanged: packages.map((p) => p.name),
      changedFiles: changedList,
      allAffectedReason: 'root-config-changed',
    };
  }

  const byName = new Map(packages.map((p) => [p.name, p]));
  const directSet = new Set();
  for (const rel of changedList) {
    for (const pkg of packages) {
      if (rel === pkg.relDir || rel.startsWith(`${pkg.relDir}/`)) {
        directSet.add(pkg.name);
      }
    }
  }

  // BFS transitive dependents
  const affectedNames = new Set(directSet);
  const queue = Array.from(directSet);
  while (queue.length > 0) {
    const curName = queue.shift();
    const cur = byName.get(curName);
    if (!cur) continue;
    for (const depName of cur.dependents) {
      if (!affectedNames.has(depName)) {
        affectedNames.add(depName);
        queue.push(depName);
      }
    }
  }

  const affected = packages.filter((p) => affectedNames.has(p.name));
  return {
    affected,
    directlyChanged: Array.from(directSet),
    changedFiles: changedList,
  };
}

/**
 * Execute all (or `--affected`) monorepo workspace packages inside ONE shared warm
 * V8 Isolate pool — booting isolates only once across the entire monorepo while
 * honoring each package's auto-discovered aliases, setupFiles, and DOM environment.
 */
export async function runWorkspaceSuite(targets = [], overrides = {}) {
  const totalStart = performance.now();
  const rootDir = path.resolve(overrides.rootDir || process.cwd());
  const wsInfo = discoverWorkspaces(rootDir);

  if (wsInfo.packages.length === 0) {
    throw new Error(`No monorepo workspaces found in "${rootDir}" (expected pnpm-workspace.yaml or package.json#workspaces).`);
  }

  let selected = wsInfo.packages;
  let affectedMeta = null;

  if (overrides.affected) {
    affectedMeta = resolveAffectedWorkspaces(wsInfo, {
      since: overrides.since || null,
      changedFiles: overrides.changedFiles || [],
    });
    selected = affectedMeta.affected;
  }

  if (Array.isArray(targets) && targets.length > 0) {
    const filterSet = new Set(targets.map((t) => t.replace(/\/+$/, '')));
    selected = selected.filter(
      (p) => filterSet.has(p.name) || filterSet.has(p.relDir) || filterSet.has(path.basename(p.relDir))
    );
  }

  if (selected.length === 0) {
    return {
      ok: true,
      summary: summarizeResults([]),
      files: [],
      telemetry: null,
      coverage: null,
      config: { rootDir, ...overrides },
      workspaces: {
        source: wsInfo.source,
        totalPackages: wsInfo.packages.length,
        selectedPackages: 0,
        affectedOnly: Boolean(overrides.affected),
        packages: [],
        totalWallMs: Number((performance.now() - totalStart).toFixed(1)),
      },
    };
  }

  // Merge workspace package aliases so cross-package imports resolve directly to source in the shared pool
  const workspaceAliases = {};
  for (const pkg of wsInfo.packages) {
    for (const cand of ['src/index.ts', 'src/index.tsx', 'src/index.mts', 'src/index.js', 'src/index.mjs']) {
      const fp = path.join(pkg.dir, cand);
      if (fs.existsSync(fp)) {
        workspaceAliases[pkg.name] = fp;
        break;
      }
    }
  }

  const runner = await createEdgeRunner({
    ...overrides,
    rootDir,
    alias: { ...workspaceAliases, ...(overrides.alias || {}) },
  });

  const packageReports = [];
  const allFiles = [];
  const covParts = [];

  try {
    await runner.start();

    for (const pkg of selected) {
      const pkgStart = performance.now();
      const pkgAuto = discoverProjectConfig(pkg.dir);
      const pkgTargets =
        pkgAuto.targets.length > 0
          ? pkgAuto.targets.map((t) => path.join(pkg.relDir, t))
          : [pkg.relDir];

      const discovered = discoverTestFiles(pkgTargets, {
        ...runner.config,
        exclude: Array.from(new Set([...(runner.config.exclude || []), ...pkgAuto.exclude])),
      });

      if (discovered.length === 0) {
        packageReports.push({
          name: pkg.name,
          relDir: pkg.relDir,
          files: 0,
          passedTests: 0,
          failedTests: 0,
          wallMs: Number((performance.now() - pkgStart).toFixed(1)),
          ok: true,
        });
        continue;
      }

      // Attach per-package environment, setupFiles, and aliases onto each entry's directives
      const pkgSetupAbs = pkgAuto.setupFiles.map((sf) => path.resolve(pkg.dir, sf));
      const pkgAlias = { ...workspaceAliases, ...pkgAuto.alias, ...(runner.config.alias || {}) };
      const annotated = discovered.map((entry) => ({
        ...entry,
        directives: {
          ...(pkgAuto.environment ? { environment: pkgAuto.environment } : {}),
          ...(pkgSetupAbs.length > 0 ? { setupFiles: pkgSetupAbs } : {}),
          alias: pkgAlias,
          ...(entry.directives || {}),
        },
      }));

      const res = await runner.runDiscovered(annotated, {
        runOverrides: { _skipThresholds: true },
      });

      allFiles.push(...(res.files || []));
      if (res.coverage) covParts.push(res.coverage);

      packageReports.push({
        name: pkg.name,
        relDir: pkg.relDir,
        files: res.summary.totalFiles,
        passedTests: res.summary.passedTests,
        failedTests: res.summary.failedTests,
        wallMs: Number((performance.now() - pkgStart).toFixed(1)),
        ok: res.ok,
      });
    }

    const unifiedCoverage = covParts.length > 0 ? mergeCoverageReports(covParts, { rootDir }) : null;
    const thresholdResult = runner.config.coverage
      ? checkCoverageThresholds(unifiedCoverage, runner.config.coverageThresholds)
      : null;

    const summary = summarizeResults(allFiles);
    const totalWallMs = Number((performance.now() - totalStart).toFixed(1));

    return {
      ok:
        summary.failedTests === 0 &&
        summary.failedFiles === 0 &&
        (!thresholdResult || thresholdResult.ok),
      summary,
      files: allFiles,
      telemetry: runner.telemetry?.finish ? runner.telemetry.finish() : null,
      coverage: unifiedCoverage,
      ...(thresholdResult && thresholdResult.thresholds ? { coverageThresholds: thresholdResult } : {}),
      config: runner.config,
      workspaces: {
        source: wsInfo.source,
        totalPackages: wsInfo.packages.length,
        selectedPackages: selected.length,
        affectedOnly: Boolean(overrides.affected),
        ...(affectedMeta ? { directlyChanged: affectedMeta.directlyChanged } : {}),
        packages: packageReports,
        totalWallMs,
      },
    };
  } finally {
    await runner.close();
  }
}

function parsePnpmWorkspaceYaml(raw) {
  const out = [];
  let inPackages = false;
  for (const line of raw.split(/\r?\n/)) {
    const stripped = line.replace(/#.*$/, '');
    if (/^\s*packages\s*:\s*$/.test(stripped)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (/^\S/.test(stripped) && stripped.trim().length > 0) {
        inPackages = false;
        continue;
      }
      const m = stripped.match(/^\s*-\s+['"]?([^'"]+)['"]?\s*$/);
      if (m && m[1].trim()) out.push(m[1].trim());
    }
  }
  return out;
}

function expandWorkspaceGlob(rootDir, pattern) {
  const clean = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean.includes('*')) {
    const abs = path.resolve(rootDir, clean);
    return fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? [abs] : [];
  }

  const results = [];
  const parts = clean.split('/');
  const walk = (dir, idx) => {
    if (idx >= parts.length) {
      results.push(dir);
      return;
    }
    const seg = parts[idx];
    if (seg === '**') {
      walk(dir, idx + 1);
      for (const ent of safeReaddir(dir)) {
        if (!ent.isDirectory() || ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
        walk(path.join(dir, ent.name), idx);
      }
      return;
    }
    const re = globToRegex(seg);
    for (const ent of safeReaddir(dir)) {
      if (!ent.isDirectory() || ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      if (re.test(ent.name)) {
        walk(path.join(dir, ent.name), idx + 1);
      }
    }
  };
  walk(rootDir, 0);
  return results;
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function globToRegex(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}
