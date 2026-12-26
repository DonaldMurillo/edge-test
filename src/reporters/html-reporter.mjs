/**
 * Self-contained interactive HTML Edge Telemetry & Test Explorer report.
 * Zero external CDN dependencies — renders isolate swimlane Gantt charts,
 * V8 heap/GC/bytecode metrics, eviction logs, and filterable test results.
 */
export function formatHtmlReport(runResult) {
  const safeJson = JSON.stringify({
    ok: runResult.ok,
    summary: runResult.summary,
    telemetry: runResult.telemetry,
    coverage: runResult.coverage,
    files: runResult.files,
    config: {
      isolates: runResult.config.isolates,
      isolation: runResult.config.isolation,
      memoryLimitMb: runResult.config.memoryLimitMb,
      cpuLimitMs: runResult.config.cpuLimitMs,
      fsMode: runResult.config.fsMode,
      network: runResult.config.network,
    },
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>edge-test · Cloudflare Edge V8 Isolate Test Report</title>
<style>
  :root {
    --bg: #0b0f17; --surface: #121826; --surface2: #182032; --border: #263148;
    --text: #e6edf7; --muted: #8b9bb8; --orange: #f6821f; --cyan: #38bdf8;
    --green: #22c55e; --red: #ef4444; --yellow: #eab308; --purple: #a855f7;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: var(--bg); color: var(--text); line-height: 1.5;
  }
  header {
    padding: 20px 28px; border-bottom: 1px solid var(--border);
    display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px;
    background: linear-gradient(135deg, #111827 0%, #0b0f17 100%);
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .logo {
    width: 34px; height: 34px; border-radius: 9px;
    background: linear-gradient(135deg, var(--orange), #fb923c);
    display: grid; place-items: center; font-weight: 800; color: #0b0f17; font-size: 16px;
  }
  h1 { margin: 0; font-size: 19px; font-weight: 700; letter-spacing: -0.02em; }
  .subtitle { font-size: 12px; color: var(--muted); }
  .badge {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
    font-size: 12px; font-weight: 600; border: 1px solid var(--border); background: var(--surface2);
  }
  .badge.ok { color: var(--green); border-color: rgba(34,197,94,0.4); }
  .badge.fail { color: var(--red); border-color: rgba(239,68,68,0.4); }
  main { max-width: 1280px; margin: 0 auto; padding: 24px 28px 60px; display: grid; gap: 22px; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(185px, 1fr)); gap: 14px; }
  .kpi {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px;
  }
  .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .kpi-value { font-size: 24px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
  .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  section {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px;
  }
  section h2 { margin: 0 0 14px; font-size: 15px; font-weight: 600; display: flex; justify-content: space-between; align-items: center; }
  .swimlane { display: grid; grid-template-columns: 110px 1fr; align-items: center; gap: 10px; margin-bottom: 8px; }
  .lane-label { font-family: ui-monospace, monospace; font-size: 12px; color: var(--cyan); }
  .lane-track { position: relative; height: 26px; background: var(--surface2); border-radius: 6px; overflow: hidden; border: 1px solid var(--border); }
  .span-bar {
    position: absolute; top: 3px; height: 18px; border-radius: 4px; min-width: 4px; cursor: pointer;
    display: flex; align-items: center; padding: 0 5px; font-size: 10px; font-weight: 600;
    color: #0b0f17; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
  .span-bar.passed { background: var(--green); }
  .span-bar.failed { background: var(--red); color: #fff; }
  .controls { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
  .btn {
    background: var(--surface2); border: 1px solid var(--border); color: var(--text);
    padding: 6px 12px; border-radius: 8px; font-size: 12px; cursor: pointer;
  }
  .btn.active { border-color: var(--orange); color: var(--orange); }
  input[type="search"] {
    flex: 1; min-width: 220px; background: var(--surface2); border: 1px solid var(--border);
    color: var(--text); padding: 6px 12px; border-radius: 8px; font-size: 13px;
  }
  .file-card { border: 1px solid var(--border); border-radius: 9px; margin-bottom: 10px; overflow: hidden; }
  .file-head {
    background: var(--surface2); padding: 10px 14px; display: flex; justify-content: space-between;
    align-items: center; gap: 10px; flex-wrap: wrap; font-size: 13px;
  }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .test-row {
    padding: 8px 14px; border-top: 1px solid var(--border); display: flex;
    justify-content: space-between; align-items: flex-start; gap: 12px; font-size: 13px;
  }
  .err-box {
    margin-top: 6px; padding: 10px; border-radius: 6px; background: rgba(239,68,68,0.1);
    border: 1px solid rgba(239,68,68,0.35); color: #fecaca; font-size: 12px; white-space: pre-wrap;
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <div class="logo">V8</div>
    <div>
      <h1>edge-test · Cloudflare Edge V8 Isolate Report</h1>
      <div class="subtitle" id="meta-line"></div>
    </div>
  </div>
  <div id="status-badge"></div>
</header>
<main>
  <div class="kpi-grid" id="kpis"></div>
  <section>
    <h2><span>V8 Isolate Swimlane Timeline</span><span class="subtitle" id="timeline-meta"></span></h2>
    <div id="swimlanes"></div>
  </section>
  <section id="evictions-section" style="display:none">
    <h2><span>Isolate Evictions &amp; Auto-Respawns</span></h2>
    <table id="evictions-table"><thead><tr><th>Isolate</th><th>Reason</th><th>File</th><th>Detail</th></tr></thead><tbody></tbody></table>
  </section>
  <section>
    <h2><span>Test Results</span></h2>
    <div class="controls">
      <button class="btn active" data-filter="all">All</button>
      <button class="btn" data-filter="passed">Passed</button>
      <button class="btn" data-filter="failed">Failed</button>
      <button class="btn" data-filter="skipped">Skipped</button>
      <input type="search" id="search" placeholder="Filter by file or test name..." />
    </div>
    <div id="results"></div>
  </section>
  <section id="coverage-section" style="display:none">
    <h2><span>V8 Precise Block Coverage</span></h2>
    <table id="coverage-table"><thead><tr><th>File</th><th>Lines</th><th>Functions</th><th>Branches</th><th>Uncovered</th></tr></thead><tbody></tbody></table>
  </section>
</main>
<script>
const DATA = ${safeJson};
const { summary, telemetry, files, coverage, config } = DATA;
document.getElementById('meta-line').textContent =
  'Isolates=' + config.isolates + ' · Isolation=' + config.isolation +
  ' · MemoryLimit=' + config.memoryLimitMb + 'MB · Network=' + config.network + ' · VFS=' + config.fsMode;

const badge = document.getElementById('status-badge');
badge.className = 'badge ' + (DATA.ok ? 'ok' : 'fail');
badge.textContent = DATA.ok ? 'ALL TESTS PASSED' : summary.failedTests + ' FAILED / ' + summary.failedFiles + ' FILES FAILED';

const kpis = [
  { label: 'Tests Passed', val: summary.passedTests + ' / ' + summary.totalTests, sub: summary.failedTests + ' failed · ' + summary.skippedTests + ' skipped', color: DATA.ok ? 'var(--green)' : 'var(--red)' },
  { label: 'Total Wall Time', val: telemetry.totalWallRunMs + ' ms', sub: telemetry.totalActiveCpuMs + ' ms active CPU', color: 'var(--cyan)' },
  { label: 'Fresh V8 Realms', val: telemetry.contexts.totalCreated, sub: 'p50 ' + telemetry.contexts.p50BootUs + ' µs · p95 ' + telemetry.contexts.p95BootUs + ' µs', color: 'var(--orange)' },
  { label: 'V8 Bytecode Cache', val: telemetry.bytecodeCache.hitRatePct + '%', sub: 'L1=' + telemetry.bytecodeCache.l1Hits + ' L2=' + telemetry.bytecodeCache.l2Hits + ' · ' + (telemetry.bytecodeCache.bytesServed/1024).toFixed(1) + ' KB', color: 'var(--green)' },
  { label: 'Peak V8 Heap', val: telemetry.memoryAndGc.peakHeapMb + ' MB', sub: telemetry.memoryAndGc.gcCycles + ' GC cycles (' + telemetry.memoryAndGc.totalGcMs + 'ms)', color: 'var(--purple)' },
  { label: 'Isolate Evictions', val: telemetry.isolates.evictionsTotal, sub: telemetry.isolates.coldBoots + ' cold boots (avg ' + telemetry.isolates.avgColdBootMs + 'ms)', color: telemetry.isolates.evictionsTotal ? 'var(--yellow)' : 'var(--text)' },
];
document.getElementById('kpis').innerHTML = kpis.map(k =>
  '<div class="kpi"><div class="kpi-label">' + k.label + '</div>' +
  '<div class="kpi-value" style="color:' + k.color + '">' + k.val + '</div>' +
  '<div class="kpi-sub">' + k.sub + '</div></div>'
).join('');

// Swimlane Gantt
const lanes = new Map();
for (const span of telemetry.timeline || []) {
  if (!lanes.has(span.isolateId)) lanes.set(span.isolateId, []);
  lanes.get(span.isolateId).push(span);
}
const totalRun = Math.max(1, telemetry.totalWallRunMs);
document.getElementById('timeline-meta').textContent = lanes.size + ' V8 isolates · ' + totalRun + 'ms window';
const swimEl = document.getElementById('swimlanes');
for (const [isoId, spans] of lanes) {
  const row = document.createElement('div');
  row.className = 'swimlane';
  row.innerHTML = '<div class="lane-label">' + isoId + '</div><div class="lane-track"></div>';
  const track = row.querySelector('.lane-track');
  for (const s of spans) {
    const bar = document.createElement('div');
    bar.className = 'span-bar ' + s.status;
    bar.style.left = Math.min(99, (s.startOffsetMs / totalRun) * 100) + '%';
    bar.style.width = Math.max(1.2, (s.durationMs / totalRun) * 100) + '%';
    bar.title = s.relPath + '\\nMode: ' + s.isolationMode + '\\nWall: ' + s.wallMs.toFixed(2) + 'ms · CPU: ' + s.cpuMs.toFixed(2) + 'ms\\nRealm boot: ' + Math.round(s.bootUs) + 'µs · Heap: ' + s.heapUsedMb.toFixed(1) + 'MB' + (s.evictionReason ? '\\nEvicted: ' + s.evictionReason : '');
    bar.textContent = s.relPath.split('/').pop();
    track.appendChild(bar);
  }
  swimEl.appendChild(row);
}

// Evictions
if ((telemetry.isolates.evictions || []).length > 0) {
  document.getElementById('evictions-section').style.display = 'block';
  document.querySelector('#evictions-table tbody').innerHTML = telemetry.isolates.evictions.map(e =>
    '<tr><td class="mono">' + e.isolateId + '</td><td>' + e.reason + '</td><td class="mono">' + (e.relPath || '-') + '</td><td>' + (e.detail || '') + '</td></tr>'
  ).join('');
}

// Coverage
if (coverage && coverage.files.length > 0) {
  document.getElementById('coverage-section').style.display = 'block';
  document.querySelector('#coverage-table tbody').innerHTML = coverage.files.map(f =>
    '<tr><td class="mono">' + f.file + '</td><td>' + f.lines.pct + '%</td><td>' + f.functions.pct + '%</td><td>' + f.branches.pct + '%</td><td class="mono">' + f.uncoveredLines.join(', ') + '</td></tr>'
  ).join('');
}

let activeFilter = 'all';
let searchTerm = '';
function renderResults() {
  const container = document.getElementById('results');
  const html = [];
  for (const f of files) {
    const matchedTests = (f.tests || []).filter(t => {
      if (activeFilter !== 'all' && t.status !== activeFilter) return false;
      if (searchTerm && !(f.relPath + ' ' + t.fullName).toLowerCase().includes(searchTerm)) return false;
      return true;
    });
    const showFileErr = f.fileError && (activeFilter === 'all' || activeFilter === 'failed') && (!searchTerm || f.relPath.toLowerCase().includes(searchTerm));
    if (!showFileErr && matchedTests.length === 0) continue;

    html.push('<div class="file-card"><div class="file-head"><strong class="mono">' + esc(f.relPath) + '</strong><span class="subtitle mono">' +
      f.isolateId + ' · ' + f.isolationMode + ' · ' + Math.round(f.metrics?.bootTimeUs || 0) + 'µs realm · ' +
      ((f.metrics?.cpuTimeUs || 0)/1000).toFixed(1) + 'ms cpu</span></div>');

    if (showFileErr) {
      html.push('<div class="test-row"><div style="flex:1"><div class="err-box mono">' +
        esc((f.fileError.code ? '[' + f.fileError.code + '] ' : '') + f.fileError.message + (f.fileError.stack ? '\\n' + f.fileError.stack : '')) +
        '</div></div></div>');
    }
    for (const t of matchedTests) {
      const col = t.status === 'passed' ? 'var(--green)' : t.status === 'failed' ? 'var(--red)' : 'var(--yellow)';
      html.push('<div class="test-row"><div style="flex:1"><span style="color:' + col + ';font-weight:700;margin-right:8px">' + t.status.toUpperCase() + '</span>' +
        esc(t.fullName) +
        (t.error ? '<div class="err-box mono">' + esc((t.error.code ? '[' + t.error.code + '] ' : '') + t.error.message + (t.error.stack ? '\\n' + t.error.stack : '')) + '</div>' : '') +
        '</div><div class="subtitle mono">' + ((t.cpuTimeUs||0)/1000).toFixed(2) + 'ms cpu / ' + ((t.wallTimeUs||0)/1000).toFixed(2) + 'ms wall</div></div>');
    }
    html.push('</div>');
  }
  container.innerHTML = html.join('') || '<div class="subtitle">No tests matched the current filter.</div>';
}
function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

document.querySelectorAll('.btn[data-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.btn[data-filter]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeFilter = btn.dataset.filter;
    renderResults();
  });
});
document.getElementById('search').addEventListener('input', (e) => {
  searchTerm = e.target.value.trim().toLowerCase();
  renderResults();
});
renderResults();
</script>
</body>
</html>`;
}
