import { firebase } from '../server/firebase.js';
// Read only: counts documents with aggregation queries (one read per 1,000 documents). Prints counts only.
const names = ['products', 'erp_posPricing', 'erp_productCostPrices', 'users', 'erp_customerProfiles', 'erp_loyaltyAccounts', 'erp_creditAccounts',
  'erp_customerLedger', 'erp_suppliers', 'erp_purchases', 'erp_supplierAccounts', 'orders', 'erp_invoices', 'stockMovements', 'erp_purchaseOrders'];
const timeout = setTimeout(() => { console.error('Timed out.'); process.exit(1); }, 60_000);
const { db } = firebase();
for (const name of names) console.log(name.padEnd(24), (await db.collection(name).count().get()).data().count);
clearTimeout(timeout); process.exit(0);
