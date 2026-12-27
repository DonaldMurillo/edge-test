import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * V8 Inspector Precise Block Coverage Aggregator.
 *
 * Merges `Profiler.takePreciseCoverage` script reports across all V8 Isolates
 * (including recycled & cordon isolates) and maps byte-offset block counts to
 * accurate line, function, and branch coverage per project source file.
 */
export function aggregateCoverage(rawScripts, { rootDir, excludeTests = true } = {}) {
  const absRoot = path.resolve(rootDir);
  /** @type {Map<string, Array<object>>} */
  const byFile = new Map();

  for (const script of rawScripts || []) {
    if (!script?.url) continue;
    let filePath;
    if (script.url.startsWith('file://')) {
      try {
        filePath = fileURLToPath(script.url);
      } catch {
        continue;
      }
    } else if (path.isAbsolute(script.url)) {
      filePath = script.url;
    } else {
      continue;
    }
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(absRoot + path.sep)) continue;
    if (resolved.includes(`${path.sep}node_modules${path.sep}`)) continue;
    if (excludeTests && /\.(test|spec)\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/.test(resolved)) continue;
    if (!fs.existsSync(resolved)) continue;

    if (!byFile.has(resolved)) byFile.set(resolved, []);
    byFile.get(resolved).push(script);
  }

  const files = [];
  let totalLines = 0;
  let coveredLines = 0;
  let totalFuncs = 0;
  let coveredFuncs = 0;
  let totalBranches = 0;
  let coveredBranches = 0;

  for (const [filePath, scriptList] of Array.from(byFile.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const source = fs.readFileSync(filePath, 'utf8');
    const lineStarts = computeLineStarts(source);
    const totalLineCount = lineStarts.length;

    // Build character-level hit array (0 = not executable/unhit, >0 = hit, -1 = explicitly uncovered branch)
    // Start with line states: null = non-code/whitespace, 0 = uncovered, >0 = covered
    const lineHit = new Map(); // lineNum (1-based) -> max count
    const funcSeen = new Map(); // startOffset:endOffset -> max count
    const branchSeen = new Map(); // startOffset:endOffset -> max count

    for (const script of scriptList) {
      const allRanges = [];
      for (const fn of script.functions || []) {
        const ranges = fn.ranges || [];
        if (ranges.length === 0) continue;

        const rootRange = ranges[0];
        const fnKey = `${rootRange.startOffset}:${rootRange.endOffset}`;
        funcSeen.set(fnKey, Math.max(funcSeen.get(fnKey) || 0, rootRange.count));

        // Track nested block ranges as branches
        if (fn.isBlockCoverage && ranges.length > 1) {
          for (let i = 1; i < ranges.length; i += 1) {
            const r = ranges[i];
            const bKey = `${r.startOffset}:${r.endOffset}`;
            branchSeen.set(bKey, Math.max(branchSeen.get(bKey) || 0, r.count));
          }
        }

        for (const r of ranges) {
          allRanges.push(r);
        }
      }

      // Paint outermost ranges first, then narrower inner functions & blocks override
      allRanges.sort((a, b) => {
        const spanDiff = (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset);
        if (spanDiff !== 0) return spanDiff;
        return a.startOffset - b.startOffset;
      });

      const scriptLineCounts = new Map();
      for (const r of allRanges) {
        if (r.endOffset <= r.startOffset) continue;
        const startLine = offsetToLine(lineStarts, r.startOffset);
        const endLine = offsetToLine(lineStarts, Math.max(r.startOffset, r.endOffset - 1));
        for (let ln = startLine; ln <= endLine; ln += 1) {
          scriptLineCounts.set(ln, r.count);
        }
      }

      // Merge across multiple isolates/contexts with Math.max
      for (const [ln, cnt] of scriptLineCounts) {
        const prev = lineHit.get(ln);
        lineHit.set(ln, prev === undefined ? cnt : Math.max(prev, cnt));
      }
    }

    // Filter out pure blank / comment-only lines from line totals
    const sourceLines = source.split('\n');
    let fileLinesTotal = 0;
    let fileLinesCovered = 0;
    const uncoveredLineNums = [];
    const lineHitPairs = [];

    for (let ln = 1; ln <= totalLineCount; ln += 1) {
      if (!lineHit.has(ln)) continue;
      const trimmed = (sourceLines[ln - 1] || '').trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed === '}' || trimmed === '};' || trimmed === '});') {
        continue;
      }
      fileLinesTotal += 1;
      const hits = lineHit.get(ln);
      lineHitPairs.push([ln, hits]);
      if (hits > 0) {
        fileLinesCovered += 1;
      } else {
        uncoveredLineNums.push(ln);
      }
    }

    const fileFuncsTotal = funcSeen.size;
    const fileFuncsCovered = Array.from(funcSeen.values()).filter((c) => c > 0).length;
    const fileBranchesTotal = branchSeen.size;
    const fileBranchesCovered = Array.from(branchSeen.values()).filter((c) => c > 0).length;

    totalLines += fileLinesTotal;
    coveredLines += fileLinesCovered;
    totalFuncs += fileFuncsTotal;
    coveredFuncs += fileFuncsCovered;
    totalBranches += fileBranchesTotal;
    coveredBranches += fileBranchesCovered;

    const entry = {
      file: path.relative(absRoot, filePath),
      filePath,
      lines: {
        total: fileLinesTotal,
        covered: fileLinesCovered,
        pct: pct(fileLinesCovered, fileLinesTotal),
      },
      functions: {
        total: fileFuncsTotal,
        covered: fileFuncsCovered,
        pct: pct(fileFuncsCovered, fileFuncsTotal),
      },
      branches: {
        total: fileBranchesTotal,
        covered: fileBranchesCovered,
        pct: pct(fileBranchesCovered, fileBranchesTotal),
      },
      uncoveredLines: compressRanges(uncoveredLineNums),
    };
    Object.defineProperty(entry, '_lineHits', { value: lineHitPairs, enumerable: false });
    files.push(entry);
  }

  return {
    summary: {
      files: files.length,
      lines: { total: totalLines, covered: coveredLines, pct: pct(coveredLines, totalLines) },
      functions: { total: totalFuncs, covered: coveredFuncs, pct: pct(coveredFuncs, totalFuncs) },
      branches: { total: totalBranches, covered: coveredBranches, pct: pct(coveredBranches, totalBranches) },
    },
    files,
  };
}

