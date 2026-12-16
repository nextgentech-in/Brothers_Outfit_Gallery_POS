import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { purchasesRouter } from '../server/purchases.js';
import { commerceRouter } from '../server/commerce.js';
import { adminEditsRouter } from '../server/adminEdits.js';

const db = getFirestore(initializeApp({ projectId: 'demo-po-delete' }, 'brothers-admin'));
const { records } = memoryFirestore(db);
const app = express();
app.use(express.json(), (req, res, next) => { res.locals.owner = { uid: 'test', role: req.get('x-role') || 'owner' }; next(); },
  purchasesRouter, commerceRouter, adminEditsRouter);
const server = app.listen(0, '127.0.0.1'); let base = '';
before(async () => {
  if (!server.listening) await new Promise<void>(r => server.once('listening', r));
  const a = server.address(); assert.ok(a && typeof a !== 'string'); base = `http://127.0.0.1:${a.port}`;
  records.set('erp_suppliers/sup-1', { name: 'Supplier', active: true });
  records.set('erp_loyaltySettings/defaults', { rule: { rate: 1, minimum: 0 } });
  records.set('products/kurta', { name: 'Kurta', sku: 'KU', price: 500, salePrice: 500, mrp: 600, costPrice: 200, stock: 10, quantity: 10, reserved: 0,
    variants: [{ sku: 'KU-M', size: 'M', color: 'Red', stock: 10, quantity: 10, reserved: 0, price: 500, mrp: 600, costPrice: 200 },
      { sku: 'KU-L', size: 'L', color: 'Red', stock: 0, quantity: 0, reserved: 0, price: 500, mrp: 600, costPrice: 200 }] });
});
after(() => new Promise<void>((resolve, reject) => server.close(e => { mock.restoreAll(); e ? reject(e) : resolve(); })));
const post = async (path: string, payload: unknown, role = 'owner') => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-role': role }, body: JSON.stringify(payload) });
  return { status: r.status, body: await r.json() };
};
const variant = (sku: string) => records.get('products/kurta')!.variants.find((v: any) => v.sku === sku);
const cost = (sku: string) => records.get('erp_productCostPrices/kurta')?.variants.find((v: any) => v.sku === sku)?.costPrice;
const keys = (prefix: string) => [...records.keys()].filter(k => k.startsWith(prefix));

test('deleting a purchase order undoes stock, cost, prices, payment, new items and the reference', async () => {
  const order = { requestId: 'po-delete-00001', supplierId: 'sup-1', supplierInvoice: 'FFP1087', mode: 'order', amountPaid: 300, paymentMethod: 'cash',
    lines: [{ productId: 'kurta', sku: 'KU-M', quantity: 5, unitCost: 260, salePrice: 550, mrp: 650 },
      { sku: 'NEW-DUP', quantity: 3, unitCost: 100, salePrice: 200, mrp: 250, newItem: { name: 'New dupatta', category: 'Dupatta', size: 'Free', color: 'Red' } }] };
  const r = await post('/purchases/receive', order);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const [created] = r.body.createdProductIds as string[];
  assert.equal(variant('KU-M').stock, 15); assert.equal(cost('KU-M'), 220); assert.equal(variant('KU-M').price, 550);
  assert.ok(records.get(`products/${created}`));

  assert.equal((await post('/purchase-orders/delete', { requestId: 'po-delete-00002', orderId: r.body.orderId }, 'cashier')).status, 403);
  const d = await post('/purchase-orders/delete', { requestId: 'po-delete-00002', orderId: r.body.orderId });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.deepEqual({ ...d.body, orderId: undefined }, { deleted: true, orderId: undefined, unitsRemoved: 8, productsDeleted: 1, pricesRestored: 1, pricesKept: 0, paymentRemoved: 300, supplierCredit: 0 });
  assert.equal(variant('KU-M').stock, 10); assert.equal(cost('KU-M'), 200);
  assert.equal(variant('KU-M').price, 500); assert.equal(variant('KU-M').mrp, 600);
  assert.equal(records.get(`products/${created}`), undefined);
  assert.equal(records.get(`erp_purchaseOrders/${r.body.orderId}`), undefined);
  assert.equal(records.get(`erp_purchases/${r.body.purchaseId}`), undefined);
  assert.equal(records.get(`erp_supplierPayments/${r.body.purchaseId}-initial`), undefined);
  assert.equal(keys('productSkuMappings/').length, 0);
  assert.equal(keys('productSlugMappings/').length, 0);
  // Retrying the same request returns the same answer without changing anything again.
  assert.equal((await post('/purchase-orders/delete', { requestId: 'po-delete-00002', orderId: r.body.orderId })).status, 200);
  assert.equal(variant('KU-M').stock, 10);
  // The supplier reference is free again.
  const again = await post('/purchases/receive', { ...order, requestId: 'po-delete-00003', lines: [order.lines[0]] });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  const cleanup = await post('/purchase-orders/delete', { requestId: 'po-delete-00004', orderId: again.body.orderId });
  assert.equal(cleanup.status, 200, JSON.stringify(cleanup.body));
  assert.equal(variant('KU-M').stock, 10);
});

