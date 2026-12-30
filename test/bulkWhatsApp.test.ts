import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { startBulk, stopBulk, tickBulk } from '../server/bulkWhatsApp.js';

test('bulk sends once per normalised number, ten seconds apart, even with repeated starts and ticks', async () => {
  const db = getFirestore(initializeApp({ projectId: 'demo-bulk' }, 'bulk-test'));
  const { records } = memoryFirestore(db);
  records.set('erp_privateDevices/whatsapp', { linked: true });
  records.set('users/a', { phone: '9000000001' });
  records.set('users/b', { phone: 'invalid' });
  records.set('erp_customerProfiles/a', { phone: '+91 9000000001' });
  records.set('erp_customerProfiles/b', { phone: '9000000002' });
  await startBulk(db, 'first', 'Shop update');
  await startBulk(db, 'first', 'Shop update');
  await assert.rejects(startBulk(db, 'second', 'Another'), /already running/);
  const active = () => records.get('erp_bulkWhatsApp/active')!;
  assert.equal(active().total, 2);
  let time = active().nextAt - 1;
  const sent: string[] = [];
  const tick = () => tickBulk(db, async (phone, message) => { assert.equal(message, 'Shop update'); sent.push(phone); }, () => time);
  await tick(); assert.equal(sent.length, 0);
  time++;
  await Promise.all([tick(), tick()]);
  assert.equal(sent.length, 1);
  time += 9999;
  await tick(); assert.equal(sent.length, 1);
  time++;
  await tick(); await tick();
  assert.deepEqual(sent.sort(), ['919000000001', '919000000002']);
  assert.equal(active().sent, 2);
  assert.equal(active().running, false);
});

test('50th successful send starts a minute break and stopping during the next send prevents further claims', async () => {
  const db = getFirestore(initializeApp({ projectId: 'demo-bulk' }, 'bulk-batches'));
  const { records } = memoryFirestore(db);
  records.set('erp_privateDevices/whatsapp', { linked: true });
  for (let i = 0; i < 52; i++) records.set('users/' + i, { phone: String(9000000000 + i) });
  await startBulk(db, 'batch', 'Update');
  const active = () => records.get('erp_bulkWhatsApp/active')!;
  let time = active().nextAt;
  const tick = (send = async () => {}) => tickBulk(db, send, () => time);
  for (let i = 0; i < 50; i++) { time = active().nextAt; await tick(); }
  assert.equal(active().nextAt, time + 60000);
  time += 59999;
  await tick(); assert.equal(active().sent, 50);
  time++;
  await tick(async () => { await stopBulk(db, 'batch'); });
  time += 60000;
  await tick();
  assert.equal(active().sent, 51);
  assert.equal(active().running, false);
  assert.equal(active().stopped, true);
});
