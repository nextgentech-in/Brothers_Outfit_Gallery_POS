import assert from 'node:assert/strict';
import { after, before, mock, test } from 'node:test';
import express from 'express';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { reportsRouter } from '../server/reports.js';
import { shopDate } from '../shared/customers.js';
import { dueDateAfter } from '../shared/credit.js';

// The udhar report and dashboard read the credit ledger (the same source as the Credit / Udhar
// screen). Older stores have ledger entries but no erp_creditAccounts summaries, and those
// summaries never carried names, phones or due dates.
const db = getFirestore(initializeApp({ projectId: 'demo-udhar-reports' }, 'brothers-admin'));
const { records, timestamp } = memoryFirestore(db);
const app = express();
app.use((_req, res, next) => { res.locals.owner = { uid: 'test-owner', role: 'owner' }; next(); }, reportsRouter);
const server = app.listen(0, '127.0.0.1');
let base = '';
const today = shopDate(), yesterday = dueDateAfter(-1, today), nextWeek = dueDateAfter(7, today);
before(async () => {
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}`;
  records.set('erp_customerProfiles/cust_asha', { name: 'Asha Patel', phone: '919000000011' });
  records.set('erp_customerProfiles/cust_ravi', { name: 'Ravi Shah', phone: '919000000012' });
  const at = timestamp(new Date(Date.now() - 86_400_000));
  // Asha: ₹1,000 overdue (due yesterday), paid ₹400 -> ₹600 overdue. ₹300 due next week.
  records.set('erp_customerLedger/a1', { customerKey: 'cust_asha', creditDelta: 1000, kind: 'credit', dueDate: yesterday, sequence: 1, createdAt: at });
  records.set('erp_customerLedger/a2', { customerKey: 'cust_asha', creditDelta: -400, kind: 'payment', paymentMethod: 'cash', sequence: 2, createdAt: at });
  records.set('erp_customerLedger/a3', { customerKey: 'cust_asha', creditDelta: 300, kind: 'credit', dueDate: nextWeek, sequence: 3, createdAt: at });
  // Ravi: ₹250 due today. Fully settled customers are left out.
  records.set('erp_customerLedger/r1', { customerKey: 'cust_ravi', creditDelta: 250, kind: 'credit', dueDate: today, sequence: 1, createdAt: at });
  records.set('erp_customerLedger/s1', { customerKey: 'cust_settled', creditDelta: 100, kind: 'credit', dueDate: yesterday, sequence: 1, createdAt: at });
  records.set('erp_customerLedger/s2', { customerKey: 'cust_settled', creditDelta: -100, kind: 'payment', sequence: 2, createdAt: at });
});
after(() => new Promise<void>((resolve, reject) => server.close(error => { mock.restoreAll(); error ? reject(error) : resolve(); })));

test('outstanding udhar report names customers and splits overdue from not-yet-due from the ledger', async () => {
  const res = await fetch(`${base}/reports/party/outstanding-udhar`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.summary, { totalOutstanding: 1150, notYetDue: 550, overdue: 600, undated: 0, customerCount: 2 });
  const asha = body.customers.find((c: any) => c.customerKey === 'cust_asha');
  assert.deepEqual({ name: asha.name, phone: asha.phone, balance: asha.balance, overdue: asha.overdue, notYetDue: asha.notYetDue, status: asha.status },
    { name: 'Asha Patel', phone: '919000000011', balance: 900, overdue: 600, notYetDue: 300, status: 'Overdue' });
  assert.equal(body.customers.some((c: any) => c.customerKey === 'cust_settled'), false);
});

test('dashboard shows overdue and due-today udhar as tasks and totals what customers owe', async () => {
  const res = await fetch(`${base}/reports/dashboard-summary?from=${today}&to=${today}&channel=pos`);
  assert.equal(res.status, 200);
  const body = await res.json();
  const text = JSON.stringify(body.tasks);
  assert.ok(text.includes('Asha Patel'), 'overdue customer is a task');
  assert.ok(text.includes('Ravi Shah'), 'customer due today is a task');
  assert.ok(JSON.stringify(body).includes('1150'), 'customer outstanding total is ₹1,150');
});
