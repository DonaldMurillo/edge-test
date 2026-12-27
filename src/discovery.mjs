import fs from 'node:fs';
import path from 'node:path';
import { parseFileDirectives } from './config.mjs';

const TEST_FILE_REGEX = /\.(test|spec)\.(mjs|cjs|js|mts|cts|ts)$/;
const HYBRID_TEST_FILE_REGEX = /\.(test|spec)\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/;
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.edge-test-cache', 'coverage']);

/**
 * Discover test files from explicit CLI paths or rootDir scan,
 * extract per-file `@edge-*` directives, compute consistent-hash affinity keys
 * (directory cluster) for warm V8 bytecode locality, and apply optional sharding.
 */
export function discoverTestFiles(targets = [], config, { overlay = null } = {}) {
  const rootDir = config.rootDir;
  const discovered = new Set();
  const includeJsx = Boolean(
    config.hybrid ||
      (config.transpiler && config.transpiler !== 'native') ||
      (config.environment && config.environment !== 'node')
  );
  const fileRegex = includeJsx ? HYBRID_TEST_FILE_REGEX : TEST_FILE_REGEX;

  const overlayFiles =
    overlay?.files instanceof Map
      ? overlay.files
      : overlay?.files && typeof overlay.files === 'object'
        ? new Map(Object.entries(overlay.files).map(([k, v]) => [path.resolve(rootDir, k), String(v)]))
        : null;
  const overlayDeleted =
    overlay?.deleted instanceof Set
      ? overlay.deleted
      : Array.isArray(overlay?.deleted)
        ? new Set(overlay.deleted.map((p) => path.resolve(rootDir, p)))
        : null;

  const inputs =
    targets.length > 0
      ? targets
      : Array.isArray(config.autoTargets) && config.autoTargets.length > 0
        ? config.autoTargets
        : [rootDir];

  for (const target of inputs) {
    const abs = path.resolve(rootDir, target);
    if (overlayDeleted?.has(abs)) continue;
    if (overlayFiles?.has(abs)) {
      discovered.add(abs);
      continue;
    }
    if (!fs.existsSync(abs)) {
      // Check if target is a virtual directory introduced solely by overlay files
      const prefix = abs.endsWith(path.sep) ? abs : abs + path.sep;
      let matchedOverlayDir = false;
      if (overlayFiles) {
        for (const fp of overlayFiles.keys()) {
          if (fp.startsWith(prefix) && fileRegex.test(path.basename(fp))) {
            discovered.add(fp);
            matchedOverlayDir = true;
          }
        }
      }
      if (!matchedOverlayDir) {
        throw new Error(`Test target not found: ${target} (${abs})`);
      }
      continue;
    }
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      discovered.add(abs);
    } else if (stat.isDirectory()) {
      walkDirectory(abs, discovered, fileRegex);
      if (overlayFiles) {
        const prefix = abs.endsWith(path.sep) ? abs : abs + path.sep;
        for (const fp of overlayFiles.keys()) {
          if ((fp === abs || fp.startsWith(prefix)) && fileRegex.test(path.basename(fp))) {
            discovered.add(fp);
          }
        }
      }
    }
  }

  if (overlayDeleted && overlayDeleted.size > 0) {
    for (const del of overlayDeleted) {
      discovered.delete(del);
    }
  }

  let files = Array.from(discovered).sort();

  if (Array.isArray(config.exclude) && config.exclude.length > 0) {
    const excludeMatchers = config.exclude.map((pat) => {
      if (pat instanceof RegExp) return (rel) => pat.test(rel);
      const rawPat = String(pat);
      const hasLeadingDoubleStar = rawPat.startsWith('**/');
      const s = hasLeadingDoubleStar ? rawPat.slice(3) : rawPat;
      if (s.includes('*')) {
        const prefix = hasLeadingDoubleStar ? '(?:^|.*/)' : '^';
        const re = new RegExp(prefix + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$');
        return (rel) => re.test(rel) || re.test(path.basename(rel));
      }
      return (rel) => rel === s || rel.endsWith('/' + s) || rel.includes('/' + s + '/') || path.basename(rel) === s;
    });
    files = files.filter((fp) => {
      const rel = path.relative(rootDir, fp).replace(/\\/g, '/');
      return !excludeMatchers.some((fn) => fn(rel));
    });
  }

  // Apply deterministic sharding (e.g., --shard 1/4)
  if (config.shard) {
    const { index, total } = config.shard;
    files = files.filter((_, i) => (i % total) === (index - 1));
  }

  return files.map((filePath) => {
    const source = overlayFiles?.has(filePath)
      ? overlayFiles.get(filePath)
      : fs.readFileSync(filePath, 'utf8');
    const directives = parseFileDirectives(source);
    const relPath = path.relative(rootDir, filePath);
    const affinityKey = path.dirname(relPath) || '.';
    return {
      filePath,
      relPath,
      affinityKey,
      directives,
      sizeBytes: Buffer.byteLength(source, 'utf8'),
    };
  });
}

function walkDirectory(dir, out, fileRegex = TEST_FILE_REGEX) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walkDirectory(path.join(dir, entry.name), out, fileRegex);
    } else if (entry.isFile() && fileRegex.test(entry.name)) {
      out.add(path.join(dir, entry.name));
    }
  }
}
