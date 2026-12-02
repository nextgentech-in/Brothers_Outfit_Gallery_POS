import { Router } from 'express';
import { config } from './config.js';

const url = config.whatsapp.bridgeUrl;
const token = config.whatsapp.bridgeToken;
export const linkedReceipts = Boolean(url && token);
function request(path: string, options: RequestInit = {}) {
  const endpoint = new URL(path, url);
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)))
    throw new Error('Remote WhatsApp bridges require HTTPS.');
  return fetch(endpoint, { ...options, redirect: 'error', headers: { ...options.headers,
    Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(path === '/receipt' ? 20000 : 8000) });
}
export const linkedRouter = Router();
linkedRouter.use('/whatsapp/device', (_req, res, next) => {
  if (res.locals.owner?.role !== 'owner') { res.status(403).json({ error: 'Owner access required.' }); return; }
  next();
});
for (const action of ['status', 'connect'] as const) {
  linkedRouter[action === 'connect' ? 'post' : 'get']('/whatsapp/device/' + action, async (_req, res) => {
    if (!linkedReceipts) { res.json({ state: 'setup' }); return; }
    try {
      const response = await request('/' + action, { method: action === 'connect' ? 'POST' : 'GET' });
      if (!response.ok) throw new Error();
      const { state, qr, detail } = await response.json();
      res.json({ state, qr, detail });
    } catch { res.status(503).json({ error: 'Cannot reach WhatsApp bridge. Check the service, URL and shared token.' }); }
  });
}
export async function sendLinkedReceipt(phone: string, invoiceId: string, pdf: Buffer) {
  const response = await request('/receipt', { method: 'POST', headers: {
    'Content-Type': 'application/pdf', 'X-Phone': phone, 'X-Invoice': invoiceId }, body: new Uint8Array(pdf) });
  if (response.status === 409 && (await response.json()).code === 'device_offline')
    throw Object.assign(new Error('device_offline'), { code: 'device_offline' });
  if (!response.ok) throw new Error('Receipt outcome unknown');
  const { messageId } = await response.json();
  if (!messageId) throw new Error('Receipt outcome unknown');
  return String(messageId);
}
