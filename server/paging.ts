import { FieldPath, Timestamp, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';

/** Page positions travel to the browser and back as opaque text. */
export const encodeCursor = (position: unknown[]) => Buffer.from(JSON.stringify(position)).toString('base64url');
export function decodeCursor(cursor: unknown): unknown[] | undefined {
  if (cursor === undefined || cursor === '') return undefined;
  try {
    const position = JSON.parse(Buffer.from(String(cursor).slice(0, 2000), 'base64url').toString('utf8'));
    if (Array.isArray(position)) return position;
  } catch { /* Reported below. */ }
  throw Object.assign(new Error('This page is no longer available. Refresh the list.'), { status: 400 });
}

/** The position just after a document in newest-first order. The ID separates records created at the same moment. */
export function cursorAfter(doc: QueryDocumentSnapshot) {
  const at = doc.data().createdAt;
  return encodeCursor([at?.seconds ?? 0, at?.nanoseconds ?? 0, doc.id]);
}

/** One page, newest first, with the first document of the next page as `peek`.
 *  Uses the automatic createdAt index, so no composite index is needed. */
export async function newestPage(query: Query, limit: number, cursor?: string) {
  const position = decodeCursor(cursor);
  let page = query.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc');
  if (position) {
    const [seconds, nanoseconds, id] = position;
    if (!Number.isInteger(seconds) || !Number.isInteger(nanoseconds) || typeof id !== 'string' || !id) decodeCursor('!');
    page = page.startAfter(new Timestamp(seconds as number, nanoseconds as number), id);
  }
  // One extra document tells whether another page exists.
  const docs = (await page.limit(limit + 1).get()).docs, shown = docs.slice(0, limit);
  return { docs: shown, nextCursor: docs.length > limit ? cursorAfter(shown[shown.length - 1]) : null, peek: docs.at(limit) };
}
