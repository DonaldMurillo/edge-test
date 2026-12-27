import fs from 'node:fs';
import path from 'node:path';
import moduleApi from 'node:module';
import { fileURLToPath } from 'node:url';

const BUILTIN_SET = new Set(moduleApi.builtinModules);
const TRY_EXTENSIONS = ['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts', '.json'];

export const VIRTUAL_MODULES = new Set([
  'edge:test',
  'edge:env',
  'edge:mock',
  'edge:clock',
  'edge:vfs',
  'edge:fetch',
  'vitest',
  '@jest/globals',
  'expect',
]);

export function isVirtualModule(specifier) {
  return VIRTUAL_MODULES.has(specifier);
}

export function normalizeBuiltin(specifier) {
  if (moduleApi.isBuiltin(specifier)) {
    return specifier.startsWith('node:') ? specifier : `node:${specifier}`;
  }
  if (specifier.startsWith('node:')) {
    const bare = specifier.slice(5);
    if (BUILTIN_SET.has(bare) || BUILTIN_SET.has(specifier)) return specifier;
  } else if (BUILTIN_SET.has(specifier)) {
    return `node:${specifier}`;
  }
  return null;
}

/**
 * Resolve a module specifier from a referencing file path.
 * Returns:
 *   { kind: 'virtual', specifier }
 *   { kind: 'builtin', specifier: 'node:...' }
 *   { kind: 'file', filePath: '/abs/path' }
 */
export function resolveSpecifier(specifier, parentFilePath, mode = 'esm', alias = null, overlay = null) {
  if (alias && typeof alias === 'object') {
    if (Object.prototype.hasOwnProperty.call(alias, specifier)) {
      const target = alias[specifier];
      const hit = resolveFileCandidate(target, mode, overlay);
      if (hit) return { kind: 'file', filePath: hit };
    }
    for (const [prefix, replacement] of Object.entries(alias)) {
      if (specifier.startsWith(prefix + '/')) {
        const rest = specifier.slice(prefix.length + 1);
        const candidate = path.resolve(path.dirname(replacement), rest);
        const hit = resolveFileCandidate(candidate, mode, overlay);
        if (hit) return { kind: 'file', filePath: hit };
      }
    }
  }

  if (isVirtualModule(specifier)) {
    return { kind: 'virtual', specifier };
  }

  const builtin = normalizeBuiltin(specifier);
  if (builtin) {
    return { kind: 'builtin', specifier: builtin };
  }

  // file:// URL
  if (specifier.startsWith('file://')) {
    const abs = fileURLToPath(specifier);
    const found = resolveFileCandidate(abs, mode, overlay);
    if (found) return { kind: 'file', filePath: found };
    throw new Error(`Cannot find module '${specifier}' imported from '${parentFilePath}'`);
  }

  // Relative or absolute filesystem path
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/') || specifier === '.' || specifier === '..') {
    const baseDir = parentFilePath ? path.dirname(parentFilePath) : process.cwd();
    const candidate = path.resolve(baseDir, specifier);
    const found = resolveFileCandidate(candidate, mode, overlay);
    if (found) return { kind: 'file', filePath: found };
    throw new Error(`Cannot find module '${specifier}' imported from '${parentFilePath}'`);
  }

  // Check package.json self-reference (e.g. `import ... from 'es-toolkit/compat'`)
  const selfResolved = resolvePackageSelfReference(specifier, parentFilePath, mode, overlay);
  if (selfResolved) {
    return { kind: 'file', filePath: selfResolved };
  }

  // Bare package specifier via Node resolution (supports ESM exports + CJS)
  const pkgResolved = resolveNodeModulesPackage(specifier, parentFilePath, mode, overlay);
  if (pkgResolved) {
    return { kind: 'file', filePath: pkgResolved };
  }

  try {
    const req = moduleApi.createRequire(parentFilePath || path.join(process.cwd(), 'index.js'));
    const resolved = req.resolve(specifier);
    return { kind: 'file', filePath: resolved };
  } catch {
    throw new Error(`Cannot resolve package '${specifier}' from '${parentFilePath}'`);
  }
}

const pkgJsonCache = new Map();

export function clearResolverCaches() {
  pkgJsonCache.clear();
  realpathCache.clear();
}

