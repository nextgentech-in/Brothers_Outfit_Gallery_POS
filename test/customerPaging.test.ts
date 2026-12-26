import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { commerceRouter } from '../server/commerce.js';
import { operationsRouter } from '../server/operations.js';
import { adminEditsRouter } from '../server/adminEdits.js';
import { customerKey } from '../server/customerIdentity.js';
import { deleteProfile, forgetProfiles, markProfilesChanged, readCustomerProfiles } from '../server/customerProfiles.js';
import { previewReset } from '../server/reset.js';
import { shopDate, type Customer } from '../shared/customers.js';

const app = initializeApp({ projectId: 'demo-customer-paging' }, 'brothers-admin');
const db = getFirestore(app);
const { records, reads, timestamp } = memoryFirestore(db);
const api = express();
api.use(express.json(), (_req, res, next) => { res.locals.owner = { uid: 'test', role: 'owner' }; next(); }, commerceRouter, operationsRouter, adminEditsRouter);
const server = api.listen(0, '127.0.0.1'); let base = '';
type Page<T = Customer> = { items: T[]; total: number; matched: number; nextCursor: string | null };
const get = async <T = Page>(path: string) => { const r = await fetch(base + path); assert.equal(r.status, 200, path); return await r.json() as T; };
const phoneOf = (i: number) => String(9000000000 + i);
const profilePath = (i: number) => `erp_customerProfiles/${customerKey(phoneOf(i), '')}`;
const TOTAL = 1622, today = shopDate();
const profileReads = () => reads.get('erp_customerProfiles') || 0;
const allReads = () => [...reads.values()].reduce((sum, count) => sum + count, 0);

/** The profile cache belongs to the db object, so a second object on the same records is a newly started server. */
const newServer = () => new Proxy(db, { get: (target, key) => { const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value; } });

before(async () => {
  if (!server.listening) await new Promise<void>(r => server.once('listening', r));
  const a = server.address(); assert.ok(a && typeof a !== 'string'); base = `http://127.0.0.1:${a.port}`;
  // Many customers share a name, as in the shop, so the order must not depend on the name alone.
  for (let i = 0; i < TOTAL; i++) records.set(profilePath(i), { name: `Customer ${i % 400}`, phone: `91${phoneOf(i)}`, posCustomer: true,
    createdAt: timestamp(new Date(1_700_000_000_000 + i)), dateOfBirth: i === 1500 ? `1990-${today.slice(5)}` : '' });
  records.set(profilePath(1599), { name: 'Zoya Last', phone: `91${phoneOf(1599)}`, email: 'zoya@example.com', posCustomer: true });
  records.set(`erp_loyaltyAccounts/${customerKey(phoneOf(1599), '')}`, { balance: 75 });
  records.set('users/web-1', { fullName: 'Zubin Website', phone: '8111111111' });
  records.set('users/web-2', { fullName: 'Website name', phone: phoneOf(5) });
});
beforeEach(() => reads.clear());
after(() => new Promise<void>((resolve, reject) => server.close(e => { mock.restoreAll(); e ? reject(e) : resolve(); })));

test('Load more walks every customer once, in order, and stops at the end', async () => {
  const seen: Customer[] = [], sizes: number[] = [];
  let cursor: string | null = '';
  while (cursor !== null) {
    const page: Page = await get(`/customers?limit=100&cursor=${cursor}`);
    assert.equal(page.total, TOTAL + 1); assert.equal(page.matched, TOTAL + 1);
    seen.push(...page.items); sizes.push(page.items.length); cursor = page.nextCursor;
    assert.ok(sizes.length < 30, 'paging must end');
  }
  assert.deepEqual(sizes, [...Array(16).fill(100), 23]);
  assert.equal(new Set(seen.map(c => c.id)).size, TOTAL + 1);
  assert.deepEqual(seen.map(c => c.id), (await get('/customers?coins=0')).items.map(c => c.id));
  // The website account sharing a shop customer's number is one row, not two.
  assert.equal(seen.filter(c => c.phone.endsWith(phoneOf(5))).length, 1);
});

test('a page reads a handful of documents once the shared copy exists, even on a new server', async () => {
  await get('/customers?limit=100');
  assert.ok(allReads() < 15, `warm server read ${allReads()}`);
  reads.clear();
  assert.equal((await readCustomerProfiles(newServer())).length, TOTAL);
  assert.ok(allReads() < 10, `new server read ${JSON.stringify([...reads])}`);
});

