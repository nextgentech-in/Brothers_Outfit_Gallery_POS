import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import makeWASocket, { DisconnectReason } from 'baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { sessionStore } from './auth.mjs';

process.umask(0o077);
const token = process.env.WA_BRIDGE_TOKEN || '';
if (token.length < 32) throw new Error('Set WA_BRIDGE_TOKEN to a random secret of at least 32 characters.');
const hash = value => createHash('sha256').update(value).digest();
const expected = hash('Bearer ' + token);
const store = sessionStore(process.env.WA_SESSION_DIR || join(homedir(), '.brothers-pos-whatsapp'));
let socket, timer, attempts = 0, qr = '', state = 'disconnected', detail = '';
function connect() {
  if (socket || timer) return;
  state = 'connecting'; detail = '';
  const auth = store.open();
  const client = makeWASocket({ auth: auth.state, logger: pino({ level: 'silent' }),
    syncFullHistory: false, markOnlineOnConnect: false });
  socket = client;
  client.ev.on('creds.update', auth.save);
  client.ev.on('connection.update', update => {
    if (client !== socket) return;
    if (update.qr) { qr = update.qr; state = 'pairing'; }
    if (update.connection === 'open') { qr = ''; state = 'connected'; attempts = 0; }
    if (update.connection !== 'close') return;
    socket = undefined; qr = ''; state = 'disconnected';
    const code = update.lastDisconnect?.error?.output?.statusCode;
    detail = 'WhatsApp disconnected. Check the bridge internet connection, then generate a new QR code.';
    if ([DisconnectReason.loggedOut, DisconnectReason.badSession].includes(code)) { store.clear(); return; }
    if (code === DisconnectReason.connectionReplaced) return;
    if (code === DisconnectReason.restartRequired || store.hasLogin()) {
      state = 'connecting';
      timer = setTimeout(() => { timer = undefined; connect(); }, Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5)));
    }
  });
}
const http = createServer(async (req, res) => {
  const reply = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (!timingSafeEqual(expected, hash(req.headers.authorization || ''))) return reply(401, {});
  try {
    if (req.method === 'POST' && req.url === '/connect') { connect(); return reply(200, { state }); }
    if (req.method === 'GET' && req.url === '/status')
      return reply(200, { state, detail: state === 'disconnected' ? detail : '', qr: qr ? await QRCode.toDataURL(qr, { width: 280, margin: 4 }) : null });
    if (req.method !== 'POST' || req.url !== '/receipt') return reply(404, {});
    if (state !== 'connected' || !socket) return reply(409, { code: 'device_offline' });
    const phone = req.headers['x-phone'], invoice = req.headers['x-invoice'];
    if (!/^[1-9]\d{9,14}$/.test(phone || '') || !/^[\w.-]{1,128}$/.test(invoice || '')) return reply(400, {});
    const chunks = []; let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 4 * 1024 * 1024) return reply(413, {});
      chunks.push(chunk);
    }
    const pdf = Buffer.concat(chunks);
    if (pdf.toString('ascii', 0, 5) !== '%PDF-') return reply(400, {});
    const sent = await socket.sendMessage(phone + '@s.whatsapp.net', { document: pdf,
      mimetype: 'application/pdf', fileName: invoice + '.pdf' });
    if (!sent?.key?.id) return reply(502, {});
    return reply(200, { messageId: sent.key.id });
  } catch { return reply(502, {}); }
});
http.listen(Number(process.env.WA_BRIDGE_PORT || 4311), process.env.WA_BRIDGE_HOST || '127.0.0.1', () => {
  process.send?.({ port: http.address().port });
  console.log('WhatsApp bridge ready');
  if (store.hasLogin()) connect();
});

if (process.send) process.on('disconnect', () => process.exit(0));
