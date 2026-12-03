import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { commerceRouter } from '../server/commerce.js';
import { dueDateAfter } from '../shared/credit.js';
import { customerKey } from '../server/customerIdentity.js';

const db = getFirestore(initializeApp({ projectId: 'demo-udhar-whatsapp' }, 'brothers-admin'));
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
  records.set('products/kurta-350', {
    name: 'Festive Kurta', sku: 'KURTA-350', price: 350, salePrice: 350, mrp: 350, stock: 20, quantity: 20, reserved: 0,
    variants: [{ sku: 'KURTA-350', size: 'L', color: 'Cream', price: 350, salePrice: 350, mrp: 350, stock: 20, quantity: 20, reserved: 0 }]
  });
});

after(() => new Promise<void>((resolve, reject) => server.close(err => { mock.restoreAll(); err ? reject(err) : resolve(); })));

async function postSale(body: Record<string, unknown>) {
  const res = await fetch(base + '/pos/sale', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

test('udhar WhatsApp message skips fully paid, handles ₹250 partial & ₹350 full udhar without duplicating or mixing prior debt', async () => {
  const phone = '9822221111';
  const key = customerKey(phone, '');
  const due = dueDateAfter(7);
  // Seed ₹500 prior udhar so we verify bill due (₹250) stays separate from total account balance (₹750)
  records.set(`erp_creditAccounts/${key}`, { customerKey: key, revision: 1, balance: 500 });
  records.set('erp_customerLedger/prior-udhar-1', {
    customerKey: key, creditDelta: 500, dueDate: due, sequence: 1, kind: 'credit', createdAt: new Date()
  });

  // 1) ₹350 fully paid bill -> NO udhar message queued
  const paidRes = await postSale({
    requestId: 'udhar-paid-350',
    customerName: 'Vikram', customerPhone: phone, paymentMethod: 'cash',
    lines: [{ productId: 'kurta-350', sku: 'KURTA-350', quantity: 1 }],
    creditWhatsAppOptIn: true, expectedTotal: 350
  });
  assert.equal(paidRes.status, 201);
  assert.equal([...records.keys()].filter(k => k.startsWith('erp_customerMessages/')).length, 0);

  // 2) ₹350 bill with ₹100 paid + ₹250 partial udhar -> message says baki ₹250.00 (separate from ₹750.00 total balance)
  const partialRes = await postSale({
    requestId: 'udhar-partial-250',
    customerName: 'Vikram', customerPhone: phone, paymentMethod: 'split',
    lines: [{ productId: 'kurta-350', sku: 'KURTA-350', quantity: 1 }],
    payments: [{ method: 'cash', amount: 100 }, { method: 'credit', amount: 250 }],
    creditDueDate: due, creditWhatsAppOptIn: true, expectedTotal: 350
  });
  assert.equal(partialRes.status, 201, JSON.stringify(partialRes.body));
  const msgDocs1 = [...records.entries()].filter(([k]) => k.startsWith('erp_customerMessages/'));
  assert.equal(msgDocs1.length, 1);
  const partialMsg = msgDocs1[0][1];
  assert.equal(partialMsg.billTotal, 350);
  assert.equal(partialMsg.paidAmount, 100);
  assert.equal(partialMsg.amount, 250);
  assert.equal(partialMsg.balance, 750);
  assert.match(partialMsg.message, /total ₹350\.00 hai\. Jama ₹100\.00 aur is bill ka baki ₹250\.00 hai/);
  assert.match(partialMsg.message, new RegExp(`Due date: ${due}`));
  assert.match(partialMsg.message, /Total account udhar balance: ₹750\.00/);

  // Duplicate retry of same requestId still keeps exactly 1 message for that invoice
  const retryRes = await postSale({
    requestId: 'udhar-partial-250',
    customerName: 'Vikram', customerPhone: phone, paymentMethod: 'split',
    lines: [{ productId: 'kurta-350', sku: 'KURTA-350', quantity: 1 }],
    payments: [{ method: 'cash', amount: 100 }, { method: 'credit', amount: 250 }],
    creditDueDate: due, creditWhatsAppOptIn: true, expectedTotal: 350
  });
  assert.equal(retryRes.status, 201);
  assert.equal([...records.keys()].filter(k => k.startsWith('erp_customerMessages/')).length, 1);

  // 3) ₹350 full udhar -> Jama ₹0.00, baki ₹350.00
  const fullRes = await postSale({
    requestId: 'udhar-full-350',
    customerName: 'Vikram', customerPhone: phone, paymentMethod: 'credit',
    lines: [{ productId: 'kurta-350', sku: 'KURTA-350', quantity: 1 }],
    creditDueDate: due, creditWhatsAppOptIn: true, expectedTotal: 350
  });
  assert.equal(fullRes.status, 201, JSON.stringify(fullRes.body));
  const msgDocs2 = [...records.entries()].filter(([k]) => k.startsWith('erp_customerMessages/'));
  assert.equal(msgDocs2.length, 2);
  const fullMsg = msgDocs2.find(([, v]) => v.invoiceId === fullRes.body.invoiceId)![1];
  assert.match(fullMsg.message, /total ₹350\.00 hai\. Jama ₹0\.00 aur is bill ka baki ₹350\.00 hai/);

  // 4) Consent false -> queued as consent_missing, saved bill still succeeds safely
  const noConsentRes = await postSale({
    requestId: 'udhar-no-consent-350',
    customerName: 'Meera', customerPhone: '9822229999', paymentMethod: 'credit',
    lines: [{ productId: 'kurta-350', sku: 'KURTA-350', quantity: 1 }],
    creditDueDate: due, creditWhatsAppOptIn: false, expectedTotal: 350
  });
  assert.equal(noConsentRes.status, 201);
  assert.equal(noConsentRes.body.creditMessageStatus, 'consent_missing');
  assert.ok(records.has(`erp_invoices/${noConsentRes.body.invoiceId}`));
});