test('search and filters cover customers beyond the first page', async () => {
  const first = await get('/customers?limit=100');
  assert.ok(!first.items.some(c => c.fullName === 'Zoya Last'));
  for (const q of ['zoya', phoneOf(1599), 'ZOYA@example']) {
    const found = await get(`/customers?limit=100&q=${encodeURIComponent(q)}`);
    assert.deepEqual(found.items.map(c => c.fullName), ['Zoya Last'], q);
    assert.equal(found.items[0].coinBalance, 75); assert.equal(found.matched, 1); assert.equal(found.nextCursor, null);
  }
  const birthdays = await get('/customers?limit=100&birthday=today');
  assert.deepEqual(birthdays.items.map(c => c.phone), [`91${phoneOf(1500)}`]);
  assert.equal((await get(`/customers?limit=100&q=1990-${today.slice(5)}`)).matched, 1);
  assert.equal((await get('/customers?limit=100&birthday=month')).matched, 1);
  assert.equal((await get('/customers?limit=100&source=website')).matched, 2);
  const common = await get('/customers?limit=100&q=customer%201');
  assert.ok(common.matched > 100 && common.items.length === 100);
  const next = await get(`/customers?limit=100&q=customer%201&cursor=${common.nextCursor}`);
  assert.ok(next.items.every(c => c.fullName.includes('Customer 1') && !common.items.some(old => old.id === c.id)));
});

test('coins sort across pages and missing rates match historical bills', async () => {
  const first = await get('/customers?limit=1&sort=coins');
  assert.equal(first.items[0].fullName, 'Zoya Last');
  const next = await get(`/customers?limit=1&sort=coins&cursor=${first.nextCursor}`);
  assert.equal(next.items[0].coinBalance, 0);
  const bill = { customerPhone: phoneOf(1599), items: [{ costKnown: false, unitCost: 0 }] };
  records.set('orders/unknown-rate', bill);
  records.set('orders/known-zero', { ...bill, items: [{ costKnown: true, unitCost: 0 }] });
  records.set('orders/legacy-cost', { ...bill, items: [{ costPrice: 45 }] });
  records.set('orders/cancelled', { ...bill, status: 'Cancelled' });
  try {
    const missing = await get('/customers?missingRate=1&sort=coins&limit=100');
    assert.equal(missing.matched, 1);
    assert.equal(missing.items[0].fullName, 'Zoya Last');
    assert.deepEqual(missing.items[0].missingRateBills, ['unknown-rate']);
  } finally {
    for (const id of ['unknown-rate', 'known-zero', 'legacy-cost', 'cancelled']) records.delete('orders/' + id);
  }
});

test('customers added or deleted between two pages cause no repeat and no gap', async () => {
  const original = (await get('/customers?coins=0')).items.map(c => c.id);
  const first = await get('/customers?limit=100');
  const doomed = first.items[99];
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  // Delete the very customer the page position points at, and add one that sorts before it.
  assert.equal((await post('/customers/delete', { requestId: 'paging-delete-01', customerKey: doomed.customerKey })).status, 200);
  assert.equal((await post('/customers/update', { requestId: 'paging-update-01', phone: '9876543210', name: 'Aaa New', email: '', dateOfBirth: '', birthdayOffersOptIn: false })).status, 200);
  reads.clear();
  const second = await get(`/customers?limit=100&cursor=${first.nextCursor}`);
  assert.deepEqual(second.items.map(c => c.id), original.slice(100, 200));
  assert.ok(profileReads() < 5, `a deletion must not re-read every profile (read ${profileReads()})`);
  assert.equal((await get(`/customers?limit=100&q=${doomed.phone}`)).matched, 0);
  assert.equal((await get('/customers?limit=100&q=aaa%20new')).matched, 1);
});

test('a bad page position or filter is refused instead of returning the wrong rows', async () => {
  for (const path of ['/customers?limit=100&cursor=nonsense', '/customers?limit=0', '/customers?limit=100&source=other', '/movements?cursor=nonsense',
    `/movements?cursor=${Buffer.from('["x",1,"y"]').toString('base64url')}`])
    assert.equal((await fetch(base + path)).status, 400, path);
});

test('two reads at the same time on a new server load the profiles once', async () => {
  await forgetProfiles(db);
  const started = newServer(); reads.clear();
  const [a, b] = await Promise.all([readCustomerProfiles(started), readCustomerProfiles(started)]);
  assert.equal(a.length, b.length); assert.equal(profileReads(), a.length);
});

