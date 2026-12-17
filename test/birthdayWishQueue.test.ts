import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Firestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { dispatchNextBirthdayWish, getBirthdayWishStatus, planBirthdayWishAll, startBirthdayWishAll, WISH_INTERVAL_MS } from '../server/birthdayWishes.js';
import { shopDate } from '../shared/customers.js';

test('birthday Wish All filters opt-in/valid/unique, enforces >=20s test-clock delay, and prevents duplicates', async () => {
  const db = new Firestore({ projectId: 'demo-birthday-queue' });
  memoryFirestore(db);

  // Fixed clock at 2026-12-03 10:00:00 IST
  let nowMs = new Date('2026-12-03T10:00:00+05:30').getTime();
  const today = shopDate(new Date(nowMs));
  const mmdd = today.slice(5);

  // 5 birthday customers today: 3 eligible (after dedup), 1 opt-out, 1 duplicate phone
  // Wait: let's add 5 distinct rows:
  // 1) Eligible #1: Aarav (opt-in)
  // 2) Eligible #2: Priya (opt-in)
  // 3) Opt-out: Rohan (birthdayOffersOptIn: false)
  // 4) Invalid phone: Neha
  // 5) Duplicate phone of Aarav: Aarav Alt
  db.collection('erp_customerProfiles').doc('c1').set({
    name: 'Aarav Patel', phone: '9811110001', dateOfBirth: `1995-${mmdd}`, birthdayOffersOptIn: true
  });
  db.collection('erp_customerProfiles').doc('c2').set({
    name: 'Priya Shah', phone: '9811110002', dateOfBirth: `1998-${mmdd}`, birthdayOffersOptIn: true
  });
  db.collection('erp_customerProfiles').doc('c3').set({
    name: 'Rohan Mehta', phone: '9811110003', dateOfBirth: `1992-${mmdd}`, birthdayOffersOptIn: false
  });
  db.collection('erp_customerProfiles').doc('c4').set({
    name: 'Neha Joshi', phone: '123', dateOfBirth: `1997-${mmdd}`, birthdayOffersOptIn: true
  });
  db.collection('erp_customerProfiles').doc('c5').set({
    name: 'Aarav Duplicate', phone: '+91 9811110001', dateOfBirth: `1995-${mmdd}`, birthdayOffersOptIn: true
  });
  // Non-birthday customer should not appear
  db.collection('erp_customerProfiles').doc('c6').set({
    name: 'Other Day', phone: '9811110006', dateOfBirth: '1994-01-01', birthdayOffersOptIn: true
  });

  const plan = await planBirthdayWishAll(db, nowMs);
  assert.equal(plan.total, 5);
  assert.equal(plan.eligible, 2);
  assert.equal(plan.skipped, 3);
  assert.equal(plan.breakdown.optOut, 1);
  assert.equal(plan.breakdown.invalidPhone, 1);
  assert.equal(plan.breakdown.duplicate, 1);

  const sentCalls: Array<{ phone: string; text: string }> = [];
  const fakeSend = async (input: { phone: string; text: string; name: string }) => {
    sentCalls.push({ phone: input.phone, text: input.text });
    return { messageId: `msg-${sentCalls.length}` };
  };

  // Start sends 1st message immediately
  const started = await startBirthdayWishAll(db, { now: () => nowMs, send: fakeSend });
  assert.equal(started.dispatch.state, 'sent');
  assert.equal(sentCalls.length, 1);
  assert.match(sentCalls[0].text, /Many many happy returns of the day, Aarav Patel/);
  assert.match(sentCalls[0].text, /BROTHERS OUTFIT GALLARY/);
  assert.match(sentCalls[0].text, /HIMMATNAGAR\./);
  assert.equal(started.status.counts.sent, 1);
  assert.equal(started.status.counts.queued, 1);
  assert.equal(started.status.counts.skipped, 2); // opt_out + invalid_phone stored as skipped; duplicate collapsed

  // Duplicate / refresh click of startBirthdayWishAll at +5s must NOT resend or duplicate!
  nowMs += 5_000;
  const duplicateStart = await startBirthdayWishAll(db, { now: () => nowMs, send: fakeSend });
  assert.equal(duplicateStart.dispatch.state, 'waiting');
  assert.equal(sentCalls.length, 1);

  // At +19.999s (< 20s), tick still waits
  nowMs += 14_999;
  const tooEarly = await dispatchNextBirthdayWish(db, { now: () => nowMs, send: fakeSend });
  assert.equal(tooEarly.state, 'waiting');
  assert.equal(sentCalls.length, 1);

  // At +20.000s, tick sends 2nd wish
  nowMs += 1;
  const second = await dispatchNextBirthdayWish(db, { now: () => nowMs, send: fakeSend });
  assert.equal(second.state, 'sent');
  assert.equal(sentCalls.length, 2);
  assert.match(sentCalls[1].text, /Many many happy returns of the day, Priya Shah/);

  const finalStatus = await getBirthdayWishStatus(db, nowMs);
  assert.equal(finalStatus.counts.sent, 2);
  assert.equal(finalStatus.counts.queued, 0);

  // Test provider retryAfter & unclear status handling
  await db.collection('erp_customerProfiles').doc('c7').set({
    name: 'Kiran Rao', phone: '9811110007', dateOfBirth: `1999-${mmdd}`, birthdayOffersOptIn: true
  });
  // Written straight to the store, so flag it the way app writes do (profiles are cached in memory).
  await db.collection('erp_meta').doc('customerProfiles').set({ version: 'c7-added', reset: 'c7-added' });
  nowMs += WISH_INTERVAL_MS;
  await startBirthdayWishAll(db, {
    now: () => nowMs,
    send: async () => { throw Object.assign(new Error('rate_limited'), { code: 'rate_limited', retryAfterMs: 45_000 }); }
  });
  // Before 45s provider wait, must wait
  nowMs += 25_000;
  assert.equal((await dispatchNextBirthdayWish(db, { now: () => nowMs, send: fakeSend })).state, 'waiting');
  // At 45s, ambiguous error marks 'unclear' (Check before retry)
  nowMs += 20_000;
  const unclearRes = await dispatchNextBirthdayWish(db, {
    now: () => nowMs,
    send: async () => { throw new Error('network timeout'); }
  });
  assert.equal(unclearRes.state, 'unclear');
  const statusWithUnclear = await getBirthdayWishStatus(db, nowMs);
  assert.equal(statusWithUnclear.counts.unclear, 1);
  assert.equal(statusWithUnclear.items.find(i => i.phone === '919811110007')?.error, 'Check before retry');
});
