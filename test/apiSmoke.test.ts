// End-to-end API test against the Firestore emulator (never a live project):
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 npx tsx --test test/apiSmoke.test.ts
// Every route is called with valid, empty and malformed input. No route may
// answer 5xx, except the few that need an outside service (WhatsApp, ImageKit,
// Delhivery) which this test deliberately leaves unconfigured.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';

const emulator = process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST;
const skip = !emulator && 'FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST are required';
const PROJECT = 'demo-pos-smoke';
const EXTERNAL = [/^\/api\/whatsapp\//, /^\/api\/products\/images\/upload/, /^\/api\/orders\/[^/]+\/label/, /birthday/];

let server: Server | undefined;
let base = '';
let origin = '';
let csrfToken = '';
let csrfCookie = '';
let calls = 0;
const failures: string[] = [];
const excused = new Set<string>();
const routes = new Set<string>();
const clientErrors: string[] = [];
const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

type Reply = { status: number; json: any };
async function call(method: string, path: string, body?: unknown, raw?: string): Promise<Reply> {
  calls += 1;
  const headers: Record<string, string> = { 'x-forwarded-for': `10.1.${calls % 250}.${(calls * 13) % 250}` };
  if (method !== 'GET') Object.assign(headers, { origin, 'x-csrf-token': csrfToken, cookie: csrfCookie });
  if (raw !== undefined || body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* checked below */ }
  const route = path.split('?')[0];
  routes.add(`${method} ${route}`);
  if (res.status >= 500) {
    if (EXTERNAL.some(pattern => pattern.test(route))) excused.add(`${method} ${route} -> ${res.status} ${json?.error}`);
    else failures.push(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
  }
  if (res.headers.get('content-type')?.includes('json') && /at .+\.[jt]s:\d+|PERMISSION_DENIED|FAILED_PRECONDITION|\bstack\b/i.test(text))
    failures.push(`${method} ${path} -> response exposes internals: ${text.slice(0, 200)}`);
  return { status: res.status, json };
}
const get = (path: string) => call('GET', path);
const post = (path: string, body: unknown) => call('POST', path, body);
const rid = (label: string) => `smoke-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

before(async () => {
  if (skip) return;
  process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT;
  process.env.VITE_FIREBASE_PROJECT_ID = PROJECT;
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
  const { config } = await import('../server/config.js');
  config.projectId = PROJECT;
  config.trustProxyHops = 1;
  config.openAccess = true;
  config.adminPin = '2468';
  const { createApp } = await import('../server/app.js');
  const app = createApp();
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server!.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  base = `http://127.0.0.1:${address.port}`;
  origin = config.origin;
  const res = await fetch(base + '/api/auth/csrf');
  csrfToken = (await res.json() as { token: string }).token;
  csrfCookie = (res.headers.get('set-cookie') || '').split(';')[0];
  assert.match(csrfCookie, /bo_csrf=[a-f0-9]{64}/);
});
after(async () => { if (server) await new Promise<void>(resolve => server!.close(() => resolve())); });

let productId = '';
let sku = '';
let invoiceId = '';
let orderId = '';
let customerKey = '';
let supplierId = '';

test('shop setup: products, suppliers, customers', { skip }, async () => {
  assert.equal((await get('/api/health')).status, 200);
  assert.equal((await get('/api/auth/me')).json.role, 'owner');
  const created = await post('/api/products/create', { requestId: rid('product'), name: 'Smoke Linen Shirt', sku: 'SMOKE-SHIRT', category: 'shirts',
    salePrice: 999, mrp: 1299, costPrice: 500, variants: [{ size: 'M', color: 'Blue', stock: 10, price: 999, costPrice: 500 }, { size: 'L', color: 'Blue', stock: 5, price: 999, costPrice: 500 }] });
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.json));
  productId = created.json.productId || created.json.id;
  assert.ok(productId, JSON.stringify(created.json));
  const products = await get('/api/products');
  assert.equal(products.status, 200);
  const product = products.json.items.find((item: any) => item.id === productId);
  sku = product.variants.find((variant: any) => variant.size === 'M').sku;
  assert.equal((await get(`/api/products/${productId}/label`)).status < 500, true);
  assert.equal((await post('/api/products/patch', { requestId: rid('patch'), productId, patch: { brand: 'Smoke' } })).status, 200);
  const supplier = await post('/api/suppliers/create', { requestId: rid('supplier'), name: 'Smoke Textiles', phone: '9876543210' });
  assert.ok([200, 201].includes(supplier.status), JSON.stringify(supplier.json));
  supplierId = supplier.json.supplierId || supplier.json.id;
  const customer = await post('/api/credit/customers', { requestId: rid('customer'), name: 'Smoke Customer', phone: '9123456780', dateOfBirth: '1990-05-17' });
  assert.ok([200, 201].includes(customer.status), JSON.stringify(customer.json));
  customerKey = customer.json.customerKey || customer.json.id;
  assert.ok(customerKey);
});

