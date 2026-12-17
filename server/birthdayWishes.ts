import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { mobileNumber, shopDate } from '../shared/customers.js';
import { customerKey } from './customerIdentity.js';
import { customerDirectory } from './customers.js';
import { readCustomerProfileDocs } from './customerProfiles.js';

export const WISH_INTERVAL_MS = 20_000;
const LEASE_MS = 60_000;

export type BirthdayQueueStatus = 'queued' | 'processing' | 'sent' | 'skipped' | 'failed' | 'unclear';

export type BirthdayQueueItem = {
  id: string;
  date: string;
  customerKey: string;
  name: string;
  firstName: string;
  phone: string;
  status: BirthdayQueueStatus;
  skipReason?: 'invalid_phone' | 'opt_out' | 'duplicate' | 'already_wished';
  message: string;
  attempts: number;
  error?: string;
  messageId?: string;
  order: number;
};

export type BirthdaySender = (input: { phone: string; text: string; name: string }) => Promise<{ messageId: string }>;

const firstNameOf = (name: string) => {
  const clean = name.trim();
  if (!clean) return 'Friend';
  return clean.split(/\s+/)[0] || 'Friend';
};

export function formatBirthdayWish(name: string) {
  const cleanName = name.trim() || 'Valued Customer';
  return [
    `Many many happy returns of the day, ${cleanName}`,
    'Wish you Happy Birthday. 🎂',
    '',
    'On your Birthday we have Come up with a Special offers for you',
    'If you make a purchase 🛍️ Of 4500/- in the week of Your birthday 🎂',
    'You will get five surprise Gifts 🎁🎁 From us and A discount on your Purchase.',
    '',
    'From-',
    'BROTHERS OUTFIT GALLARY',
    'HIMMATNAGAR.'
  ].join('\n');
}

async function defaultSender(db: Firestore, input: { phone: string; text: string }) {
  const { runDevice } = await import('./waDevice.js');
  const messageId = await runDevice(db, { text: { phone: input.phone, text: input.text } });
  return { messageId };
}

export async function planBirthdayWishAll(db: Firestore, nowMs = Date.now()) {
  const today = shopDate(new Date(nowMs));
  const mmdd = today.slice(5);
  const [usersSnap, profilesSnap, existingQueueSnap] = await Promise.all([
    db.collection('users').get(),
    readCustomerProfileDocs(db),
    db.collection('erp_birthdayQueue').where('date', '==', today).get()
  ]);
  const directory = customerDirectory(
    usersSnap.docs.map(d => ({ id: d.id, data: d.data() })),
    profilesSnap.docs.map(d => ({ id: d.id, data: d.data() }))
  );
  const directoryByKey = new Map(directory.map(c => [c.customerKey || c.id, c]));
  const rawEntries: Array<{ id: string; customerKey: string; fullName: string; phone: string; dateOfBirth: string; birthdayOffersOptIn: boolean }> = [];
  const seenKeys = new Set<string>();
  for (const d of profilesSnap.docs) {
    const data = d.data();
    const dob = typeof data.dateOfBirth === 'string' ? data.dateOfBirth : '';
    if (!dob || dob.slice(5) !== mmdd) continue;
    const key = customerKey(String(data.phone || ''), String(data.email || '')) || d.id;
    seenKeys.add(key);
    seenKeys.add(d.id);
    const merged = directoryByKey.get(key) ?? directoryByKey.get(d.id);
    rawEntries.push({
      id: d.id,
      customerKey: d.id,
      fullName: String(data.name || merged?.fullName || 'Customer'),
      phone: String(data.phone || merged?.phone || ''),
      dateOfBirth: dob,
      birthdayOffersOptIn: typeof data.birthdayOffersOptIn === 'boolean' ? data.birthdayOffersOptIn : Boolean(merged?.birthdayOffersOptIn)
    });
  }
  for (const c of directory) {
    if (!c.dateOfBirth || c.dateOfBirth.slice(5) !== mmdd) continue;
    if (c.sources?.includes('pos') || seenKeys.has(c.customerKey || c.id) || seenKeys.has(c.id)) continue;
    rawEntries.push({
      id: c.id,
      customerKey: c.customerKey || c.id,
      fullName: c.fullName || 'Customer',
      phone: c.phone || '',
      dateOfBirth: c.dateOfBirth,
      birthdayOffersOptIn: Boolean(c.birthdayOffersOptIn)
    });
  }
  const todayCustomers = rawEntries;
  const existingById = new Map(existingQueueSnap.docs.map(d => [d.id, d.data() as BirthdayQueueItem]));

  const seenPhones = new Set<string>();
  const planned: BirthdayQueueItem[] = [];
  let eligibleToQueue = 0;
  let alreadyWished = 0;
  let optOut = 0;
  let invalidPhone = 0;
  let duplicate = 0;

  todayCustomers.forEach((c, index) => {
    const phone = mobileNumber(c.phone || '');
    const name = (c.fullName || 'Customer').trim() || 'Customer';
    const key = c.customerKey || c.id;
    if (!phone) {
      invalidPhone++;
      planned.push({
        id: `${today}_invalid_${key}`,
        date: today,
        customerKey: key,
        name,
        firstName: firstNameOf(name),
        phone: '',
        status: 'skipped',
        skipReason: 'invalid_phone',
        message: '',
        attempts: 0,
        order: index
      });
      return;
    }
    if (seenPhones.has(phone)) {
      duplicate++;
      return;
    }
    seenPhones.add(phone);
    const id = `${today}_${phone}`;
    const existing = existingById.get(id);
    if (existing && ['sent', 'processing', 'queued', 'unclear'].includes(existing.status)) {
      if (existing.status === 'sent' || existing.status === 'unclear') alreadyWished++;
      return;
    }
    if (!c.birthdayOffersOptIn) {
      optOut++;
      planned.push({
        id,
        date: today,
        customerKey: key,
        name,
        firstName: firstNameOf(name),
        phone,
        status: 'skipped',
        skipReason: 'opt_out',
        message: '',
        attempts: 0,
        order: index
      });
      return;
    }
    eligibleToQueue++;
    planned.push({
      id,
      date: today,
      customerKey: key,
      name,
      firstName: firstNameOf(name),
      phone,
      status: 'queued',
      message: formatBirthdayWish(name),
      attempts: 0,
      order: index
    });
  });

  const total = todayCustomers.length;
  const skipped = optOut + invalidPhone + duplicate + alreadyWished;
  return {
    date: today,
    total,
    eligible: eligibleToQueue,
    skipped,
    breakdown: { optOut, invalidPhone, duplicate, alreadyWished },
    planned
  };
}

