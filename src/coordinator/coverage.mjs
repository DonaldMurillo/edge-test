import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSource } from '../compiler/transformer.mjs';

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < VLQ_CHARS.length; i += 1) {
  VLQ_LOOKUP[VLQ_CHARS.charCodeAt(i)] = i;
}

/**
 * Zero-dependency SourceMap v3 VLQ decoder returning a Map<compiledLine1Based, originalLine1Based>.
 */
export function decodeSourceMapLineTable(mapJsonOrObj) {
  if (!mapJsonOrObj) return null;
  let parsed;
  try {
    parsed = typeof mapJsonOrObj === 'string' ? JSON.parse(mapJsonOrObj) : mapJsonOrObj;
  } catch {
    return null;
  }
  const mappings = parsed?.mappings;
  if (typeof mappings !== 'string' || mappings.length === 0) return null;

  const lineMap = new Map();
  let genLine = 1;
  let origLine = 0; // 0-based cumulative in SourceMap v3
  let i = 0;
  const len = mappings.length;

  const readVlq = () => {
    let result = 0;
    let shift = 0;
    while (i < len) {
      const code = mappings.charCodeAt(i++);
      const digit = code < 128 ? VLQ_LOOKUP[code] : -1;
      if (digit === -1) break;
      result += (digit & 31) << shift;
      shift += 5;
      if ((digit & 32) === 0) {
        const neg = (result & 1) === 1;
        const val = result >> 1;
        return neg ? -val : val;
      }
    }
    return 0;
  };

  while (i < len) {
    const ch = mappings.charCodeAt(i);
    if (ch === 59) {
      // ';' -> next generated line
      genLine += 1;
      i += 1;
      continue;
    }
    if (ch === 44) {
      // ',' -> next segment
      i += 1;
      continue;
    }
    // Field 0: generated column
    readVlq();
    if (i >= len || mappings.charCodeAt(i) === 44 || mappings.charCodeAt(i) === 59) continue;
    // Field 1: source index
    readVlq();
    if (i >= len || mappings.charCodeAt(i) === 44 || mappings.charCodeAt(i) === 59) continue;
    // Field 2: original line delta
    origLine += readVlq();
    if (!lineMap.has(genLine) && origLine >= 0) {
      lineMap.set(genLine, origLine + 1);
    }
    if (i >= len || mappings.charCodeAt(i) === 44 || mappings.charCodeAt(i) === 59) continue;
    // Field 3: original column
    readVlq();
    if (i >= len || mappings.charCodeAt(i) === 44 || mappings.charCodeAt(i) === 59) continue;
    // Field 4: optional name index
    readVlq();
  }

  return lineMap.size > 0 ? lineMap : null;
}

/**
 * V8 Inspector Precise Block Coverage Aggregator.
 *
 * Merges `Profiler.takePreciseCoverage` script reports across all V8 Isolates
 * (including recycled & cordon isolates), lazily remaps transpiled `.tsx`/`.jsx`/`.ts`
 * byte offsets via SourceMap v3 VLQ tables, and computes line, function, and branch coverage.
 */
