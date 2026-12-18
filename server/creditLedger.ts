import { FieldValue, type DocumentData, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { creditSummary, type CreditEntry, type CreditSummary } from '../shared/credit.js';
import { readCustomerProfileDocs } from './customerProfiles.js';

export function ledgerEntry(id: string, data: DocumentData): CreditEntry {
  const createdAt = data.createdAt?.toDate?.()?.toISOString() || (typeof data.createdAt === 'string' ? data.createdAt : null);
  return { id, customerKey: String(data.customerKey || ''), creditDelta: Number(data.creditDelta || 0),
    kind: data.kind, dueDate: data.dueDate || '', note: data.note || '', paymentMethod: data.paymentMethod || '',
    orderId: data.orderId || '', invoiceId: data.invoiceId || '', appliesTo: data.appliesTo || '', sequence: data.sequence, createdAt };
}
export async function readCreditState(db: Firestore, tx: Transaction, customerKey: string) {
  const ref = db.collection('erp_creditAccounts').doc(customerKey);
  // Every credit writer reads and updates this document to serialize simultaneous repayments/sales.
  const account = await tx.get(ref);
  const history = await tx.get(db.collection('erp_customerLedger').where('customerKey', '==', customerKey));
  const entries = history.docs.map(doc => ledgerEntry(doc.id, doc.data()));
  return { ref, revision: Number(account.data()?.revision || 0), entries, summary: creditSummary(entries), customerKey };
}
export function appendCreditEntry(db: Firestore, tx: Transaction, state: Awaited<ReturnType<typeof readCreditState>>,
  id: string, entry: Omit<CreditEntry, 'id' | 'customerKey' | 'createdAt'> & { loyaltyDelta?: number }) {
  const data = { ...entry, sequence: state.revision + 1, customerKey: state.customerKey, createdAt: FieldValue.serverTimestamp() };
  const summary = creditSummary([...state.entries, { ...entry, sequence: state.revision + 1, id, customerKey: state.customerKey, createdAt: new Date().toISOString() }]);
  tx.create(db.collection('erp_customerLedger').doc(id), data);
  tx.set(state.ref, { customerKey: state.customerKey, revision: state.revision + 1, balance: summary.balance, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return summary;
}

export type CreditBookRow = { customerKey: string; name: string; phone: string; summary: CreditSummary };
/** Every customer's udhar position from the ledger, named from the customer profile.
 *  The same source as the Credit / Udhar screen, so reports and the dashboard agree with it.
 *  A customer whose ledger needs review is left out rather than failing the whole report. */
export async function readCreditBook(db: Firestore): Promise<CreditBookRow[]> {
  const [profiles, ledger] = await Promise.all([readCustomerProfileDocs(db), db.collection('erp_customerLedger').get()]);
  const grouped = new Map<string, CreditEntry[]>();
  for (const doc of ledger.docs) {
    const entry = ledgerEntry(doc.id, doc.data());
    if (!entry.customerKey) continue;
    const rows = grouped.get(entry.customerKey) || [];
    rows.push(entry); grouped.set(entry.customerKey, rows);
  }
  const profileById = new Map(profiles.docs.map(doc => [doc.id, doc.data()]));
  const rows: CreditBookRow[] = [];
  for (const [customerKey, entries] of grouped) {
    let summary: CreditSummary;
    try { summary = creditSummary(entries); } catch { continue; }
    const profile = profileById.get(customerKey);
    rows.push({ customerKey, name: String(profile?.name || 'Customer'), phone: String(profile?.phone || ''), summary });
  }
  return rows;
}
