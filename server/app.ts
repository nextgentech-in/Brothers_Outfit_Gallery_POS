import { deviceRouter } from './waDeviceRoutes.js';
import { backupRouter } from './backup.js';
import { shippingRouter } from './shipping.js';
import { staffRouter } from './staff.js';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import helmet from 'helmet';
import compression from 'compression';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { authService, type AuthService } from './auth.js';
import { config } from './config.js';
import { firebase } from './firebase.js';
import { cookieValue, csrfGuard, csrfToken, loginLimiter } from './security.js';
import { mapping, phases, type Overview, type DashboardSummary, type Owner } from '../shared/contracts.js';
import { commerceRouter } from './commerce.js';
import { creditRouter } from './credit.js';
import { purchasesRouter } from './purchases.js';
import { operationsRouter } from './operations.js';
import { returnsRouter } from './returns.js';
import { adminEditsRouter } from './adminEdits.js';
import { reportsRouter } from './reports.js';
import { deliverInvoice } from './whatsapp.js';
import { whatsappWebhook } from './whatsappWebhook.js';
import { validBillLink } from './billLink.js';
import { invoicePdf } from './invoicePdf.js';
import { deviceAccess, type DeviceAccess } from './deviceAccess.js';
import { mergeCosts, readAllCosts } from './productCosts.js';

