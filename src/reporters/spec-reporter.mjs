const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  reset: useColor ? '\x1b[0m' : '',
  bold: useColor ? '\x1b[1m' : '',
  dim: useColor ? '\x1b[2m' : '',
  red: useColor ? '\x1b[31m' : '',
  green: useColor ? '\x1b[32m' : '',
  yellow: useColor ? '\x1b[33m' : '',
  blue: useColor ? '\x1b[34m' : '',
  magenta: useColor ? '\x1b[35m' : '',
  cyan: useColor ? '\x1b[36m' : '',
  gray: useColor ? '\x1b[90m' : '',
};

export function formatSpecReport(runResult, { verbose = false } = {}) {
  const lines = [];
  const { summary, files, telemetry, coverage, config } = runResult;

  lines.push('');
  lines.push(
    `${c.bold}${c.cyan}edge-test${c.reset} ${c.gray}v1.0.0 · Cloudflare Edge V8 Isolate Test Runner${c.reset} ` +
      `${c.gray}(isolates=${config.isolates}, mode=${config.isolation}, mem=${config.memoryLimitMb}MB, net=${config.network}, fs=${config.fsMode})${c.reset}`
  );
  lines.push('');

  for (const file of files) {
    const tests = file.tests || [];
    const failedTests = tests.filter((t) => t.status === 'failed');
    const fileFailed = Boolean(file.fileError) || failedTests.length > 0;
    const icon = file.bailed
      ? `${c.yellow}○${c.reset}`
      : fileFailed
        ? `${c.red}✖${c.reset}`
        : `${c.green}✔${c.reset}`;

    const m = file.metrics || {};
    const wallMs = ((m.wallTimeUs || 0) / 1000).toFixed(1);
    const cpuMs = ((m.cpuTimeUs || 0) / 1000).toFixed(1);
    const bootUs = Math.round(m.bootTimeUs || 0);
    const badge = `${c.gray}[${file.isolateId} · ${file.isolationMode} · ${bootUs}µs realm · ${cpuMs}ms cpu / ${wallMs}ms wall]${c.reset}`;
    const counts = `${tests.length} test${tests.length === 1 ? '' : 's'}`;

    lines.push(` ${icon} ${c.bold}${file.relPath}${c.reset} ${c.gray}(${counts})${c.reset} ${badge}`);

    if (file.fileError) {
      const codeTag = file.fileError.code ? `${c.magenta}[${file.fileError.code}]${c.reset} ` : '';
      lines.push(`     ${c.red}File Error:${c.reset} ${codeTag}${file.fileError.message}`);
      if (file.fileError.stack) {
        for (const sl of trimStack(file.fileError.stack)) {
          lines.push(`       ${c.gray}${sl}${c.reset}`);
        }
      }
    }

    for (const t of tests) {
      const showTest = verbose || t.status === 'failed' || Boolean(t.leakedHandles);
      if (!showTest) continue;

      const tIcon =
        t.status === 'passed'
          ? `${c.green}✓${c.reset}`
          : t.status === 'failed'
            ? `${c.red}✗${c.reset}`
            : t.status === 'skipped'
              ? `${c.yellow}−${c.reset}`
              : `${c.cyan}○${c.reset}`;
      const tWall = ((t.wallTimeUs || 0) / 1000).toFixed(2);
      const tCpu = ((t.cpuTimeUs || 0) / 1000).toFixed(2);

      lines.push(`     ${tIcon} ${t.fullName} ${c.gray}(${tCpu}ms cpu / ${tWall}ms wall)${c.reset}`);

      if (t.leakedHandles) {
        lines.push(
          `       ${c.yellow}⚠ Cleaned leaked handles: ${t.leakedHandles.timeouts} timeout(s), ${t.leakedHandles.intervals} interval(s)${c.reset}`
        );
      }
      if (t.error) {
        const codeTag = t.error.code ? `${c.magenta}[${t.error.code}]${c.reset} ` : '';
        lines.push(`       ${c.red}${codeTag}${t.error.message}${c.reset}`);
        if (t.error.expected !== undefined || t.error.actual !== undefined) {
          lines.push(`       ${c.green}expected:${c.reset} ${t.error.expected}`);
          lines.push(`       ${c.red}actual:  ${c.reset} ${t.error.actual}`);
        }
        if (t.error.stack) {
          for (const sl of trimStack(t.error.stack)) {
            lines.push(`         ${c.gray}${sl}${c.reset}`);
          }
        }
      }
      if ((t.status === 'failed' || verbose) && t.console?.length) {
        for (const entry of t.console) {
          lines.push(`       ${c.gray}[${entry.level}] ${entry.message}${c.reset}`);
        }
      }
    }
  }

  // Summary bar
  lines.push('');
  lines.push(`${c.gray}${'─'.repeat(78)}${c.reset}`);
  const filesSummary =
    `${c.bold}Files:${c.reset}  ` +
    `${c.green}${summary.passedFiles} passed${c.reset}` +
    (summary.failedFiles ? `, ${c.red}${summary.failedFiles} failed${c.reset}` : '') +
    ` (${summary.totalFiles} total)`;
  const testsSummary =
    `${c.bold}Tests:${c.reset}  ` +
    `${c.green}${summary.passedTests} passed${c.reset}` +
    (summary.failedTests ? `, ${c.red}${summary.failedTests} failed${c.reset}` : '') +
    (summary.skippedTests ? `, ${c.yellow}${summary.skippedTests} skipped${c.reset}` : '') +
    (summary.todoTests ? `, ${c.cyan}${summary.todoTests} todo${c.reset}` : '') +
    ` (${summary.totalTests} total)`;
  lines.push(` ${filesSummary}`);
  lines.push(` ${testsSummary}`);

  // Hybrid Auto-Router Breakdown
  if (runResult.hybrid?.enabled) {
    const h = runResult.hybrid;
    const reasons = Object.entries(h.routingReasons || {})
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    lines.push('');
    lines.push(` ${c.bold}${c.magenta}Hybrid Auto-Router${c.reset}`);
    lines.push(
      `   ${c.bold}Fast Lane (V8 Pool):${c.reset} ${h.fastFiles} file(s) in ${h.fastWallMs}ms · ` +
        `${c.bold}Heavy Lane (${h.heavyRunner}):${c.reset} ${h.heavyFiles} file(s) in ${h.heavyWallMs}ms` +
        (h.fallbackFiles ? ` (${c.yellow}${h.fallbackFiles} auto-fallback${c.reset})` : '')
    );
    if (reasons) {
      lines.push(`   ${c.bold}Routing Reasons:${c.reset}     ${c.gray}${reasons}${c.reset}`);
    }
  }

  // Always-On Daemon Metrics
  if (runResult.daemon) {
    const d = runResult.daemon;
    lines.push('');
    lines.push(` ${c.bold}${c.blue}Always-On Warm Isolate Daemon${c.reset}`);
    lines.push(
      `   ${c.bold}Mode:${c.reset}                ${d.incremental ? `incremental (${d.impactedFiles} impacted / ${d.catalogFiles} tracked)` : 'full suite'} · ` +
        `daemon pid=${d.pid} · total=${d.daemonWallMs}ms · run #${d.runSeq}`
    );
    if (d.remoteOverlay) {
      const ov = d.remoteOverlay;
      lines.push(
        `   ${c.bold}Remote CoW Overlay:${c.reset}  ${ov.files} file(s) synced` +
          (ov.deleted ? `, ${ov.deleted} deleted` : '') +
          ` (${(ov.bytes / 1024).toFixed(1)} KB in-memory; remote disk untouched)`
      );
    }
  }

  // Cloudflare Edge V8 Runtime Telemetry Panel
  if (telemetry) {
    const iso = telemetry.isolates;
    const ctx = telemetry.contexts;
    const lat = telemetry.latency;
    const mem = telemetry.memoryAndGc;
    const cache = telemetry.bytecodeCache;
    const evictionReasons = Object.entries(iso.evictionsByReason || {})
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');

    lines.push('');
    lines.push(` ${c.bold}${c.cyan}Edge V8 Runtime Telemetry${c.reset}`);
    lines.push(
      `   ${c.bold}Wall / Active CPU:${c.reset}  ${telemetry.totalWallRunMs}ms total wall · ${telemetry.totalActiveCpuMs}ms active CPU ` +
        `(test CPU p50=${lat.testCpuMs.p50}ms p99=${lat.testCpuMs.p99}ms · wall p50=${lat.testWallMs.p50}ms p99=${lat.testWallMs.p99}ms)`
    );
    lines.push(
      `   ${c.bold}Isolates & Realms:${c.reset}  ${iso.coldBoots} cold isolate boot(s) (avg ${iso.avgColdBootMs}ms) · ` +
        `${ctx.totalCreated} fresh V8 realm(s) (p50 ${ctx.p50BootUs}µs / p95 ${ctx.p95BootUs}µs)` +
        (iso.evictionsTotal ? ` · ${c.yellow}${iso.evictionsTotal} eviction(s) [${evictionReasons}]${c.reset}` : '')
    );
    lines.push(
      `   ${c.bold}V8 Bytecode Cache:${c.reset}  ${cache.hitRatePct}% hit rate ` +
        `(L1=${cache.l1Hits}, L2-disk=${cache.l2Hits}, miss=${cache.misses}) · ` +
        `${(cache.bytesServed / 1024).toFixed(1)} KB served · ${cache.totalCompileMs}ms compile`
    );
    lines.push(
      `   ${c.bold}V8 Heap & GC:${c.reset}       peak ${mem.peakHeapMb} MB heap (+${mem.peakExternalMb} MB ext) · ` +
        `${mem.gcCycles} GC cycles (${mem.fullGcCount} full mark-compact) · ${mem.totalGcMs}ms GC (${mem.gcShareOfCpuPct}% CPU)`
    );
  }

  // Precise V8 / Unified Hybrid Coverage Table
  if (coverage && coverage.files.length > 0) {
    const lanes = Array.isArray(coverage.lanes) && coverage.lanes.length > 0 ? coverage.lanes : ['fast'];
    const isUnified = lanes.length > 1;
    const covTitle = isUnified
      ? `Unified Hybrid Coverage (${lanes.join(' + ')})`
      : lanes[0] !== 'fast'
        ? `Coverage (${lanes[0]})`
        : 'V8 Precise Coverage';
    lines.push('');
    lines.push(` ${c.bold}${c.cyan}${covTitle}${c.reset}`);
    if (runResult.hybrid?.heavyCoverageNote) {
      lines.push(`   ${c.yellow}⚠ ${runResult.hybrid.heavyCoverageNote}${c.reset}`);
    }
    lines.push(`   ${'File'.padEnd(42)} ${'Lines'.padStart(8)} ${'Funcs'.padStart(8)} ${'Branch'.padStart(8)}  Uncovered`);
    lines.push(`   ${c.gray}${'─'.repeat(74)}${c.reset}`);
    for (const f of coverage.files) {
      const short = f.file.length > 41 ? '…' + f.file.slice(-40) : f.file;
      const lCol = colorPct(f.lines.pct);
      const fCol = colorPct(f.functions.pct);
      const bCol = colorPct(f.branches.pct);
      const uncov = f.uncoveredLines.slice(0, 6).join(', ') + (f.uncoveredLines.length > 6 ? ', …' : '');
      lines.push(
        `   ${short.padEnd(42)} ${lCol} ${fCol} ${bCol}  ${c.gray}${uncov}${c.reset}`
      );
    }
    const s = coverage.summary;
    lines.push(`   ${c.gray}${'─'.repeat(74)}${c.reset}`);
    lines.push(
      `   ${c.bold}${'All files'.padEnd(42)}${c.reset} ${colorPct(s.lines.pct)} ${colorPct(s.functions.pct)} ${colorPct(s.branches.pct)}`
    );
  }

  if (runResult.coverageThresholds && !runResult.coverageThresholds.ok) {
    lines.push('');
    lines.push(` ${c.bold}${c.red}Coverage Thresholds Failed${c.reset}`);
    for (const fail of runResult.coverageThresholds.failures || []) {
      lines.push(`   ${c.red}✖ ${fail.message}${c.reset}`);
    }
  }

  // PR Diff Coverage Panel
  if (runResult.diffCoverage) {
    const dc = runResult.diffCoverage;
    lines.push('');
    lines.push(
      ` ${c.bold}${c.cyan}PR Diff Coverage${c.reset} ${c.gray}(since ${dc.since}${dc.threshold ? `, threshold >= ${dc.threshold}%` : ''})${c.reset}`
    );
    if (dc.summary.lines.total === 0) {
      lines.push(`   ${c.gray}No executable changed lines found in diff.${c.reset}`);
    } else {
      for (const f of dc.files || []) {
        const short = f.file.length > 41 ? '…' + f.file.slice(-40) : f.file;
        const uncov = (f.uncoveredLines || []).slice(0, 6).join(', ');
        lines.push(
          `   ${short.padEnd(42)} ${colorPct(f.lines.pct)} ${c.gray}(${f.lines.covered}/${f.lines.total} changed)${uncov ? `  uncovered: ${uncov}` : ''}${c.reset}`
        );
      }
      lines.push(
        `   ${c.bold}${'All changed lines'.padEnd(42)}${c.reset} ${colorPct(dc.summary.lines.pct)} ${c.gray}(${dc.summary.lines.covered}/${dc.summary.lines.total})${c.reset}`
      );
    }
    if (!dc.ok && dc.failureMessage) {
      lines.push(`   ${c.red}✖ ${dc.failureMessage}${c.reset}`);
    }
  }

  // Deterministic Flake Hunter Panel
  if (runResult.flakeHunt) {
    const fh = runResult.flakeHunt;
    lines.push('');
    lines.push(
      ` ${c.bold}${c.magenta}Flake Hunter${c.reset} ${c.gray}(${fh.iterations} iterations · ${fh.totalWallMs}ms total · ${fh.avgIterationMs}ms avg/iter${fh.shuffle ? ' · shuffled' : ''})${c.reset}`
    );
    lines.push(
      `   ${c.green}${fh.stablePasses} stable${c.reset} · ` +
        `${fh.flakyCount > 0 ? `${c.yellow}${fh.flakyCount} flaky${c.reset}` : `${c.gray}0 flaky${c.reset}`} · ` +
        `${fh.consistentFailCount > 0 ? `${c.red}${fh.consistentFailCount} consistent fail${c.reset}` : `${c.gray}0 consistent fail${c.reset}`}`
    );
    for (const fl of (fh.flakyTests || []).slice(0, 10)) {
      lines.push(
        `   ${c.yellow}⚡ FLAKY (${fl.failed}/${fl.passed + fl.failed} = ${fl.flakeRatePct}%):${c.reset} ${fl.relPath} › ${fl.fullName} ${c.gray}[iters: ${fl.failedIterations.slice(0, 8).join(',')}]${c.reset}`
      );
    }
    for (const cf of (fh.consistentFailures || []).slice(0, 10)) {
      lines.push(
        `   ${c.red}✖ FAIL (${cf.failed}/${fh.iterations}):${c.reset} ${cf.relPath} › ${cf.fullName}`
      );
    }
  }

  // Monorepo Workspaces Panel
  if (runResult.workspaces) {
    const ws = runResult.workspaces;
    lines.push('');
    lines.push(
      ` ${c.bold}${c.blue}Monorepo Workspaces${c.reset} ${c.gray}(${ws.source} · ${ws.selectedPackages}/${ws.totalPackages} packages${ws.affectedOnly ? ' [affected]' : ''} · ${ws.totalWallMs}ms shared pool)${c.reset}`
    );
    for (const p of ws.packages || []) {
      const icon = p.ok ? `${c.green}✔${c.reset}` : `${c.red}✖${c.reset}`;
      lines.push(
        `   ${icon} ${p.name.padEnd(32)} ${c.gray}${p.files} file(s) · ${p.passedTests} passed${p.failedTests ? `, ${p.failedTests} failed` : ''} · ${p.wallMs}ms${c.reset}`
      );
    }
  }

  lines.push(`${c.gray}${'─'.repeat(78)}${c.reset}`);
  lines.push('');
  return lines.join('\n');
}

function colorPct(val) {
  const str = `${val.toFixed(1)}%`.padStart(8);
  if (val >= 80) return `${c.green}${str}${c.reset}`;
  if (val >= 50) return `${c.yellow}${str}${c.reset}`;
  return `${c.red}${str}${c.reset}`;
}

function trimStack(stack) {
  return String(stack)
    .split('\n')
    .slice(1, 7)
    .map((l) => l.trim())
    .filter((l) => l && !l.includes('node:internal/'));
}
