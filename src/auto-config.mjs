import fs from 'node:fs';
import path from 'node:path';
import { resolveHostTranspiler } from './compiler/transformer.mjs';
import { resolveHostDom } from './sandbox/dom-env.mjs';

/**
 * Zero-dependency project configuration auto-discovery.
 *
 * Reads existing repo configuration files (`tsconfig.json`, `vitest.config.*`,
 * `vite.config.*`, `jest.config.*`, `package.json`) statically — without executing
 * arbitrary Vite/Jest plugin code — so developers can run `edge-test --hybrid`
 * in existing repositories with zero manual config.
 */
export function discoverProjectConfig(rootDir) {
  const absRoot = path.resolve(rootDir || process.cwd());
  const detected = {
    sources: [],
    environment: undefined,
    setupFiles: [],
    alias: {},
    exclude: [],
    targets: [],
    globals: undefined,
    transpiler: undefined,
    heavyRunner: undefined,
    browserMode: false,
    customVirtualPrefixes: [],
  };

  // 1. tsconfig.json / jsconfig.json paths -> alias
  readTsConfigAliases(absRoot, detected);

  // 2. vitest.config.* / vite.config.*
  const vitestFound = readVitestConfig(absRoot, detected);

  // 3. jest.config.* / package.json#jest
  const jestFound = readJestConfig(absRoot, detected);

  if (vitestFound && !detected.heavyRunner) {
    detected.heavyRunner = 'vitest';
  } else if (jestFound && !detected.heavyRunner) {
    detected.heavyRunner = 'jest';
  }

  // 4. Enable `transpiler: 'auto'` automatically if host transpiler exists in a TS/Vitest/Jest repo
  if (resolveHostTranspiler(absRoot)) {
    detected.transpiler = 'auto';
  }

  // 5. If Vitest/Jest config didn't specify environment but DOM library is installed in a React repo,
  // leave environment undefined unless explicitly configured (hybrid-router promotes per-file).
  if (detected.environment && detected.environment !== 'node') {
    const domHit = resolveHostDom(absRoot, detected.environment) || resolveHostDom(absRoot, 'dom');
    if (!domHit) {
      detected.environment = undefined;
    }
  }

  // 6. Auto-exclude Playwright E2E directory if playwright.config.* is present
  readPlaywrightExclude(absRoot, detected);

  // Deduplicate lists
  detected.setupFiles = Array.from(new Set(detected.setupFiles));
  detected.exclude = Array.from(new Set(detected.exclude));
  detected.targets = Array.from(new Set(detected.targets));
  detected.customVirtualPrefixes = Array.from(new Set(detected.customVirtualPrefixes));

  return detected;
}

