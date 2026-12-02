import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BufferJSON, initAuthCreds, proto } from 'baileys';

export function sessionStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'session.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS auth (category TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY(category,id))');
  const put = db.prepare('INSERT OR REPLACE INTO auth VALUES (?,?,?)');
  const remove = db.prepare('DELETE FROM auth WHERE category=? AND id=?');
  const read = db.prepare('SELECT value FROM auth WHERE category=? AND id=?');
  function get(type, id) {
    const row = read.get(type, id);
    if (!row) return null;
    const value = JSON.parse(row.value, BufferJSON.reviver);
    return type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
  }
  let generation = 0;
  return {
    hasLogin: () => Boolean(get('session', 'creds')?.me),
    clear() { generation++; db.exec('DELETE FROM auth'); },
    open() {
      const current = ++generation;
      const creds = get('session', 'creds') || initAuthCreds();
      return {
        state: { creds, keys: {
          async get(type, ids) { return Object.fromEntries(ids.map(id => [id, get(type, id)])); },
          async set(data) {
            if (generation !== current) return;
            db.exec('BEGIN');
            try {
              for (const [type, entries] of Object.entries(data))
                for (const [id, value] of Object.entries(entries))
                  if (value == null) remove.run(type, id); else put.run(type, id, JSON.stringify(value, BufferJSON.replacer));
              db.exec('COMMIT');
            } catch (error) { db.exec('ROLLBACK'); throw error; }
          }
        } },
        save() { if (generation === current) put.run('session', 'creds', JSON.stringify(creds, BufferJSON.replacer)); }
      };
    }
  };
}
