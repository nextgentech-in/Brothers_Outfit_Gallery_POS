import type { BillRow } from './VyaparBilling';

export type QueuedSale = {
  expectedTotal?: number;
  redeemPoints?: number;
  requestId: string;
  invoiceNumber?: number;
  invoiceDate?: string;
  invoiceTime?: string;
  lines: { productId: string; sku: string; quantity: number; price?: number; name?: string; discount?: number; tax?: number; taxPercent?: number }[];
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  customerAddress?: string;
  customerDateOfBirth?: string;
  birthdayOffersOptIn?: boolean;
  creditDueDate?: string;
  creditWhatsAppOptIn?: boolean;
  whatsappOptIn?: boolean;
  discount: number;
  tax?: number;
  paymentMethod: 'cash' | 'upi' | 'card' | 'credit' | 'split';
  payments?: import('../shared/payments').PaymentPart[]; cashTendered?: number;
  queuedAt: string;
  state: 'pending' | 'review';
  error?: string;
};
export type BillingDraft = {
  rows: BillRow[];
  useRewards?: boolean;
  redeemCoins?: number;
  customerName: string;
  customerPhone: string;
  customerDateOfBirth: string;
  customerEmail?: string;
  birthdayOffersOptIn?: boolean;
  invoiceNumber?: number;
  invoiceDate: string;
  invoiceTime: string;
  paymentMethod: QueuedSale['paymentMethod'];
  split: { cash: string; upi: string; card: string; credit: string };
  cashTendered: string;
  creditDueDate: string;
  creditWhatsAppOptIn: boolean;
  whatsappOptIn: boolean;
};
export type HeldBill = QueuedSale | { requestId: string; queuedAt: string; draft: BillingDraft };

// Keep the fresh-start catalog and bills separate from pre-reset local records.
const DB_NAME = 'brothers-pos-offline-20261119';
const STORE = 'sales';
function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 3);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: 'requestId' });
      if (!request.result.objectStoreNames.contains('catalog')) request.result.createObjectStore('catalog');
      if (!request.result.objectStoreNames.contains('heldBills')) request.result.createObjectStore('heldBills', { keyPath: 'requestId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function request<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>, storeName = STORE): Promise<T> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const action = operation(transaction.objectStore(storeName));
    let result: T;
    action.onsuccess = () => { result = action.result; };
    action.onerror = () => reject(action.error);
    transaction.oncomplete = () => { database.close(); resolve(result); };
    transaction.onerror = () => { database.close(); reject(transaction.error); };
    transaction.onabort = () => { database.close(); reject(transaction.error ?? new Error('Local database write was cancelled.')); };
  });
}
export const queueSale = (sale: QueuedSale) => request('readwrite', store => store.put(sale));
export const queuedSales = () => request<QueuedSale[]>('readonly', store => store.getAll());
export const removeSale = (requestId: string) => request('readwrite', store => store.delete(requestId));
export const holdBill = (sale: HeldBill) => request('readwrite', store => store.put(sale), 'heldBills');
export const heldBills = () => request<HeldBill[]>('readonly', store => store.getAll(), 'heldBills');
export const removeHeldBill = (id: string) => request('readwrite', store => store.delete(id), 'heldBills');
export async function cacheCatalog<T>(products: T[]) {
  const database = await db();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction('catalog', 'readwrite');
    transaction.objectStore('catalog').put(products, 'latest');
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  database.close();
}
export async function cachedCatalog<T>(): Promise<T[]> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('catalog', 'readonly');
    const action = transaction.objectStore('catalog').get('latest');
    action.onsuccess = () => { database.close(); resolve(action.result || []); };
    action.onerror = () => { database.close(); reject(action.error); };
  });
}
export async function syncQueuedSales(send: (sale: QueuedSale) => Promise<void>) {
  const items = await queuedSales();
  const results = { sent: 0, review: 0, pending: 0 };
  for (const sale of items.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt))) {
    if (sale.state === 'review') { results.review++; continue; }
    try { await send(sale); await removeSale(sale.requestId); results.sent++; }
    catch (error) {
      if ([400, 403, 409, 422].includes((error as { status?: number }).status || 0)) {
        await queueSale({ ...sale, state: 'review', error: (error as Error).message || 'This bill was rejected. Review before retrying.' });
        results.review++;
      } else results.pending++;
    }
  }
  return results;
}

export async function recoverToHeld(sale:QueuedSale){
 const database=await db();await new Promise<void>((resolve,reject)=>{const tx=database.transaction(['sales','heldBills'],'readwrite');tx.objectStore('heldBills').put({...sale,state:'pending',error:undefined});tx.objectStore('sales').delete(sale.requestId);tx.oncomplete=()=>{database.close();resolve();};tx.onerror=()=>{database.close();reject(tx.error);};});
}
