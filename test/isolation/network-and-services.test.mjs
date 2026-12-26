import http from 'node:http';
import { describe, test, expect } from 'edge:test';
import { ERROR_CODES } from '../../src/protocol.mjs';

describe('Capability-Scoped Network & Cloudflare Service Bindings', () => {
  test('blocks ambient outbound fetch and node:http by default (globalOutbound: null)', async () => {
    await expect(fetch('https://example.com/api')).rejects.toThrow(ERROR_CODES.NETWORK_BLOCKED);
    expect(() => http.get('http://example.com/api')).toThrow(ERROR_CODES.NETWORK_BLOCKED);
  });

  test('supports declarative per-test fetch mocks and mockOnce', async (t) => {
    t.fetch.mock('https://api.service.test/users', {
      status: 200,
      json: { users: ['ada', 'grace'] },
    });
    t.fetch.mockOnce(/\/tokens$/, () => ({ status: 201, json: { token: 'once-tok' } }), { method: 'POST' });

    const r1 = await fetch('https://api.service.test/users');
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ users: ['ada', 'grace'] });

    const r2 = await fetch('https://api.service.test/tokens', { method: 'POST' });
    expect(r2.status).toBe(201);
    expect(await r2.json()).toEqual({ token: 'once-tok' });

    // Second POST should now fail because mockOnce was consumed and policy is deny
    await expect(fetch('https://api.service.test/tokens', { method: 'POST' })).rejects.toThrow(
      ERROR_CODES.NETWORK_BLOCKED
    );
  });

  test('supports Cloudflare-style Service Bindings (zero-socket Worker-to-Worker RPC)', async (t) => {
    t.env.SERVICES.register('auth', async (request) => {
      const authHeader = request.headers.get('authorization');
      if (authHeader === 'Bearer edge-secret') {
        return new Response(JSON.stringify({ valid: true, sub: 'user-7' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ valid: false }), { status: 401 });
    });

    const okRes = await fetch('https://auth.internal/verify', {
      headers: { authorization: 'Bearer edge-secret' },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ valid: true, sub: 'user-7' });

    const directRes = await t.env.SERVICES.get('auth').fetch(new Request('https://auth.internal/verify'));
    expect(directRes.status).toBe(401);
  });

  test('Service Bindings and mocks from previous test are rolled back cleanly', async () => {
    await expect(fetch('https://auth.internal/verify')).rejects.toThrow(ERROR_CODES.NETWORK_BLOCKED);
    await expect(fetch('https://api.service.test/users')).rejects.toThrow(ERROR_CODES.NETWORK_BLOCKED);
  });
});
