import { randomUUID } from 'node:crypto';
import { Timestamp, type DocumentData, type Firestore, type Transaction } from 'firebase-admin/firestore';

/**
 * erp_customerProfiles is by far the largest collection, and the customer list, global search, dashboard,
 * udhar list and birthday planner all need every profile. Reading it whole each time costs one read per
 * customer, so the profiles are kept in this server's memory and re-read only when they change.
 *
 * Every write to a profile also stamps a marker document in the same transaction (markProfilesChanged).
 * A request reads that one marker: unchanged means the copy in memory is current; changed means only
 * profiles updated since the last read are fetched; a deletion forces a full re-read.
 */
const MARKER = ['erp_meta', 'customerProfiles'] as const;
/** A full re-read at least this often also covers changes made outside the app (scripts, the console). */
const FULL_RELOAD_MS = 15 * 60_000;
/** Overlap for the changed-since query, so a profile written at the edge of the last read is never missed. */
const OVERLAP_MS = 5_000;

export type ProfileDoc = { id: string; data: DocumentData };
type Cache = { version: string; reset: string; loadedAt: number; latest: number; byId: Map<string, DocumentData> };
const caches = new WeakMap<Firestore, Cache>();

const markerRef = (db: Firestore) => db.collection(MARKER[0]).doc(MARKER[1]);
const millis = (value: unknown) => Number((value as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0);

/** Call in the same transaction as any write to erp_customerProfiles. Pass deleted for a removal. */
export function markProfilesChanged(db: Firestore, tx: Transaction, change: { deleted?: boolean } = {}) {
  tx.set(markerRef(db), { version: randomUUID(), ...(change.deleted ? { reset: randomUUID() } : {}) }, { merge: true });
}

async function fullLoad(db: Firestore, version: string, reset: string): Promise<Cache> {
  const snap = await db.collection('erp_customerProfiles').get();
  const byId = new Map(snap.docs.map(doc => [doc.id, doc.data()]));
  return { version, reset, loadedAt: Date.now(), latest: Math.max(0, ...[...byId.values()].map(d => millis(d.updatedAt))), byId };
}

async function refresh(db: Firestore, previous: Cache | undefined): Promise<Cache> {
  const marker = (await markerRef(db).get()).data() ?? {};
  const version = String(marker.version ?? ''), reset = String(marker.reset ?? '');
  if (!previous || previous.reset !== reset || Date.now() - previous.loadedAt > FULL_RELOAD_MS) return fullLoad(db, version, reset);
  if (previous.version === version) return previous;
  const since = Timestamp.fromMillis(Math.max(0, previous.latest - OVERLAP_MS));
  const changed = await db.collection('erp_customerProfiles').where('updatedAt', '>', since).get();
  const byId = new Map(previous.byId);
  let latest = previous.latest;
  for (const doc of changed.docs) { byId.set(doc.id, doc.data()); latest = Math.max(latest, millis(doc.data().updatedAt)); }
  return { ...previous, version, latest, byId };
}

/** Every customer profile: one read when nothing changed, a few when some did, all of them at most every 15 minutes. */
export async function readCustomerProfiles(db: Firestore): Promise<ProfileDoc[]> {
  // Each request checks the marker itself, so a profile saved just before it is always included.
  const cache = await refresh(db, caches.get(db));
  caches.set(db, cache);
  return [...cache.byId].map(([id, data]) => ({ id, data }));
}

/** The same profiles shaped like a query snapshot (docs with id and data()), for code written against one. */
export async function readCustomerProfileDocs(db: Firestore) {
  return { docs: (await readCustomerProfiles(db)).map(({ id, data }) => ({ id, data: () => data })) };
}
