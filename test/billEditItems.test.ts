import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { commerceRouter } from '../server/commerce.js';
import { creditRouter } from '../server/credit.js';
import { dueDateAfter } from '../shared/credit.js';

// Editing a completed POS bill: removing items and changing quantities moves stock,
// keeps the receipt, order, payments and udhar in step, and is safe to retry.
const db = getFirestore(initializeApp({ projectId: 'demo-bill-edit-items' }, 'brothers-admin'));
const { records } = memoryFirestore(db);
const app = express();
app.use(express.json(), (_req, res, next) => { res.locals.owner = { uid: 'test-owner', role: 'owner' }; next(); }, commerceRouter, creditRouter);
const server = app.listen(0, '127.0.0.1');
let base = '';
before(async () => {
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}`;
  records.set('products/jeans', { name: 'Straight fit jeans', sku: 'JEANS', stock: 10, price: 850, mrp: 1499 });
  records.set('products/polo', { name: 'Polo T shirt', sku: 'POLO', stock: 10, price: 550, mrp: 799 });
  records.set('products/gift', { name: 'Gift wallet', sku: 'GIFT', stock: 5, price: 200, mrp: 200, giftItem: true });
});
after(() => new Promise<void>((resolve, reject) => server.close(error => { mock.restoreAll(); if (error) reject(error); else resolve(); })));
const post = async (path: string, payload: unknown) => {
  const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return { status: response.status, body: await response.json() };
};
const stock = (id: string) => records.get('products/' + id)?.stock;
const twoItems = [{ productId: 'jeans', sku: 'JEANS', quantity: 2 }, { productId: 'polo', sku: 'POLO', quantity: 1 }];

test('removing an item and lowering a quantity restocks them and updates the bill, order and payment', async () => {
  const sale = await post('/pos/sale', { requestId: 'bill-items-cash-sale', customerName: 'Naimish', customerPhone: '9876500011',
    paymentMethod: 'cash', cashTendered: 2300, lines: twoItems });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  assert.equal(sale.body.total, 2250);
  assert.equal(stock('jeans'), 8);
  assert.equal(stock('polo'), 9);
  const { orderId, invoiceId } = sale.body;
  const edit = { requestId: 'bill-items-edit-1', orderId, invoiceId, revision: 0, customerName: 'Naimish Patel',
    customerEmail: 'naimish@example.test', customerAddress: 'Station Road', paymentMethod: 'upi',
    lines: [{ mrp: 850, amount: 850, quantity: 1 }, { mrp: 550, amount: 0, quantity: 0 }] };
  const saved = await post('/orders/edit-bill', edit);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body, { invoiceId, revision: 1, total: 850, restocked: 2, removedLines: 1, creditReduced: 0 });
  assert.equal(stock('jeans'), 9, 'one jeans back in stock');
  assert.equal(stock('polo'), 10, 'removed polo back in stock');
  // A retry returns the same result and does not restock twice.
  assert.deepEqual((await post('/orders/edit-bill', edit)).body, saved.body);
  assert.equal(stock('jeans'), 9);
  assert.equal(stock('polo'), 10);

  const invoice = records.get('erp_invoices/' + invoiceId)!;
  const order = records.get('orders/' + orderId)!;
  assert.equal(invoice.lines.length, 1);
  assert.equal(invoice.lines[0].sku, 'JEANS');
  assert.equal(invoice.lines[0].quantity, 1);
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].quantity, 1);
  assert.equal(invoice.total, 850);
  assert.equal(order.totalAmount, 850);
  assert.equal(order.paymentMethod, 'upi');
  assert.equal(invoice.paymentMethod, 'upi');
  assert.deepEqual(order.payments, [{ method: 'upi', amount: 850 }]);
  assert.equal(invoice.customerName, 'Naimish Patel');
  assert.equal(invoice.customerEmail, 'naimish@example.test');
  assert.equal(order.customerAddress, 'Station Road');
  const movements = [...records.entries()].filter(([path, row]) => path.startsWith('stockMovements/') && row.reason === 'bill_edit_restock');
  assert.deepEqual(movements.map(([, row]) => [row.sku, row.deltaChange]).sort(), [['JEANS', 1], ['POLO', 1]]);
});

test('adding pieces takes them from stock and refuses more than is available', async () => {
  const sale = await post('/pos/sale', { requestId: 'bill-items-add-sale', customerName: 'Walk-in', customerPhone: '9876500014', paymentMethod: 'cash', lines: [twoItems[1]] });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const { orderId, invoiceId } = sale.body;
  assert.equal(stock('polo'), 9);
  const tooMany = await post('/orders/edit-bill', { requestId: 'bill-items-add-too-many', orderId, invoiceId, revision: 0,
    customerName: 'Walk-in', lines: [{ mrp: 550, amount: 550 * 50, quantity: 50 }] });
  assert.equal(tooMany.status, 409);
  assert.equal(stock('polo'), 9);
  const more = await post('/orders/edit-bill', { requestId: 'bill-items-add-two', orderId, invoiceId, revision: 0,
    customerName: 'Walk-in', lines: [{ mrp: 550, amount: 1650, quantity: 3 }] });
  assert.equal(more.status, 200, JSON.stringify(more.body));
  assert.equal(stock('polo'), 7);
  assert.equal(records.get('orders/' + orderId)?.totalAmount, 1650);
});

test('a bill keeps at least one item and gift bills cannot change items', async () => {
  const sale = await post('/pos/sale', { requestId: 'bill-items-keep-one', customerName: 'Walk-in', customerPhone: '9876500015', paymentMethod: 'cash', lines: [twoItems[0]] });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const empty = await post('/orders/edit-bill', { requestId: 'bill-items-remove-all', orderId: sale.body.orderId,
    invoiceId: sale.body.invoiceId, revision: 0, customerName: 'Walk-in', lines: [{ mrp: 850, amount: 0, quantity: 0 }] });
  assert.equal(empty.status, 422);
  assert.match(empty.body.error, /Delete bill/);

  const gift = await post('/pos/sale', { requestId: 'bill-items-gift-sale', paymentMethod: 'cash', customerName: 'Gift Buyer',
    customerPhone: '9876500013', lines: [twoItems[0], { productId: 'gift', sku: 'GIFT', quantity: 1 }] });
  assert.equal(gift.status, 201, JSON.stringify(gift.body));
  const giftEdit = await post('/orders/edit-bill', { requestId: 'bill-items-gift-edit', orderId: gift.body.orderId,
    invoiceId: gift.body.invoiceId, revision: 0, customerName: 'Gift Buyer',
    lines: gift.body.lines.map((line: any, index: number) => ({ mrp: line.price, amount: index ? line.amount : 0, quantity: index ? line.quantity : 0 })) });
  assert.equal(giftEdit.status, 409);
});

test('removing an item from an udhar bill lowers what the customer owes; raising it is refused', async () => {
  const phone = '9876500012';
  const sale = await post('/pos/sale', { requestId: 'bill-items-udhar-sale', customerName: 'Udhar Buyer', customerPhone: phone,
    paymentMethod: 'credit', creditDueDate: dueDateAfter(7), lines: twoItems });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const { orderId, invoiceId } = sale.body;
  const owed = async () => ((await (await fetch(base + '/credit/customers')).json()).items
    .find((c: any) => c.phone.endsWith(phone))?.summary.balance);
  assert.equal(await owed(), 2250);

  const raise = await post('/orders/edit-bill', { requestId: 'bill-items-udhar-raise', orderId, invoiceId, revision: 0,
    customerName: 'Udhar Buyer', lines: [{ mrp: 1499, amount: 2998, quantity: 2 }, { mrp: 799, amount: 550, quantity: 1 }] });
  assert.equal(raise.status, 422);
  const cashSwitch = await post('/orders/edit-bill', { requestId: 'bill-items-udhar-to-cash', orderId, invoiceId, revision: 0,
    customerName: 'Udhar Buyer', paymentMethod: 'cash', lines: [{ mrp: 850, amount: 1700 }, { mrp: 550, amount: 550 }] });
  assert.equal(cashSwitch.status, 422);

  const lower = await post('/orders/edit-bill', { requestId: 'bill-items-udhar-lower', orderId, invoiceId, revision: 0,
    customerName: 'Udhar Buyer', lines: [{ mrp: 850, amount: 1700, quantity: 2 }, { mrp: 550, amount: 0, quantity: 0 }] });
  assert.equal(lower.status, 200, JSON.stringify(lower.body));
  assert.equal(lower.body.creditReduced, 550);
  assert.equal(await owed(), 1700);
  const order = records.get('orders/' + orderId)!;
  assert.equal(order.totalAmount, 1700);
  assert.equal(order.creditAmount, 1700);
  assert.deepEqual(order.payments, [{ method: 'credit', amount: 1700 }]);
});
