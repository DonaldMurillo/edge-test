import { it } from 'node:test';
import assert from 'node:assert/strict';
import { IsolatePool } from '../../src/coordinator/isolate-pool.mjs';
import { loadConfig } from '../../src/config.mjs';

it('close drains workers that are still booting before they can repopulate a closed pool', async (t) => {
  const pool = new IsolatePool(await loadConfig({ isolates: 2, diskCache: false }));
  t.after(() => pool.close());
  // The same pending boot occurs when another slot finishes the last file
  // while a worker recycled for memory pressure is being replaced.
  const boot = pool.start();
  await pool.close();
  await boot;
  assert.equal(pool.slots.length, 0);
  assert.equal(pool.watchdog.slots.size, 0);
});
