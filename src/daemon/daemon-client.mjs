import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN_PATH = fileURLToPath(new URL('../../bin/edge-test.mjs', import.meta.url));
const LOCKFILE_BASENAMES = new Set(['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);
const SKIP_OVERLAY_PREFIXES = ['node_modules/', '.git/', '.edge-test-cache/', 'dist/', 'build/', 'coverage/'];

/**
 * Low-latency client for `EdgeDaemonServer` supporting:
 *   - Local Unix domain sockets (`0600`)
 *   - Localhost TCP HTTP (`--daemon-port`)
 *   - Remote deployed HTTP/HTTPS daemons (`--remote https://...` / `EDGE_TEST_REMOTE`)
 */
export function daemonRequest(
  config,
  method,
  pathname,
  body = null,
  { timeoutMs = 120000, expectText = false } = {}
) {
  return new Promise((resolve, reject) => {
    const payload = body !== null && body !== undefined ? JSON.stringify(body) : null;
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (config.daemonToken) {
      headers.Authorization = `Bearer ${config.daemonToken}`;
    }

    let transport = http;
    let reqOpts;

    if (config.daemonUrl) {
      let baseUrl;
      try {
        baseUrl = new URL(config.daemonUrl);
      } catch (err) {
        return reject(new Error(`Invalid --remote URL "${config.daemonUrl}": ${err.message}`));
      }
      if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
        return reject(new Error(`Unsupported --remote protocol "${baseUrl.protocol}" (expected http: or https:)`));
      }
      transport = baseUrl.protocol === 'https:' ? https : http;
      const basePath = baseUrl.pathname.replace(/\/+$/, '');
      reqOpts = {
        protocol: baseUrl.protocol,
        hostname: baseUrl.hostname,
        port: baseUrl.port || (baseUrl.protocol === 'https:' ? 443 : 80),
        path: `${basePath}${pathname}`,
        method,
        headers,
        timeout: timeoutMs,
      };
    } else if (config.daemonPort !== null && config.daemonPort !== undefined && config.daemonPort !== '') {
      reqOpts = {
        host: config.daemonHost || '127.0.0.1',
        port: Number(config.daemonPort),
        path: pathname,
        method,
        headers,
        timeout: timeoutMs,
      };
    } else {
      reqOpts = {
        socketPath: config.daemonSocket,
        path: pathname,
        method,
        headers,
        timeout: timeoutMs,
      };
    }

    const req = transport.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (expectText && res.statusCode >= 200 && res.statusCode < 300) {
          resolve(raw);
          return;
        }
        let data;
        try {
          data = raw ? JSON.parse(raw) : {};
        } catch {
          data = { raw };
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          const err = new Error(data?.error || `Daemon returned HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;
          err.body = data;
          reject(err);
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Daemon request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);

    if (payload !== null) req.write(payload);
    req.end();
  });
}

export async function getDaemonHealth(config) {
  try {
    return await daemonRequest(config, 'GET', '/health', null, { timeoutMs: 2500 });
  } catch {
    return null;
  }
}

export async function getDaemonReady(config) {
  try {
    return await daemonRequest(config, 'GET', '/ready', null, { timeoutMs: 2500 });
  } catch (err) {
    return err?.body && typeof err.body === 'object' ? err.body : { ok: false, ready: false };
  }
}

export async function getDaemonStatus(config) {
  return daemonRequest(config, 'GET', '/status', null, { timeoutMs: 5000 });
}

export async function getDaemonMetrics(config) {
  return daemonRequest(config, 'GET', '/metrics', null, { timeoutMs: 5000, expectText: true });
}

export async function stopDaemon(config) {
  return daemonRequest(config, 'POST', '/shutdown', {}, { timeoutMs: 5000 });
}

export async function invalidateDaemonCache(config, files = []) {
  return daemonRequest(config, 'POST', '/invalidate', { files }, { timeoutMs: 5000 });
}

export async function recycleDaemonIsolates(config, opts = { force: true }) {
  return daemonRequest(config, 'POST', '/recycle', opts, { timeoutMs: 15000 });
}

/**
 * Collect uncommitted/changed local files into a compact Remote CoW Overlay payload
 * for offloading local edits to a deployed warm daemon without touching remote disk.
 */
export function collectLocalOverlay(
  rootDir,
  {
    since = null,
    changedFiles = [],
    maxBytes = 8 * 1024 * 1024,
    maxFiles = 200,
  } = {}
) {
  const root = path.resolve(rootDir);
  const candidateRelPaths = new Set();

  for (const f of changedFiles || []) {
    const rel = path.relative(root, path.resolve(root, f)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..')) candidateRelPaths.add(rel);
  }

  let baseCommit = null;
  try {
    baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    baseCommit = null;
  }

  try {
    if (since) {
      const diffOut = execFileSync('git', ['diff', '--name-only', since, '--'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const line of diffOut.split('\n')) {
        const rel = line.trim().replace(/\\/g, '/');
        if (rel) candidateRelPaths.add(rel);
      }
    }

    const statusOut = execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of statusOut.split('\n')) {
      if (line.length < 4) continue;
      const entry = line.slice(3).trim();
      const filePart = (entry.includes(' -> ') ? entry.split(' -> ').pop() : entry).replace(/^"|"$/g, '');
      const rel = filePart.replace(/\\/g, '/');
      if (rel) candidateRelPaths.add(rel);
    }
  } catch {
    // Non-git directory: rely solely on explicit changedFiles
  }

  const overlayFiles = {};
  const deletedFiles = [];
  const skippedFiles = [];
  let lockfileChanged = false;
  let totalBytes = 0;
  let fileCount = 0;

  for (const rel of candidateRelPaths) {
    if (SKIP_OVERLAY_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
    if (LOCKFILE_BASENAMES.has(path.basename(rel))) {
      lockfileChanged = true;
    }

    const abs = path.resolve(root, rel);
    if (!fs.existsSync(abs)) {
      deletedFiles.push(rel);
      continue;
    }

    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    if (fileCount >= maxFiles || totalBytes + stat.size > maxBytes) {
      skippedFiles.push(rel);
      continue;
    }

    const buf = fs.readFileSync(abs);
    // Detect binary files (contains NUL byte in first 4 KB) -> encode as base64
    const sample = buf.subarray(0, Math.min(buf.byteLength, 4096));
    const isBinary = sample.includes(0);
    if (isBinary) {
      overlayFiles[rel] = { encoding: 'base64', content: buf.toString('base64') };
    } else {
      overlayFiles[rel] = buf.toString('utf8');
    }
    totalBytes += buf.byteLength;
    fileCount += 1;
  }

  return {
    overlayFiles,
    deletedFiles,
    changedFiles: Array.from(candidateRelPaths),
    baseCommit,
    lockfileChanged,
    skippedFiles,
    stats: {
      files: fileCount,
      deleted: deletedFiles.length,
      bytes: totalBytes,
    },
  };
}

/**
 * Spawn a detached background `edge-test daemon start` process and wait until `/health` responds.
 * Passes `daemonToken` via `EDGE_TEST_TOKEN` env var (never CLI argv) to avoid `ps aux` secret exposure.
 */
export async function ensureDaemonStarted(config, { waitMs = 6000 } = {}) {
  if (config.daemonUrl) {
    const health = await getDaemonHealth(config);
    if (!health?.ok) {
      throw new Error(`Remote edge-test daemon at "${config.daemonUrl}" is unreachable.`);
    }
    return health;
  }

  const existing = await getDaemonHealth(config);
  if (existing?.ok) return existing;

  const args = [
    BIN_PATH,
    'daemon',
    'start',
    '--foreground',
    `--root=${path.resolve(config.rootDir)}`,
    `--isolates=${config.isolates}`,
    `--memory-limit=${config.memoryLimitMb}`,
    `--cpu-limit=${config.cpuLimitMs}`,
    `--timeout=${config.timeoutMs}`,
    `--fs-mode=${config.fsMode}`,
    `--network=${config.network}`,
  ];
  if (config.daemonPort !== null && config.daemonPort !== undefined && config.daemonPort !== '') {
    args.push(`--daemon-port=${config.daemonPort}`, `--daemon-host=${config.daemonHost || '127.0.0.1'}`);
  } else if (config.daemonSocket) {
    args.push(`--daemon-socket=${config.daemonSocket}`);
  }
  if (config.hybrid) args.push('--hybrid');
  if (config.hybridParallel) args.push('--hybrid-parallel');
  if (config.fastDom === false) args.push('--no-fast-dom');
  if (config.hybridFallback === false) args.push('--no-hybrid-fallback');
  if (config.heavyRunner && config.heavyRunner !== 'auto') args.push(`--heavy-runner=${config.heavyRunner}`);
  if (config.coverage) args.push('--coverage');
  if (config.environment && config.environment !== 'node') args.push(`--env=${config.environment}`);
  if (config.baseUrl && config.baseUrl !== 'http://localhost:3000') args.push(`--base-url=${config.baseUrl}`);
  if (config.transpiler && config.transpiler !== 'native') args.push(`--transpiler=${config.transpiler}`);
  if (config.envPolicy && config.envPolicy !== 'sanitize') args.push(`--env-policy=${config.envPolicy}`);

  const childEnv = { ...process.env };
  if (config.daemonToken) {
    childEnv.EDGE_TEST_TOKEN = config.daemonToken;
  }

  const child = spawn(process.execPath, args, {
    cwd: config.rootDir,
    env: childEnv,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const health = await getDaemonHealth(config);
    if (health?.ok) return health;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting ${waitMs}ms for edge-test daemon to start.`);
}

/**
 * Execute a test run on the persistent warm daemon (local Unix/TCP or remote HTTPS offload).
 */
export async function runViaDaemon(
  config,
  runRequest = {},
  { autoStart = false, syncOverlay = true, timeoutMs = 180000 } = {}
) {
  if (autoStart && !config.daemonUrl) {
    await ensureDaemonStarted(config);
  }

  const payload = { ...runRequest };

  // When offloading to a remote deployed daemon, normalize targets to relative paths
  // and automatically pack local dirty files into an ephemeral CoW overlay payload.
  if (config.daemonUrl) {
    const root = path.resolve(config.rootDir);
    if (Array.isArray(payload.targets)) {
      payload.targets = payload.targets.map((t) =>
        path.isAbsolute(t) ? path.relative(root, t).replace(/\\/g, '/') : t
      );
    }
    if (syncOverlay && !payload.overlayFiles) {
      const collected = collectLocalOverlay(root, {
        since: payload.since || null,
        changedFiles: payload.changedFiles || [],
        maxBytes: config.daemonMaxOverlayBytes || 8 * 1024 * 1024,
        maxFiles: config.daemonMaxOverlayFiles || 200,
      });
      if (Object.keys(collected.overlayFiles).length > 0 || collected.deletedFiles.length > 0) {
        payload.overlayFiles = collected.overlayFiles;
        payload.deletedFiles = collected.deletedFiles;
        payload.changedFiles = collected.changedFiles;
        payload.baseCommit = collected.baseCommit;
      }
      if (collected.lockfileChanged) {
        payload._localLockfileWarning = true;
      }
    }
  }

  return daemonRequest(config, 'POST', '/run', payload, { timeoutMs });
}