test('billing: cash sale, udhar sale, payment, inventory', { skip }, async () => {
  const sale = await post('/api/pos/sale', { requestId: rid('sale'), lines: [{ productId, sku, quantity: 2, price: 999 }], paymentMethod: 'cash', customerName: 'Walk-in Smoke', customerPhone: '9988776655' });
  assert.ok([200, 201].includes(sale.status), JSON.stringify(sale.json));
  invoiceId = sale.json.invoiceId || sale.json.invoice?.id;
  orderId = sale.json.orderId || sale.json.id;
  assert.ok(invoiceId && orderId, JSON.stringify(sale.json));
  const listed = (await get('/api/products')).json.items.find((item: any) => item.id === productId);
  const variant = listed.variants.find((item: any) => item.sku === sku);
  assert.equal(Number(variant.stock), 8, 'a sale reduces stock');
  const udhar = await post('/api/pos/sale', { requestId: rid('udhar'), lines: [{ productId, sku, quantity: 1, price: 999 }], paymentMethod: 'credit',
    customerName: 'Smoke Customer', customerPhone: '9123456780', creditDueDate: today });
  assert.ok([200, 201].includes(udhar.status), JSON.stringify(udhar.json));
  const payment = await post('/api/credit/entries', { requestId: rid('payment'), customerKey, kind: 'payment', amount: 100, paymentMethod: 'upi' });
  assert.ok(payment.status < 500);
  assert.equal((await post('/api/inventory/adjust', { requestId: rid('adjust'), productId, sku, delta: 3, reason: 'purchase' })).status < 300, true);
  assert.equal((await post('/api/inventory/adjust-batch', { requestId: rid('batch'), productId, adjustments: [{ sku, delta: -1 }] })).status < 300, true);
  assert.equal((await post('/api/expenses/create', { requestId: rid('expense'), amount: 250, method: 'cash', category: 'expense', note: 'Tea and snacks' })).status, 201);
  const purchase = await post('/api/purchases/receive', { requestId: rid('purchase'), supplierId, supplierInvoice: 'INV-SMOKE-1',
    lines: [{ productId, sku, quantity: 4, costPrice: 480 }] });
  assert.ok(purchase.status < 500, JSON.stringify(purchase.json));
});

test('every read endpoint answers', { skip }, async () => {
  const range = `from=${monthAgo}&to=${today}`;
  const paths = ['/api/overview', '/api/dashboard', '/api/foundation', '/api/customers', `/api/customers/by-phone?phone=9123456780`, '/api/invoices',
    `/api/invoices/${invoiceId}/pdf`, `/api/products/${productId}/label?sku=${encodeURIComponent(sku)}`, `/api/products/${productId}/label?sku=${encodeURIComponent(sku)}&format=qrcode`, '/api/movements', '/api/orders', '/api/pos/rewards?phone=9123456780', '/api/products', '/api/purchases', '/api/search?q=smoke',
    '/api/search?q=12', '/api/search?q=' + 'x'.repeat(500), '/api/shop-details', '/api/suppliers', '/api/sync-health', '/api/credit/customers',
    `/api/credit/customers/${customerKey}`, '/api/whatsapp/status', '/api/customers/reward-settings', `/api/day/closing?date=${today}`,
    '/api/orders/search?q=smoke', `/api/reports/summary?${range}`, '/api/suppliers/balances', '/api/purchase-orders', `/api/purchases/returns?${range}`,
    `/api/reports/bill-profit?${range}`, `/api/reports/cash-flow?${range}`, `/api/reports/customer-returns?${range}`, `/api/reports/dashboard-summary?${range}`,
    `/api/reports/day-book?${range}`, `/api/reports/item-profit?${range}`, `/api/reports/party/customer-statement?${range}&phone=9123456780`,
    `/api/reports/party/outstanding-udhar?${range}`, `/api/reports/party/supplier-payables?${range}`,
    `/api/reports/party/supplier-statement?${range}&supplierId=${supplierId}`, `/api/reports/profit-loss?${range}`, `/api/reports/purchases?${range}`,
    `/api/reports/sales?${range}`, `/api/reports/stock-gst?${range}`, '/api/refunds/pending', '/api/staff', '/api/backup/export',
    '/api/backup/reset/preview?scopes=customers', '/api/auth/device/list', '/api/whatsapp/device/status', '/api/dashboard/birthdays/wish-all/status',
    `/api/barcode/render?code=${encodeURIComponent(sku)}`, '/api/auth/device/status', '/api/desktop/status'];
  for (const path of paths) {
    const reply = await get(path);
    assert.ok(reply.status < 500 || EXTERNAL.some(pattern => pattern.test(path)), `${path} -> ${reply.status} ${JSON.stringify(reply.json)}`);
    if (reply.status >= 400) clientErrors.push(`${path} -> ${reply.status} ${reply.json?.error || ''}`);
  }
  // Unknown records and bad parameters are client errors, not crashes.
  for (const path of ['/api/products/missing-product/label', '/api/invoices/missing/pdf', '/api/credit/customers/missing-key', '/api/reports/sales?from=bad&to=worse',
    '/api/reports/party/supplier-statement', '/api/customers/by-phone?phone=abc', '/api/barcode/render', '/api/backup/reset/preview', '/api/public/bills/x/pdf']) {
    const reply = await get(path);
    assert.ok(reply.status >= 400 && reply.status < 500 || reply.status === 200, `${path} -> ${reply.status}`);
  }
  assert.equal((await get('/api/not-a-route')).status, 404);
});