test('a customer deleted and then billed again stays in the list on every server', async () => {
  const other = newServer(), key = customerKey(phoneOf(700), ''), gone = customerKey(phoneOf(701), '');
  const has = async (server: typeof db, id: string) => (await readCustomerProfiles(server)).some(p => p.id === id);
  assert.ok(await has(other, key));
  await db.runTransaction(tx => deleteProfile(db, tx, key));
  assert.equal(await has(other, key), false);
  await db.runTransaction(async tx => { markProfilesChanged(db, tx); tx.set(db.collection('erp_customerProfiles').doc(key), { name: 'Back again', updatedAt: new Date() }); });
  await db.runTransaction(tx => deleteProfile(db, tx, gone));
  reads.clear();
  for (const server of [other, db, newServer()]) { assert.ok(await has(server, key)); assert.equal(await has(server, gone), false); }
  assert.ok(profileReads() < 20, `read ${profileReads()}`);
});

test('a website checkout, which does not stamp the marker, appears after the regular check', async () => {
  const store = newServer(), real = Date.now, count = (await readCustomerProfiles(store)).length;
  records.set('erp_customerProfiles/phone_website', { name: 'Website buyer', phone: '918222222222', updatedAt: timestamp(new Date()) });
  try {
    Date.now = () => real() + 16 * 60_000;
    reads.clear();
    assert.equal((await readCustomerProfiles(store)).length, count + 1);
    assert.ok(profileReads() < 40, `read ${profileReads()}`);
    // Removed in the console: the total no longer agrees, so everything is read again.
    records.delete('erp_customerProfiles/phone_website');
    Date.now = () => real() + 32 * 60_000;
    assert.equal((await readCustomerProfiles(store)).length, count);
  } finally { Date.now = real; }
});

test('resetting customers removes the shared copy too', async () => {
  await readCustomerProfiles(db);
  assert.ok(records.has('erp_meta/customerProfilesCopy'));
  await forgetProfiles(db);
  assert.ok(!records.has('erp_meta/customerProfilesCopy'));
});

test('stock movements load 100 at a time, including several recorded at the same moment', async () => {
  for (let i = 0; i < 250; i++) records.set(`stockMovements/m${String(i).padStart(3, '0')}`, { sku: `S${i}`, createdAt: timestamp(new Date(1_800_000_000_000 + Math.floor(i / 40) * 1000)) });
  const seen: string[] = [], sizes: number[] = []; let cursor: string | null = '';
  while (cursor !== null) {
    const page: Page<{ id: string }> = await get(`/movements?cursor=${cursor}`);
    seen.push(...page.items.map(row => row.id)); sizes.push(page.items.length); cursor = page.nextCursor;
  }
  assert.deepEqual(sizes, [100, 100, 50]); assert.equal(new Set(seen).size, 250); assert.equal(seen[0], 'm249');
  // Counting what a reset would delete must not read every record.
  reads.clear();
  assert.equal((await previewReset(db, ['products'])).counts.stockMovements, 250);
  assert.equal(reads.get('stockMovements'), 1);
});

test('bills load 50 at a time without reading the whole history, skipping hidden website orders', async () => {
  for (let i = 0; i < 180; i++) records.set(`orders/${i % 6 ? 'POS' : 'WEB'}-${String(i).padStart(3, '0')}`, { createdAt: timestamp(new Date(1_750_000_000_000 + i * 1000)),
    totalAmount: 100, customerName: `Buyer ${i}`, status: i % 6 ? 'Delivered' : 'Cancelled', ...(i % 6 ? { createdBy: 'admin-pos' } : {}) });
  type Bills = { items: { id: string }[]; total: number | null; nextCursor: string | null; nextOffset: number | null };
  reads.clear();
  let page = await get<Bills>('/orders/search?from=1900-01-01');
  assert.equal(page.items.length, 50); assert.equal(page.total, null); assert.ok((reads.get('orders') || 0) <= 110, `read ${reads.get('orders')}`);
  const seen = page.items.map(o => o.id);
  while (page.nextCursor) { page = await get<Bills>(`/orders/search?from=1900-01-01&cursor=${page.nextCursor}`); seen.push(...page.items.map(o => o.id)); assert.ok(page.items.length); }
  assert.equal(seen.length, 150); assert.equal(new Set(seen).size, 150); assert.ok(seen.every(id => id.startsWith('POS-')));
  assert.deepEqual(seen, [...seen].sort().reverse());
  const search = await get<Bills>('/orders/search?from=1900-01-01&q=buyer%201');
  assert.ok(search.total! > 50 && search.nextOffset === 50);
  // A tab still running the previous version asks for the second page by offset.
  assert.deepEqual((await get<Bills>('/orders/search?from=1900-01-01&offset=50')).items.map(o => o.id), seen.slice(50, 100));
});
