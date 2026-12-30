import { Router } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { mobileNumber } from '../shared/customers.js';
import { readCustomerProfileDocs } from './customerProfiles.js';
import { firebase } from './firebase.js';

const interval = 10_000;
const chunkSize = 500;
const activeRef = (db: Firestore) => db.collection('erp_bulkWhatsApp').doc('active');
const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });

export async function startBulk(db: Firestore, id: string, message: string) {
  const ref = activeRef(db);
  const [device, users, profiles] = await Promise.all([
    db.collection('erp_privateDevices').doc('whatsapp').get(),
    db.collection('users').select('phone').get(), readCustomerProfileDocs(db)
  ]);
  if (!device.data()?.linked) throw conflict('Link the shop WhatsApp device before sending.');
  const phones = [...new Set([...users.docs, ...profiles.docs].map(doc => mobileNumber(String(doc.data().phone || ''))).filter(Boolean))];
  if (!phones.length) throw conflict('No customers have a valid mobile number.');
  await db.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    const job = db.collection('erp_bulkWhatsAppJobs').doc(id);
    if ((await tx.get(job)).exists) return;
    if (current?.running) throw conflict('A bulk message is already running.');
    tx.create(job, { createdAt: new Date(), total: phones.length });
    for (let i = 0; i < phones.length; i += chunkSize) {
      tx.create(job.collection('chunks').doc(String(i / chunkSize)), { phones: phones.slice(i, i + chunkSize) });
    }
    tx.set(ref, { id, message, running: true, total: phones.length, index: 0, sent: 0, failed: 0,
      unknown: 0, leaseUntil: 0, nextAt: Date.now() + interval });
  });
}

type Send = (phone: string, message: string) => Promise<unknown>;
export async function tickBulk(db: Firestore, send: Send = async (phone, text) =>
  (await import('./waDevice.js')).runDevice(db, { text: { phone, text } }), now = Date.now) {
  const ref = activeRef(db);
  const claim = await db.runTransaction(async tx => {
    const state = (await tx.get(ref)).data();
    if (!state?.running || state.nextAt > now() || state.leaseUntil > now()) return;
    if (state.leaseUntil) {
      // The worker stopped after claiming a recipient. Never repeat a possibly accepted message.
      tx.update(ref, { unknown: state.unknown + 1, leaseUntil: 0, running: !state.stopped && state.index < state.total, nextAt: now() + interval });
      return;
    }
    if (state.stopped) return;
    const device = await tx.get(db.collection('erp_privateDevices').doc('whatsapp'));
    if (!device.data()?.linked) throw conflict('Sending paused. Relink the shop WhatsApp device to continue.');
    if (Number(device.data()?.until || 0) > now()) return;
    const chunk = db.collection('erp_bulkWhatsAppJobs').doc(state.id).collection('chunks').doc(String(Math.floor(state.index / chunkSize)));
    const phone = (await tx.get(chunk)).data()?.phones[state.index % chunkSize];
    if (!phone) throw new Error('Recipient list unavailable.');
    const index = state.index + 1;
    tx.update(ref, { index, leaseUntil: now() + 120_000 });
    return { id: state.id, index, phone: String(phone), message: String(state.message) };
  });
  if (!claim) return;
  let outcome: 'sent' | 'failed' | 'unknown' = 'sent';
  try { await send(claim.phone, claim.message); }
  catch (error) { outcome = (error as { permanent?: boolean }).permanent ? 'failed' : 'unknown'; }
  await db.runTransaction(async tx => {
    const state = (await tx.get(ref)).data();
    if (!state || state.id !== claim.id || state.index !== claim.index || !state.leaseUntil) return;
    const delay = outcome === 'sent' && (state.sent + 1) % 50 === 0 ? 60_000 : interval;
    tx.update(ref, { [outcome]: state[outcome] + 1, leaseUntil: 0, nextAt: now() + delay, running: !state.stopped && state.index < state.total });
  });
}

export async function stopBulk(db: Firestore, id: string) {
  const ref = activeRef(db);
  return db.runTransaction(async tx => {
    const state = (await tx.get(ref)).data();
    if (!state || state.id !== id || !state.running) return state ?? null;
    // Let an already claimed send finish, but prevent all further claims.
    const patch = { stopped: true, running: Boolean(state.leaseUntil), nextAt: 0 };
    tx.update(ref, patch);
    return { ...state, ...patch };
  });
}

export const bulkWhatsAppRouter = Router();
bulkWhatsAppRouter.use((_req, res, next) => {
  if (res.locals.owner?.role !== 'owner') { res.status(403).json({ error: 'Owner access required.' }); return; }
  res.set('Cache-Control', 'private, no-store');
  next();
});
bulkWhatsAppRouter.get('/', async (_req, res) => {
  try { res.json((await activeRef(firebase().db).get()).data() ?? null); }
  catch { res.status(503).json({ error: 'Could not load bulk message progress.' }); }
});
bulkWhatsAppRouter.post('/start', async (req, res) => {
  const input = z.object({ id: z.uuid(), message: z.string().trim().min(1).max(2000) }).safeParse(req.body);
  if (!input.success) { res.status(422).json({ error: 'Enter a message of up to 2,000 characters.' }); return; }
  try { await startBulk(firebase().db, input.data.id, input.data.message); res.json({ started: true }); }
  catch (error) {
    const blocked = (error as {status?: number}).status === 409;
    res.status(blocked ? 409 : 503).json({ error: blocked ? (error as Error).message : 'Could not start the bulk message.' });
  }
});
bulkWhatsAppRouter.post('/stop', async (req, res) => {
  const id = z.uuid().safeParse(req.body?.id);
  if (!id.success) { res.status(422).json({ error: 'Select an active bulk message.' }); return; }
  try {
    const result = await stopBulk(firebase().db, id.data);
    res.json(result);
  } catch { res.status(503).json({ error: 'Could not stop sending. Try again.' }); }
});
bulkWhatsAppRouter.post('/tick', async (_req, res) => {
  try { await tickBulk(firebase().db); res.json((await activeRef(firebase().db).get()).data() ?? null); }
  catch (error) {
    const paused = (error as { status?: number }).status === 409;
    res.status(paused ? 409 : 503).json({ error: paused ? (error as Error).message : 'Could not update bulk message progress.' });
  }
});
