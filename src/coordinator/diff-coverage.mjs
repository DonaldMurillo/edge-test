import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Zero-dependency parser for `git diff -U0` output.
 * Returns `Map<relPath, Set<lineNum1Based>>` of all added or modified lines.
 */
export function parseUnifiedDiffChangedLines(diffText) {
  const map = new Map();
  if (!diffText || typeof diffText !== 'string') return map;

  let currentFile = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = null;
        continue;
      }
      currentFile = target.startsWith('b/') ? target.slice(2) : target;
      currentFile = currentFile.replace(/^"|"$/g, '').replace(/\\/g, '/');
      if (!map.has(currentFile)) map.set(currentFile, new Set());
      continue;
    }
    if (!currentFile || !line.startsWith('@@ ')) continue;
    const m = line.match(/\+(\d+)(?:,(\d+))?/);
    if (!m) continue;
    const start = Number.parseInt(m[1], 10);
    const count = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
    if (!Number.isInteger(start) || !Number.isInteger(count) || count <= 0) continue;
    const set = map.get(currentFile);
    for (let ln = start; ln < start + count; ln += 1) {
      set.add(ln);
    }
  }
  return map;
}

/**
 * Collect added/modified line numbers from git diff (`since` ref or working tree)
 * plus all lines of newly created untracked files.
 */
export function collectGitChangedLines(rootDir, { since = null } = {}) {
  const absRoot = path.resolve(rootDir || process.cwd());
  if (since && (typeof since !== 'string' || since.startsWith('-') || /[\s\0\r\n]/.test(since))) {
    throw new Error(`Unsafe git ref rejected for diff coverage: "${since}"`);
  }

  let combined = new Map();
  try {
    const diffArgs = since ? ['diff', '-U0', since, '--'] : ['diff', '-U0', '--'];
    const diffOut = execFileSync('git', diffArgs, {
      cwd: absRoot,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    combined = parseUnifiedDiffChangedLines(diffOut);

    // Also include staged changes when comparing working tree without explicit `since`
    if (!since) {
      const stagedOut = execFileSync('git', ['diff', '-U0', '--cached', '--'], {
        cwd: absRoot,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const staged = parseUnifiedDiffChangedLines(stagedOut);
      for (const [f, set] of staged) {
        if (!combined.has(f)) combined.set(f, new Set());
        for (const ln of set) combined.get(f).add(ln);
      }
    }

    // Include untracked newly added source files (every line is newly introduced!)
    const untrackedOut = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: absRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const raw of untrackedOut.split(/\r?\n/)) {
      const rel = raw.trim().replace(/\\/g, '/');
      if (!rel || !/\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/.test(rel)) continue;
      const abs = path.resolve(absRoot, rel);
      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
        const lineCount = fs.readFileSync(abs, 'utf8').split('\n').length;
        const set = combined.get(rel) || new Set();
        for (let ln = 1; ln <= lineCount; ln += 1) set.add(ln);
        combined.set(rel, set);
      } catch {
        // ignore unreadable untracked file
      }
    }
  } catch {
    // Non-git directory or git unavailable -> return empty map
  }
  return combined;
}

/**
 * Intersect a coverage report (fast-lane V8 or unified hybrid LCOV) with changed PR lines,
 * producing exact per-file and overall diff coverage plus optional CI threshold validation.
 */
export function computeDiffCoverage(coverage, changedLinesMap, { threshold = null, since = null } = {}) {
  const files = [];
  let totalLines = 0;
  let coveredLines = 0;

  const covByFile = new Map();
  for (const f of coverage?.files || []) {
    covByFile.set(String(f.file || '').replace(/\\/g, '/'), f);
  }

  for (const [relPath, lineSet] of Array.from(changedLinesMap.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    if (!lineSet || lineSet.size === 0) continue;
    const covEntry = covByFile.get(relPath);
    if (!covEntry) continue;

    const lineHits = covEntry._lineHits || [];
    let fileTotal = 0;
    let fileCovered = 0;
    const uncovered = [];
    for (const [ln, hits] of lineHits) {
      if (!lineSet.has(ln)) continue;
      fileTotal += 1;
      if (hits > 0) fileCovered += 1;
      else uncovered.push(ln);
    }
    if (fileTotal === 0) continue;

    totalLines += fileTotal;
    coveredLines += fileCovered;
    files.push({
      file: relPath,
      lines: {
        total: fileTotal,
        covered: fileCovered,
        pct: pct(fileCovered, fileTotal),
      },
      uncoveredLines: compressRanges(uncovered),
    });
  }

  const overallPct = pct(coveredLines, totalLines);
  const hasThreshold = typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0;
  const ok = !hasThreshold || totalLines === 0 || overallPct >= threshold;

  return {
    ok,
    since: since || 'working-tree',
    threshold: hasThreshold ? threshold : null,
    summary: {
      files: files.length,
      lines: {
        total: totalLines,
        covered: coveredLines,
        pct: overallPct,
      },
    },
    files,
    failureMessage: ok
      ? null
      : `Diff coverage threshold (${threshold}%) not met: ${overallPct.toFixed(2)}% (${coveredLines}/${totalLines} changed lines covered)`,
  };
}

function compressRanges(nums) {
  if (nums.length === 0) return [];
  const sorted = [...nums].sort((a, b) => a - b);
  const ranges = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = sorted[i];
      prev = sorted[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges;
}

function pct(covered, total) {
  if (total === 0) return 100;
  return Number(((covered / total) * 100).toFixed(2));
}
