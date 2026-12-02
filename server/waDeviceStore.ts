import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { FieldValue, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type SignalKeyStore } from 'baileys';
import { config } from './config.js';

export const deviceRef = (db: Firestore) => db.collection('erp_privateDevices').doc('whatsapp');
export async function deviceSession(db: Firestore, pairing: boolean) {
  if (config.sessionSecret.length < 32) throw new Error('POS session secret is missing.');
  const key = Buffer.from(hkdfSync('sha256', config.sessionSecret, 'brothers-outfit', 'wa-linked-device-v1', 32));
  const ref = deviceRef(db), owner = randomUUID();
  const generation = await db.runTransaction(async tx => {
    const record = (await tx.get(ref)).data();
    if ((record?.until || 0) > Date.now()) throw new Error('Shop WhatsApp is busy. Try again shortly.');
    if (!pairing && !record?.linked) throw new Error('Link shop WhatsApp first.');
    const generation = record?.linked ? String(record.generation) : randomUUID();
    tx.set(ref, { owner, generation, until: Date.now() + 150000 }, { merge: true });
    return generation;
  });
  async function guarded(write: (tx: Transaction) => void) {
    await db.runTransaction(async tx => {
      const lease = (await tx.get(ref)).data();
      if (lease?.owner !== owner || lease.until <= Date.now()) throw new Error('Device request expired.');
      write(tx);
    });
  }
  const doc = (type: string, id: string) => ref.collection('keys').doc(createHash('sha256').update(JSON.stringify([generation,type,id])).digest('hex'));
  function keyLocation(type: string, id: string) {
    const bucket = type === 'pre-key' && /^\d+$/.test(id);
    const target = doc(type,bucket ? 'bucket-' + Math.floor(Number(id) / 64) : id);
    const field = bucket ? 'k' + id : 'value';
    return {target,field,aad:target.id + '/' + field};
  }
  function encode(id: string, value: unknown) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(id));
    return Buffer.concat([iv, cipher.update(JSON.stringify(value, BufferJSON.replacer)), cipher.final(), cipher.getAuthTag()]);
  }
  function decode(id: string, raw: Buffer) {
    const cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    cipher.setAAD(Buffer.from(id)); cipher.setAuthTag(raw.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(raw.subarray(12,-16)), cipher.final()]).toString(), BufferJSON.reviver);
  }
  let pending = Promise.resolve();
  function queue(write: (tx: Transaction) => void) {
    pending = pending.then(() => guarded(write));
    // An event emitter can schedule a write without awaiting it. Flush propagates errors.
    void pending.catch(() => {});
    return pending;
  }
  const credential = doc('creds','self');
  try {
    const existing = (await credential.get()).data();
    const creds: AuthenticationCreds = existing ? decode(credential.id, existing.value) : initAuthCreds();
    const keys: SignalKeyStore = {
      async get(type, ids) {
        await pending;
        if (!ids.length) return {};
        const entries = ids.map(id => keyLocation(type,id));
        const refs = [...new Map(entries.map(e => [e.target.id,e.target])).values()];
        const rows = new Map((await db.getAll(...refs)).map(row => [row.id,row]));
        return Object.fromEntries(entries.flatMap((entry,i) => {
          const raw = rows.get(entry.target.id)?.get(entry.field);
          if (!raw) return [];
          const value = decode(entry.aad,raw);
          return [[ids[i], type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value]];
        }));
      },
      async set(data) {
        // Baileys can generate over 800 prekeys at once. Group numeric IDs so the
        // complete key update fits inside a single Firestore transaction.
        const updates = new Map<string, Record<string, Buffer | FieldValue>>();
        for (const [type,entries] of Object.entries(data)) {
          for (const [id,value] of Object.entries(entries || {})) {
            const {target,field,aad} = keyLocation(type,id);
            const fields = updates.get(target.id) || {};
            fields[field] = value == null ? FieldValue.delete() : encode(aad,value);
            updates.set(target.id,fields);
          }
        }
        if (updates.size) await queue(tx => {
          for (const [id,fields] of updates) tx.set(ref.collection('keys').doc(id),fields,{merge:true});
        });
      }
    };
    return {
      auth: { creds, keys },
      save() { const value = encode(credential.id,creds); return queue(tx => { tx.set(credential,{value}); }); },
      flush: () => pending,
      mark: (linked: boolean) => guarded(tx => { tx.update(ref,{linked}); }),
      release: () => guarded(tx => { tx.update(ref,{owner: null, until: 0}); })
    };
  } catch (error) {
    await guarded(tx => { tx.update(ref,{owner:null,until:0}); });
    throw error;
  }
}
