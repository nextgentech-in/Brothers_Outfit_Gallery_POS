import makeWASocket, { DisconnectReason } from 'baileys';
import type { Firestore } from 'firebase-admin/firestore';
import pino from 'pino';
import QRCode from 'qrcode';
import { deviceSession } from './waDeviceStore.js';

type Receipt = { phone: string; id: string; pdf: Buffer; caption?: string };
type TextMessage = { phone: string; text: string };
type Request = { receipt?: Receipt; text?: TextMessage; qr?: (image: string) => void; signal?: AbortSignal };
export async function runDevice(db: Firestore, request: Request) {
  let attempted = false;
  const isSend = Boolean(request.receipt || request.text);
  try {
    const store = await deviceSession(db, !isSend);
    const deadline = AbortSignal.timeout(isSend ? 35000 : 95000);
    const signal = request.signal ? AbortSignal.any([deadline, request.signal]) : deadline;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        signal.throwIfAborted();
        const socket = makeWASocket({ auth: store.auth, logger: pino({level:'silent'}), syncFullHistory: false,
          markOnlineOnConnect: false, shouldSyncHistoryMessage: () => false, connectTimeoutMs: 20000 });
        let current = true;
        const abort = () => socket.end(new Error('Request ended'));
        signal.addEventListener('abort', abort, {once:true});
        try {
          const result = await new Promise<string>((resolve,reject) => {
            socket.ev.on('creds.update', () => { if (current) void store.save().catch(reject); });
            socket.ev.on('connection.update', async update => {
              if (!current) return;
              try {
                if (update.qr) {
                  if (isSend) {
                    await store.mark(false); throw new Error('Shop WhatsApp needs pairing again.');
                  }
                  const image = await QRCode.toDataURL(update.qr,{width:280,margin:4});
                  if (current) request.qr?.(image);
                }
                if (update.connection === 'close') {
                  const code = (update.lastDisconnect?.error as {output?:{statusCode?: number}})?.output?.statusCode;
                  if (code === DisconnectReason.restartRequired && !attempted) { resolve('restart'); return; }
                  if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession) await store.mark(false);
                  reject(new Error('WhatsApp connection closed. Try pairing again or check the linked device on the shop phone.'));
                }
                if (update.connection !== 'open') return;
                await store.save();
                if (!current || signal.aborted) return;
                if (!isSend) { await store.mark(true); resolve('linked'); return; }
                attempted = true;
                const sent = request.receipt
                  ? await socket.sendMessage(request.receipt.phone + '@s.whatsapp.net', {
                      document: request.receipt.pdf,
                      mimetype: 'application/pdf',
                      fileName: request.receipt.id + '.pdf',
                      ...(request.receipt.caption ? { caption: request.receipt.caption } : {})
                    })
                  : await socket.sendMessage(request.text!.phone + '@s.whatsapp.net', { text: request.text!.text });
                if (!sent?.key.id) throw new Error('WhatsApp acceptance could not be confirmed.');
                resolve(sent.key.id);
              } catch (error) { reject(error); }
            });
          });
          if (result !== 'restart') return result;
        } finally {
          current = false;
          signal.removeEventListener('abort',abort);
          await socket.end(undefined);
          await store.flush();
        }
      }
      throw new Error('Pairing needs another attempt.');
    } finally { await store.release(); }
  } catch (error) {
    if (isSend) throw Object.assign(new Error(error instanceof Error ? error.message : 'Linked WhatsApp send failed'), {
      code: attempted ? 'linked_outcome_unknown' : 'linked_not_sent', permanent: !attempted });
    throw error;
  }
}
