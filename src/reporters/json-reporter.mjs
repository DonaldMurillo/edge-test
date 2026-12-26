export function formatJsonReport(runResult) {
  const payload = {
    ok: runResult.ok,
    summary: runResult.summary,
    ...(runResult.hybrid ? { hybrid: runResult.hybrid } : {}),
    ...(runResult.daemon ? { daemon: runResult.daemon } : {}),
    telemetry: runResult.telemetry,
    coverage: runResult.coverage,
    files: runResult.files,
  };
  return JSON.stringify(payload, null, 2) + '\n';
}
