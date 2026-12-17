import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { commerceRouter } from '../server/commerce.js';
import { operationsRouter } from '../server/operations.js';
import { adminEditsRouter } from '../server/adminEdits.js';

const db = getFirestore(initializeApp({ projectId: 'demo-profile-cache' }, 'brothers-admin'));
const { records } = memoryFirestore(db);
const app = express();
app.use(express.json(), (_req, res, next) => { res.locals.owner = { uid: 'test', role: 'owner' }; next(); }, commerceRouter, operationsRouter, adminEditsRouter);
const server = app.listen(0, '127.0.0.1'); let base = '';
before(async () => {
  if (!server.listening) await new Promise<void>(r => server.once('listening', r));
  const a = server.address(); assert.ok(a && typeof a !== 'string'); base = `http://127.0.0.1:${a.port}`;
  for (let i = 0; i < 3; i++) records.set(`erp_customerProfiles/ph_90000000${i}0`, { name: `Customer ${i}`, phone: `90000000${i}0`, posCustomer: true });
});
after(() => new Promise<void>((resolve, reject) => server.close(e => { mock.restoreAll(); e ? reject(e) : resolve(); })));
const customers = async () => ((await (await fetch(`${base}/customers`)).json()).items as { fullName?: string; phone?: string }[]);
const post = async (path: string, payload: unknown) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return { status: r.status, body: await r.json() };
};
const names = async () => (await customers()).map(c => c.fullName).sort();

test('the customer list is served from memory until a profile changes through the app', async () => {
  assert.deepEqual(await names(), ['Customer 0', 'Customer 1', 'Customer 2']);
  // A change that bypasses the app is not seen: proof the list was not re-read.
  const key = 'erp_customerProfiles/ph_9000000000';
  records.set(key, { ...records.get(key), name: 'Changed outside' });
  assert.deepEqual(await names(), ['Customer 0', 'Customer 1', 'Customer 2']);
  records.set(key, { ...records.get(key), name: 'Customer 0' });

  // Edits made through the app show on the next read.
  const u = await post('/customers/update', { requestId: 'profile-cache-0001', phone: '9876543210', name: 'Asha', email: '', dateOfBirth: '', birthdayOffersOptIn: false });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.deepEqual(await names(), ['Asha', 'Customer 0', 'Customer 1', 'Customer 2']);
  const u2 = await post('/customers/update', { requestId: 'profile-cache-0002', phone: '9876543210', name: 'Asha Patel', email: '', dateOfBirth: '', birthdayOffersOptIn: false });
  assert.equal(u2.status, 200, JSON.stringify(u2.body));
  assert.deepEqual(await names(), ['Asha Patel', 'Customer 0', 'Customer 1', 'Customer 2']);

  // Deleting a customer forces a full re-read, so it disappears.
  const keyOf = [...records.keys()].find(k => k.startsWith('erp_customerProfiles/') && records.get(k)!.name === 'Asha Patel')!.split('/')[1];
  const d = await post('/customers/delete', { requestId: 'profile-cache-0003', customerKey: keyOf });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.deepEqual(await names(), ['Customer 0', 'Customer 1', 'Customer 2']);
});