export type AppOptions = { auth?: AuthService; devices?: DeviceAccess; overview?: () => Promise<Overview> };
export function createApp(options: AppOptions = {}) {
  const app = express();
  const auth = options.auth || authService;
  const devices = options.devices || deviceAccess;
  const sessionName = config.production ? '__Host-bo_session' : 'bo_session';
  const csrfName = config.production ? '__Host-bo_csrf' : 'bo_csrf';
  const deviceName = config.production ? '__Host-bo_device' : 'bo_device';
  const cookieOptions = { httpOnly: true, secure: config.production, sameSite: 'strict' as const, path: '/' };
  // Device trust is lifetime on the server. Browsers cap cookies at about 400
  // days, so the device cookie is renewed at every sign-in to never lapse.
  const deviceCookieMs = 400 * 86_400_000;
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxyHops);
  app.use(helmet({ contentSecurityPolicy: config.production ? { directives: {
    defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:', 'https:'],
    connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"]
  }} : false, strictTransportSecurity: config.production ? { maxAge: 31536000 } : false }));
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  // Gzip responses (customer and product lists shrink about 8x). Live order
  // streams are left uncompressed so each event reaches the browser at once.
  app.use(compression({ threshold: 1024, filter: (req, res) =>
    !String(res.getHeader('Content-Type') || '').includes('text/event-stream') && compression.filter(req, res) }));
  app.use(whatsappWebhook);
  app.all('/api/cron/birthday-wishes', async (req, res) => {
    const secret = process.env.CRON_SECRET || '';
    const authHeader = req.get('authorization') || '';
    const secretBuf = Buffer.from(`Bearer ${secret}`);
    const authBuf = Buffer.from(authHeader);
    if (!secret || secretBuf.length !== authBuf.length || !timingSafeEqual(secretBuf, authBuf)) {
      res.status(401).json({ error: 'Unauthorized cron request.' });
      return;
    }
    try {
      const { dispatchNextBirthdayWish } = await import('./birthdayWishes.js');
      const result = await dispatchNextBirthdayWish(firebase().db);
      res.json(result);
    } catch {
      res.status(503).json({ error: 'Birthday wish dispatch failed.' });
    }
  });
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false }));
  app.post('/api/internal/receipt', rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false }),
    express.raw({ type: 'application/json', limit: '4kb' }), async (req, res) => {
    if (!config.erpSyncSecret) { res.status(503).json({ error: 'Receipt delivery is not configured.' }); return; }
    const signature = req.get('x-erp-signature') || '';
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const expected = createHmac('sha256', config.erpSyncSecret).update(raw).digest('hex');
    if (!/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      res.status(401).json({ error: 'Invalid signature.' }); return;
    }
    let input: unknown;
    try { input = JSON.parse(raw.toString('utf8')); } catch { res.status(400).json({ error: 'Invalid event.' }); return; }
    const parsed = z.object({ orderId: z.string().min(1).max(128), invoiceId: z.string().min(1).max(128),
      eventId: z.string().regex(/^invoice_[a-f0-9]{64}$/) }).strict().safeParse(input);
    if (!parsed.success) { res.status(400).json({ error: 'Invalid event.' }); return; }
    try {
      const db = firebase().db;
      const [event, invoice] = await db.getAll(
        db.collection('erp_syncLog').doc(parsed.data.eventId), db.collection('erp_invoices').doc(parsed.data.invoiceId));
      if (event.data()?.invoiceId !== parsed.data.invoiceId || invoice.data()?.orderId !== parsed.data.orderId) {
        res.status(409).json({ error: 'Event identity mismatch.' }); return;
      }
      res.json(await deliverInvoice(db, parsed.data.eventId));
    } catch { res.status(503).json({ error: 'Receipt delivery unavailable.' }); }
  });
  // Purchases can carry many size/colour lines (one per variant), so they get a larger body limit.
  app.use(['/api/purchases', '/api/purchase-orders'], express.json({ limit: '256kb' }));
  app.use(express.json({ limit: '16kb' }));
  app.get('/api/health', (_req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));
  app.get('/api/public/bills/:invoiceId/pdf', rateLimit({ windowMs: 60_000, limit: 30,
    standardHeaders: 'draft-8', legacyHeaders: false }), async (req, res) => {
    const invoiceId = String(req.params.invoiceId || '');
    if (!validBillLink(invoiceId, req.query.expires, req.query.sig)) {
      res.status(404).json({ error: 'Bill link is invalid or expired.' }); return;
    }
    try {
      const snap = await firebase().db.collection('erp_invoices').doc(invoiceId).get();
      if (!snap.exists) { res.status(404).json({ error: 'Bill not found.' }); return; }
      res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="' + invoiceId + '.pdf"',
        'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' })
        .send(invoicePdf({ id: invoiceId, ...snap.data() }));
    } catch { res.status(503).json({ error: 'Bill is temporarily unavailable.' }); }
  });
  app.get('/api/desktop/status', (_req, res) => res.json({ desktop: false }));
  app.get('/api/auth/csrf', (req, res) => {
    const existing = cookieValue(req, csrfName);
    if (/^[a-f0-9]{64}$/.test(existing)) { res.json({ token: existing }); return; }
    const token = csrfToken();
    res.cookie(csrfName, token, { ...cookieOptions, maxAge: config.sessionMs }).json({ token });
  });
  const csrf = csrfGuard(config.origin, csrfName);
  app.get('/api/auth/device/status', async (req, res) => {
    if (!config.production) {
      res.json({ loginAvailable: true, trusted: true, pairingRequired: false }); return;
    }
    if (!config.deviceAccessEnabled) {
      res.json({ loginAvailable: false, trusted: false, pairingRequired: false, disabled: true }); return;
    }
    const token = cookieValue(req, deviceName);
    if (!token) { res.json({ loginAvailable: false, trusted: false, pairingRequired: true }); return; }
    try {
      const trusted = Boolean(await devices.verify(token));
      res.json({ loginAvailable: trusted, trusted, pairingRequired: !trusted });
    } catch { res.status(503).json({ error: 'Device verification is temporarily unavailable.' }); }
  });
  app.post('/api/auth/device/enroll', rateLimit({ windowMs: 60_000, limit: 10,
    standardHeaders: 'draft-8', legacyHeaders: false }), csrf, async (req, res) => {
    if (!config.production) { res.status(403).json({ error: 'Open the invitation on the deployed POS.' }); return; }
    if (!config.deviceAccessEnabled) { res.status(423).json({ error: 'Hosted device access is disabled.' }); return; }
    const input = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/), label: z.string().trim().min(1).max(60) }).strict().safeParse(req.body);
    if (!input.success) { res.status(400).json({ error: 'Invalid device invitation.' }); return; }
    try {
      const token = await devices.enroll(input.data.token, input.data.label);
      res.cookie(deviceName, token, { ...cookieOptions, maxAge: deviceCookieMs }).json({ success: true });
    } catch (error) {
      const message = (error as Error).message;
      res.status(message.includes('expired') || message.includes('used') ? 409 : 503)
        .json({ error: message.includes('expired') || message.includes('used') ? message : 'Device pairing is unavailable. Check the server connection.' });
    }
  });
  app.post('/api/auth/login', loginLimiter(), csrf, async (req, res) => {
    if (config.production && !config.deviceAccessEnabled) {
      res.status(503).json({ error: 'Hosted POS access is temporarily disabled.' }); return;
    }
    const input = z.object({ pin: z.string().regex(/^\d{4}$/) }).strict().safeParse(req.body);
    if (!input.success) { res.status(400).json({ error: 'Enter a 4-digit PIN.' }); return; }
    try {
      let grantId: string | null = null;
      if (config.production) {
        const token = cookieValue(req, deviceName);
        if (!token || !(grantId = await devices.verify(token, true))) {
          res.status(403).json({ error: 'Trust this device from the local shop preview before signing in.' }); return;
        }
      }
      const cookie = await auth.login(input.data.pin, req.ip, grantId);
      if (config.production) res.cookie(deviceName, cookieValue(req, deviceName), { ...cookieOptions, maxAge: deviceCookieMs });
      res.cookie(sessionName, cookie, { ...cookieOptions, maxAge: config.sessionMs }).json({ success: true });
    } catch (error) {
      // Do not log the submitted PIN or reveal the configured PIN.
      const message = (error as Error).message;
      const rejected = message === 'Invalid PIN' || message === 'Too many sign-in attempts.';
      const setupError = message === 'PIN is not configured.' ? 'The hosted shop PIN is not configured.'
        : message === 'Session secret is missing.' ? 'The hosted session secret is missing or too short.' : null;
      res.status(!config.production || rejected ? 401 : 503)
        .json({ error: !config.production || rejected ? 'Incorrect PIN or sign-in temporarily limited.'
          : setupError || 'Admin sign-in is not configured on this host.' });
    }
  });
  // Tests inject an auth service to force sign-in. Otherwise sign-in follows
  // config.openAccess: required on a hosted (production) POS by default.
  const requireAuth = Boolean(options.auth) || !config.openAccess;
  if (!requireAuth && config.production) {
    console.warn('POS_OPEN_ACCESS=true: every visitor to this hosted POS acts as the owner. Remove it to require the shop PIN.');
  }
  const defaultOwner = { uid: 'local-owner', email: 'owner@local', role: 'owner' as const, name: 'Owner' };
  const authenticate: RequestHandler = async (req, res, next) => {
    const cookie = cookieValue(req, sessionName);
    if (cookie) {
      try { res.locals.owner = await auth.verify(cookie); next(); return; } catch { /* Fail closed when auth required. */ }
    }
    if (!requireAuth) { res.locals.owner = defaultOwner; next(); return; }
    if (req.path.startsWith('/api/')) res.status(401).json({ error: 'Sign in to continue.' });
    else res.redirect(303, '/login');
  };
  app.use('/api', async (req, res, next) => {
    const cookie = cookieValue(req, sessionName);
    if (cookie) {
      try { res.locals.owner = await auth.verify(cookie); next(); return; } catch {
        if (requireAuth) { res.status(401).json({ error: 'Sign in to continue.' }); return; }
      }
    }
    if (!requireAuth) { res.locals.owner = defaultOwner; next(); return; }
    res.status(401).json({ error: 'Sign in to continue.' });
  });
  app.get('/api/auth/me', (_req, res) => res.json(res.locals.owner));
  app.use('/api', (req,res,next) => {
    const role = res.locals.owner?.role;
    // Express routers match literal paths case-insensitively and accept a trailing slash.
    const route = req.path.toLowerCase().replace(/\/+$/, '');
    const matches = (prefix: string) => route === prefix || route.startsWith(`${prefix}/`);
    if (role !== 'owner' && ['/staff', '/backup', '/auth/device'].some(matches)) { res.status(403).json({ error: 'Owner access required.' }); return; }
    if (role === 'cashier' && ['/reports', '/day', '/suppliers', '/purchases', '/purchase-orders', '/expenses', '/dashboard', '/overview', '/movements'].some(matches)) {
      res.status(403).json({ error: 'Manager or owner access required.' }); return;
    }
    if (role === 'cashier' && !['GET','HEAD','OPTIONS'].includes(req.method) && !matches('/auth')) {
      const lineDiscount = Array.isArray(req.body?.lines) ? req.body.lines.reduce((sum: number, line: { discount?: number } | null) => sum + Number(line?.discount || 0), 0) : NaN;
      const catalogDiscount = Array.isArray(req.body?.lines) && req.body.lines.length > 0 && Math.round(lineDiscount * 100) === Math.round(Number(req.body?.discount || 0) * 100);
      const allowed = route === '/pos/recover' || (route === '/pos/sale' && (Number(req.body?.discount || 0) === 0 || catalogDiscount)) || (route === '/credit/entries' && req.body?.kind === 'payment');
      if (!allowed) { res.status(403).json({ error: 'Manager or owner approval is required for this action.' }); return; }
    }
    next();
  });
  app.get('/api/auth/device/list', async (_req, res) => {
    try { res.json({ devices: await devices.list() }); }
    catch { res.status(503).json({ error: 'Trusted devices are unavailable.' }); }
  });
  app.post('/api/auth/device/invite', csrf, async (_req, res) => {
    if (config.production) { res.status(403).json({ error: 'Create invitations from the local shop preview.' }); return; }
    try { res.json(await devices.createInvite()); }
    catch { res.status(503).json({ error: 'Device invitation could not be created.' }); }
  });
  app.post('/api/auth/device/revoke', csrf, async (req, res) => {
    const input = z.object({ id: z.string().regex(/^device_grant_[a-f0-9]{64}$/) }).strict().safeParse(req.body);
    if (!input.success) { res.status(400).json({ error: 'Select a valid device.' }); return; }
    try { await devices.revoke(input.data.id); res.json({ success: true }); }
    catch { res.status(503).json({ error: 'Device could not be revoked.' }); }
  });
  app.post('/api/auth/logout', csrf, async (req, res) => {
    try {
      await auth.logout(cookieValue(req, sessionName));
      res.clearCookie(sessionName, cookieOptions).clearCookie(csrfName, cookieOptions).json({ success: true });
    } catch { res.status(503).json({ error: 'Sign-out could not be completed. Please retry.' }); }
  });
  app.get('/api/foundation', async (_req, res) => {
    res.json({ mapping, phases, businessWritesEnabled: true });
  });
  app.get('/api/overview', async (_req, res) => {
    try {
      const overview = options.overview ? await options.overview() : await readOverview();
      res.json(overview);
    } catch { res.status(503).json({ error: 'Database summary is unavailable. No data was changed.' }); }
  });
  app.get('/api/dashboard', async (_req, res) => {
    try { res.json(await readDashboard()); }
    catch { res.status(503).json({ error: 'Dashboard data is unavailable. Check the server connection to the shared database.' }); }
  });
  app.use('/api', (req, res, next) => ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? next() : csrf(req, res, next));
  app.use('/api', deviceRouter);
  app.use('/api', commerceRouter);
  app.use('/api', creditRouter);
  app.use('/api', purchasesRouter);
  app.use('/api', adminEditsRouter);
  app.use('/api', operationsRouter);
  app.use('/api', shippingRouter);
  app.use('/api', returnsRouter);
  app.use('/api', reportsRouter);
  app.use('/api', staffRouter);
  app.use('/api', backupRouter);
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Operation not found.' }));
  const errors: ErrorRequestHandler = (error, req, res, next) => {
    if (res.headersSent) { next(error); return; }
    const status = Number((error as { status?: number })?.status);
    if (status >= 400 && status < 500) {
      res.status(status).json({ error: status === 413 ? 'The request is too large.' : 'The request could not be processed.' }); return;
    }
    // Log only the route and message; request bodies can contain customer details.
    console.error(`${req.method} ${req.path} failed:`, error instanceof Error ? error.message : 'Unknown error');
    res.status(500).json({ error: 'Something went wrong on the server. No changes were confirmed; please retry.' });
  };
  app.use(errors);
  // Public login and assets contain no business records.
  app.use((req, res, next) => {
    const publicPath = req.path === '/login' || req.path === '/enroll' || req.path === '/sw.js' || req.path === '/favicon.svg' || req.path === '/manifest.webmanifest' || req.path.startsWith('/assets/');
    const devAsset = !config.production && /^\/(?:@vite\/|@react-refresh|src\/|shared\/|node_modules\/(?:\.vite\/|vite\/dist\/client\/))/.test(req.path);
    if (publicPath || devAsset) next(); else authenticate(req, res, next);
  });
  return app;
}
async function readOverview(): Promise<Overview> {
  const db = firebase().db;
  const counts = await Promise.all(['products', 'orders', 'users', 'stockMovements'].map(name => db.collection(name).count().get()));
  return { products: counts[0].data().count, orders: counts[1].data().count, customers: counts[2].data().count,
    movements: counts[3].data().count, checkedAt: new Date().toISOString(), businessWritesEnabled: true };
}
async function readDashboard(): Promise<DashboardSummary> {
  type OrderData = { id: string; status?: unknown; createdBy?: unknown; totalAmount?: unknown; total?: unknown; returnedAmount?: unknown;
    customerName?: unknown; shippingAddress?: { fullName?: unknown }; createdAt?: { toDate?: () => Date } };
  const db = firebase().db;
  const [productDocs, orderDocs, customers, orderCount, syncDocs, costs] = await Promise.all([
    // Projections: the dashboard needs stock and identity fields only, not
    // descriptions, images or full addresses, which dominate document size.
    db.collection('products').select('isDeleted', 'name', 'sku', 'isDemo', 'preview', 'isPreview', 'isSample', 'variants', 'stock', 'quantity',
      'reserved', 'reorderThreshold', 'gstEnabled', 'gstPercent', 'costPrice', 'cost_price', 'purchasePrice', 'purchase_price').get(),
    db.collection('orders').orderBy('createdAt', 'desc').limit(200)
      .select('status', 'createdBy', 'totalAmount', 'total', 'returnedAmount', 'customerName', 'shippingAddress.fullName', 'createdAt').get(),
    db.collection('users').count().get(), db.collection('orders').count().get(),
    db.collection('erp_syncLog').orderBy('createdAt', 'desc').limit(100).select('status').get(), readAllCosts(db)
  ]);
  const products = productDocs.docs.filter(doc => {
    const data = doc.data();
    if (data.isDeleted === true) return false;
    const id = doc.id.toLowerCase();
    const name = String(data.name || '').toLowerCase();
    const sku = String(data.sku || '').toLowerCase();
    if (data.isDemo === true || data.preview === true || data.isPreview === true || data.isSample === true) return false;
    if (id.startsWith('demo') || id.includes('preview') || id.includes('sample')) return false;
    if (name.includes('demo') || name.includes('preview') || name.includes('sample')) return false;
    if (sku.startsWith('demo') || sku.includes('preview') || sku.includes('sample')) return false;
    return true;
  });
  const stock = products.map(doc => {
    const data = mergeCosts(doc.data(), costs.get(doc.id));
    const variants = Array.isArray(data.variants) ? data.variants : [];
    const available = variants.length
      ? variants.reduce((sum, variant) => sum + Math.max(0, Number(variant.stock ?? variant.quantity ?? 0) - Number(variant.reserved ?? 0)), 0)
      : Math.max(0, Number(data.stock ?? data.quantity ?? 0) - Number(data.reserved ?? 0));
    const retailValue = variants.length
      ? variants.reduce((sum, variant) => sum + Math.max(0, Number(variant.stock ?? variant.quantity ?? 0) - Number(variant.reserved ?? 0)) * Number(variant.costPrice ?? data.costPrice ?? 0), 0)
      : available * Number(data.costPrice ?? 0);
    const reorder = variants.length ? variants.some(v => Math.max(0, Number(v.stock ?? v.quantity ?? 0)-Number(v.reserved || 0)) <= Number(v.reorderThreshold ?? data.reorderThreshold ?? 5)) : available <= Number(data.reorderThreshold ?? 5);
    const gstValue = data.gstEnabled === true ? Math.round(retailValue * Number(data.gstPercent || 0)) / 100 : 0;
    return { reorder, id: doc.id, name: String(data.name || 'Unnamed product'), sku: String(data.sku || ''), available, retailValue, gstValue, variants: variants.length };
  });
  const orders = orderDocs.docs.map(doc => ({ id: doc.id, ...doc.data() } as OrderData));
  const saleOrders = orders.filter(order => ['delivered', 'returned', 'partially returned'].includes(String(order.status || '').toLowerCase()));
  const amount = (order: OrderData) => Math.max(0, Number(order.totalAmount ?? order.total ?? 0) - Number(order.returnedAmount || 0));
  const isPos = (order: OrderData) => order.createdBy === 'admin-pos';
  return {
    products: products.length, variants: stock.reduce((sum, product) => sum + (product.variants || 1), 0),
    customers: customers.data().count, orders: orderCount.data().count,
    availableUnits: stock.reduce((sum, product) => sum + product.available, 0),
    stockRetailValue: stock.reduce((sum, product) => sum + product.retailValue, 0),
    stockGstValue: stock.reduce((sum, product) => sum + product.gstValue, 0),
    stockTotalWithGst: stock.reduce((sum, product) => sum + product.retailValue + product.gstValue, 0),
    lowStock: stock.filter(product => product.available > 0 && product.reorder).length,
    outOfStock: stock.filter(product => product.available === 0).length,
    recentSales: saleOrders.reduce((sum, order) => sum + amount(order), 0),
    websiteSales: saleOrders.filter(order => !isPos(order)).reduce((sum, order) => sum + amount(order), 0),
    posSales: saleOrders.filter(isPos).reduce((sum, order) => sum + amount(order), 0),
    pendingOrders: orders.filter(order => ['processing', 'pending', 'confirmed', 'packed'].includes(String(order.status || '').toLowerCase())).length,
    syncFailures: syncDocs.docs.filter(doc => ['failed', 'awaiting_provider'].includes(String(doc.data().status || ''))).length,
    sampledOrders: orders.length, checkedAt: new Date().toISOString(), businessWritesEnabled: true,
    lowStockItems: stock.filter(product => product.reorder).sort((a, b) => a.available - b.available).slice(0, 8)
      .map(({ id, name, sku, available }) => ({ id, name, sku, available })),
    recentOrders: orders.slice(0, 6).map(order => ({ id: order.id, customer: String(order.customerName || order.shippingAddress?.fullName || 'Walk-in'),
      status: String(order.status || 'Processing'), channel: isPos(order) ? 'POS' as const : 'Website' as const, total: amount(order),
      createdAt: order.createdAt?.toDate?.()?.toISOString?.() || null }))
  };
}
