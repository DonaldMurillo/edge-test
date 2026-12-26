import { describe, test, expect } from 'edge:test';

describe('Cloudflare-style Transactional Bindings (KV, Queue, Cache)', () => {
  test('KV supports text, json, metadata, prefix listing, and clock-driven TTL expiration', async (t) => {
    t.clock.install(1_000_000);

    await t.env.KV.put('user:1', JSON.stringify({ name: 'Ada' }), {
      metadata: { role: 'admin' },
      expirationTtl: 60,
    });
    await t.env.KV.put('user:2', JSON.stringify({ name: 'Grace' }));
    await t.env.KV.put('cfg:theme', 'dark');

    const { value, metadata } = await t.env.KV.getWithMetadata('user:1', 'json');
    expect(value).toEqual({ name: 'Ada' });
    expect(metadata).toEqual({ role: 'admin' });

    const listed = await t.env.KV.list({ prefix: 'user:' });
    expect(listed.keys.map((k) => k.name)).toEqual(['user:1', 'user:2']);

    // Advance virtual clock past 60s TTL -> user:1 automatically expires
    t.clock.tick(61_000);
    expect(await t.env.KV.get('user:1')).toBeNull();
    expect(await t.env.KV.get('user:2', 'json')).toEqual({ name: 'Grace' });
  });

  test('KV mutations from previous test are rolled back via isolated storage', async (t) => {
    expect(await t.env.KV.get('user:2')).toBeNull();
    expect(await t.env.KV.get('cfg:theme')).toBeNull();
  });

  test('QUEUE and CACHE bindings work and roll back between tests', async (t) => {
    await t.env.QUEUE.send({ job: 'resize', id: 1 });
    await t.env.QUEUE.sendBatch([{ body: { job: 'email', id: 2 } }]);
    const msgs = t.env.QUEUE.drain();
    expect(msgs).toHaveLength(2);
    expect(msgs[0].body).toEqual({ job: 'resize', id: 1 });

    await caches.default.put('https://edge.local/hello', new Response('cached-body', { status: 200 }));
    const hit = await caches.default.match('https://edge.local/hello');
    expect(await hit.text()).toBe('cached-body');
  });

  test('CACHE from prior test is rolled back cleanly', async () => {
    const hit = await caches.default.match('https://edge.local/hello');
    expect(hit).toBeUndefined();
  });
});