test('a purchase order whose stock is already sold cannot be deleted', async () => {
  const r = await post('/purchases/receive', { requestId: 'po-delete-00010', supplierId: 'sup-1', supplierInvoice: 'SOLD-1', mode: 'order',
    lines: [{ productId: 'kurta', sku: 'KU-L', quantity: 2, unitCost: 210 }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const sale = await post('/pos/sale', { requestId: 'po-delete-sale-1', lines: [{ productId: 'kurta', sku: 'KU-L', quantity: 1 }], paymentMethod: 'cash', customerName: 'Asha', customerPhone: '9876543210', customerDateOfBirth: '1990-01-01' });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const d = await post('/purchase-orders/delete', { requestId: 'po-delete-00011', orderId: r.body.orderId });
  assert.equal(d.status, 409); assert.match(d.body.error, /only 1 are unsold/);
  assert.ok(records.get(`erp_purchaseOrders/${r.body.orderId}`)); assert.equal(variant('KU-L').stock, 1);
});

test('later supplier payments on a deleted order become supplier credit', async () => {
  const r = await post('/purchases/receive', { requestId: 'po-delete-00020', supplierId: 'sup-1', supplierInvoice: 'PAID-1', mode: 'order', amountPaid: 100,
    lines: [{ productId: 'kurta', sku: 'KU-M', quantity: 2, unitCost: 200 }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  records.set(`erp_purchases/${r.body.purchaseId}`, { ...records.get(`erp_purchases/${r.body.purchaseId}`), amountPaid: 250, payable: 150 });
  const d = await post('/purchase-orders/delete', { requestId: 'po-delete-00021', orderId: r.body.orderId });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.body.paymentRemoved, 100); assert.equal(d.body.supplierCredit, 150);
  assert.equal(records.get('erp_supplierAccounts/sup-1')?.availableCredit, 150);
});

test('a never-received legacy order is simply removed', async () => {
  records.set('erp_purchaseOrders/PO-bbbbbbbbbbbbbbbbbbbbbbbb', { status: 'ordered', supplierId: 'sup-1', supplierInvoice: 'OLD-2', total: 100, lines: [] });
  const d = await post('/purchase-orders/delete', { requestId: 'po-delete-00030', orderId: 'PO-bbbbbbbbbbbbbbbbbbbbbbbb' });
  assert.equal(d.status, 200, JSON.stringify(d.body)); assert.equal(records.get('erp_purchaseOrders/PO-bbbbbbbbbbbbbbbbbbbbbbbb'), undefined);
});

test('editing purchase details updates the PO and its receipt and keeps references unique', async () => {
  const r = await post('/purchases/receive', { requestId: 'po-details-00001', supplierId: 'sup-1', supplierInvoice: 'BILL-1', mode: 'order',
    supplierInvoiceDate: '2026-11-21', supplierAddress: 'Old road', lines: [{ productId: 'kurta', sku: 'KU-M', quantity: 1, unitCost: 200 }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const other = await post('/purchases/receive', { requestId: 'po-details-00002', supplierId: 'sup-1', supplierInvoice: 'BILL-2', mode: 'order',
    lines: [{ productId: 'kurta', sku: 'KU-M', quantity: 1, unitCost: 200 }] });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const edit = { requestId: 'po-details-00003', orderId: r.body.orderId, supplierInvoice: 'BILL-1A', supplierInvoiceDate: '2026-11-25', supplierAddress: '', includesTax: true };
  assert.equal((await post('/purchases/details', edit, 'cashier')).status, 403);
  const e = await post('/purchases/details', edit);
  assert.equal(e.status, 200, JSON.stringify(e.body));
  for (const doc of [records.get(`erp_purchaseOrders/${r.body.orderId}`)!, records.get(`erp_purchases/${r.body.purchaseId}`)!]) {
    assert.equal(doc.supplierInvoice, 'BILL-1A'); assert.equal(doc.supplierInvoiceDate, '2026-11-25');
    assert.equal(doc.supplierAddress, undefined); assert.equal(doc.includesTax, true);
  }
  // The old reference is free again; the new one is taken.
  const reuse = await post('/purchases/receive', { requestId: 'po-details-00004', supplierId: 'sup-1', supplierInvoice: 'BILL-1', mode: 'order',
    lines: [{ productId: 'kurta', sku: 'KU-M', quantity: 1, unitCost: 200 }] });
  assert.equal(reuse.status, 201, JSON.stringify(reuse.body));
  const clash = await post('/purchases/details', { ...edit, requestId: 'po-details-00005', purchaseId: other.body.purchaseId, orderId: undefined });
  assert.equal(clash.status, 409); assert.match(clash.body.error, /BILL-1A/);
  // Editing by receipt id finds the linked PO too.
  const byReceipt = await post('/purchases/details', { ...edit, requestId: 'po-details-00006', orderId: undefined, purchaseId: other.body.purchaseId, supplierInvoice: 'BILL-2B' });
  assert.equal(byReceipt.status, 200, JSON.stringify(byReceipt.body));
  assert.equal(records.get(`erp_purchaseOrders/${other.body.orderId}`)!.supplierInvoice, 'BILL-2B');
  // Deleting after a reference change still frees the new reference.
  assert.equal((await post('/purchase-orders/delete', { requestId: 'po-details-00007', orderId: r.body.orderId })).status, 200);
  const reuseNew = await post('/purchases/receive', { requestId: 'po-details-00008', supplierId: 'sup-1', supplierInvoice: 'BILL-1A', mode: 'order',
    lines: [{ productId: 'kurta', sku: 'KU-M', quantity: 1, unitCost: 200 }] });
  assert.equal(reuseNew.status, 201, JSON.stringify(reuseNew.body));
});
