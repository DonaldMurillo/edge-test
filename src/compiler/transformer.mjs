import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import moduleApi from 'node:module';

export const TRANSFORM_VERSION = 'v5-node22-ts-strip-esbuild-swc-tsc-classfields';

const TS_EXTENSIONS = new Set(['.ts', '.mts', '.cts']);
const JSX_EXTENSIONS = new Set(['.tsx', '.jsx']);
const ESM_EXTENSIONS = new Set(['.mjs', '.mts']);
const CJS_EXTENSIONS = new Set(['.cjs', '.cts']);

const packageTypeCache = new Map();
const esbuildCache = new Map();
const transpilerCache = new Map();

function tryRequireFromDirOrPnpm(dir, pkgName) {
  try {
    const req = moduleApi.createRequire(path.join(dir, 'package.json'));
    return req(pkgName);
  } catch {
    // Check pnpm virtual store (node_modules/.pnpm/<escaped>@*/node_modules/<pkgName>)
    try {
      const pnpmDir = path.join(dir, 'node_modules', '.pnpm');
      if (fs.existsSync(pnpmDir)) {
        const prefix = pkgName.replace('/', '+') + '@';
        const entries = fs.readdirSync(pnpmDir);
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          if (!entries[i].startsWith(prefix)) continue;
          const nestedPkgDir = path.join(pnpmDir, entries[i], 'node_modules', ...pkgName.split('/'));
          const nestedPkgJson = path.join(nestedPkgDir, 'package.json');
          if (fs.existsSync(nestedPkgJson)) {
            const req = moduleApi.createRequire(nestedPkgJson);
            return req(nestedPkgDir);
          }
        }
      }
    } catch {
      // ignore pnpm probe failure
    }
  }
  return null;
}

/**
 * Lazily locate `esbuild` installed in the target repo's node_modules (zero deps in edge-test).
 */
