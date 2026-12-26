import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { describe, test, expect } from 'edge:test';

describe('Copy-on-Write VFS Transactional Isolation Across Tests', () => {
  test('can delete and overwrite real workspace files safely inside CoW overlay', async () => {
    expect(fs.existsSync('package.json')).toBe(true);
    await fsp.unlink('package.json');
    expect(fs.existsSync('package.json')).toBe(false);

    await fsp.mkdir('ephemeral-sandbox', { recursive: true });
    await fsp.writeFile('ephemeral-sandbox/state.json', JSON.stringify({ dirty: true }));
    expect(JSON.parse(await fsp.readFile('ephemeral-sandbox/state.json', 'utf8'))).toEqual({ dirty: true });
  });

  test('subsequent test sees package.json intact and ephemeral-sandbox rolled back', async () => {
    expect(fs.existsSync('package.json')).toBe(true);
    const pkg = JSON.parse(await fsp.readFile('package.json', 'utf8'));
    expect(pkg.name).toBe('edge-test');
    expect(fs.existsSync('ephemeral-sandbox/state.json')).toBe(false);
  });
});
