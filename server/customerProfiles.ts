import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Timestamp, type DocumentData, type Firestore, type Transaction } from 'firebase-admin/firestore';

/**
 * erp_customerProfiles is by far the largest collection, and the customer list, billing, global search,
 * dashboard, udhar list and birthday planner all need every profile. Reading it whole costs one read per customer.
 *
 * Two copies avoid that. Each server keeps the profiles in memory, and one compressed document (COPY) in
 * Firestore holds the same list, so a server that has just started, which the host does many times a day,
 * loads it with one read instead of re-reading every customer.
 *
 * Every write to a profile also stamps a marker document in the same transaction. A request reads that one
 * marker: unchanged means the copy is current; changed means only profiles updated since are fetched.
 */
const MARKER = ['erp_meta', 'customerProfiles'] as const;
const COPY = ['erp_meta', 'customerProfilesCopy'] as const;
/** How often to look for profiles written without the marker, such as by a website checkout. */
const CHECK_MS = 15 * 60_000;
/** A full re-read this often covers edits that change neither updatedAt nor the number of profiles (the console). */
const FULL_RELOAD_MS = 24 * 60 * 60_000;
/** Overlap for the changed-since query, so a profile written at the edge of the last read is never missed. */
const OVERLAP_MS = 5_000;
/** The stored copy is rewritten once this many profiles have changed since it was saved. */
const SAVE_AFTER_CHANGES = 25;
/** Firestore's limit is 1 MiB per document; compressed, this holds roughly 10,000 customers. */
const MAX_COPY_BYTES = 950_000;
const KEPT_DELETIONS = 50;

export type ProfileDoc = { id: string; data: DocumentData };
/** One removed profile: `after` and `reset` are the marker's reset value before and after the removal. */
type Deletion = { id: string; after: string; reset: string };
type Marker = { version: string; reset: string; deletions: Deletion[] };
type Cache = {
  version: string; reset: string; latest: number; byId: Map<string, DocumentData>;
  /** When every profile was last read, and when writes without the marker were last looked for. */
  fullAt: number; checkedAt: number;
  /** Changes not yet in the stored copy. */
  unsaved: number;
  /** Order of this check among all calls, so waiting requests can share it. */
  startedAt: number;
};
const caches = new WeakMap<Firestore, Cache>();
const queues = new WeakMap<Firestore, Promise<unknown>>();
let calls = 0;

const markerRef = (db: Firestore) => db.collection(MARKER[0]).doc(MARKER[1]);
const copyRef = (db: Firestore) => db.collection(COPY[0]).doc(COPY[1]);
const millis = (value: unknown) => Number((value as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0);
const newest = (rows: Iterable<DocumentData>) => { let latest = 0; for (const row of rows) latest = Math.max(latest, millis(row.updatedAt)); return latest; };
const parseMarker = (data: DocumentData | undefined): Marker => ({
  version: String(data?.version ?? ''), reset: String(data?.reset ?? ''), deletions: Array.isArray(data?.deletions) ? data.deletions : []
});

/** Call in the same transaction as any write to erp_customerProfiles. For a removal use deleteProfile. */
export function markProfilesChanged(db: Firestore, tx: Transaction) {
  tx.set(markerRef(db), { version: randomUUID() }, { merge: true });
}

/** Removes one profile and records it, so other servers drop that customer without re-reading the rest.
 *  Reads the marker, so call it before the transaction's first write. */
export async function deleteProfile(db: Firestore, tx: Transaction, id: string) {
  const marker = parseMarker((await tx.get(markerRef(db))).data()), reset = randomUUID();
  tx.delete(db.collection('erp_customerProfiles').doc(id));
  tx.set(markerRef(db), { version: randomUUID(), reset,
    deletions: [...marker.deletions, { id, after: marker.reset, reset }].slice(-KEPT_DELETIONS) }, { merge: true });
}

/** After a bulk removal: every server re-reads the profiles, and the stored copy is deleted with them. */
export async function forgetProfiles(db: Firestore) {
  await db.runTransaction(async tx => {
    tx.set(markerRef(db), { version: randomUUID(), reset: randomUUID(), deletions: [] });
    tx.delete(copyRef(db));
  });
}

/** Profiles removed since a copy was made, or null when that is not known and everything must be re-read. */
function removedSince(marker: Marker, reset: string): string[] | null {
  if (marker.reset === reset) return [];
  const from = marker.deletions.findIndex(entry => entry.after === reset);
  return from >= 0 && marker.deletions.at(-1)?.reset === marker.reset ? marker.deletions.slice(from).map(entry => entry.id) : null;
}

// Timestamps are the only Firestore type in a profile; everything else is plain JSON.
function pack(value: any): any {
  if (typeof value?.toMillis === 'function') return { $millis: value.toMillis() };
  if (Array.isArray(value)) return value.map(pack);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, pack(item)])) : value;
}
function unpack(value: any): any {
  if (Array.isArray(value)) return value.map(unpack);
  if (!value || typeof value !== 'object') return value;
  if (typeof value.$millis === 'number') return Timestamp.fromMillis(value.$millis);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpack(item)]));
}