/**
 * Format an aggregated V8 coverage report as standard LCOV (`lcov.info`)
 * compatible with Codecov, Coveralls, SonarQube, and IDE coverage gutters.
 */
export function formatLcovReport(coverage) {
  if (!coverage?.files) return '';
  const out = [];
  for (const f of coverage.files) {
    out.push('TN:');
    out.push(`SF:${f.file}`);
    out.push(`FNF:${f.functions?.total || 0}`);
    out.push(`FNH:${f.functions?.covered || 0}`);
    for (const [ln, hits] of f._lineHits || []) {
      out.push(`DA:${ln},${hits}`);
    }
    out.push(`LF:${f.lines?.total || 0}`);
    out.push(`LH:${f.lines?.covered || 0}`);
    out.push(`BRF:${f.branches?.total || 0}`);
    out.push(`BRH:${f.branches?.covered || 0}`);
    out.push('end_of_record');
  }
  return out.join('\n') + (out.length > 0 ? '\n' : '');
}

function computeLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function compressRanges(nums) {
  if (nums.length === 0) return [];
  const ranges = [];
  let start = nums[0];
  let prev = nums[0];
  for (let i = 1; i < nums.length; i += 1) {
    if (nums[i] === prev + 1) {
      prev = nums[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = nums[i];
      prev = nums[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges;
}

function pct(covered, total) {
  if (total === 0) return 100;
  return Number(((covered / total) * 100).toFixed(2));
}