export async function getBirthdayWishStatus(db: Firestore, nowMs = Date.now()) {
  const today = shopDate(new Date(nowMs));
  const [campaignSnap, queueSnap] = await Promise.all([
    db.collection('erp_birthdayCampaigns').doc(today).get(),
    db.collection('erp_birthdayQueue').where('date', '==', today).get()
  ]);
  const items = queueSnap.docs
    .map(d => ({ id: d.id, ...(d.data() as Omit<BirthdayQueueItem, 'id'>) }))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const counts = {
    queued: items.filter(i => i.status === 'queued' || i.status === 'processing').length,
    sent: items.filter(i => i.status === 'sent').length,
    skipped: items.filter(i => i.status === 'skipped').length,
    failed: items.filter(i => i.status === 'failed').length,
    unclear: items.filter(i => i.status === 'unclear').length
  };
  const campaign = campaignSnap.exists ? campaignSnap.data() : null;
  return {
    date: today,
    active: Boolean(campaign),
    serverNow: nowMs,
    nextEligibleAt: Number(campaign?.nextEligibleAt || 0),
    counts,
    items: items.map(i => ({
      id: i.id,
      name: i.name,
      phone: i.phone,
      status: i.status,
      skipReason: i.skipReason,
      error: i.error
    }))
  };
}

