import { describe, test, expect } from 'edge:test';
import { EdgeVFS } from '../../src/sandbox/vfs.mjs';
import { ERROR_CODES } from '../../src/protocol.mjs';

describe('EdgeVFS (Copy-on-Write Overlay)', () => {
  test('reads host files while isolating writes strictly in memory', () => {
    const root = process.cwd();
    const vfs = new EdgeVFS({ mode: 'cow', cwd: root, allowedRoots: [root] });

    const pkg = JSON.parse(vfs.readFileSync('package.json', 'utf8'));
    expect(pkg.name).toBe('edge-test');

    vfs.mkdirSync('virtual-dir/nested', { recursive: true });
    vfs.writeFileSync('virtual-dir/nested/hello.txt', 'edge-isolate');
    expect(vfs.readFileSync('virtual-dir/nested/hello.txt', 'utf8')).toBe('edge-isolate');

    vfs.appendFileSync('virtual-dir/nested/hello.txt', '!');
    expect(vfs.readFileSync('virtual-dir/nested/hello.txt', 'utf8')).toBe('edge-isolate!');

    vfs.renameSync('virtual-dir/nested/hello.txt', 'virtual-dir/nested/moved.txt');
    expect(vfs.existsSync('virtual-dir/nested/hello.txt')).toBe(false);
    expect(vfs.readFileSync('virtual-dir/nested/moved.txt', 'utf8')).toBe('edge-isolate!');
    expect(vfs.readdirSync('virtual-dir/nested')).toEqual(['moved.txt']);
  });

  test('supports transactional snapshot and rollback', () => {
    const root = process.cwd();
    const vfs = new EdgeVFS({ mode: 'cow', cwd: root, allowedRoots: [root] });
    vfs.writeFileSync('base.txt', 'v1');
    const snap = vfs.snapshot();

    vfs.writeFileSync('base.txt', 'v2');
    vfs.writeFileSync('extra.txt', 'temp');
    vfs.unlinkSync('package.json');
    expect(vfs.existsSync('package.json')).toBe(false);
    expect(vfs.readFileSync('base.txt', 'utf8')).toBe('v2');

    vfs.restore(snap);
    expect(vfs.existsSync('package.json')).toBe(true);
    expect(vfs.existsSync('extra.txt')).toBe(false);
    expect(vfs.readFileSync('base.txt', 'utf8')).toBe('v1');
  });

  test('blocks sandbox root escapes and readonly writes', () => {
    const root = process.cwd();
    const ro = new EdgeVFS({ mode: 'readonly', cwd: root, allowedRoots: [root] });

    expect(() => ro.readFileSync('/etc/passwd', 'utf8')).toThrow(ERROR_CODES.FS_DENIED);
    expect(() => ro.writeFileSync('blocked.txt', 'nope')).toThrow(ERROR_CODES.FS_DENIED);
  });

  test('pure memory mode has zero host visibility', () => {
    const mem = new EdgeVFS({ mode: 'memory', cwd: '/app', allowedRoots: ['/app'] });
    expect(mem.existsSync('package.json')).toBe(false);
    mem.mkdirSync('/app/data', { recursive: true });
    mem.writeFileSync('/app/data/a.json', '{"ok":true}');
    expect(JSON.parse(mem.readFileSync('/app/data/a.json', 'utf8'))).toEqual({ ok: true });
  });

  test('enforces Linux OverlayFS opaque-dir semantics on rm + recreate, plus mkdtemp and truncate', () => {
    const root = process.cwd();
    const vfs = new EdgeVFS({ mode: 'cow', cwd: root, allowedRoots: [root] });

    // Remove existing host dir `benchmarks`, recreate it -> must NOT resurrect old host files!
    expect(vfs.readdirSync('benchmarks').length).toBeGreaterThan(0);
    vfs.rmSync('benchmarks', { recursive: true });
    expect(vfs.existsSync('benchmarks')).toBe(false);
    vfs.mkdirSync('benchmarks');
    expect(vfs.readdirSync('benchmarks')).toEqual([]);

    const tmp = vfs.mkdtempSync('sandbox-');
    vfs.writeFileSync(`${tmp}/log.txt`, 'abcdef');
    vfs.truncateSync(`${tmp}/log.txt`, 3);
    expect(vfs.readFileSync(`${tmp}/log.txt`, 'utf8')).toBe('abc');
  });
});
