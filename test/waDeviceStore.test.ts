import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Firestore } from 'firebase-admin/firestore';
import { deviceSession } from '../server/waDeviceStore.js';
import { receiptCaption } from '../server/whatsapp.js';
import { memoryFirestore } from './memoryFirestore.js';

test('linked login and all initial prekeys survive independent requests with exclusive ownership',async () => {
  const db = new Firestore({projectId:'demo-whatsapp'});
  const {records} = memoryFirestore(db);
  const first = await deviceSession(db,true);
  await assert.rejects(deviceSession(db,true),/busy/);
  const bytes = Buffer.from('private fixture');
  const pre = Object.fromEntries(Array.from({length:812},(_,i)=>[String(i),{public:bytes,private:bytes}]));
  await first.auth.keys.set({'pre-key':pre});
  first.auth.creds.me = {id:'123@s.whatsapp.net'};
  await first.save(); await first.mark(true); await first.release();
  assert.ok(records.size < 20);
  const second = await deviceSession(db,false);
  assert.equal(second.auth.creds.me?.id,'123@s.whatsapp.net');
  const keys = await second.auth.keys.get('pre-key',['0','811','999']);
  assert.deepEqual(Buffer.from(keys['811'].private),bytes);
  assert.equal(keys['999'],undefined);
  await second.auth.keys.set({'pre-key':{'811':null}});
  assert.equal((await second.auth.keys.get('pre-key',['811']))['811'],undefined);
  await second.mark(false); await second.release();
  await assert.rejects(deviceSession(db,false),/Link shop/);
  const fresh = await deviceSession(db,true);
  assert.equal(fresh.auth.creds.me,undefined);
  await fresh.release();
});

test('receiptCaption formats invoice items, discount, total, and PDF attachment note', () => {
  const caption = receiptCaption({
    id: 'BOG-2026-0001',
    customerName: 'Aarav Patel',
    paymentMethod: 'upi',
    subtotal: 1200,
    discount: 100,
    total: 1100,
    lines: [{ name: 'Cotton Shirt', sku: 'SHIRT-1', quantity: 2, price: 600, amount: 1100 }]
  });
  assert.match(caption, /\*Brothers Outfit Gallery\*/);
  assert.match(caption, /BOG-2026-0001/);
  assert.match(caption, /Aarav Patel/);
  assert.match(caption, /Cotton Shirt × 2/);
  assert.match(caption, /Discount: -₹100\.00/);
  assert.match(caption, /\*Total: ₹1,100\.00\*/);
  assert.match(caption, /Payment: UPI/);
  assert.match(caption, /receipt PDF is attached/);
});