export async function startBirthdayWishAll(
  db: Firestore,
  options: { now?: () => number; send?: BirthdaySender } = {}
) {
  const now = options.now ?? Date.now;
  const nowMs = now();
  const plan = await planBirthdayWishAll(db, nowMs);
  const campaignRef = db.collection('erp_birthdayCampaigns').doc(plan.date);

  await db.runTransaction(async tx => {
    const campaignSnap = await tx.get(campaignRef);
    const existingRefs = plan.planned.map(item => db.collection('erp_birthdayQueue').doc(item.id));
    const existingSnaps = existingRefs.length ? await tx.getAll(...existingRefs) : [];
    existingSnaps.forEach((snap, idx) => {
      const item = plan.planned[idx];
      if (!snap.exists) {
        tx.create(existingRefs[idx], { ...item, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      }
    });
    const existingCampaign = campaignSnap.data();
    tx.set(campaignRef, {
      date: plan.date,
      total: plan.total,
      nextEligibleAt: Number(existingCampaign?.nextEligibleAt || 0),
      activeLeaseUntil: Number(existingCampaign?.activeLeaseUntil || 0),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });

  const dispatch = await dispatchNextBirthdayWish(db, options);
  const status = await getBirthdayWishStatus(db, now());
  return { plan: { date: plan.date, total: plan.total, eligible: plan.eligible, skipped: plan.skipped, breakdown: plan.breakdown }, dispatch, status };
}

export async function dispatchNextBirthdayWish(
  db: Firestore,
  options: { now?: () => number; send?: BirthdaySender } = {}
) {
  const now = options.now ?? Date.now;
  const nowMs = now();
  const today = shopDate(new Date(nowMs));
  const campaignRef = db.collection('erp_birthdayCampaigns').doc(today);

  const claim = await db.runTransaction(async tx => {
    // The delivery worker calls this every 45 seconds. Check the campaign first
    // so the queue is read only when a wish may actually be sent now.
    const campaignSnap = await tx.get(campaignRef);
    if (!campaignSnap.exists) return { state: 'idle' as const };
    const campaign = campaignSnap.data()!;
    if (Number(campaign.activeLeaseUntil || 0) > nowMs) {
      return { state: 'busy' as const };
    }
    const nextEligibleAt = Number(campaign.nextEligibleAt || 0);
    if (nextEligibleAt > nowMs) {
      return { state: 'waiting' as const, waitMs: nextEligibleAt - nowMs, nextEligibleAt };
    }
    const queuedSnap = await tx.get(db.collection('erp_birthdayQueue').where('date', '==', today));
    const candidates = queuedSnap.docs
      .map(d => ({ ref: d.ref, id: d.id, ...(d.data() as Omit<BirthdayQueueItem, 'id'>) }))
      .filter(d => d.status === 'queued')
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const nextItem = candidates[0];
    if (!nextItem) return { state: 'idle' as const };

    tx.update(nextItem.ref, {
      status: 'processing',
      attempts: Number(nextItem.attempts || 0) + 1,
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.set(campaignRef, {
      activeLeaseUntil: nowMs + LEASE_MS,
      activeItemId: nextItem.id,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return { state: 'claimed' as const, item: nextItem };
  });

  if (claim.state !== 'claimed') return claim;

  const sender: BirthdaySender = options.send ?? (input => defaultSender(db, input));
  const item = claim.item;
  try {
    const sent = await sender({ phone: item.phone, text: item.message, name: item.name });
    const finishMs = now();
    const nextEligibleAt = finishMs + WISH_INTERVAL_MS;
    await db.runTransaction(async tx => {
      tx.update(item.ref, {
        status: 'sent',
        messageId: sent.messageId,
        error: null,
        sentAt: new Date(finishMs),
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.set(campaignRef, {
        activeLeaseUntil: 0,
        activeItemId: null,
        lastAttemptFinishedAt: finishMs,
        nextEligibleAt,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    return { state: 'sent' as const, id: item.id, nextEligibleAt };
  } catch (error) {
    const finishMs = now();
    const err = error as { code?: string; permanent?: boolean; retryAfterMs?: number; retryAfterSeconds?: number; message?: string };
    const providerWaitMs = Number(err.retryAfterMs || (err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : 0) || 0);
    const nextEligibleAt = finishMs + Math.max(WISH_INTERVAL_MS, providerWaitMs);
    const rateLimited = err.code === 'rate_limited' || providerWaitMs > 0;
    const status: BirthdayQueueStatus = rateLimited ? 'queued' : err.permanent ? 'failed' : 'unclear';
    const errorMsg = rateLimited
      ? `Rate limited · retrying after ${Math.ceil(Math.max(WISH_INTERVAL_MS, providerWaitMs) / 1000)}s`
      : status === 'unclear'
        ? 'Check before retry'
        : (err.message || 'Send failed');

    await db.runTransaction(async tx => {
      tx.update(item.ref, {
        status,
        error: errorMsg,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.set(campaignRef, {
        activeLeaseUntil: 0,
        activeItemId: null,
        lastAttemptFinishedAt: finishMs,
        nextEligibleAt,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    return { state: status, id: item.id, error: errorMsg, nextEligibleAt };
  }
}
