import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { commerceRouter } from '../server/commerce.js';
import { customerKey } from '../server/customerIdentity.js';
import { invoicePdf } from '../server/invoicePdf.js';

const db = getFirestore(initializeApp({ projectId: 'demo-coin-redeem' }, 'brothers-admin'));
const { records } = memoryFirestore(db);
const app = express();
app.use(express.json(), (_req, res, next) => { res.locals.owner = { uid: 'cashier-1', role: 'cashier' }; next(); }, commerceRouter);
const server = app.listen(0, '127.0.0.1');
let base = '';

before(async () => {
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  base = `http://127.0.0.1:${addr.port}`;
  records.set('products/item-350', {
    name: 'Classic Polo', sku: 'POLO-M', price: 350, salePrice: 350, mrp: 350, stock: 20, quantity: 20, reserved: 0,
    variants: [{ sku: 'POLO-M', size: 'M', color: 'Blue', price: 350, salePrice: 350, mrp: 350, stock: 20, quantity: 20, reserved: 0 }]
  });
  records.set('erp_loyaltySettings/defaults', {
    rule: { rate: 2, minimum: 0, coinValue: 0.5, maxRedeemPercent: 50 }
  });
});

after(() => new Promise<void>((resolve, reject) => server.close(err => { mock.restoreAll(); err ? reject(err) : resolve(); })));

async function postSale(body: Record<string, unknown>) {
  const res = await fetch(base + '/pos/sale', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

test('zero redemption, valid conversion-rate redemption, ledger separation, and PDF total', async () => {
  const phone = '9811112222';
  const key = customerKey(phone, '');
  records.set(`erp_loyaltyAccounts/${key}`, { balance: 100 });

  // Zero redemption works normally (Save & New / Save & Share use same endpoint)
  const zeroRes = await postSale({
    requestId: 'coin-zero-0001',
    customerName: 'Riya', customerPhone: phone, paymentMethod: 'cash',
    lines: [{ productId: 'item-350', sku: 'POLO-M', quantity: 1 }],
    redeemPoints: 0, expectedTotal: 350
  });
  assert.equal(zeroRes.status, 201, JSON.stringify(zeroRes.body));
  assert.equal(zeroRes.body.total, 350);
  assert.equal(zeroRes.body.rewards.redeemed, 0);
  assert.equal(zeroRes.body.rewards.earned, 7); // 2% of 350 = 7
  assert.equal(records.get(`erp_loyaltyAccounts/${key}`)?.balance, 107);

  // Reset balance to 100: redeem 20 coins => deducts 20 from Firebase, NO discount on ₹350 bill!
  records.set(`erp_loyaltyAccounts/${key}`, { balance: 100 });
  const redeemRes = await postSale({
    requestId: 'coin-redeem-0001',
    customerName: 'Riya', customerPhone: phone, paymentMethod: 'upi',
    lines: [{ productId: 'item-350', sku: 'POLO-M', quantity: 1 }],
    redeemPoints: 20, expectedTotal: 350
  });
  assert.equal(redeemRes.status, 201, JSON.stringify(redeemRes.body));
  assert.equal(redeemRes.body.total, 350);
  assert.equal(redeemRes.body.rewards.redeemed, 20);
  assert.equal(redeemRes.body.rewards.earned, 7); // floor(350 * 2%) = 7
  assert.equal(redeemRes.body.rewards.balance, 87); // 100 - 20 + 7 = 87

  // Separate redemption (-20) and earn (+7) ledger entries
  const redeemEntry = records.get(`erp_customerLedger/${redeemRes.body.orderId}_redeem`);
  const earnEntry = records.get(`erp_customerLedger/${redeemRes.body.orderId}`);
  assert.equal(redeemEntry?.loyaltyDelta, -20);
  assert.equal(redeemEntry?.kind, 'coin_redeem');
  assert.equal(earnEntry?.loyaltyDelta, 7);

  // Invoice PDF shows coins used and full ₹350.00 total with NO coin discount line
  const invoiceDoc = records.get(`erp_invoices/${redeemRes.body.invoiceId}`)!;
  assert.equal(invoiceDoc.total, 350);
  const pdf = invoicePdf({ id: redeemRes.body.invoiceId, ...invoiceDoc }).toString();
  assert.doesNotMatch(pdf, /Coin discount/);
  assert.match(pdf, /20 used/);
  assert.match(pdf, /350\.00/);
});

test('rejects invalid, insufficient, walk-in, and duplicate coin redemptions', async () => {
  const phone = '9811113333';
  const key = customerKey(phone, '');
  records.set(`erp_loyaltyAccounts/${key}`, { balance: 100 });

  // Negative & fractional rejected
  assert.equal((await postSale({
    requestId: 'coin-neg-0001', customerName: 'Karan', customerPhone: phone, paymentMethod: 'cash',
    lines: [{ productId: 'item-350', sku: 'POLO-M', quantity: 1 }], redeemPoints: -5
  })).status, 422);
  assert.equal((await postSale({
    requestId: 'coin-frac-0001', customerName: 'Karan', customerPhone: phone, paymentMethod: 'cash',
    lines: [{ productId: 'item-350', sku: 'POLO-M', quantity: 1 }], redeemPoints: 2.5
  })).status, 422);

  // Insufficient balance (> 100) rejected
  assert.equal((await postSale({
    requestId: 'coin-insuff-0001', customerName: 'Karan', customerPhone: phone, paymentMethod: 'cash',
    lines: [{ productId: 'item-350', sku: 'POLO-M', quantity: 1 }], redeemPoints: 101
  })).status, 422);

  // Walk-in customer (no phone) cannot redeem
  assert.equal((await postSale({
    requestId: 'coin-walkin-0001', paymentMethod: 'cash',
    lines: [{ productId: 'item-350', sku: 'POLO-M', quantity: 1 }], redeemPoints: 10
  })).status, 422);

  // Balance unchanged after rejections
  assert.equal(records.get(`erp_loyaltyAccounts/${key}`)?.balance, 100);

  // Duplicate retry with same requestId only deducts once; concurrent save cannot double-spend
  records.set(`erp_loyaltyAccounts/${key}`, { balance: 60 });
  const payload = {
    requestId: 'coin-idem-0001', customerName: 'Karan', customerPhone: phone, paymentMethod: 'cash',
    lines: [{ productId: 'item-350', sku: 'POLO-M', quantity: 1 }], redeemPoints: 60, expectedTotal: 350
  };
  const first = await postSale(payload);
  const retry = await postSale(payload);
  assert.equal(first.status, 201);
  assert.equal(retry.status, 201);
  assert.equal(first.body.invoiceId, retry.body.invoiceId);
  // Balance should be 0 + earned(7) = 7, NOT -53!
  assert.equal(records.get(`erp_loyaltyAccounts/${key}`)?.balance, 7);

  // Second counter trying to spend 60 again is rejected
  const secondCounter = await postSale({ ...payload, requestId: 'coin-second-counter-0001' });
  assert.equal(secondCounter.status, 422);
});