export function resolveHostEsbuild(searchFrom) {
  const key = path.resolve(searchFrom || process.cwd());
  if (esbuildCache.has(key)) return esbuildCache.get(key);
  let dir = key;
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isFile()) dir = path.dirname(dir);
  } catch {
    // ignore
  }
  while (true) {
    const mod = tryRequireFromDirOrPnpm(dir, 'esbuild');
    if (mod && typeof mod.transformSync === 'function') {
      esbuildCache.set(key, mod);
      return mod;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  esbuildCache.set(key, null);
  return null;
}

/**
 * Lazily locate the fastest host-installed JSX/TS transpiler in the target repo's node_modules:
 *   1. `esbuild` (~0.2ms/file)
 *   2. `@swc/core` (~0.3ms/file, used by Jest/Next repos)
 *   3. `typescript` (`ts.transpileModule`, universal fallback in TS repos)
 */
export function resolveHostTranspiler(searchFrom) {
  const key = path.resolve(searchFrom || process.cwd());
  if (transpilerCache.has(key)) return transpilerCache.get(key);
  let startDir = key;
  try {
    if (fs.existsSync(startDir) && fs.statSync(startDir).isFile()) startDir = path.dirname(startDir);
  } catch {
    // ignore
  }

  for (const kind of ['esbuild', '@swc/core', 'typescript']) {
    let dir = startDir;
    while (true) {
      const mod = tryRequireFromDirOrPnpm(dir, kind);
      if (kind === 'esbuild' && mod && typeof mod.transformSync === 'function') {
        const hit = { kind: 'esbuild', mod };
        transpilerCache.set(key, hit);
        return hit;
      }
      if (kind === '@swc/core' && mod && typeof mod.transformSync === 'function') {
        const hit = { kind: 'swc', mod };
        transpilerCache.set(key, hit);
        return hit;
      }
      if (kind === 'typescript' && mod && typeof mod.transpileModule === 'function') {
        const hit = { kind: 'typescript', mod };
        transpilerCache.set(key, hit);
        return hit;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  transpilerCache.set(key, null);
  return null;
}

/**
 * Determine whether a file should be loaded as ESM, CJS, or JSON.
 */
export function detectModuleFormat(filePath, sourceText = '') {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') return 'json';
  if (ESM_EXTENSIONS.has(ext) || JSX_EXTENSIONS.has(ext)) return 'esm';
  if (CJS_EXTENSIONS.has(ext)) return 'cjs';

  // For .js and .ts: check syntax signals first for TS/mixed modules, then nearest package.json
  const pkgType = findNearestPackageType(path.dirname(filePath));
  if (pkgType === 'module') {
    // Allow explicit CJS files only if clearly module.exports without ESM syntax
    if (ext === '.js' && !hasEsmSyntax(sourceText) && hasCjsSyntax(sourceText)) {
      return 'cjs';
    }
    return 'esm';
  }

  // Default CommonJS package scope: prefer CJS whenever CommonJS markers are present
  // (avoids misclassifying parsers like @babel/parser that contain 'export' in strings).
  if (ext === '.js' && hasCjsSyntax(sourceText)) return 'cjs';
  if (hasEsmSyntax(sourceText)) return 'esm';
  return 'cjs';
}

function findNearestPackageType(startDir) {
  let dir = startDir;
  const visited = [];
  while (true) {
    if (packageTypeCache.has(dir)) {
      const cached = packageTypeCache.get(dir);
      for (const d of visited) packageTypeCache.set(d, cached);
      return cached;
    }
    visited.push(dir);
    const pkgPath = path.join(dir, 'package.json');
    let exists = false;
    try {
      exists = fs.existsSync(pkgPath);
    } catch {
      exists = false;
    }
    if (exists) {
      let type = 'commonjs';
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        type = pkg.type === 'module' ? 'module' : 'commonjs';
      } catch {
        type = 'commonjs';
      }
      for (const d of visited) packageTypeCache.set(d, type);
      return type;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      for (const d of visited) packageTypeCache.set(d, 'commonjs');
      return 'commonjs';
    }
    dir = parent;
  }
}

function hasEsmSyntax(source) {
  // Strip single-line & block comments quickly to avoid false positives
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  return /(?:^|\n|\s)(?:import\s+(?:[\w*{}"']|type\s)|export\s+(?:default|const|let|var|function|async|class|enum|interface|type|\{|\*))/m.test(
    stripped
  );
}

function hasCjsSyntax(source) {
  return /\b(?:module\.exports|exports\.[A-Za-z_$]|require\s*\()/.test(source);
}

function runHostTranspiler(backend, filePath, rawSource, { ext, isJsx, jsxMode, jsxImportSource, sourcemap = false }) {
  if (backend.kind === 'esbuild') {
    const loader = ext === '.tsx' ? 'tsx' : ext === '.jsx' ? 'jsx' : 'ts';
    const esOpts = {
      loader,
      target: 'node22',
      sourcefile: filePath,
      tsconfigRaw: { compilerOptions: { useDefineForClassFields: false } },
      ...(sourcemap ? { sourcemap: 'external' } : {}),
    };
    if (isJsx) {
      esOpts.jsx = jsxMode;
      if (jsxImportSource) esOpts.jsxImportSource = jsxImportSource;
    }
    const res = backend.mod.transformSync(rawSource, esOpts);
    return { code: res.code, map: sourcemap ? res.map || null : null };
  }

  if (backend.kind === 'swc') {
    const isTs = ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts';
    const swcOpts = {
      filename: filePath,
      ...(sourcemap ? { sourceMaps: true } : {}),
      jsc: {
        target: 'es2022',
        parser: isTs
          ? { syntax: 'typescript', tsx: ext === '.tsx', decorators: true }
          : { syntax: 'ecmascript', jsx: ext === '.jsx' },
        transform: {
          useDefineForClassFields: false,
          ...(isJsx
            ? {
                react: {
                  runtime: jsxMode === 'transform' ? 'classic' : 'automatic',
                  ...(jsxImportSource ? { importSource: jsxImportSource } : {}),
                },
              }
            : {}),
        },
      },
      module: { type: 'es6' },
    };
    const res = backend.mod.transformSync(rawSource, swcOpts);
    return { code: res.code, map: sourcemap ? res.map || null : null };
  }

  // Fallback: TypeScript compiler API (`ts.transpileModule`)
  const ts = backend.mod;
  const compilerOptions = {
    target: ts.ScriptTarget?.ES2022 ?? 9,
    module: ts.ModuleKind?.ESNext ?? 99,
    useDefineForClassFields: false,
    ...(sourcemap ? { sourceMap: true } : {}),
    jsx:
      jsxMode === 'transform'
        ? (ts.JsxEmit?.React ?? 2)
        : (ts.JsxEmit?.ReactJSX ?? 4),
    esModuleInterop: true,
    isolatedModules: true,
    ...(jsxImportSource ? { jsxImportSource } : {}),
  };
  const res = ts.transpileModule(rawSource, { fileName: filePath, compilerOptions });
  return { code: res.outputText, map: sourcemap ? res.sourceMapText || null : null };
}

/**
 * Transform TypeScript / JSX -> JavaScript using Node 22's built-in SWC/Amaro stripper
 * by default (zero deps), or optional host-installed `esbuild` / `@swc/core` / `typescript`
 * when `transpiler` is `'esbuild'` or `'auto'` (for `.tsx`/`.jsx` and legacy TS).
 */
export function transformSource(filePath, rawSource, options = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const transpiler = options.transpiler || 'native';
  const jsxMode = options.jsx || 'automatic';
  const jsxImportSource = options.jsxImportSource || null;
  const wantSourceMap = Boolean(options.sourcemap);
  const searchRoot = options.rootDir || path.dirname(filePath);

  const isJsx = JSX_EXTENSIONS.has(ext);
  const isTs = TS_EXTENSIONS.has(ext);
  const hasTsOverrideField = isTs && /\boverride\s+[A-Za-z_$][\w$]*\s*!\s*:/.test(rawSource);
  const useHostTranspiler =
    (isJsx && transpiler !== 'native') ||
    (isTs && (transpiler === 'esbuild' || (transpiler === 'auto' && hasTsOverrideField)));

  let hostBackend = null;
  if (useHostTranspiler) {
    hostBackend = resolveHostTranspiler(searchRoot) || resolveHostTranspiler(filePath);
  }

  const contentHash = crypto
    .createHash('sha256')
    .update(TRANSFORM_VERSION)
    .update('\0')
    .update(hostBackend ? `${hostBackend.kind}:${jsxMode}:${jsxImportSource || ''}` : 'native')
    .update('\0')
    .update(rawSource)
    .digest('hex')
    .slice(0, 24);

  let code = rawSource;
  let sourceMap = null;
  let transformed = false;
  let usedTranspiler = 'none';

  if (useHostTranspiler) {
    if (hostBackend) {
      const res = runHostTranspiler(hostBackend, filePath, rawSource, {
        ext,
        isJsx,
        jsxMode,
        jsxImportSource,
        sourcemap: wantSourceMap,
      });
      code = res.code;
      sourceMap = res.map;
      transformed = true;
      usedTranspiler = hostBackend.kind;
    } else if (isJsx) {
      throw new Error(
        `JSX/TSX file "${filePath}" requires a host transpiler (esbuild, @swc/core, or typescript in node_modules) or --hybrid heavy-lane routing.`
      );
    }
  }

  if (!transformed && isTs) {
    if (typeof moduleApi.stripTypeScriptTypes !== 'function') {
      throw new Error(
        `TypeScript file "${filePath}" requires Node.js >=22.12 with module.stripTypeScriptTypes.`
      );
    }
    // Prefer 'strip' mode (faster, preserves exact whitespace/fn.toString()/line numbers);
    // fall back to 'transform' only for TS syntax like enums, namespaces, or parameter properties.
    try {
      code = moduleApi.stripTypeScriptTypes(rawSource, { mode: 'strip' });
    } catch {
      code = moduleApi.stripTypeScriptTypes(rawSource, {
        mode: 'transform',
        sourceUrl: filePath,
      });
    }
    transformed = true;
    usedTranspiler = 'native';
  }

  const format = detectModuleFormat(filePath, code);

  if (format === 'esm') {
    let prefix = '';
    if (/\b__filename\b/.test(code) && !/\b(?:const|let|var|function)\s+__filename\b/.test(code)) {
      prefix += 'const __filename = import.meta.filename; ';
    }
    if (/\b__dirname\b/.test(code) && !/\b(?:const|let|var|function)\s+__dirname\b/.test(code)) {
      prefix += 'const __dirname = import.meta.dirname; ';
    }
    if (prefix) {
      if (code.startsWith('#!')) {
        const nl = code.indexOf('\n');
        code = nl === -1 ? code : code.slice(0, nl + 1) + prefix + code.slice(nl + 1);
      } else {
        code = prefix + code;
      }
    }
  }

  return {
    filePath,
    code,
    sourceMap,
    format,
    transformed,
    usedTranspiler,
    contentHash,
  };
}