function readPkgJson(pkgPath, overlay = null) {
  const abs = path.resolve(pkgPath);
  if (overlay?.deleted?.has(abs)) return null;
  if (overlay?.files?.has(abs)) {
    try {
      return JSON.parse(overlay.files.get(abs));
    } catch {
      return null;
    }
  }
  if (pkgJsonCache.has(abs)) return pkgJsonCache.get(abs);
  try {
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (pkgJsonCache.size > 2000) pkgJsonCache.clear();
    pkgJsonCache.set(abs, parsed);
    return parsed;
  } catch {
    pkgJsonCache.set(abs, null);
    return null;
  }
}

function matchExportsSubpath(exportsField, subpath, mode = 'esm') {
  if (!exportsField) return null;
  if (typeof exportsField === 'string') {
    return subpath === '.' ? exportsField : null;
  }
  if (typeof exportsField !== 'object') return null;

  // Conditional object at root (no '.' keys)
  const keys = Object.keys(exportsField);
  if (keys.length > 0 && !keys[0].startsWith('.')) {
    return subpath === '.' ? resolveExportTarget(exportsField, mode) : null;
  }

  // Exact match
  if (Object.prototype.hasOwnProperty.call(exportsField, subpath)) {
    return resolveExportTarget(exportsField[subpath], mode);
  }

  // Wildcard pattern match (longest prefix wins)
  let bestKey = null;
  let bestStar = null;
  for (const key of keys) {
    const starIdx = key.indexOf('*');
    if (starIdx === -1) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      if (!bestKey || prefix.length > bestKey.indexOf('*')) {
        bestKey = key;
        bestStar = subpath.slice(prefix.length, suffix.length ? -suffix.length : undefined);
      }
    }
  }
  if (bestKey) {
    const target = resolveExportTarget(exportsField[bestKey], mode);
    if (typeof target === 'string') {
      return target.replace('*', bestStar);
    }
  }
  return null;
}

