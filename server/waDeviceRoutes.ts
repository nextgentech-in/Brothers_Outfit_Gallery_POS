import { Router } from 'express';
import { z } from 'zod';
import { firebase } from './firebase.js';
import { dispatchNextBirthdayWish, getBirthdayWishStatus, planBirthdayWishAll, startBirthdayWishAll } from './birthdayWishes.js';

export const deviceRouter = Router();
deviceRouter.use('/whatsapp/device', (_req,res,next) => {
  if (res.locals.owner?.role !== 'owner') { res.status(403).json({error:'Owner access required.'}); return; }
  next();
});
deviceRouter.get('/whatsapp/device/status', async (_req,res) => {
  try { const doc = await firebase().db.collection('erp_privateDevices').doc('whatsapp').get();
    res.json({linked:doc.get('linked') === true}); }
  catch { res.status(503).json({error:'Cannot read WhatsApp settings. Check the POS Firebase connection.'}); }
});
deviceRouter.post('/whatsapp/device/forget', async (_req,res) => {
  try {
    const db = firebase().db, ref = db.collection('erp_privateDevices').doc('whatsapp');
    const ok = await db.runTransaction(async tx => {
      if (((await tx.get(ref)).data()?.until || 0) > Date.now()) return false;
      tx.set(ref,{linked:false,owner:null,until:0});
      return true;
    });
    if (!ok) { res.status(409).json({error:'A device request is active. Try again shortly.'}); return; }
    res.json({linked:false});
  } catch { res.status(503).json({error:'Could not reset the device. Check Firebase access.'}); }
});
deviceRouter.post('/whatsapp/device/pair', async (_req,res) => {
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  res.set({'Content-Type':'application/x-ndjson','Cache-Control':'private, no-store, no-transform'});
  const emit = (event: object) => { if (!res.destroyed) res.write(JSON.stringify(event)+'\n'); };
  emit({state:'connecting'});
  try {
    const { runDevice } = await import('./waDevice.js');
    await runDevice(firebase().db,{signal:controller.signal,qr:qr=>emit({state:'qr',qr})});
    emit({state:'linked'});
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    emit({state:'error',error:message.startsWith('Shop WhatsApp is busy') ? message :
      'Pairing did not finish. Check Firebase access and WhatsApp connectivity, then generate a fresh code.'});
  } finally { res.end(); }
});

const birthdayWishSchema = z.object({
  phone: z.string().trim().min(10).max(20),
  name: z.string().trim().max(120).optional(),
  message: z.string().trim().min(1).max(2000).optional()
}).strict();

deviceRouter.post('/whatsapp/birthday-wish', async (req, res) => {
  const parsed = birthdayWishSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Valid mobile number and message are required.' }); return; }
  const digits = parsed.data.phone.replace(/\D/g, '');
  const recipient = digits.length === 10 ? `91${digits}` : digits;
  if (!/^[1-9]\d{9,14}$/.test(recipient)) {
    res.status(400).json({ error: 'Enter a valid 10-digit customer mobile number.' });
    return;
  }
  const customerName = parsed.data.name || 'Valued Customer';
  const text = parsed.data.message || [
    `*Happy Birthday, ${customerName}!* 🎉`,
    'Wishing you a wonderful day and a stylish year ahead from all of us at *Brothers Outfit Gallery*. 🎁✨'
  ].join('\n\n');
  try {
    const { runDevice } = await import('./waDevice.js');
    const messageId = await runDevice(firebase().db, { text: { phone: recipient, text } });
    res.json({ sent: true, messageId });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Could not send birthday wish.';
    const status = /Link shop|pairing|busy/i.test(msg) ? 409 : 503;
    res.status(status).json({ error: msg });
  }
});

deviceRouter.get('/dashboard/birthdays/wish-all/status', async (_req, res) => {
  try {
    const db = firebase().db;
    const [plan, status] = await Promise.all([planBirthdayWishAll(db), getBirthdayWishStatus(db)]);
    res.json({ plan: { date: plan.date, total: plan.total, eligible: plan.eligible, skipped: plan.skipped, breakdown: plan.breakdown }, status });
  } catch {
    res.status(503).json({ error: 'Birthday wish status is unavailable.' });
  }
});

deviceRouter.post('/dashboard/birthdays/wish-all/start', async (req, res) => {
  if (res.locals.owner?.role === 'cashier') { res.status(403).json({ error: 'Manager or owner access required.' }); return; }
  try {
    const result = await startBirthdayWishAll(firebase().db);
    res.json(result);
  } catch {
    res.status(503).json({ error: 'Could not start birthday wish queue.' });
  }
});

deviceRouter.post('/dashboard/birthdays/wish-all/tick', async (req, res) => {
  if (res.locals.owner?.role === 'cashier') { res.status(403).json({ error: 'Manager or owner access required.' }); return; }
  try {
    const db = firebase().db;
    const dispatch = await dispatchNextBirthdayWish(db);
    const status = await getBirthdayWishStatus(db);
    res.json({ dispatch, status });
  } catch {
    res.status(503).json({ error: 'Could not process next birthday wish.' });
  }
});
