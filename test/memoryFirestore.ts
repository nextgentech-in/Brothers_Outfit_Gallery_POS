import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { FieldPath, FieldValue, type Firestore } from 'firebase-admin/firestore';

export function memoryFirestore(db: Firestore) {
  const records = new Map<string, Record<string, any>>();
  // Documents Firestore would bill as read, per collection. An empty query and a count each bill one.
  const reads = new Map<string, number>();
  const bill = (path: string, count: number) => { const name = path.split('/')[0]; reads.set(name, (reads.get(name) || 0) + Math.max(1, count)); };
  const ID = '__name__';
  const fieldName = (field: string | FieldPath) => typeof field === 'string' ? field : FieldPath.documentId().isEqual(field) ? ID : String(field);
  const comparable = (value: any) => value?.toMillis?.() ?? (value instanceof Date ? value.getTime() : value);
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
  function timestamp(date: Date) { return { toDate: () => date, toMillis: () => date.getTime(), seconds: Math.floor(date.getTime() / 1000), nanoseconds: (((date.getTime() % 1000) + 1000) % 1000) * 1e6 }; }
  const snapshot = (ref: Ref) => ({ id: ref.id, ref, exists: records.has(ref.path), get: (key: string) => records.get(ref.path)?.[key], data: () => records.get(ref.path) });
  class Ref {
    constructor(public path: string) {}
    get id() { return this.path.split('/').at(-1)!; }
    collection(name: string) { return new Query(this.path + '/' + name); }
    async get() { bill(this.path, 1); return snapshot(this); }
    async set(data: Record<string, unknown>) { records.set(this.path, stored(data)); }
    async update(data: Record<string, unknown>) { assert.ok(records.has(this.path)); records.set(this.path, merged(records.get(this.path), data)); }
    async delete() { records.delete(this.path); }
  }
  class Query {
    constructor(public path: string, public filters: [string, string, unknown][] = [], public orders: [string, string][] = [], public max?: number, public after?: unknown[]) {}
    doc(id: string) { return new Ref(`${this.path}/${id}`); }
    where(field: string | FieldPath, operator: string, value: unknown) { return new Query(this.path, [...this.filters, [fieldName(field), operator, value]], this.orders, this.max, this.after); }
    orderBy(field: string | FieldPath, direction = 'asc') { return new Query(this.path, this.filters, [...this.orders, [fieldName(field), direction]], this.max, this.after); }
    limit(max: number) { return new Query(this.path, this.filters, this.orders, max, this.after); }
    startAfter(...values: unknown[]) { return new Query(this.path, this.filters, this.orders, this.max, values); }
    count() { return { get: async () => { const count = this.find().length; bill(this.path, Math.ceil(count / 1000)); return { data: () => ({ count }) }; } }; }
    // Field projections only shrink documents in Firestore; the double returns whole documents.
    select(..._fields: string[]) { return this; }
    async get() { const docs = this.find(); bill(this.path, docs.length); return { docs, size: docs.length, empty: !docs.length }; }
    find() {
      let docs = [...records].filter(([path, data]) => path.startsWith(`${this.path}/`) && path.split('/').length === this.path.split('/').length + 1 &&
        this.filters.every(([field, op, value]) => { const own=field === ID ? path.split('/').at(-1) : data[field], a=comparable(own), b=comparable(value); return op === 'in' ? (value as unknown[]).includes(own) : op === '>=' ? a>=b : op === '>' ? a>b : op === '<' ? a<b : a===b; }))
        .map(([path]) => snapshot(new Ref(path)));
      if (this.orders.length) {
        const position = (doc: typeof docs[number]) => this.orders.map(([field]) => field === ID ? doc.id : comparable(doc.data()?.[field]));
        const compare = (a: unknown[], b: unknown[]) => {
          for (const [i, [, direction]] of this.orders.entries()) if (i < b.length && a[i] !== b[i]) return ((a[i] as any) < (b[i] as any) ? -1 : 1) * (direction === 'desc' ? -1 : 1);
          return 0;
        };
        docs = docs.filter(doc => position(doc).every(value => value !== undefined)).sort((a, b) => compare(position(a), position(b)));
        const after = this.after?.map(comparable);
        if (after) docs = docs.filter(doc => compare(position(doc), after) > 0);
      }
      return this.max ? docs.slice(0, this.max) : docs;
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
  return { records, reads, timestamp };
}