function resolveExportTarget(entry, mode = 'esm') {
  if (entry === null || entry === undefined) return null;
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const hit = resolveExportTarget(item, mode);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof entry === 'object') {
    const order =
      mode === 'cjs'
        ? ['require', 'node', 'default', 'import']
        : ['import', 'node', 'module', 'default', 'require'];
    for (const cond of order) {
      if (cond in entry) {
        const hit = resolveExportTarget(entry[cond], mode);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function splitBareSpecifier(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    if (parts.length < 2) return null;
    const pkgName = `${parts[0]}/${parts[1]}`;
    const rest = parts.slice(2).join('/');
    return { pkgName, subpath: rest ? `./${rest}` : '.' };
  }
  const slash = specifier.indexOf('/');
  if (slash === -1) return { pkgName: specifier, subpath: '.' };
  return { pkgName: specifier.slice(0, slash), subpath: `./${specifier.slice(slash + 1)}` };
}

function resolvePackageSelfReference(specifier, parentFilePath, mode = 'esm', overlay = null) {
  const split = splitBareSpecifier(specifier);
  if (!split) return null;
  let dir = parentFilePath ? path.dirname(parentFilePath) : process.cwd();
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fileExistsInView(pkgPath, overlay)) {
      const pkg = readPkgJson(pkgPath, overlay);
      if (pkg && pkg.name === split.pkgName && pkg.exports) {
        const rel = matchExportsSubpath(pkg.exports, split.subpath, mode);
        if (rel) {
          const hit = resolveFileCandidate(path.resolve(dir, rel), mode, overlay);
          if (hit) return hit;
        }
      }
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function resolveNodeModulesPackage(specifier, parentFilePath, mode = 'esm', overlay = null) {
  const split = splitBareSpecifier(specifier);
  if (!split) return null;
  const startFile = parentFilePath ? resolveRealOrOverlayPath(parentFilePath, overlay) : null;
  let dir = startFile ? path.dirname(startFile) : process.cwd();
  while (true) {
    const pkgDir = path.join(dir, 'node_modules', split.pkgName);
    const pkgPath = path.join(pkgDir, 'package.json');
    if (isRegularFile(pkgPath)) {
      const realPkgDir = safeRealpath(pkgDir);
      const pkg = readPkgJson(path.join(realPkgDir, 'package.json'), overlay);
      if (pkg?.exports) {
        const rel = matchExportsSubpath(pkg.exports, split.subpath, mode);
        if (rel) {
          const hit = resolveFileCandidate(path.resolve(realPkgDir, rel), mode, overlay);
          if (hit) return hit;
        }
      }
      if (split.subpath === '.') {
        const entry = mode === 'cjs' ? (pkg?.main || 'index.js') : (pkg?.module || pkg?.main || 'index.js');
        const hit = resolveFileCandidate(path.resolve(realPkgDir, entry), mode, overlay);
        if (hit) return hit;
      } else {
        const hit = resolveFileCandidate(path.resolve(realPkgDir, split.subpath), mode, overlay);
        if (hit) return hit;
      }
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const realpathCache = new Map();

function safeRealpath(p) {
  if (realpathCache.has(p)) return realpathCache.get(p);
  try {
    const r = fs.realpathSync(p);
    if (realpathCache.size > 4000) realpathCache.clear();
    realpathCache.set(p, r);
    return r;
  } catch {
    realpathCache.set(p, p);
    return p;
  }
}

function fileExistsInView(p, overlay) {
  const abs = path.resolve(p);
  if (overlay?.files?.has(abs)) return true;
  if (overlay?.deleted?.has(abs)) return false;
  return isRegularFile(abs);
}

function dirExistsInView(p, overlay) {
  const abs = path.resolve(p);
  if (overlay?.files && overlay.files.size > 0) {
    const prefix = abs.endsWith(path.sep) ? abs : abs + path.sep;
    for (const fp of overlay.files.keys()) {
      if (fp.startsWith(prefix)) return true;
    }
  }
  return isDirectory(abs);
}

function resolveRealOrOverlayPath(p, overlay) {
  const abs = path.resolve(p);
  if (overlay?.files?.has(abs)) return abs;
  return safeRealpath(abs);
}

function resolveFileCandidate(candidate, mode = 'esm', overlay = null) {
  // Exact file match
  if (fileExistsInView(candidate, overlay)) return resolveRealOrOverlayPath(candidate, overlay);

  // TypeScript ESM convention: import './foo.js' when source is './foo.ts'
  if (candidate.endsWith('.js')) {
    const tsAlt = candidate.slice(0, -3) + '.ts';
    if (fileExistsInView(tsAlt, overlay)) return resolveRealOrOverlayPath(tsAlt, overlay);
  } else if (candidate.endsWith('.mjs')) {
    const mtsAlt = candidate.slice(0, -4) + '.mts';
    if (fileExistsInView(mtsAlt, overlay)) return resolveRealOrOverlayPath(mtsAlt, overlay);
  } else if (candidate.endsWith('.cjs')) {
    const ctsAlt = candidate.slice(0, -4) + '.cts';
    if (fileExistsInView(ctsAlt, overlay)) return resolveRealOrOverlayPath(ctsAlt, overlay);
  }

  // Extensionless file match
  const exts = mode === 'cjs' ? ['.js', '.json', '.cjs', '.mjs', '.ts', '.cts', '.mts'] : TRY_EXTENSIONS;
  for (const ext of exts) {
    if (fileExistsInView(candidate + ext, overlay)) return resolveRealOrOverlayPath(candidate + ext, overlay);
  }

  // Directory index match
  if (dirExistsInView(candidate, overlay)) {
    const realDir = isDirectory(candidate) ? safeRealpath(candidate) : path.resolve(candidate);
    const pkgFile = path.join(realDir, 'package.json');
    if (fileExistsInView(pkgFile, overlay)) {
      const pkg = readPkgJson(pkgFile, overlay);
      if (pkg) {
        const entry = mode === 'cjs' ? pkg.main : (pkg.module || pkg.main);
        if (entry) {
          const resolved = resolveFileCandidate(path.resolve(realDir, entry), mode, overlay);
          if (resolved) return resolved;
        }
      }
    }
    for (const ext of exts) {
      const idx = path.join(realDir, 'index' + ext);
      if (fileExistsInView(idx, overlay)) return resolveRealOrOverlayPath(idx, overlay);
    }
  }

  return null;
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
