// Small helpers shared by the report and purchase-return routes.
import { createHash } from 'node:crypto';
import { shopDate } from '../shared/customers.js';
import { validDueDate } from '../shared/credit.js';

export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const paise = (v: unknown) => Math.round(Number(v || 0) * 100);
export const rupees = (p: number) => p / 100;
export const reject = (msg: string, status = 422): never => { throw Object.assign(new Error(msg), { status }); };
export const fail = (res: any, e: any) => { const client = e?.status >= 400 && e?.status < 500; res.status(client ? e.status : 503).json({ error: client ? e.message : 'Report data currently unavailable.' }); };

/** Shop-day date range (IST) from yyyy-mm-dd strings; defaults to today. */
export function range(from: unknown, to: unknown) {
  const f = String(from || shopDate()), t = String(to || f);
  if (!validDueDate(f) || !validDueDate(t) || f > t) reject('Choose valid start and end dates.');
  const start = new Date(`${f}T00:00:00+05:30`);
  const end = new Date(new Date(`${t}T00:00:00+05:30`).getTime() + 86400000);
  return { start, end, from: f, to: t };
}