function readPlaywrightExclude(absRoot, detected) {
  for (const name of ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs']) {
    const fp = path.join(absRoot, name);
    if (!fs.existsSync(fp)) continue;
    try {
      const src = fs.readFileSync(fp, 'utf8').replace(/\/\/[^\n]*/g, '');
      const m = src.match(/\btestDir\s*:\s*['"]([^'"]+)['"]/);
      const dir = m ? m[1].replace(/^\.\//, '').replace(/\/$/, '') : 'e2e';
      if (dir && fs.existsSync(path.join(absRoot, dir))) {
        detected.exclude.push(`**/${dir}/**`);
      }
    } catch {
      // ignore unreadable playwright config
    }
    break;
  }
}

function stripJsonCommentsAndTrailingCommas(raw) {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readJsonLoose(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
  } catch {
    return null;
  }
}

function readTsConfigAliases(absRoot, detected) {
  for (const name of ['tsconfig.json', 'tsconfig.test.json', 'jsconfig.json']) {
    const fp = path.join(absRoot, name);
    const parsed = readJsonLoose(fp);
    if (!parsed?.compilerOptions?.paths) continue;
    detected.sources.push(name);
    const baseDir = parsed.compilerOptions.baseUrl
      ? path.resolve(absRoot, parsed.compilerOptions.baseUrl)
      : absRoot;
    for (const [pattern, targets] of Object.entries(parsed.compilerOptions.paths)) {
      if (!Array.isArray(targets) || targets.length === 0) continue;
      const firstTarget = String(targets[0]);
      if (pattern.endsWith('/*') && firstTarget.endsWith('/*')) {
        const prefix = pattern.slice(0, -2);
        const targetDir = path.resolve(baseDir, firstTarget.slice(0, -2));
        // module-resolver uses path.dirname(replacement) for prefix aliases, so point inside targetDir
        if (prefix && !detected.alias[prefix]) {
          detected.alias[prefix] = path.join(targetDir, 'index.ts');
        }
      } else if (!pattern.includes('*') && !firstTarget.includes('*')) {
        const resolvedTarget = path.resolve(baseDir, firstTarget);
        if (!detected.alias[pattern]) {
          detected.alias[pattern] = resolvedTarget;
        }
      }
    }
  }
}

function extractStringArrayLiteral(body, keyName) {
  const arrRe = new RegExp(`\\b${keyName}\\s*:\\s*\\[([\\s\\S]*?)\\]`);
  const m = body.match(arrRe);
  if (m) {
    const items = [];
    const strRe = /['"]([^'"]+)['"]/g;
    let sm;
    while ((sm = strRe.exec(m[1])) !== null) {
      items.push(sm[1]);
    }
    return items;
  }
  const singleRe = new RegExp(`\\b${keyName}\\s*:\\s*['"]([^'"]+)['"]`);
  const sm = body.match(singleRe);
  if (sm) return [sm[1]];
  return null;
}

function readVitestConfig(absRoot, detected) {
  const candidates = [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.cts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vitest.config.cjs',
    'vite.config.ts',
    'vite.config.mts',
    'vite.config.js',
    'vite.config.mjs',
  ];

  let matchedAny = false;
  for (const name of candidates) {
    const fp = path.join(absRoot, name);
    if (!fs.existsSync(fp)) continue;
    let src;
    try {
      src = fs.readFileSync(fp, 'utf8');
    } catch {
      continue;
    }
    // Skip vite.config.* files that have no `test:` block
    if (name.startsWith('vite.') && !/\btest\s*:\s*\{/.test(src)) continue;

    matchedAny = true;
    detected.sources.push(name);

    // Strip single-line comments to avoid matching commented-out config lines
    const clean = src.replace(/\/\/[^\n]*/g, '');

    // Environment: `environment: 'jsdom' | 'happy-dom' | 'node'`
    const envMatch = clean.match(/\benvironment\s*:\s*['"](jsdom|happy-dom|node)['"]/);
    if (envMatch && !detected.environment) {
      detected.environment = envMatch[1];
    }

    // Browser mode detection (`browser: { enabled: true ... }` or `@vitest/browser-playwright`)
    if (/\bbrowser\s*:\s*\{[\s\S]*?enabled\s*:\s*true/.test(clean) || /@vitest\/browser-/.test(clean)) {
      detected.browserMode = true;
    }

    // Custom Vite plugin virtual prefixes (e.g. `source.startsWith('compiler:')`)
    const prefixRe = /\.startsWith\(\s*['"]([a-zA-Z0-9_-]+:)['"]\s*\)/g;
    let pm;
    while ((pm = prefixRe.exec(clean)) !== null) {
      detected.customVirtualPrefixes.push(pm[1]);
    }

    // Globals
    const globalsMatch = clean.match(/\bglobals\s*:\s*(true|false)/);
    if (globalsMatch && detected.globals === undefined) {
      detected.globals = globalsMatch[1] === 'true';
    }

    // Test dir
    const dirMatch = clean.match(/\bdir\s*:\s*['"]([^'"]+)['"]/);
    if (dirMatch) {
      const candidateDir = path.resolve(absRoot, dirMatch[1]);
      if (fs.existsSync(candidateDir)) {
        detected.targets.push(dirMatch[1].replace(/^\.\//, ''));
      }
    }

    // setupFiles
    const setups = extractStringArrayLiteral(clean, 'setupFiles');
    if (setups) {
      for (const sf of setups) {
        // Only register local files that exist on disk (skip bare package setup plugins like 'vitest-browser-react')
        const absSf = path.resolve(absRoot, sf);
        if (fs.existsSync(absSf) && fs.statSync(absSf).isFile()) {
          detected.setupFiles.push(path.relative(absRoot, absSf));
        }
      }
    }

    // exclude
    const excludes = extractStringArrayLiteral(clean, 'exclude');
    if (excludes) {
      detected.exclude.push(...excludes);
    }

    // resolve.alias array style: { find: /^pkg$/, replacement: resolve('./src/index.ts') }
    const aliasEntryRe =
      /\{\s*find\s*:\s*(?:\/\^([^/$*()]+)\$\/|\/\^([^/$*(]+)\(\.\*\)\$\/|['"]([^'"]+)['"])\s*,\s*replacement\s*:\s*(?:(?:path\.)?resolve\([^)]*?['"]([^'"]+)['"]\s*\)|['"]([^'"]+)['"])/g;
    let am;
    while ((am = aliasEntryRe.exec(clean)) !== null) {
      const exactRegexName = am[1];
      const prefixRegexName = am[2];
      const literalName = am[3];
      const rawReplacement = am[4] || am[5];
      if (!rawReplacement) continue;

      if (exactRegexName || literalName) {
        const key = (exactRegexName || literalName).replace(/\\\//g, '/');
        const resolved = path.resolve(absRoot, rawReplacement);
        if (fs.existsSync(resolved) || fs.existsSync(resolved + '.ts')) {
          detected.alias[key] = resolved;
        }
      } else if (prefixRegexName) {
        // e.g. /^zustand(.*)$/ -> resolve('./src/$1.ts'): expand direct top-level files/subpaths under src
        const basePkg = prefixRegexName.replace(/\\\//g, '/').replace(/\/$/, '');
        const cleanRepl = rawReplacement.replace(/\/?\$1(?:\.[a-z]+)?$/, '');
        const srcDir = path.resolve(absRoot, cleanRepl);
        if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
          if (!detected.alias[basePkg]) {
            const idx = findIndexEntry(srcDir);
            if (idx) detected.alias[basePkg] = idx;
          }
          expandSubpathAliases(basePkg, srcDir, detected.alias);
        }
      }
    }

    // resolve.alias object literal style: alias: { '@': resolve(__dirname, 'src'), ... }
    const aliasObjMatch = clean.match(/\balias\s*:\s*\{([\s\S]*?)\}/);
    if (aliasObjMatch) {
      const pairRe =
        /['"]([^'"]+)['"]\s*:\s*(?:(?:path\.)?resolve\([^)]*?['"]([^'"]+)['"]\s*\)|['"]([^'"]+)['"])/g;
      let pair;
      while ((pair = pairRe.exec(aliasObjMatch[1])) !== null) {
        const key = pair[1];
        const rawRepl = pair[2] || pair[3];
        if (!key || !rawRepl) continue;
        const resolved = path.resolve(absRoot, rawRepl);
        if (!detected.alias[key]) {
          if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
            const idx = findIndexEntry(resolved) || path.join(resolved, 'index.ts');
            detected.alias[key] = idx;
          } else {
            detected.alias[key] = resolved;
          }
        }
      }
    }

    break;
  }

  return matchedAny;
}

function readJestConfig(absRoot, detected) {
  let cfgObj = null;
  let sourceName = null;
  let rawSrc = '';

  const pkg = readJsonLoose(path.join(absRoot, 'package.json'));
  if (pkg?.jest && typeof pkg.jest === 'object') {
    cfgObj = pkg.jest;
    sourceName = 'package.json#jest';
  }

  if (!cfgObj) {
    for (const name of ['jest.config.json', 'jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.ts']) {
      const fp = path.join(absRoot, name);
      if (!fs.existsSync(fp)) continue;
      sourceName = name;
      if (name.endsWith('.json')) {
        cfgObj = readJsonLoose(fp);
      } else {
        try {
          rawSrc = fs.readFileSync(fp, 'utf8');
        } catch {
          rawSrc = '';
        }
      }
      break;
    }
  }

  if (!sourceName) return false;
  detected.sources.push(sourceName);

  const expandRootDir = (p) => String(p).replace(/<rootDir>/g, absRoot);

  if (cfgObj) {
    if (typeof cfgObj.testEnvironment === 'string' && !detected.environment) {
      if (/jsdom/i.test(cfgObj.testEnvironment)) detected.environment = 'jsdom';
      else if (/happy-dom/i.test(cfgObj.testEnvironment)) detected.environment = 'happy-dom';
      else if (/node/i.test(cfgObj.testEnvironment)) detected.environment = 'node';
    }
    const setups = [...(cfgObj.setupFiles || []), ...(cfgObj.setupFilesAfterEnv || [])];
    for (const sf of setups) {
      const absSf = path.resolve(absRoot, expandRootDir(sf));
      if (fs.existsSync(absSf) && fs.statSync(absSf).isFile()) {
        detected.setupFiles.push(path.relative(absRoot, absSf));
      }
    }
    if (cfgObj.moduleNameMapper && typeof cfgObj.moduleNameMapper === 'object') {
      for (const [pat, repl] of Object.entries(cfgObj.moduleNameMapper)) {
        if (typeof repl !== 'string') continue;
        const exact = pat.match(/^\^([A-Za-z0-9_@/-]+)\$$/);
        if (exact) {
          const absRepl = path.resolve(absRoot, expandRootDir(repl));
          if (!detected.alias[exact[1]]) detected.alias[exact[1]] = absRepl;
        }
      }
    }
    if (Array.isArray(cfgObj.testPathIgnorePatterns)) {
      for (const pat of cfgObj.testPathIgnorePatterns) {
        const cleanPat = String(pat).replace(/<rootDir>\/?/g, '').replace(/^\/|\/$/g, '');
        if (cleanPat && !cleanPat.includes('node_modules')) {
          detected.exclude.push(`**/${cleanPat}/**`);
        }
      }
    }
    return true;
  }

  // Static parse of JS/TS jest.config.*
  const clean = rawSrc.replace(/\/\/[^\n]*/g, '');
  const envMatch = clean.match(/\btestEnvironment\s*:\s*['"]([^'"]+)['"]/);
  if (envMatch && !detected.environment) {
    if (/jsdom/i.test(envMatch[1])) detected.environment = 'jsdom';
    else if (/happy-dom/i.test(envMatch[1])) detected.environment = 'happy-dom';
    else if (/node/i.test(envMatch[1])) detected.environment = 'node';
  }
  for (const key of ['setupFiles', 'setupFilesAfterEnv']) {
    const arr = extractStringArrayLiteral(clean, key);
    if (!arr) continue;
    for (const sf of arr) {
      const absSf = path.resolve(absRoot, expandRootDir(sf));
      if (fs.existsSync(absSf) && fs.statSync(absSf).isFile()) {
        detected.setupFiles.push(path.relative(absRoot, absSf));
      }
    }
  }
  const ignoreArr = extractStringArrayLiteral(clean, 'testPathIgnorePatterns');
  if (ignoreArr) {
    for (const pat of ignoreArr) {
      const cleanPat = pat.replace(/<rootDir>\/?/g, '').replace(/^\/|\/$/g, '');
      if (cleanPat && !cleanPat.includes('node_modules')) {
        detected.exclude.push(`**/${cleanPat}/**`);
      }
    }
  }
  const mapperMatch = clean.match(/\bmoduleNameMapper\s*:\s*\{([\s\S]*?)\}/);
  if (mapperMatch) {
    const pairRe = /['"]\^([A-Za-z0-9_@/-]+)\$['"]\s*:\s*['"]([^'"]+)['"]/g;
    let pm;
    while ((pm = pairRe.exec(mapperMatch[1])) !== null) {
      const absRepl = path.resolve(absRoot, expandRootDir(pm[2]));
      if (!detected.alias[pm[1]]) detected.alias[pm[1]] = absRepl;
    }
  }

  return true;
}

function findIndexEntry(dir) {
  for (const cand of ['index.ts', 'index.tsx', 'index.js', 'index.mjs']) {
    const fp = path.join(dir, cand);
    if (fs.existsSync(fp)) return fp;
  }
  return null;
}

function expandSubpathAliases(basePkg, srcDir, aliasMap, depth = 0, prefix = '') {
  if (depth > 2) return;
  let entries;
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name === '__tests__' || ent.name === 'tests') continue;
    const full = path.join(srcDir, ent.name);
    if (ent.isDirectory()) {
      const subPrefix = prefix ? `${prefix}/${ent.name}` : ent.name;
      const idx = findIndexEntry(full);
      if (idx && !aliasMap[`${basePkg}/${subPrefix}`]) {
        aliasMap[`${basePkg}/${subPrefix}`] = idx;
      }
      expandSubpathAliases(basePkg, full, aliasMap, depth + 1, subPrefix);
    } else if (ent.isFile() && /\.(ts|tsx|js|mjs)$/.test(ent.name) && !/\.d\.ts$/.test(ent.name)) {
      const stem = ent.name.replace(/\.(ts|tsx|js|mjs)$/, '');
      if (stem === 'index') continue;
      const subPath = prefix ? `${prefix}/${stem}` : stem;
      if (!aliasMap[`${basePkg}/${subPath}`]) {
        aliasMap[`${basePkg}/${subPath}`] = full;
      }
    }
  }
}
