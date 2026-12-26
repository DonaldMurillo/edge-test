import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runTests } from '../../src/index.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `edge-api-${prefix}-`));
}

describe('Integration API Mocking, Backend Mount, Fault Injection, & VCR Record/Replay', () => {
  test('supports relative URLs, :param routes, failOnce, tracked delay with virtual clock, mount + KV rollback, and toHaveFetched', async () => {
    const dir = makeTempDir('mock-routes');
    try {
      fs.writeFileSync(
        path.join(dir, 'api-integration.test.mjs'),
        `import { describe, test, expect } from 'edge:test';

        describe('API Integration Primitives', () => {
          test('resolves relative URLs, :param routes, query strings, POST bodies, and call spies', async (t) => {
            t.fetch.get('/api/users/:id', ({ params, query }) => ({
              json: { id: params.id, role: query.role || 'member' },
            }));
            t.fetch.post('/api/orders', async ({ json }) => {
              const payload = await json();
              return { status: 201, json: { orderId: 'ord_99', ...payload } };
            });

            const uRes = await fetch('/api/users/42?role=admin');
            expect(uRes.status).toBe(200);
            expect(await uRes.json()).toEqual({ id: '42', role: 'admin' });

            const oRes = await fetch('/api/orders', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ item: 'pro-plan', qty: 2 }),
            });
            expect(oRes.status).toBe(201);
            expect(await oRes.json()).toEqual({ orderId: 'ord_99', item: 'pro-plan', qty: 2 });

            expect(t.fetch).toHaveFetched('/api/users/:id', { method: 'GET', times: 1, status: 200 });
            expect(t.fetch).toHaveFetched('/api/orders', {
              method: 'POST',
              status: 201,
              body: { item: 'pro-plan', qty: 2 },
            });
            expect(t.fetch.lastCall('/api/orders')?.body).toEqual({ item: 'pro-plan', qty: 2 });
          });

          test('simulates HTTP 503 and network faults via failOnce + recovery', async (t) => {
            t.fetch.post('/api/checkout', () => ({ status: 200, json: { ok: true } }));
            t.fetch.failOnce('/api/checkout', 503);

            const first = await fetch('/api/checkout', { method: 'POST' });
            expect(first.status).toBe(503);

            const retry = await fetch('/api/checkout', { method: 'POST' });
            expect(retry.status).toBe(200);
            expect(await retry.json()).toEqual({ ok: true });

            t.fetch.failOnce('/api/offline', 'network');
            await expect(fetch('/api/offline')).rejects.toThrow(/Failed to fetch/);
          });

          test('simulates latency via delay() synchronized with t.clock fake timers', async (t) => {
            t.clock.install(Date.UTC(2026, 0, 1));
            t.fetch.delay('/api/slow', 250, { json: { ready: true } });

            let settled = false;
            const pending = fetch('/api/slow').then(async (r) => {
              settled = true;
              return r.json();
            });

            t.clock.tick(100);
            await Promise.resolve();
            expect(settled).toBe(false);

            t.clock.tick(150);
            const data = await pending;
            expect(settled).toBe(true);
            expect(data).toEqual({ ready: true });
          });

          test('mounts an in-process backend handler backed by transactional KV (Test A writes)', async (t) => {
            t.fetch.mount('/api', async (req, ctx) => {
              if (ctx.method === 'POST' && ctx.pathname === '/api/items') {
                const body = await ctx.json();
                await t.env.KV.put('item:' + body.id, JSON.stringify(body));
                return { status: 201, json: body };
              }
              if (ctx.method === 'GET' && ctx.pathname.startsWith('/api/items/')) {
                const id = ctx.pathname.split('/').pop();
                const stored = await t.env.KV.get('item:' + id);
                return stored ? { status: 200, json: JSON.parse(stored) } : { status: 404, json: { error: 'not found' } };
              }
              return { status: 404, json: { error: 'no route' } };
            });

            const created = await fetch('/api/items', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: 'abc', name: 'Widget' }),
            });
            expect(created.status).toBe(201);

            const fetched = await fetch('/api/items/abc');
            expect(fetched.status).toBe(200);
            expect(await fetched.json()).toEqual({ id: 'abc', name: 'Widget' });
          });

          test('rolls back mounts, mocks, calls, and KV completely between tests (Test B sees clean slate)', async (t) => {
            expect(t.fetch.calls).toHaveLength(0);
            expect(await t.env.KV.get('item:abc')).toBeNull();
            await expect(fetch('/api/items/abc')).rejects.toThrow(/ERR_EDGE_NETWORK_BLOCKED/);
          });
        });\n`
      );

      const res = await runTests([dir], { rootDir: dir, isolates: 1 });
      assert.equal(res.ok, true, JSON.stringify(res.files?.[0]?.tests || res.files?.[0]?.fileError, null, 2));
      assert.equal(res.summary.passedTests, 5);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('records HTTP cassettes with secret header/query scrubbing and replays deterministically offline', async () => {
    const dir = makeTempDir('vcr');
    let liveHits = 0;

    const server = http.createServer((req, res) => {
      liveHits += 1;
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'session=SUPER_SECRET_COOKIE; HttpOnly',
        'x-custom-trace': 'trace-123',
      });
      res.end(JSON.stringify({ ok: true, liveHits, path: req.url.split('?')[0] }));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const cassetteDir = path.join(dir, '.edge-test-cassettes');
      fs.writeFileSync(
        path.join(dir, 'vcr.test.mjs'),
        `import { test, expect } from 'edge:test';
         test('fetches pricing endpoint', async (t) => {
           const res = await fetch('http://127.0.0.1:${port}/v1/pricing?plan=pro&api_key=SECRET_KEY_123', {
             headers: { Authorization: 'Bearer SECRET_BEARER_TOKEN' },
           });
           expect(res.status).toBe(200);
           const data = await res.json();
           expect(data.ok).toBe(true);
           expect(data.path).toBe('/v1/pricing');
         });\n`
      );

      // Phase 1: Record against live localhost server
      const recRes = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        network: 'record',
        cassetteDir,
      });
      assert.equal(recRes.ok, true, JSON.stringify(recRes.files?.[0]?.tests || recRes.files?.[0]?.fileError));
      assert.equal(liveHits, 1);

      // Verify cassette persisted and scrubbed sensitive headers/query params
      const cassetteFiles = fs.readdirSync(cassetteDir).filter((f) => f.endsWith('.cassette.json'));
      assert.equal(cassetteFiles.length, 1);
      const cassetteRaw = fs.readFileSync(path.join(cassetteDir, cassetteFiles[0]), 'utf8');
      assert.equal(cassetteRaw.includes('SUPER_SECRET_COOKIE'), false, 'set-cookie must be scrubbed from cassette');
      assert.equal(cassetteRaw.includes('SECRET_KEY_123'), false, 'api_key query secret must be scrubbed from cassette');
      assert.equal(cassetteRaw.includes('SECRET_BEARER_TOKEN'), false, 'Bearer token must not appear in cassette');
      assert.equal(cassetteRaw.includes('trace-123'), true, 'Safe headers should be preserved');

      // Phase 2: Shut down live server completely -> replay must STILL pass offline!
      await new Promise((resolve) => server.close(resolve));
      const replayRes = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        network: 'replay',
        cassetteDir,
      });
      assert.equal(replayRes.ok, true, JSON.stringify(replayRes.files?.[0]?.tests || replayRes.files?.[0]?.fileError));
      assert.equal(replayRes.summary.passedTests, 1);
      assert.equal(liveHits, 1, 'Replay must never hit live server');

      // Phase 3: Unrecorded route in replay mode must fail loudly with ERR_EDGE_NETWORK_BLOCKED
      fs.writeFileSync(
        path.join(dir, 'vcr.test.mjs'),
        `import { test, expect } from 'edge:test';
         test('rejects unrecorded endpoint in replay mode', async () => {
           await expect(fetch('http://127.0.0.1:${port}/v1/unrecorded')).rejects.toThrow(/ERR_EDGE_NETWORK_BLOCKED/);
         });\n`
      );
      const missRes = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        network: 'replay',
        cassetteDir,
      });
      assert.equal(missRes.ok, true);
    } finally {
      try {
        server.close();
      } catch {
        // ignore if already closed
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