test('bills, returns, refunds and day closing', { skip }, async () => {
  for (const format of ['a4', 'thermal', 'pdf']) await get(`/api/invoices/${invoiceId}/pdf?format=${format}`);
  await post('/api/orders/invoice', { orderId });
  await post('/api/orders/status', { orderId, status: 'Delivered' });
  const ret = await post('/api/orders/return', { requestId: rid('return'), orderId, lines: [{ sku, quantity: 1 }], refundMethod: 'cash', reason: 'Size issue' });
  assert.ok(ret.status < 500, JSON.stringify(ret.json));
  await post('/api/orders/refund', { requestId: rid('refund'), orderId, amount: 1, method: 'cash' });
  await post('/api/orders/edit-bill', { requestId: rid('edit'), orderId, customerName: 'Edited Name' });
  await post('/api/inventory/count', { requestId: rid('count'), productId, counts: [{ sku, counted: 9 }] });
  await post('/api/suppliers/payment', { requestId: rid('suppay'), supplierId, amount: 100, method: 'cash' });
  await post('/api/customers/update', { requestId: rid('custupd'), customerKey, name: 'Smoke Customer Two', phone: '9123456780' });
  await post('/api/customers/reward-settings', { enabled: true });
  await post('/api/credit/preferences', { customerKey, creditWhatsAppOptIn: false });
  await post('/api/day/close', { requestId: rid('close'), date: today, countedCash: 1000 });
  await post('/api/purchases/return', { requestId: rid('pret'), supplierId, lines: [{ productId, sku, quantity: 1, costPrice: 480 }] });
  await post('/api/sync/retry', { eventId: 'missing' });
  await post('/api/pos/recover', { requestId: rid('recover') });
  await post('/api/staff/save', { requestId: rid('staff'), name: 'Smoke Cashier', role: 'cashier', pin: '1357', active: true });
  // Destructive reset is refused without the owner PIN; nothing is deleted here.
  const reset = await post('/api/backup/reset', { scopes: ['customers'], pin: '0000', confirm: 'RESET' });
  assert.equal(reset.status, 403);
  assert.ok((await get('/api/credit/customers')).json.items.length > 0, 'customers were not deleted');
  await post('/api/customers/delete', { requestId: rid('cdel'), customerKey: 'missing-customer' });
  await post('/api/invoices/delete', { requestId: rid('idel'), invoiceId: 'missing-invoice' });
});

test('every write endpoint rejects empty and malformed input without crashing', { skip }, async () => {
  const writes = ['/api/products/create', '/api/products/patch', '/api/suppliers/create', '/api/pos/sale', '/api/pos/recover', '/api/inventory/adjust',
    '/api/inventory/adjust-batch', '/api/orders/edit-bill', '/api/orders/invoice', '/api/orders/status', '/api/sync/retry', '/api/credit/customers',
    '/api/credit/entries', '/api/credit/preferences', '/api/customers/coins/reset', '/api/customers/reward-settings', '/api/customers/update', '/api/day/close',
    '/api/expenses/create', '/api/inventory/count', '/api/suppliers/payment', '/api/purchases/receive', '/api/purchases/receive-order', '/api/purchases/update',
    '/api/purchase-orders/update', '/api/customers/delete', '/api/invoices/delete', '/api/purchases/return', '/api/purchases/return/apply-credit',
    '/api/purchases/return/refund', '/api/orders/refund', '/api/orders/return', '/api/staff/save', '/api/backup/reset', '/api/auth/device/revoke',
    '/api/whatsapp/process', '/api/whatsapp/retry', '/api/whatsapp/device/forget', '/api/whatsapp/birthday-wish', '/api/dashboard/birthdays/wish-all/start',
    '/api/dashboard/birthdays/wish-all/tick', '/api/auth/logout'];
  const bodies = ['{}', '{bad json', '[]', 'null', '"text"', JSON.stringify({ requestId: { $gt: '' }, lines: 'x', amount: -1, productId: ['a'], scopes: 'all', pin: 1234 })];
  for (const path of writes) for (const raw of bodies) await call('POST', path, undefined, raw);
  // Writes without the CSRF token are refused.
  const res = await fetch(base + '/api/expenses/create', { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: '{}' });
  assert.equal(res.status, 403);
});

test('no route produced a server error or leaked internals', { skip }, t => {
  t.diagnostic(`${calls} requests across ${routes.size} routes`);
  for (const line of excused) t.diagnostic(`external service not configured in test: ${line}`);
  for (const line of clientErrors) t.diagnostic(`valid read answered with a client error: ${line}`);
  assert.deepEqual(failures, []);
});
