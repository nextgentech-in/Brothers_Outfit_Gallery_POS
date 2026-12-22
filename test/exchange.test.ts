import assert from 'node:assert/strict';
import { after, before, beforeEach, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { returnsRouter } from '../server/returns.js';
import { exchangeBill } from '../shared/returns.js';

const db = getFirestore(initializeApp({ projectId: 'demo-exchange' }, 'brothers-admin'));
const { records } = memoryFirestore(db);
const app = express();
app.use(express.json(), (_req, res, next) => { res.locals.owner = { uid: 'test-owner', role: 'owner' }; next(); }, returnsRouter);
const server = app.listen(0, '127.0.0.1');
let base = '';
before(async () => {
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}`;
});
after(() => new Promise<void>((resolve, reject) => server.close(error => { mock.restoreAll(); error ? reject(error) : resolve(); })));

const product = (name: string, sku: string, price: number, stock: number) => ({ name, sku, salePrice: price, mrp: price * 2, stock, quantity: stock, active: true,
  variants: [{ sku: `${sku}-L`, size: 'L', color: 'Blue', price, stock, quantity: stock }] });
beforeEach(() => {
  records.clear();
  records.set('products/jeans', product('Mom jeans', 'JEANS', 900, 2));
  records.set('products/shirt', product('Plain shirt', 'SHIRT', 750, 5));
  records.set('products/tee', product('Tee', 'TEE', 333, 4));
  records.set('orders/order-1', { status: 'Delivered', inventoryDeducted: true, customerName: 'Test Buyer', customerPhone: '8765432109', paymentMethod: 'cash', totalAmount: 1500,
    items: [{ productId: 'jeans', sku: 'JEANS-L', quantity: 1, price: 900, amount: 900 }, { productId: 'shirt', sku: 'SHIRT-L', quantity: 1, price: 600, amount: 600 }] });
});
const stock = (id: string) => [records.get(`products/${id}`)!.stock, records.get(`products/${id}`)!.variants[0].stock];
async function exchange(change: Record<string, unknown> = {}) {
  const response = await fetch(base + '/orders/return', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    requestId: 'exchange-many-01', orderId: 'order-1', reason: 'Size change',
    lines: [{ index: 0, quantity: 1, restock: true }, { index: 1, quantity: 1, restock: false }],
    replacements: [{ productId: 'shirt', sku: 'SHIRT-L', quantity: 2 }, { productId: 'tee', sku: 'TEE-L', quantity: 1 }], ...change }) });
  return { status: response.status, body: await response.json() };
}

test('an exchange for several products moves stock once for each and bills them together', async () => {
  const command = { expectedDifference: 333 };
  const result = await exchange(command);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.amountToCollect, 333);
  assert.equal((await exchange(command)).status, 201);
  assert.deepEqual(stock('jeans'), [3, 3]);
  assert.deepEqual(stock('shirt'), [3, 3]); // Not sellable, so the returned shirt stays out.
  assert.deepEqual(stock('tee'), [3, 3]);
  const invoice = records.get(`erp_invoices/${result.body.exchangeInvoiceId}`)!;
  assert.equal(invoice.total, 1833); assert.equal(invoice.exchangeCreditUsed, 1500); assert.equal(invoice.lines.length, 2);
  const moves = [...records].filter(([path]) => path.startsWith('stockMovements/')).map(([, move]) => [move.sku, move.deltaChange, move.stockAfter]);
  assert.deepEqual(moves, [['JEANS-L', 1, 3], ['SHIRT-L', -2, 3], ['TEE-L', -1, 3]]);
});

test('an agreed total bill is discounted across the products and settles the difference', async () => {
  const result = await exchange({ replacementTotal: 1700, expectedDifference: 200, differenceMethod: 'upi' });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const invoice = records.get(`erp_invoices/${result.body.exchangeInvoiceId}`)!;
  assert.equal(invoice.subtotal, 1833); assert.equal(invoice.discount, 133); assert.equal(invoice.total, 1700);
  assert.deepEqual(invoice.payments, [{ method: 'upi', amount: 200 }]);
  assert.equal(Math.round(invoice.lines.reduce((sum: number, line: any) => sum + line.amount * 100, 0)), 170000);
  const refund = await exchange({ requestId: 'exchange-late-02' });
  assert.equal(refund.status, 409);
});

test('a total bill below the return value leaves a refund to record', async () => {
  const result = await exchange({ replacementTotal: 1400, expectedDifference: -100 });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.amountToCollect, 0); assert.equal(result.body.refundAmountToReview, 100);
});

test('a short or overpriced exchange changes nothing', async () => {
  const before = JSON.stringify([...records]);
  const short = await exchange({ replacements: [{ productId: 'shirt', sku: 'SHIRT-L', quantity: 1 }, { productId: 'tee', sku: 'TEE-L', quantity: 5 }], expectedDifference: 915 });
  assert.equal(short.status, 409); assert.match(short.body.error, /Tee L Blue/);
  assert.equal((await exchange({ replacementTotal: 2000, expectedDifference: 500 })).status, 409);
  assert.equal((await exchange({ replacements: [], replacementTotal: 100 })).status, 422);
  assert.equal(JSON.stringify([...records]), before);
});

test('replacements use the POS custom price, and returned items can go straight out again', async () => {
  records.set('erp_posPricing/jeans', { customPrice: 800 });
  const result = await exchange({ replacements: [{ productId: 'jeans', sku: 'JEANS-L', quantity: 3 }], expectedDifference: 900 });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.deepEqual(stock('jeans'), [0, 0]);
});

test('exchange totals conserve every paisa', () => {
  const products = [{ price: 333.33, quantity: 3 }, { price: 99.99, quantity: 1 }, { price: 750, quantity: 2 }];
  for (const total of [0.01, 1000, 1777.77, 2599.98]) {
    const bill = exchangeBill(products, total);
    assert.equal(bill.total, total);
    assert.equal(Math.round(bill.lines.reduce((sum, line) => sum + line.amount * 100, 0)), Math.round(total * 100));
  }
  assert.equal(exchangeBill(products).discount, 0);
});