export function aggregateCoverage(rawScripts, { rootDir, excludeTests = true, transformOptions = null } = {}) {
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
    const origLineStarts = computeLineStarts(source);
    const totalLineCount = origLineStarts.length;

    // Lazily obtain SourceMap v3 line remapping only for transpiled files (.tsx/.jsx or esbuild-transformed .ts)
    let offsetLineStarts = origLineStarts;
    let compiledToOrigLine = null;
    if (transformOptions && transformOptions.transpiler && transformOptions.transpiler !== 'native') {
      const ext = path.extname(filePath).toLowerCase();
      const needsMap =
        ext === '.tsx' ||
        ext === '.jsx' ||
        ((ext === '.ts' || ext === '.mts' || ext === '.cts') && transformOptions.transpiler === 'esbuild');
      if (needsMap) {
        try {
          const compiled = transformSource(filePath, source, {
            ...transformOptions,
            rootDir: absRoot,
            sourcemap: true,
          });
          if (compiled?.sourceMap) {
            const decoded = decodeSourceMapLineTable(compiled.sourceMap);
            if (decoded) {
              offsetLineStarts = computeLineStarts(compiled.code);
              compiledToOrigLine = decoded;
            }
          }
        } catch {
          // Fall back to direct source line offsets
        }
      }
    }

    const lineHit = new Map(); // origLineNum (1-based) -> max count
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

      const scriptCompiledCounts = new Map();
      for (const r of allRanges) {
        if (r.endOffset <= r.startOffset) continue;
        const startLine = offsetToLine(offsetLineStarts, r.startOffset);
        const endLine = offsetToLine(offsetLineStarts, Math.max(r.startOffset, r.endOffset - 1));
        for (let ln = startLine; ln <= endLine; ln += 1) {
          scriptCompiledCounts.set(ln, r.count);
        }
      }

      const scriptLineCounts = compiledToOrigLine ? new Map() : scriptCompiledCounts;
      if (compiledToOrigLine) {
        for (const [compLn, cnt] of scriptCompiledCounts) {
          const mapped = compiledToOrigLine.get(compLn);
          if (mapped !== undefined && mapped >= 1 && mapped <= totalLineCount) {
            const prevMapped = scriptLineCounts.get(mapped);
            scriptLineCounts.set(mapped, prevMapped === undefined ? cnt : Math.max(prevMapped, cnt));
          }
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
      file: path.relative(absRoot, filePath).replace(/\\/g, '/'),
      filePath,
      sourceMapped: Boolean(compiledToOrigLine),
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
    lanes: ['fast'],
    files,
  };
}

/**
 * Zero-dependency LCOV (`lcov.info`) parser that converts heavy-lane coverage
 * output (Vitest `@vitest/coverage-v8`/`istanbul`, Jest `--coverage`, etc.)
 * into the exact `edge-test` coverage report shape for lossless multi-lane merging.
 */
export function parseLcovReport(lcovText, { rootDir = process.cwd(), excludeTests = true, lane = 'heavy' } = {}) {
  const absRoot = path.resolve(rootDir);
  if (!lcovText || typeof lcovText !== 'string') {
    return emptyCoverageReport(lane ? [lane] : []);
  }

  const byFile = new Map();
  let current = null;

  const flushRecord = () => {
    if (!current || !current.sf) {
      current = null;
      return;
    }
    const rawSf = current.sf.trim();
    const absPath = path.isAbsolute(rawSf) ? path.resolve(rawSf) : path.resolve(absRoot, rawSf);
    const relPath = path.relative(absRoot, absPath).replace(/\\/g, '/');

    const skip =
      relPath.startsWith('..') ||
      absPath.includes(`${path.sep}node_modules${path.sep}`) ||
      (excludeTests && /\.(test|spec)\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/.test(absPath));

    if (!skip) {
      let acc = byFile.get(relPath);
      if (!acc) {
        acc = {
          file: relPath,
          filePath: absPath,
          lineHits: new Map(),
          fnHits: new Map(),
          fnf: 0,
          fnh: 0,
          branchHits: new Map(),
          brf: 0,
          brh: 0,
        };
        byFile.set(relPath, acc);
      }
      for (const [ln, hits] of current.lineHits) {
        acc.lineHits.set(ln, (acc.lineHits.get(ln) || 0) + hits);
      }
      for (const [fnName, hits] of current.fnHits) {
        acc.fnHits.set(fnName, (acc.fnHits.get(fnName) || 0) + hits);
      }
      if (current.fnHits.size === 0) {
        acc.fnf = Math.max(acc.fnf, current.fnf);
        acc.fnh = Math.max(acc.fnh, current.fnh);
      }
      for (const [bKey, hits] of current.branchHits) {
        acc.branchHits.set(bKey, (acc.branchHits.get(bKey) || 0) + hits);
      }
      if (current.branchHits.size === 0) {
        acc.brf = Math.max(acc.brf, current.brf);
        acc.brh = Math.max(acc.brh, current.brh);
      }
    }
    current = null;
  };

  for (const rawLine of lcovText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === 'end_of_record') {
      flushRecord();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const tag = line.slice(0, colon);
    const val = line.slice(colon + 1);

    if (tag === 'SF') {
      if (current) flushRecord();
      current = {
        sf: val,
        lineHits: new Map(),
        fnHits: new Map(),
        fnf: 0,
        fnh: 0,
        branchHits: new Map(),
        brf: 0,
        brh: 0,
      };
      continue;
    }
    if (!current) continue;

    if (tag === 'DA') {
      const parts = val.split(',');
      const ln = Number.parseInt(parts[0], 10);
      const hits = Number.parseInt(parts[1], 10);
      if (Number.isInteger(ln) && ln > 0 && Number.isFinite(hits)) {
        current.lineHits.set(ln, (current.lineHits.get(ln) || 0) + Math.max(0, hits));
      }
    } else if (tag === 'FN') {
      const comma = val.indexOf(',');
      if (comma >= 0) {
        const name = val.slice(comma + 1);
        if (name && !current.fnHits.has(name)) current.fnHits.set(name, 0);
      }
    } else if (tag === 'FNDA') {
      const comma = val.indexOf(',');
      if (comma >= 0) {
        const hits = Number.parseInt(val.slice(0, comma), 10);
        const name = val.slice(comma + 1);
        if (name && Number.isFinite(hits)) {
          current.fnHits.set(name, (current.fnHits.get(name) || 0) + Math.max(0, hits));
        }
      }
    } else if (tag === 'FNF') {
      const n = Number.parseInt(val, 10);
      if (Number.isFinite(n)) current.fnf = Math.max(0, n);
    } else if (tag === 'FNH') {
      const n = Number.parseInt(val, 10);
      if (Number.isFinite(n)) current.fnh = Math.max(0, n);
    } else if (tag === 'BRDA') {
      const parts = val.split(',');
      if (parts.length >= 4) {
        const key = `${parts[0]}:${parts[1]}:${parts[2]}`;
        const hits = parts[3] === '-' ? 0 : Math.max(0, Number.parseInt(parts[3], 10) || 0);
        current.branchHits.set(key, (current.branchHits.get(key) || 0) + hits);
      }
    } else if (tag === 'BRF') {
      const n = Number.parseInt(val, 10);
      if (Number.isFinite(n)) current.brf = Math.max(0, n);
    } else if (tag === 'BRH') {
      const n = Number.parseInt(val, 10);
      if (Number.isFinite(n)) current.brh = Math.max(0, n);
    }
  }
  if (current) flushRecord();

  const files = [];
  let totalLines = 0;
  let coveredLines = 0;
  let totalFuncs = 0;
  let coveredFuncs = 0;
  let totalBranches = 0;
  let coveredBranches = 0;

  for (const [, acc] of Array.from(byFile.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const sortedLines = Array.from(acc.lineHits.entries()).sort(([a], [b]) => a - b);
    const fLinesTotal = sortedLines.length;
    let fLinesCov = 0;
    const uncov = [];
    for (const [ln, hits] of sortedLines) {
      if (hits > 0) fLinesCov += 1;
      else uncov.push(ln);
    }

    const fFuncsTotal = acc.fnHits.size > 0 ? acc.fnHits.size : acc.fnf;
    const fFuncsCov =
      acc.fnHits.size > 0
        ? Array.from(acc.fnHits.values()).filter((h) => h > 0).length
        : Math.min(fFuncsTotal, acc.fnh);

    const fBranchesTotal = acc.branchHits.size > 0 ? acc.branchHits.size : acc.brf;
    const fBranchesCov =
      acc.branchHits.size > 0
        ? Array.from(acc.branchHits.values()).filter((h) => h > 0).length
        : Math.min(fBranchesTotal, acc.brh);

    totalLines += fLinesTotal;
    coveredLines += fLinesCov;
    totalFuncs += fFuncsTotal;
    coveredFuncs += fFuncsCov;
    totalBranches += fBranchesTotal;
    coveredBranches += fBranchesCov;

    const entry = {
      file: acc.file,
      filePath: acc.filePath,
      sourceMapped: true,
      lines: { total: fLinesTotal, covered: fLinesCov, pct: pct(fLinesCov, fLinesTotal) },
      functions: { total: fFuncsTotal, covered: fFuncsCov, pct: pct(fFuncsCov, fFuncsTotal) },
      branches: { total: fBranchesTotal, covered: fBranchesCov, pct: pct(fBranchesCov, fBranchesTotal) },
      uncoveredLines: compressRanges(uncov),
    };
    Object.defineProperty(entry, '_lineHits', { value: sortedLines, enumerable: false });
    if (acc.fnHits.size > 0) {
      Object.defineProperty(entry, '_fnHits', { value: Array.from(acc.fnHits.entries()), enumerable: false });
    }
    if (acc.branchHits.size > 0) {
      Object.defineProperty(entry, '_branchHits', { value: Array.from(acc.branchHits.entries()), enumerable: false });
    }
    files.push(entry);
  }

  return {
    summary: {
      files: files.length,
      lines: { total: totalLines, covered: coveredLines, pct: pct(coveredLines, totalLines) },
      functions: { total: totalFuncs, covered: coveredFuncs, pct: pct(coveredFuncs, totalFuncs) },
      branches: { total: totalBranches, covered: coveredBranches, pct: pct(coveredBranches, totalBranches) },
    },
    lanes: lane ? [lane] : [],
    files,
  };
}

/**
 * Merge multiple coverage reports (e.g. fast-lane V8 Precise Coverage + heavy-lane
 * Vitest/Jest LCOV) into a single unified coverage summary and `lcov.info`-ready model.
 */
export function mergeCoverageReports(reports = [], { rootDir = process.cwd() } = {}) {
  const valid = (reports || []).filter((r) => r && Array.isArray(r.files));
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];

  const absRoot = path.resolve(rootDir);
  const laneSet = new Set();
  const byFile = new Map();

  for (const report of valid) {
    for (const l of report.lanes || []) laneSet.add(l);
    for (const f of report.files) {
      const key = String(f.file || '').replace(/\\/g, '/');
      if (!key) continue;
      let acc = byFile.get(key);
      if (!acc) {
        acc = {
          file: key,
          filePath: f.filePath || path.resolve(absRoot, key),
          sourceMapped: Boolean(f.sourceMapped),
          lineHits: new Map(),
          fnHits: null,
          fnHasMap: true,
          fnTotalFallback: 0,
          fnCovFallback: 0,
          branchHits: null,
          branchHasMap: true,
          brTotalFallback: 0,
          brCovFallback: 0,
        };
        byFile.set(key, acc);
      } else {
        acc.sourceMapped = acc.sourceMapped || Boolean(f.sourceMapped);
      }

      // Lines: sum hits per line across lanes (any line executed in either lane is covered)
      for (const [ln, hits] of f._lineHits || []) {
        acc.lineHits.set(ln, (acc.lineHits.get(ln) || 0) + Math.max(0, hits));
      }

      // Functions: exact key merge when both lanes provide _fnHits, otherwise conservative union bound
      if (acc.fnHasMap && Array.isArray(f._fnHits) && f._fnHits.length > 0) {
        if (!acc.fnHits) acc.fnHits = new Map();
        for (const [name, hits] of f._fnHits) {
          acc.fnHits.set(name, (acc.fnHits.get(name) || 0) + Math.max(0, hits));
        }
      } else {
        acc.fnHasMap = false;
        acc.fnTotalFallback = Math.max(acc.fnTotalFallback, f.functions?.total || 0);
        acc.fnCovFallback = Math.max(acc.fnCovFallback, f.functions?.covered || 0);
      }

      // Branches: exact key merge when both lanes provide _branchHits, otherwise conservative union bound
      if (acc.branchHasMap && Array.isArray(f._branchHits) && f._branchHits.length > 0) {
        if (!acc.branchHits) acc.branchHits = new Map();
        for (const [bKey, hits] of f._branchHits) {
          acc.branchHits.set(bKey, (acc.branchHits.get(bKey) || 0) + Math.max(0, hits));
        }
      } else {
        acc.branchHasMap = false;
        acc.brTotalFallback = Math.max(acc.brTotalFallback, f.branches?.total || 0);
        acc.brCovFallback = Math.max(acc.brCovFallback, f.branches?.covered || 0);
      }
    }
  }

  const files = [];
  let totalLines = 0;
  let coveredLines = 0;
  let totalFuncs = 0;
  let coveredFuncs = 0;
  let totalBranches = 0;
  let coveredBranches = 0;

  for (const [, acc] of Array.from(byFile.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const sortedLines = Array.from(acc.lineHits.entries()).sort(([a], [b]) => a - b);
    const fLinesTotal = sortedLines.length;
    let fLinesCov = 0;
    const uncov = [];
    for (const [ln, hits] of sortedLines) {
      if (hits > 0) fLinesCov += 1;
      else uncov.push(ln);
    }

    const useFnMap = acc.fnHasMap && acc.fnHits && acc.fnHits.size > 0;
    const fFuncsTotal = useFnMap ? acc.fnHits.size : acc.fnTotalFallback;
    const fFuncsCov = useFnMap
      ? Array.from(acc.fnHits.values()).filter((h) => h > 0).length
      : Math.min(fFuncsTotal, acc.fnCovFallback);

    const useBrMap = acc.branchHasMap && acc.branchHits && acc.branchHits.size > 0;
    const fBranchesTotal = useBrMap ? acc.branchHits.size : acc.brTotalFallback;
    const fBranchesCov = useBrMap
      ? Array.from(acc.branchHits.values()).filter((h) => h > 0).length
      : Math.min(fBranchesTotal, acc.brCovFallback);

    totalLines += fLinesTotal;
    coveredLines += fLinesCov;
    totalFuncs += fFuncsTotal;
    coveredFuncs += fFuncsCov;
    totalBranches += fBranchesTotal;
    coveredBranches += fBranchesCov;

    const entry = {
      file: acc.file,
      filePath: acc.filePath,
      sourceMapped: acc.sourceMapped,
      lines: { total: fLinesTotal, covered: fLinesCov, pct: pct(fLinesCov, fLinesTotal) },
      functions: { total: fFuncsTotal, covered: fFuncsCov, pct: pct(fFuncsCov, fFuncsTotal) },
      branches: { total: fBranchesTotal, covered: fBranchesCov, pct: pct(fBranchesCov, fBranchesTotal) },
      uncoveredLines: compressRanges(uncov),
    };
    Object.defineProperty(entry, '_lineHits', { value: sortedLines, enumerable: false });
    if (useFnMap) {
      Object.defineProperty(entry, '_fnHits', { value: Array.from(acc.fnHits.entries()), enumerable: false });
    }
    if (useBrMap) {
      Object.defineProperty(entry, '_branchHits', { value: Array.from(acc.branchHits.entries()), enumerable: false });
    }
    files.push(entry);
  }

  return {
    summary: {
      files: files.length,
      lines: { total: totalLines, covered: coveredLines, pct: pct(coveredLines, totalLines) },
      functions: { total: totalFuncs, covered: coveredFuncs, pct: pct(coveredFuncs, totalFuncs) },
      branches: { total: totalBranches, covered: coveredBranches, pct: pct(coveredBranches, totalBranches) },
    },
    lanes: Array.from(laneSet),
    files,
  };
}

/**
 * Evaluate CI coverage thresholds (`{ lines, functions, branches }`) against an aggregated report.
 */
export function checkCoverageThresholds(coverage, thresholds = null) {
  if (!thresholds || typeof thresholds !== 'object') {
    return { ok: true, thresholds: null, failures: [] };
  }
  const active = {};
  for (const key of ['lines', 'functions', 'branches']) {
    const v = thresholds[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      active[key] = v;
    }
  }
  if (Object.keys(active).length === 0) {
    return { ok: true, thresholds: null, failures: [] };
  }
  if (!coverage?.summary) {
    return {
      ok: false,
      thresholds: active,
      failures: [{ metric: 'coverage', actual: 0, threshold: active.lines ?? active.functions ?? active.branches, message: 'Coverage thresholds configured, but no coverage data was collected.' }],
    };
  }
  const failures = [];
  for (const [metric, minPct] of Object.entries(active)) {
    const bucket = coverage.summary[metric];
    const total = Number(bucket?.total ?? 0);
    if (coverage.summary.files === 0 || total === 0) {
      failures.push({
        metric,
        actual: 0,
        threshold: minPct,
        message: `Coverage threshold for ${metric} (${minPct}%) not met: 0 measurable ${metric} collected (refusing to treat 0/0 as 100%)`,
      });
      continue;
    }
    const actual = Number(bucket?.pct ?? 0);
    if (actual < minPct) {
      failures.push({
        metric,
        actual,
        threshold: minPct,
        message: `Coverage threshold for ${metric} (${minPct}%) not met: ${actual.toFixed(2)}%`,
      });
    }
  }
  return { ok: failures.length === 0, thresholds: active, failures };
}

function emptyCoverageReport(lanes = []) {
  return {
    summary: {
      files: 0,
      lines: { total: 0, covered: 0, pct: 100 },
      functions: { total: 0, covered: 0, pct: 100 },
      branches: { total: 0, covered: 0, pct: 100 },
    },
    lanes,
    files: [],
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
