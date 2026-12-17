import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';

export function memoryFirestore(db: Firestore) {
  const records = new Map<string, Record<string, any>>();
  function stored(value: any): any {
    if (value === undefined) throw new Error('Firestore cannot store undefined.');
    if (value instanceof FieldValue && value.isEqual(FieldValue.serverTimestamp())) return timestamp(new Date());
    if (value instanceof Date) return timestamp(value);
    if (Buffer.isBuffer(value)) return Buffer.from(value);
    if (Array.isArray(value)) return value.map(stored);
    if (value && typeof value === 'object' && !value.toMillis) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stored(item)]));
    return value;
  }
  // Real Firestore removes a field written as FieldValue.delete() in update() or a merged set().
  const isDelete = (value: unknown) => value instanceof FieldValue && value.isEqual(FieldValue.delete());
  function merged(existing: Record<string, unknown> | undefined, data: Record<string, unknown>) {
    const result: Record<string, unknown> = { ...existing };
    for (const [key, value] of Object.entries(data)) { if (isDelete(value)) delete result[key]; else result[key] = stored(value); }
    return result;
  }
  function timestamp(date: Date) { return { toDate: () => date, toMillis: () => date.getTime() }; }
  const snapshot = (ref: Ref) => ({ id: ref.id, ref, exists: records.has(ref.path), get: (key: string) => records.get(ref.path)?.[key], data: () => records.get(ref.path) });
  class Ref {
    constructor(public path: string) {}
    get id() { return this.path.split('/').at(-1)!; }
    collection(name: string) { return new Query(this.path + '/' + name); }
    async get() { return snapshot(this); }
    async set(data: Record<string, unknown>) { records.set(this.path, stored(data)); }
    async update(data: Record<string, unknown>) { assert.ok(records.has(this.path)); records.set(this.path, merged(records.get(this.path), data)); }
    async delete() { records.delete(this.path); }
  }
  class Query {
    constructor(public path: string, public filters: [string, string, unknown][] = [], public order?: [string, string], public count?: number) {}
    doc(id: string) { return new Ref(`${this.path}/${id}`); }
    where(field: string, operator: string, value: unknown) { return new Query(this.path, [...this.filters, [field, operator, value]], this.order, this.count); }
    orderBy(field: string, direction = 'asc') { return new Query(this.path, this.filters, [field, direction], this.count); }
    limit(count: number) { return new Query(this.path, this.filters, this.order, count); }
    // Field projections only shrink documents in Firestore; the double returns whole documents.
    select(..._fields: string[]) { return this; }
    async get() {
      let docs = [...records].filter(([path, data]) => path.startsWith(`${this.path}/`) && path.split('/').length === this.path.split('/').length + 1 &&
        this.filters.every(([field, op, value]) => { const a=data[field]?.toMillis?.() ?? data[field], b=(value as any)?.toMillis?.() ?? (value instanceof Date ? value.getTime() : value); return op === 'in' ? (value as unknown[]).includes(data[field]) : op === '>=' ? a>=b : op === '>' ? a>b : op === '<' ? a<b : a===b; }))
        .map(([path]) => snapshot(new Ref(path)));
      if (this.order) {
        const [field, direction] = this.order;
        docs = docs.filter(doc => doc.data()?.[field] !== undefined).sort((a, b) => {
          const av = a.data()?.[field]?.toMillis?.() ?? a.data()?.[field], bv = b.data()?.[field]?.toMillis?.() ?? b.data()?.[field];
          return (av < bv ? -1 : av > bv ? 1 : 0) * (direction === 'desc' ? -1 : 1);
        });
      }
      if (this.count) docs = docs.slice(0, this.count);
      return { docs, size: docs.length, empty: !docs.length };
    }
  }
  if (typeof db.getAll === 'function') mock.method(db,'getAll',(...refs: Ref[]) => Promise.all(refs.map(ref=>ref.get())));
  mock.method(db, 'collection', (path: string) => new Query(path));
  if (typeof (db as { batch?: unknown }).batch === 'function') mock.method(db, 'batch', () => { const ops: (() => void)[] = []; return {
    delete(ref: Ref) { ops.push(() => records.delete(ref.path)); },
    set(ref: Ref, data: Record<string, unknown>) { const value = stored(data); ops.push(() => records.set(ref.path, value)); },
    async commit() { ops.forEach(op => op()); }
  }; });
  let previous: Promise<unknown> = Promise.resolve();
  mock.method(db, 'runTransaction', (operation: (tx: unknown) => Promise<unknown>) => {
    const run = previous.catch(() => {}).then(async () => {
      const writes: (() => void)[] = [];
      const read = async (ref: Ref | Query) => { assert.equal(writes.length, 0, 'All Firestore reads must precede writes'); return ref.get(); };
      const result = await operation({ get: read, getAll: (...refs: Ref[]) => Promise.all(refs.map(read)),
        create: (ref: Ref, data: Record<string, unknown>) => { const value = stored(data); writes.push(() => { assert.equal(records.has(ref.path), false); records.set(ref.path, value); }); },
        update: (ref: Ref, data: Record<string, unknown>) => { writes.push(() => { assert.ok(records.has(ref.path)); records.set(ref.path, merged(records.get(ref.path), data)); }); },
        set: (ref: Ref, data: Record<string, unknown>, options?: { merge: boolean }) => { writes.push(() => records.set(ref.path, merged(options?.merge ? records.get(ref.path) : {}, data))); },
        delete: (ref: Ref) => { writes.push(() => { records.delete(ref.path); }); }
      });
      writes.forEach(write => write());
      return result;
    });
    previous = run; return run;
  });
  return { records, timestamp };
}
