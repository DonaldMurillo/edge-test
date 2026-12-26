/**
 * TAP v13 reporter for CI integrations.
 */
export function formatTapReport(runResult) {
  const lines = ['TAP version 13'];
  let n = 0;

  for (const file of runResult.files) {
    if (file.fileError) {
      n += 1;
      lines.push(`not ok ${n} - ${escapeTap(file.relPath)}`);
      lines.push('  ---');
      lines.push(`  isolate: ${file.isolateId}`);
      if (file.fileError.code) lines.push(`  code: ${file.fileError.code}`);
      lines.push(`  message: ${JSON.stringify(file.fileError.message)}`);
      lines.push('  ...');
      continue;
    }

    for (const t of file.tests || []) {
      n += 1;
      const label = escapeTap(`${file.relPath} > ${t.fullName}`);
      if (t.status === 'passed') {
        lines.push(`ok ${n} - ${label}`);
      } else if (t.status === 'skipped') {
        lines.push(`ok ${n} - ${label} # SKIP`);
      } else if (t.status === 'todo') {
        lines.push(`ok ${n} - ${label} # TODO`);
      } else {
        lines.push(`not ok ${n} - ${label}`);
        lines.push('  ---');
        lines.push(`  isolate: ${file.isolateId}`);
        lines.push(`  wall_ms: ${((t.wallTimeUs || 0) / 1000).toFixed(2)}`);
        lines.push(`  cpu_ms: ${((t.cpuTimeUs || 0) / 1000).toFixed(2)}`);
        if (t.error?.code) lines.push(`  code: ${t.error.code}`);
        lines.push(`  message: ${JSON.stringify(t.error?.message || 'Test failed')}`);
        lines.push('  ...');
      }
    }
  }

  lines.push(`1..${n}`);
  return lines.join('\n') + '\n';
}

function escapeTap(s) {
  return String(s).replace(/#/g, '\\#').replace(/\r?\n/g, ' ');
}
