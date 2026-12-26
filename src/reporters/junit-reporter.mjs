/**
 * JUnit XML Reporter for CI/CD integration (GitHub Actions, GitLab CI, Jenkins,
 * CircleCI, Buildkite, Google Cloud Build).
 */

function escapeXmlAttr(str) {
  return String(str ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeCdata(str) {
  return String(str ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\]\]>/g, ']]]]><![CDATA[>');
}

export function formatJunitReport(runResult) {
  const files = runResult.files || [];
  const summary = runResult.summary || {};
  const totalTimeSec =
    runResult.hybrid?.totalWallMs != null
      ? (runResult.hybrid.totalWallMs / 1000).toFixed(4)
      : runResult.telemetry?.totalWallMs != null
        ? (runResult.telemetry.totalWallMs / 1000).toFixed(4)
        : (
            files.reduce((acc, f) => acc + (f.metrics?.wallTimeUs || 0) / 1e6, 0)
          ).toFixed(4);

  const totalTests = (summary.totalTests || 0) + files.filter((f) => f.fileError && (!f.tests || f.tests.length === 0)).length;
  const totalFailures = (summary.failedTests || 0) + files.filter((f) => f.fileError && (!f.tests || f.tests.length === 0)).length;
  const totalSkipped = (summary.skippedTests || 0) + (summary.todoTests || 0);

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="edge-test" tests="${totalTests}" failures="${totalFailures}" errors="0" skipped="${totalSkipped}" time="${totalTimeSec}">`,
  ];

  for (const file of files) {
    const suiteName = file.relPath || file.filePath || 'unknown';
    const tests = file.tests || [];
    const hasIsolatedFileError = Boolean(file.fileError && tests.length === 0);
    const suiteTests = tests.length + (hasIsolatedFileError ? 1 : 0);
    const suiteFailures =
      tests.filter((t) => t.status === 'failed').length + (hasIsolatedFileError ? 1 : 0);
    const suiteSkipped = tests.filter((t) => t.status === 'skipped' || t.status === 'todo').length;
    const suiteTimeSec = ((file.metrics?.wallTimeUs || 0) / 1e6).toFixed(4);

    lines.push(
      `  <testsuite name="${escapeXmlAttr(suiteName)}" tests="${suiteTests}" failures="${suiteFailures}" errors="0" skipped="${suiteSkipped}" time="${suiteTimeSec}">`
    );

    if (file.lane || file.isolateId) {
      lines.push('    <properties>');
      if (file.lane) {
        lines.push(`      <property name="edge.lane" value="${escapeXmlAttr(file.lane)}"/>`);
      }
      if (file.laneReason) {
        lines.push(`      <property name="edge.laneReason" value="${escapeXmlAttr(file.laneReason)}"/>`);
      }
      if (file.isolateId) {
        lines.push(`      <property name="edge.isolateId" value="${escapeXmlAttr(file.isolateId)}"/>`);
      }
      lines.push('    </properties>');
    }

    if (hasIsolatedFileError) {
      const msg = file.fileError.message || 'File execution failed';
      const type = file.fileError.code || file.fileError.name || 'FileError';
      const body = [msg, file.fileError.stack || ''].filter(Boolean).join('\n');
      lines.push(
        `    <testcase classname="${escapeXmlAttr(suiteName)}" name="${escapeXmlAttr(suiteName)}" time="${suiteTimeSec}">`
      );
      lines.push(
        `      <failure message="${escapeXmlAttr(msg)}" type="${escapeXmlAttr(type)}"><![CDATA[${escapeCdata(body)}]]></failure>`
      );
      lines.push('    </testcase>');
    }

    for (const t of tests) {
      const testName = t.fullName || t.name || 'unnamed test';
      const timeSec = ((t.wallTimeUs || 0) / 1e6).toFixed(4);
      if (t.status === 'passed') {
        lines.push(
          `    <testcase classname="${escapeXmlAttr(suiteName)}" name="${escapeXmlAttr(testName)}" time="${timeSec}"/>`
        );
      } else if (t.status === 'skipped' || t.status === 'todo') {
        lines.push(
          `    <testcase classname="${escapeXmlAttr(suiteName)}" name="${escapeXmlAttr(testName)}" time="${timeSec}">`
        );
        lines.push(`      <skipped message="${escapeXmlAttr(t.status)}"/>`);
        lines.push('    </testcase>');
      } else {
        const msg = t.error?.message || 'Test failed';
        const type = t.error?.code || t.error?.name || 'AssertionError';
        const body = [msg, t.error?.stack || ''].filter(Boolean).join('\n');
        lines.push(
          `    <testcase classname="${escapeXmlAttr(suiteName)}" name="${escapeXmlAttr(testName)}" time="${timeSec}">`
        );
        lines.push(
          `      <failure message="${escapeXmlAttr(msg)}" type="${escapeXmlAttr(type)}"><![CDATA[${escapeCdata(body)}]]></failure>`
        );
        lines.push('    </testcase>');
      }
    }

    lines.push('  </testsuite>');
  }

  lines.push('</testsuites>');
  return lines.join('\n') + '\n';
}
