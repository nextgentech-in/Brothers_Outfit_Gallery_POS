import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Server } from 'node:http';
import { createApp } from '../server/app.js';
import { config, resolveOpenAccess } from '../server/config.js';

test('hosted POS requires sign-in unless open access is explicitly enabled', () => {
  assert.equal(resolveOpenAccess(undefined, true), false);
  assert.equal(resolveOpenAccess('', true), false);
  assert.equal(resolveOpenAccess('yes', true), false);
  assert.equal(resolveOpenAccess('true', true), true);
  assert.equal(resolveOpenAccess(undefined, false), true);
  assert.equal(resolveOpenAccess('false', false), false);
});

async function withApp(openAccess: boolean, run: (origin: string) => Promise<void>) {
  const previous = config.openAccess;
  config.openAccess = openAccess;
  let server: Server | undefined;
  try {
    const app = createApp({ overview: async () => ({ products: 0, orders: 0, customers: 0, movements: 0, checkedAt: '', businessWritesEnabled: false }) });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server!.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server address');
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    config.openAccess = previous;
    if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  }
}

test('without open access, business APIs and pages refuse anonymous visitors', async () => {
  await withApp(false, async origin => {
    for (const path of ['/api/auth/me', '/api/overview', '/api/backup/export', '/api/customers', '/api/staff']) {
      const res = await fetch(origin + path);
      assert.equal(res.status, 401, path);
    }
    const page = await fetch(origin + '/dashboard', { redirect: 'manual' });
    assert.equal(page.status, 303);
    assert.equal(page.headers.get('location'), '/login');
    assert.equal((await fetch(origin + '/api/health')).status, 200);
    assert.equal((await fetch(origin + '/api/auth/csrf')).status, 200);
  });
});

test('open access keeps the local owner session', async () => {
  await withApp(true, async origin => {
    const res = await fetch(origin + '/api/auth/me');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).role, 'owner');
  });
});
