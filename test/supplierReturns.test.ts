import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { purchasesRouter } from '../server/purchases.js';
import { reportsRouter } from '../server/reports.js';

const db = getFirestore(initializeApp({ projectId: 'demo-supplier-returns' }, 'brothers-admin'));
const { records } = memoryFirestore(db);
const app = express();
app.use(express.json(), (_req, res, next) => { res.locals.owner = { uid: 'test', role: 'owner' }; next(); }, purchasesRouter, reportsRouter);
const server = app.listen(0, '127.0.0.1'); let base = '';
before(async () => {
  if (!server.listening) await new Promise<void>(r => server.once('listening', r));
  const a = server.address(); assert.ok(a && typeof a !== 'string'); base = `http://127.0.0.1:${a.port}`;
  records.set('erp_suppliers/sup-1', { name: 'Supplier', active: true });
  records.set('products/shirt', { name: 'Shirt', sku: 'SH', price: 250, salePrice: 250, mrp: 300, costPrice: 100, stock: 0, quantity: 0, reserved: 0,
    variants: [{ sku: 'SH-M', size: 'M', color: 'Blue', stock: 0, quantity: 0, reserved: 0, price: 250, mrp: 300, costPrice: 100 }] });
});
after(() => new Promise<void>((resolve, reject) => server.close(e => { mock.restoreAll(); e ? reject(e) : resolve(); })));
const post = async (path: string, payload: unknown) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return { status: r.status, body: await r.json() };
};
const get = async (path: string) => { const r = await fetch(base + path); return { status: r.status, body: await r.json() }; };
const variant = () => records.get('products/shirt')!.variants[0];
const setShelf = (stock: number, reserved = 0) => {
  const p = records.get('products/shirt')!;
  p.variants[0] = { ...p.variants[0], stock, quantity: stock, reserved };
  Object.assign(p, { stock, quantity: stock, reserved });
};

test('only unsold, unreserved stock from a receipt can be returned to the supplier', async () => {
  const r = await post('/purchases/receive', { requestId: 'supplier-return-0001', supplierId: 'sup-1', supplierInvoice: 'INV-R1', amountPaid: 0,
    lines: [{ productId: 'shirt', sku: 'SH-M', quantity: 10, unitCost: 100 }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const purchaseId = r.body.purchaseId;
  assert.equal(variant().stock, 10);

  // 7 sold, 1 held for an order: only 2 units are still free on the shelf.
  setShelf(3, 1);
  const before = await get(`/purchases/${purchaseId}/returnable`);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.equal(before.body.items[0].returnable, 2);

  const line = { lineIndex: 0, productId: 'shirt', sku: 'SH-M', reason: 'damaged' };
  const tooMany = await post('/purchases/return', { requestId: 'supplier-return-0002', purchaseId, lines: [{ ...line, quantity: 3 }] });
  assert.equal(tooMany.status, 422);
  assert.match(tooMany.body.error, /Only 2 unsold/);
  assert.equal(variant().stock, 3);

  const wrongItem = await post('/purchases/return', { requestId: 'supplier-return-0003', purchaseId, lines: [{ ...line, sku: 'OTHER', quantity: 1 }] });
  assert.equal(wrongItem.status, 422);

  const ok = await post('/purchases/return', { requestId: 'supplier-return-0004', purchaseId, lines: [{ ...line, quantity: 2 }] });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.totalReturnValue, 200);
  assert.equal(variant().stock, 1);
  assert.equal(records.get('products/shirt')!.stock, 1);
  const purchase = records.get(`erp_purchases/${purchaseId}`)!;
  assert.equal(purchase.payable, 800);
  assert.equal(purchase.returnedAmount, 200);
  assert.ok([...records.keys()].some(k => k.startsWith('stockMovements/pr_')));

  const after = await get(`/purchases/${purchaseId}/returnable`);
  assert.equal(after.body.items[0].alreadyReturned, 2);
  assert.equal(after.body.items[0].returnable, 0);
  assert.equal(after.body.items[0].blockedReason, 'No unsold stock left');
});

test('customer visits lists who visited each day, new vs returning, and every bill', async () => {
  const ts = (iso: string) => { const d = new Date(iso); return { toDate: () => d, toMillis: () => d.getTime() }; };
  records.set('orders/OLD-1', { customerName: 'Ravi', customerPhone: '9876500001', totalAmount: 100, createdAt: ts('2026-10-20T10:00:00+05:30') });
  records.set('orders/POS-A', { customerName: 'Ravi', customerPhone: '9876500001', totalAmount: 500, createdBy: 'admin-pos', invoiceId: 'BOG-1', createdAt: ts('2026-11-02T11:00:00+05:30') });
  records.set('orders/POS-B', { customerName: 'Meera', customerPhone: '9876500002', totalAmount: 300, createdBy: 'admin-pos', createdAt: ts('2026-11-02T12:00:00+05:30') });
  records.set('orders/POS-C', { customerName: 'Meera', customerPhone: '9876500002', totalAmount: 200, createdBy: 'admin-pos', createdAt: ts('2026-11-02T17:00:00+05:30') });
  records.set('orders/POS-D', { totalAmount: 150, createdBy: 'admin-pos', createdAt: ts('2026-11-03T10:00:00+05:30') });
  records.set('orders/POS-X', { customerName: 'Gone', customerPhone: '9876500003', totalAmount: 900, status: 'Cancelled', createdAt: ts('2026-11-02T13:00:00+05:30') });

  const r = await get('/reports/party/customer-visits?from=2026-11-01&to=2026-11-03');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.summary.totalVisits, 4);
  assert.equal(r.body.summary.uniqueCustomers, 2);
  assert.equal(r.body.summary.newCustomers, 1);
  assert.equal(r.body.summary.walkInBills, 1);

  const nov2 = r.body.daily.find((d: any) => d.date === '2026-11-02');
  assert.deepEqual(nov2.customerList.map((c: any) => [c.name, c.bills, c.isNew]), [['Meera', 2, true], ['Ravi', 1, false]]);
  assert.deepEqual(r.body.daily.find((d: any) => d.date === '2026-11-03').customerList, []);

  assert.deepEqual(r.body.visits.map((v: any) => [v.customerName, v.type]),
    [['Walk-in', 'Walk-in'], ['Meera', 'New'], ['Meera', 'New'], ['Ravi', 'Returning']]);
  assert.equal(r.body.visits.at(-1).invoiceId, 'BOG-1');

  // Only Meera is first-time; her first bill is POS-B on 2 Nov and she came back once.
  assert.equal(r.body.newCustomersDaily.length, 1);
  const firstTime = r.body.newCustomersDaily[0];
  assert.equal(firstTime.date, '2026-11-02');
  assert.deepEqual(firstTime.customers.map((c: any) => [c.name, c.phone, c.firstBillId, c.firstBillAmount, c.visitsInPeriod]),
    [['Meera', '9876500002', 'POS-B', 300, 2]]);
});
