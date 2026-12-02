import { Router } from 'express';
import { firebase } from './firebase.js';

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