async function saveCopy(db: Firestore, cache: Cache) {
  try {
    const profiles = gzipSync(JSON.stringify([...cache.byId].map(([id, data]) => [id, pack(data)])));
    if (profiles.length > MAX_COPY_BYTES) { console.warn('The customer list no longer fits in one document; new servers will re-read every profile.'); return; }
    await db.runTransaction(async tx => {
      tx.set(copyRef(db), { version: cache.version, reset: cache.reset, fullAt: cache.fullAt, checkedAt: cache.checkedAt, profiles });
    });
    cache.unsaved = 0;
  } catch (error) {
    // The list itself is still correct; only the next server start costs more.
    console.warn('Could not save the customer list copy:', error instanceof Error ? error.message : 'Unknown error');
  }
}

async function loadCopy(db: Firestore): Promise<Cache | undefined> {
  try {
    const data = (await copyRef(db).get()).data();
    if (!data?.profiles) return undefined;
    const rows = JSON.parse(gunzipSync(data.profiles).toString('utf8')) as [string, DocumentData][];
    const byId = new Map(rows.map(([id, row]) => [id, unpack(row) as DocumentData]));
    return { version: String(data.version ?? ''), reset: String(data.reset ?? ''), fullAt: Number(data.fullAt) || 0,
      checkedAt: Number(data.checkedAt) || 0, latest: newest(byId.values()), byId, unsaved: 0, startedAt: 0 };
  } catch { return undefined; }
}

async function fullLoad(db: Firestore, marker: Marker, startedAt: number): Promise<Cache> {
  const now = Date.now(), snap = await db.collection('erp_customerProfiles').get();
  const byId = new Map(snap.docs.map(doc => [doc.id, doc.data()]));
  const cache = { version: marker.version, reset: marker.reset, fullAt: now, checkedAt: now, latest: newest(byId.values()), byId, unsaved: 0, startedAt };
  await saveCopy(db, cache);
  return cache;
}

async function refresh(db: Firestore, previous: Cache | undefined): Promise<Cache> {
  const startedAt = ++calls, now = Date.now(), marker = parseMarker((await markerRef(db).get()).data());
  const usable = (cache: Cache | undefined) => cache && now - cache.fullAt <= FULL_RELOAD_MS && removedSince(marker, cache.reset) ? cache : undefined;
  const cache = usable(previous) ?? usable(await loadCopy(db));
  if (!cache) return fullLoad(db, marker, startedAt);

  const due = now - cache.checkedAt > CHECK_MS;
  if (cache.version === marker.version && !due) return { ...cache, startedAt };
  const since = Timestamp.fromMillis(Math.max(0, cache.latest - OVERLAP_MS));
  const [changed, count] = await Promise.all([
    db.collection('erp_customerProfiles').where('updatedAt', '>', since).get(),
    due ? db.collection('erp_customerProfiles').count().get() : undefined
  ]);
  const removed = removedSince(marker, cache.reset)!, byId = new Map(cache.byId);
  // Removals first: a customer deleted and then billed again comes back with the changed profiles.
  for (const id of removed) byId.delete(id);
  for (const doc of changed.docs) byId.set(doc.id, doc.data());
  // A different total means profiles were added or removed outside the app.
  if (count && count.data().count !== byId.size) return fullLoad(db, marker, startedAt);
  const fresh = changed.docs.filter(doc => millis(doc.data().updatedAt) > cache.latest).length;
  const next: Cache = { version: marker.version, reset: marker.reset, fullAt: cache.fullAt, checkedAt: due ? now : cache.checkedAt,
    latest: newest(byId.values()), byId, unsaved: cache.unsaved + fresh, startedAt };
  if (removed.length || next.unsaved >= SAVE_AFTER_CHANGES) await saveCopy(db, next);
  return next;
}

/** Every customer profile: one read when nothing changed, a few when some did, all of them about once a day. */
export async function readCustomerProfiles(db: Firestore): Promise<ProfileDoc[]> {
  const arrivedAt = ++calls;
  // One check at a time, so screens that need the list twice at once do not load it twice. A check that began
  // after this request arrived already includes any profile saved before it.
  const run = (queues.get(db) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const current = caches.get(db);
    if (current && current.startedAt > arrivedAt) return current;
    const next = await refresh(db, current);
    caches.set(db, next);
    return next;
  });
  queues.set(db, run);
  return [...(await run).byId].map(([id, data]) => ({ id, data }));
}

/** The same profiles shaped like a query snapshot (docs with id and data()), for code written against one. */
export async function readCustomerProfileDocs(db: Firestore) {
  return { docs: (await readCustomerProfiles(db)).map(({ id, data }) => ({ id, data: () => data })) };
}
