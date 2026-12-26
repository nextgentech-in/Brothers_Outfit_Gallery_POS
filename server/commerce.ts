import { recordedUnitCost, priceBillLine, setBillTotal } from '../shared/billPricing.js';
import { isCancelledOrder, isHiddenWebsiteOrder } from '../shared/orderVisibility.js';
import { earnedPoints } from '../shared/rewards.js';
import { configuredRewardRule, readRewardBalance, rewardAccount, rewardDefaults, rewardRule, writeRewardBalance } from './rewards.js';
import { paymentBreakdown } from '../shared/payments.js';
import { colorHex, colorName } from '../shared/colors.js';
import { createHash, randomBytes } from 'node:crypto';
import express, { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { FieldPath, FieldValue, Timestamp, type DocumentData, type Firestore } from 'firebase-admin/firestore';
import { z } from 'zod';
import { toSVG } from '@bwip-js/node';
import { firebase } from './firebase.js';
import { invoicePdf } from './invoicePdf.js';
import { deliverInvoice, whatsappReplyReady } from './whatsapp.js';
import { customerBillUrl } from './billLink.js';
import { customerKey } from './customerIdentity.js';
import { customerDirectory, customerPage, customerProfileFields } from './customers.js';
import { billingCustomerError, customerDetailsError, matchesCustomer, mobileNumber } from '../shared/customers.js';
import { config } from './config.js';
import { idempotent } from './transactions.js';
import { combineCosts, costRef, deleteCostFields, extractCosts, mergeCosts, parseCostRecord, readAllCosts, readCostsTx, stripCosts, writeCosts } from './productCosts.js';
import { appendCreditEntry, readCreditState } from './creditLedger.js';
import { deliverCustomerMessage, queueCustomerMessage } from './customerMessages.js';
import { validDueDate } from '../shared/credit.js';
import { shopDate, type Customer } from '../shared/customers.js';
import { getNextProductNumber, formatBarcode, formatProductNumber, readProductNumberCounter, writeProductNumberCounter } from './productNumbering.js';
import { markProfilesChanged, readCustomerProfileDocs } from './customerProfiles.js';
import { newestPage } from './paging.js';

const id = z.string().trim().min(1).max(128).regex(/^[\w.:-]+$/);
const key = z.string().trim().min(12).max(128).regex(/^[\w.:-]+$/);
const positiveInt = z.number().int().min(1).max(10_000);
const money = z.number().finite().min(0).max(10_000_000).refine(n=>Math.abs(n*100-Math.round(n*100))<.00001,'Use at most two decimal places.');
const lineSchema = z.object({
  productId: id,
  sku: id,
  quantity: positiveInt,
  price: money.optional(),
  name: z.string().trim().max(200).optional(),
  discount: money.optional(),
  tax: money.optional(),
  taxPercent: z.number().min(0).max(100).optional()
}).strict();
const saleSchema = z.object({
  expectedTotal: money.optional(),
  requestId: key,
  lines: z.array(lineSchema).min(1).max(100),
  customerName: z.string().trim().max(120).optional(),
  customerPhone: z.string().trim().max(20).optional(),
  customerEmail: z.email().max(254).optional(),
  customerAddress: z.string().trim().max(500).optional(),
  invoiceNumber: z.number().int().min(1).max(999999).optional(),
  invoiceDate: z.iso.date().optional(),
  invoiceTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  customerDateOfBirth: z.string().max(10).optional(),
  birthdayOffersOptIn: z.boolean().optional(),
  creditDueDate: z.string().max(10).optional(),
  creditWhatsAppOptIn: z.boolean().optional(),
  payments: z.array(z.object({ method: z.enum(['cash','upi','card','credit']), amount: money }).strict()).max(4).optional(),
  cashTendered: money.optional(),
  discount: money.default(0),
  redeemPoints: z.number().int().min(0).max(10_000_000).optional(),
  tax: money.optional(),
  paymentMethod: z.enum(['cash', 'upi', 'card', 'credit', 'split']),
  whatsappOptIn: z.boolean().default(false)
}).strict().superRefine((input, ctx) => {
    if (Number(input.tax || 0) > 0 || input.lines.some(line => Number(line.tax || 0) > 0 || Number(line.taxPercent || 0) > 0))
      ctx.addIssue({ code: 'custom', message: 'GST is for stock valuation and tax reporting; it is not added to a retail bill.' });
    if (input.customerDateOfBirth || input.birthdayOffersOptIn) {
      const error = customerDetailsError(input.customerPhone || '', input.customerDateOfBirth || '');
      if (error) ctx.addIssue({ code: 'custom', path: ['customerDateOfBirth'], message: error });
    }
    if (input.birthdayOffersOptIn && !input.customerPhone?.trim())
      ctx.addIssue({ code: 'custom', path: ['birthdayOffersOptIn'], message: 'A mobile number is required for birthday offers.' });
    if (input.paymentMethod === 'credit' || (input.paymentMethod === 'split' && input.payments?.some(p => p.method === 'credit' && p.amount > 0))) {
      if (!input.customerName?.trim() || !mobileNumber(input.customerPhone || ''))
        ctx.addIssue({ code: 'custom', message: 'Customer name and mobile number are required for udhar.' });
      if (!validDueDate(input.creditDueDate) || input.creditDueDate < shopDate())
        ctx.addIssue({ code: 'custom', message: 'Choose a credit repayment due date today or later.' });
    }
  });
const adjustmentSchema = z.object({ requestId: key, productId: id, sku: id, delta: z.number().int().min(-10_000).max(10_000).refine(x => x !== 0),
  reason: z.enum(['purchase', 'adjustment', 'damage', 'return']), note: z.string().trim().max(500).optional() }).strict();
const batchAdjustmentSchema = z.object({ requestId: key, productId: id,
  adjustments: z.array(z.object({ sku: id, delta: z.number().int().min(-10_000).max(10_000).refine(x => x !== 0),
    note: z.string().trim().max(500).optional() }).strict()).min(1).max(100)
}).strict().refine(input => new Set(input.adjustments.map(item => item.sku)).size === input.adjustments.length);
const productPatchSchema = z.object({ requestId: key, productId: id, patch: z.object({
  brand: z.string().trim().max(100).optional(), design: z.string().trim().max(100).optional(), fabric: z.string().trim().max(100).optional(),
  name: z.string().trim().min(1).max(200).optional(), description: z.string().trim().max(5000).optional(),
  shortDescription: z.string().trim().max(500).optional(), category: z.string().trim().min(2).max(100).transform(value => value.toUpperCase()).optional(),
  subCategory: z.string().trim().max(100).transform(value => value.toUpperCase()).optional(), gsl: z.string().trim().max(120).optional(),
  salePrice: money.optional(), mrp: money.optional(), costPrice: money.optional(), customPrice: money.positive().nullable().optional(), active: z.boolean().optional(), giftItem: z.boolean().optional(),
  gstEnabled: z.boolean().optional(), gstPercent: z.number().finite().min(0).max(100).optional(),
  primaryImageUrl: z.url().max(2048).optional(),
  barcode: id.or(z.literal('')).optional(),
  variantPatches: z.array(z.object({ sku: id, barcode: id.or(z.literal('')).optional(), size: z.string().trim().min(1).max(50),
    color: z.string().trim().min(1).max(80).transform(colorName), price: money, costPrice: money.optional() })).max(100).optional(),
  images: z.array(z.object({ url: z.url().max(2048), isPrimary: z.boolean().optional(), color: z.string().max(80).transform(colorName).optional() })).max(20).optional()
}).strict().refine(x => Object.keys(x).length > 0) }).strict();
const productCreateSchema = z.object({ requestId: key,
  name: z.string().trim().min(2).max(200), sku: id, barcode: id.optional(),
  brand: z.string().trim().max(100).optional(), design: z.string().trim().max(100).optional(), fabric: z.string().trim().max(100).optional(),
  category: z.string().trim().min(2).max(100).transform(value => value.toUpperCase()), subCategory: z.string().trim().max(100).transform(value => value.toUpperCase()).optional(),
  shortDescription: z.string().trim().max(500).optional(), description: z.string().trim().max(5000).optional(),
  gsl: z.string().trim().max(120).optional(), salePrice: money, mrp: money, costPrice: money.default(0), customPrice: money.positive().optional(),
  gstEnabled: z.boolean().default(false), gstPercent: z.number().finite().min(0).max(100).default(0),
  variants: z.array(z.object({ size: z.string().trim().min(1).max(50), color: z.string().trim().min(1).max(80).transform(colorName),
    colorHex: z.string().regex(/^#[a-fA-F0-9]{6}$/).optional(), stock: z.number().int().min(0).max(100_000),
    price: money, costPrice: money, barcode: id.optional() }).strict()).min(1).max(100),
  imageUrls: z.array(z.url().startsWith('https://').max(2048)).max(20).optional(),
  publish: z.boolean().default(false), isTrending: z.boolean().default(false), giftItem: z.boolean().default(false),
  offerEnabled: z.boolean().default(false), offerDiscountPercentage: z.number().min(0).max(100).default(0),
  offerStartAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).optional(),
  offerEndAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).optional(),
  offerTitle: z.string().trim().max(200).optional(), offerItems: z.array(z.string().trim().min(1).max(250)).max(20).optional(),
  sizeGuide: z.object({ enabled: z.boolean(), unit: z.enum(['in', 'cm']),
    columns: z.array(z.string().trim().min(1).max(100)).max(12),
    rows: z.array(z.record(z.string().regex(/^c\d+$/), z.string().trim().max(100))).max(100) }).optional()
}).strict().refine(input => (!input.gstEnabled || input.gstPercent > 0) && input.mrp > 0 && input.salePrice > 0 && input.salePrice <= input.mrp && (input.customPrice === undefined || input.customPrice <= input.mrp) &&
  input.variants.every(variant => variant.price > 0 && variant.price <= input.mrp) &&
  (!input.offerStartAt || !input.offerEndAt || input.offerEndAt > input.offerStartAt) &&
  (!input.publish || Boolean(input.imageUrls?.length)), { message: 'Product pricing or images are incomplete.' });

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const rupees = (value: unknown) => Math.round(Number(value || 0) * 100);
const safe = (value: unknown) => JSON.parse(JSON.stringify(value));
type Variant = { sku?: string; stock?: number; quantity?: number; reserved?: number; price?: number; salePrice?: number; size?: string; color?: string; [key: string]: unknown };
type Product = DocumentData & { variants?: Variant[]; stock?: number; quantity?: number; reserved?: number; active?: boolean; name?: string; sku?: string; salePrice?: number; price?: number };

export function fiscalYear(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', year: 'numeric', month: 'numeric' }).formatToParts(now);
  const year = Number(parts.find(part => part.type === 'year')?.value);
  const month = Number(parts.find(part => part.type === 'month')?.value);
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String(start + 1).slice(-2)}`;
}
function stockFor(product: Product, sku: string) {
  const variants = Array.isArray(product.variants) ? product.variants : [];
  if (variants.length) {
    const index = variants.findIndex(v => v.sku === sku);
    if (index < 0) throw Object.assign(new Error('Variant SKU not found.'), { status: 409 });
    const onHand = Number(variants[index].stock ?? variants[index].quantity ?? 0), reserved = Number(variants[index].reserved ?? 0);
    return { available: onHand - reserved, onHand, reserved, index };
  }
  if (product.sku !== sku) throw Object.assign(new Error('Product SKU not found.'), { status: 409 });
  const onHand = Number(product.stock ?? product.quantity ?? 0), reserved = Number(product.reserved ?? 0);
  return { available: onHand - reserved, onHand, reserved, index: -1 };
}
export function changeStock(product: Product, sku: string, delta: number): { product: Product; after: number } {
  const { available, onHand, reserved, index } = stockFor(product, sku);
  if (!Number.isSafeInteger(available) || !Number.isSafeInteger(onHand) || !Number.isSafeInteger(reserved) ||
      reserved < 0 || available < 0 || !Number.isSafeInteger(onHand + delta) || onHand + delta < reserved)
    throw Object.assign(new Error('Insufficient available stock; review required.'), { status: 409 });
  const after = onHand + delta;
  if (index >= 0) {
    const variants = (product.variants || []).map(v => ({ ...v }));
    variants[index] = { ...variants[index], stock: after, quantity: after };
    const total = variants.reduce((sum, v) => sum + Number(v.stock ?? v.quantity ?? 0), 0);
    const totalReserved = variants.reduce((sum, v) => sum + Number(v.reserved ?? 0), 0);
    return { product: { ...product, variants, stock: total, quantity: total, inStock: total > totalReserved,
      ...(delta > 0 && total > 0 ? { active: true, isDeleted: false, deletedAt: FieldValue.delete() } : {}),
      reserved: totalReserved,
      sizes: [...new Set(variants.filter(v => Number(v.stock ?? v.quantity ?? 0) - Number(v.reserved ?? 0) > 0).map(v => v.size).filter(Boolean))] }, after };
  }
  return { product: { ...product, stock: after, quantity: after, inStock: after > reserved,
    ...(delta > 0 && after > 0 ? { active: true, isDeleted: false, deletedAt: FieldValue.delete() } : {}) }, after };
}
function publicProduct(doc: FirebaseFirestore.QueryDocumentSnapshot, costs?: ReturnType<typeof parseCostRecord>) {
  const data = mergeCosts(doc.data(), costs);
  return { id: doc.id, name: data.name || '', sku: data.sku || '', productNumber: data.productNumber ?? null, demoOnly: data.demoOnly === true, barcode: data.barcode || data.posBarcode || '', price: data.salePrice ?? data.price ?? 0,
    brand: data.brand || '', design: data.design || '', fabric: data.fabric || '', mrp: data.mrp ?? 0, costPrice: data.costPrice ?? data.cost_price ?? data.purchasePrice ?? data.purchase_price ?? 0,
    category: data.category || '', subCategory: data.subCategory || '', shortDescription: data.shortDescription || '',
    description: data.description || '', gsl: data.gsl || '', active: data.active !== false, giftItem: data.giftItem === true,
    gstEnabled: data.gstEnabled === true, gstPercent: data.gstEnabled === true ? Number(data.gstPercent || 0) : 0,
    onHand: Number(data.stock ?? data.quantity ?? 0), reserved: Number(data.reserved ?? 0), reorderThreshold: Number(data.reorderThreshold ?? 5), stock: Number(data.stock ?? data.quantity ?? 0) - Number(data.reserved ?? 0),
    image: data.thumbnailUrl || data.image || data.images?.[0]?.url || data.images?.[0] || '',
    variants: (data.variants || []).map((v: Variant) => ({ sku: v.sku, variantSequence: v.variantSequence ?? null, barcode: v.barcode || v.posBarcode || '', size: v.size, color: v.color,
      onHand: Number(v.stock ?? v.quantity ?? 0), reserved: Number(v.reserved ?? 0), reorderThreshold: Number(v.reorderThreshold ?? data.reorderThreshold ?? 5), stock: Number(v.stock ?? v.quantity ?? 0) - Number(v.reserved ?? 0), price: Number(v.price ?? v.salePrice ?? data.salePrice ?? data.price ?? 0),
      mrp: Number(v.mrp ?? data.mrp ?? 0), costPrice: Number(v.costPrice ?? v.cost_price ?? v.purchasePrice ?? v.purchase_price ??
        data.costPrice ?? data.cost_price ?? data.purchasePrice ?? data.purchase_price ?? 0) })) };
}
export const commerceRouter = Router();
commerceRouter.get('/products', async (_req, res) => {
  try {
    const db = firebase().db;
    const [docs, pricing, costs] = await Promise.all([db.collection('products').get(), db.collection('erp_posPricing').get(), readAllCosts(db)]);
    const customPrices = new Map(pricing.docs.map(doc => [doc.id, doc.data().customPrice]));
    res.json({
      items: docs.docs
        .filter(d => {
          const data = d.data();
          if (data.isDeleted === true) return false;
          if (data.demoOnly === true) return true;
          if (data.isDemo === true || data.preview === true || data.isPreview === true || data.isSample === true) return false;
          return true;
        })
        .map(d => {
          const product = { ...publicProduct(d, costs.get(d.id)), customPrice: customPrices.get(d.id) ?? null };
          if (res.locals.owner?.role === 'cashier') {
            delete (product as any).costPrice;
            product.variants = product.variants.map((v: any) => {
              const { costPrice, ...safe } = v;
              return safe;
            });
          }
          return product;
        })
    });
  } catch {
    res.status(503).json({ error: 'Products are unavailable.' });
  }
});
commerceRouter.get('/products/:productId/label', async (req, res) => {
  const productId = id.safeParse(req.params.productId), sku = id.safeParse(req.query.sku);
  const format = z.enum(['code128', 'qrcode']).safeParse(req.query.format || 'code128');
  if (!productId.success || !sku.success || !format.success) { res.status(400).json({ error: 'Invalid label.' }); return; }
  try {
    const product = await firebase().db.collection('products').doc(productId.data).get();
    if (!product.exists) { res.status(404).json({ error: 'Product not found.' }); return; }
    const data = product.data() as Product;
    stockFor(data, sku.data);
    const variant = data.variants?.find(v => v.sku === sku.data);
    const labelText = String(variant ? (variant.barcode || sku.data) : (data.barcode || sku.data));
    const svg = toSVG({ bcid: format.data, text: labelText, scale: 3, height: 12,
      includetext: format.data === 'code128', textxalign: 'center', backgroundcolor: 'FFFFFF' });
    res.set({ 'Content-Type': 'image/svg+xml', 'Content-Disposition': `inline; filename="${sku.data}-${format.data}.svg"`,
      'Cache-Control': 'private, no-store' }).send(svg);
  } catch (error) { fail(res, error); }
});
commerceRouter.get('/barcode/render', (req, res) => {
  const code = z.string().trim().min(1).max(req.query.format === 'qrcode' ? 200 : 64).safeParse(req.query.code);
  const format = z.enum(['code128', 'qrcode']).safeParse(req.query.format || 'code128');
  if (!code.success || !format.success) { res.status(400).json({ error: 'Invalid barcode query.' }); return; }
  // style=slim: labels draw the code text themselves, so render solid black bars only.
  const slim = req.query.style === 'slim' && format.data === 'code128';
  try {
    const svg = toSVG({
      bcid: format.data,
      text: code.data,
      scale: 3,
      height: slim ? 10 : 12,
      ...(format.data === 'qrcode' ? { padding: 12 } : {}),
      ...(slim ? { barcolor: '000000', paddingwidth: 0, paddingheight: 0 } : {}),
      includetext: format.data === 'code128' && !slim,
      textxalign: 'center',
      backgroundcolor: 'FFFFFF'
    });
    res.set({
      'Content-Type': 'image/svg+xml',
      'Content-Disposition': 'inline; filename="barcode.svg"',
      'Cache-Control': 'private, no-store'
    }).send(svg);
  } catch (error) {
    res.status(400).json({ error: 'Barcode rendering failed.' });
  }
});
// The command palette searches as the cashier types (150 ms debounce). Reading
// whole collections for every keystroke is the most expensive POS request, so
// one corpus read is shared by concurrent searches and reused for 4 seconds.
const SEARCH_CORPUS_MS = 4000;
type SearchCorpus = Awaited<ReturnType<typeof loadSearchCorpus>>;
const searchCorpusCache = new WeakMap<object, { at: number; promise: Promise<SearchCorpus> }>();
function loadSearchCorpus(db: ReturnType<typeof firebase>['db']) {
  return Promise.all([
    db.collection('products').select('isDeleted', 'productNumber', 'barcode', 'variants', 'name', 'sku', 'brand', 'category', 'subCategory',
      'design', 'fabric', 'price', 'salePrice', 'mrp', 'stock', 'quantity').get(),
    db.collection('users').get(),
    readCustomerProfileDocs(db),
    db.collection('erp_suppliers').get(),
    db.collection('orders').orderBy('createdAt', 'desc').limit(150).get()
  ]);
}
function readSearchCorpus(db: ReturnType<typeof firebase>['db']) {
  const cached = searchCorpusCache.get(db);
  if (cached && Date.now() - cached.at < SEARCH_CORPUS_MS) return cached.promise;
  const promise = loadSearchCorpus(db);
  searchCorpusCache.set(db, { at: Date.now(), promise });
  promise.catch(() => { if (searchCorpusCache.get(db)?.promise === promise) searchCorpusCache.delete(db); });
  return promise;
}
commerceRouter.get('/search', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
  if (!query) {
    res.json({ products: [], customers: [], suppliers: [], orders: [] });
    return;
  }
  try {
    const db = firebase().db;
    const lower = query.toLowerCase();
    const cleanNum = query.replace(/^#/, '').trim();
    const isNum = /^\d+$/.test(cleanNum);
    const parsedNum = isNum ? parseInt(cleanNum, 10) : null;

    const [productsSnap, usersSnap, profilesSnap, suppliersSnap, ordersSnap] = await readSearchCorpus(db);

    const products: any[] = [];
    for (const doc of productsSnap.docs) {
      const data = doc.data();
      if (data.isDeleted) continue;
      const pNum = Number(data.productNumber || 0);
      const isProductNumMatch = parsedNum !== null && pNum === parsedNum;
      const barcodeMatch = (data.barcode && String(data.barcode).toLowerCase().includes(lower)) ||
        (Array.isArray(data.variants) && data.variants.some((v: any) => v.barcode && String(v.barcode).toLowerCase().includes(lower)));
      const textMatch = [data.name, data.sku, data.brand, data.category, data.subCategory, data.design, data.fabric]
        .filter(Boolean)
        .some((val: any) => String(val).toLowerCase().includes(lower));

      if (isProductNumMatch || barcodeMatch || textMatch) {
        products.push({
          id: doc.id,
          productNumber: pNum || undefined,
          name: data.name,
          sku: data.sku,
          barcode: data.barcode || '',
          brand: data.brand || '',
          design: data.design || '',
          category: data.category || '',
          subCategory: data.subCategory || '',
          price: data.price || data.salePrice || 0,
          mrp: data.mrp || 0,
          stock: data.stock || data.quantity || 0,
          variants: (data.variants || []).map((v: any) => ({
            sku: v.sku,
            barcode: v.barcode || '',
            size: v.size || '',
            color: v.color || '',
            price: v.price || v.salePrice || 0,
            mrp: v.mrp || 0,
            stock: v.stock || v.quantity || 0
          }))
        });
      }
    }

    products.sort((a, b) => {
      if (parsedNum !== null) {
        if (a.productNumber === parsedNum && b.productNumber !== parsedNum) return -1;
        if (b.productNumber === parsedNum && a.productNumber !== parsedNum) return 1;
      }
      return (a.productNumber || 999999) - (b.productNumber || 999999);
    });

    const directory = customerDirectory(
      usersSnap.docs.map(d => ({ id: d.id, data: d.data() })),
      profilesSnap.docs.map(d => ({ id: d.id, data: d.data() }))
    );
    const customers = directory.filter(c =>
      (c.fullName && c.fullName.toLowerCase().includes(lower)) ||
      (c.phone && c.phone.includes(query))
    ).slice(0, 15);

    const suppliers = suppliersSnap.docs
      .map(d => ({ id: d.id, ...d.data() as any }))
      .filter(s => s.active !== false && (
        (s.name && String(s.name).toLowerCase().includes(lower)) ||
        (s.phone && String(s.phone).includes(query)) ||
        (s.gstin && String(s.gstin).toLowerCase().includes(lower))
      )).slice(0, 15);

    const orders = ordersSnap.docs
      .map(d => ({ id: d.id, ...d.data() as any }))
      .filter(o =>
        (o.id && String(o.id).toLowerCase().includes(lower)) ||
        (o.orderId && String(o.orderId).toLowerCase().includes(lower)) ||
        (o.customerPhone && String(o.customerPhone).includes(query)) ||
        (o.customerName && String(o.customerName).toLowerCase().includes(lower))
      ).slice(0, 15);

    res.json({
      products: products.slice(0, 25),
      customers,
      suppliers,
      orders
    });
  } catch (err) {
    fail(res, err);
  }
});
commerceRouter.post('/products/images/upload', rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false }),
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '3mb' }), async (req, res) => {
  const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const mime = req.get('content-type')?.split(';')[0]?.trim() || '';
  const valid = (mime === 'image/jpeg' && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    (mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
    (mime === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP');
  if (!valid || bytes.length > 3_000_000) { res.status(422).json({ error: 'Choose a JPEG, PNG or WebP image under 3 MB.' }); return; }
  if (!config.imagekitPrivateKey) { res.status(503).json({ error: 'Image uploads are not configured on this server.' }); return; }
  try {
    const form = new FormData();
    const fileName = `product-${randomBytes(8).toString('hex')}.${mime.split('/')[1]}`;
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), fileName);
    form.append('fileName', fileName);
    form.append('folder', '/products');
    const upstream = await fetch('https://upload.imagekit.io/api/v1/files/upload', {
      method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${config.imagekitPrivateKey}:`).toString('base64')}` },
      body: form, signal: AbortSignal.timeout(20_000)
    });
    if (!upstream.ok) { res.status(502).json({ error: 'Image service could not upload this file.' }); return; }
    const payload = await upstream.json() as { url?: string };
    if (!payload.url?.startsWith('https://')) { res.status(502).json({ error: 'Image service returned no secure URL.' }); return; }
    res.status(201).json({ url: payload.url });
  } catch { res.status(502).json({ error: 'Image upload failed. Please retry.' }); }
});
commerceRouter.get('/orders', async (_req, res) => {
  try { const docs = await firebase().db.collection('orders').orderBy('createdAt', 'desc').limit(80).get();
    res.json({ items: docs.docs.map(d => ({ id: d.id, ...d.data() })).filter(order => !isHiddenWebsiteOrder(order)) }); }
  catch { res.status(503).json({ error: 'Orders are unavailable.' }); }
});
// Coin balances for the listed customers. For a page, a lookup by ID only bills accounts that exist.
async function coinBalances(db: Firestore, customers: Customer[], everyone: boolean) {
  const keys = customers.map(customer => customer.customerKey || '').filter(value => /^(phone|email)_/.test(value));
  const chunks = everyone ? [await db.collection('erp_loyaltyAccounts').get()] : await Promise.all(Array.from({ length: Math.ceil(keys.length / 30) }, (_, i) =>
    db.collection('erp_loyaltyAccounts').where(FieldPath.documentId(), 'in', keys.slice(i * 30, i * 30 + 30)).get()));
  return new Map(chunks.flatMap(chunk => chunk.docs).map(d => [d.id, Math.max(0, Number(d.data().balance || 0))]));
}
async function billsMissingPurchaseRates(db: Firestore) {
  const bills = new Map<string, string[]>();
  const orders = await db.collection('orders').select('items', 'status', 'shipmentStatus', 'cancelledAt', 'canceledAt',
    'customerKey', 'customerPhone', 'userPhone', 'shippingAddress.phone', 'customerEmail', 'userEmail').get();
  for (const doc of orders.docs) {
    const order = doc.data();
    if (isCancelledOrder(order) || !Array.isArray(order.items)) continue;
    const missing = order.items.some(line => recordedUnitCost(line) === undefined);
    if (!missing) continue;
    const key = order.customerKey || customerKey(order.customerPhone || order.userPhone || order.shippingAddress?.phone, order.customerEmail || order.userEmail);
    if (!key) continue;
    const existing = bills.get(key);
    if (existing) existing.push(doc.id);
    else bills.set(key, [doc.id]);
  }
  return bills;
}
const customerListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(5000).optional(), cursor: z.string().max(2000).optional(), q: z.string().trim().max(200).optional(),
  sort: z.enum(['name', 'coins']).optional(), missingRate: z.enum(['0', '1']).optional(),
  source: z.enum(['all', 'website', 'pos']).optional(), birthday: z.enum(['all', 'today', 'month']).optional(), coins: z.enum(['0', '1']).optional()
});
// With a limit: one page for the Customers screen, searched and filtered across every customer.
// Without one: the whole list, which billing keeps in the browser so suggestions are instant and work offline.
commerceRouter.get('/customers', async (req, res) => {
  const parsed = customerListSchema.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: 'Check the customer search and filters.' }); return; }
  try {
    const db = firebase().db, { limit, cursor, q, source, birthday, coins, sort, missingRate } = parsed.data;
    if (missingRate === '1' && !['owner', 'manager'].includes(res.locals.owner?.role)) {
      res.status(403).json({ error: 'An owner or manager can view purchase-rate details.' }); return;
    }
    const [users, profiles] = await Promise.all([db.collection('users').get(), readCustomerProfileDocs(db)]);
    const directory = customerDirectory(users.docs.map(d => ({ id: d.id, data: d.data() })), profiles.docs.map(d => ({ id: d.id, data: d.data() })));
    let matches = directory.filter(customer => matchesCustomer(customer, { query: q, source, birthday }));
    if (missingRate === '1' && matches.length) {
      const bills = await billsMissingPurchaseRates(db);
      matches = matches.flatMap(customer => {
        const missingRateBills = bills.get(customer.customerKey || '');
        return missingRateBills ? [{ ...customer, missingRateBills }] : [];
      });
    }
    if (sort === 'coins' && matches.length) {
      const balances = await coinBalances(db, matches, matches.length > 300);
      matches = matches.map(customer => ({ ...customer, coinBalance: balances.get(customer.customerKey || '') || 0 }));
    }
    const page = customerPage(matches, limit ?? matches.length, cursor, sort);
    const balances = sort === 'coins' || coins === '0' ? undefined : await coinBalances(db, page.items, !limit || limit > 300);
    res.set('Cache-Control', 'private, no-store').json({ total: directory.length, matched: matches.length, nextCursor: page.nextCursor,
      items: balances ? page.items.map(customer => ({ ...customer, coinBalance: balances.get(customer.customerKey || '') || 0 })) : page.items });
  }
  catch (error) {
    if ((error as { status?: number }).status === 400) { res.status(400).json({ error: (error as Error).message }); return; }
    res.status(503).json({ error: 'Customers are unavailable.' });
  }
});
commerceRouter.get('/customers/by-phone', async (req, res) => {
  const phone = typeof req.query.phone === 'string' ? mobileNumber(req.query.phone) : '';
  if (!phone) { res.status(422).json({ error: 'Enter a valid mobile number.' }); return; }
  try {
    const profile = await firebase().db.collection('erp_customerProfiles').doc(customerKey(phone, '')).get();
    res.json({ customer: profile.exists ? customerDirectory([], [{ id: profile.id, data: profile.data()! }])[0] : null });
  } catch { res.status(503).json({ error: 'Saved customer details are unavailable. Enter the date of birth to continue.' }); }
});
commerceRouter.get('/suppliers', async (_req, res) => {
  try { const docs = await firebase().db.collection('erp_suppliers').orderBy('createdAt', 'desc').limit(100).get();
    res.json({ items: docs.docs.map(d => ({ id: d.id, ...d.data() })) }); }
  catch { res.status(503).json({ error: 'Suppliers are unavailable.' }); }
});
commerceRouter.get('/purchases', async (_req, res) => {
  try { const docs = await firebase().db.collection('erp_purchases').orderBy('createdAt', 'desc').limit(100).get();
    res.json({ items: docs.docs.map(d => ({ id: d.id, ...d.data() })) }); }
  catch { res.status(503).json({ error: 'Purchases are unavailable.' }); }
});
commerceRouter.get('/movements', async (req, res) => {
  try { const page = await newestPage(firebase().db.collection('stockMovements'), 100, req.query.cursor as string | undefined);
    res.json({ items: page.docs.map(d => ({ id: d.id, ...d.data() })), nextCursor: page.nextCursor }); }
  catch (error) {
    if ((error as { status?: number }).status === 400) { res.status(400).json({ error: (error as Error).message }); return; }
    res.status(503).json({ error: 'Stock movements are unavailable.' }); }
});
commerceRouter.get('/invoices', async (req, res) => {
  // Billing only needs the newest receipt, to suggest the next number.
  const limit = req.query.limit === '1' ? 1 : 100;
  try { const docs = await firebase().db.collection('erp_invoices').orderBy('createdAt', 'desc').limit(limit).get();
    res.json({ items: docs.docs.map(d => ({ id: d.id, ...d.data() })) }); }
  catch { res.status(503).json({ error: 'Invoices are unavailable.' }); }
});
commerceRouter.get('/invoices/:invoiceId/pdf', async (req, res) => {
  const parsed = id.safeParse(req.params.invoiceId);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid receipt ID.' }); return; }
  try {
    const snapshot = await firebase().db.collection('erp_invoices').doc(parsed.data).get();
    if (!snapshot.exists) { res.status(404).json({ error: 'Receipt not found.' }); return; }
    const pdf = invoicePdf({ id: snapshot.id, ...snapshot.data() });
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${parsed.data}.pdf"`,
      'Cache-Control': 'private, no-store' }).send(pdf);
  } catch { res.status(503).json({ error: 'Receipt PDF is unavailable.' }); }
});
commerceRouter.get('/sync-health', async (_req, res) => {
  try { const docs = await firebase().db.collection('erp_syncLog').orderBy('createdAt', 'desc').limit(100).get();
    res.json({ items: docs.docs.map(d => ({ id: d.id, ...d.data() })) }); }
  catch { res.status(503).json({ error: 'Sync log is unavailable.' }); }
});
commerceRouter.post('/sync/retry', async (req, res) => {
  const parsed = z.object({ requestId: key, eventId: id }).strict().safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Invalid sync retry.' }); return; }
  try {
    const input = parsed.data, db = firebase().db;
    const result = await idempotent(db, 'sync_retry', input.requestId, input, async tx => {
      const ref = db.collection('erp_syncLog').doc(input.eventId);
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data()?.event !== 'invoice_delivery') throw Object.assign(new Error('Delivery event not found.'), { status: 404 });
      const event = snap.data()!;
      if (!['failed', 'awaiting_provider'].includes(event.status)) {
        throw Object.assign(new Error('Only failed or pending deliveries can be retried.'), { status: 409 });
      }
      const invoice = await tx.get(db.collection('erp_invoices').doc(String(event.invoiceId || '')));
      if (!invoice.exists || invoice.data()?.whatsappOptIn !== true) {
        throw Object.assign(new Error('Customer receipt consent is missing.'), { status: 409 });
      }
      tx.update(ref, { status: 'awaiting_provider', retryCount: Number(event.retryCount || 0) + 1,
        error: null, updatedAt: FieldValue.serverTimestamp() });
      return { eventId: input.eventId, queued: true };
    });
    const delivery = await deliverInvoice(db, input.eventId);
    res.json({ ...result, delivery });
  } catch (error) { fail(res, error); }
});
commerceRouter.get('/shop-details', async (_req, res) => {
  try { const doc = await firebase().db.collection('settings').doc('storeSettings').get();
    res.json({ name: doc.data()?.storeName || 'Brothers Outfit Gallery', phone: doc.data()?.phone || '+91 84602 33020',
      address: doc.data()?.address || 'FF-57, Pratham Square, Sahakari Jin Road, Himatnagar, Gujarat 383001',
      email: doc.data()?.email || 'brothersoutfitgallery@gmail.com', whatsapp: doc.data()?.whatsappNumber || '918460233020',
      whatsappReceiptReplies: whatsappReplyReady(),
      logo: '/favicon.svg' }); }
  catch { res.status(503).json({ error: 'Shop details are unavailable.' }); }
});

commerceRouter.post('/products/create', async (req, res) => {
  const parsed = productCreateSchema.safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Invalid new product.' }); return; }
  try {
    const input = parsed.data, db = firebase().db;
    const result = await idempotent(db, 'product_create', input.requestId, input, async tx => {
      const productId = `BOG-POS-${hash(input.requestId).slice(0, 24)}`;
      const skuPart = (value: string) => value.toUpperCase().normalize('NFKD').replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '') || 'STANDARD';
      const skus = [input.sku, ...input.variants.map(v => `${input.sku}-${skuPart(v.color)}-${skuPart(v.size)}`)];
      const normalizedSkus = skus.map(sku => sku.toLowerCase());
      if (skus.some(sku => sku.length > 128) || new Set(normalizedSkus).size !== skus.length)
        throw Object.assign(new Error('Variant SKUs must be unique and at most 128 characters.'), { status: 422 });
      const slugBase = input.name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 65) || 'product';
      const slug = `${slugBase}-${hash(input.requestId).slice(0, 10)}`;
      const ref = db.collection('products').doc(productId);
      const skuRefs = normalizedSkus.map(sku => db.collection('productSkuMappings').doc(hash(sku)));
      const slugRef = db.collection('productSlugMappings').doc(hash(slug));

      // 1. ALL READS MUST PRECEDE WRITES:
      const catalog = await tx.get(db.collection('products'));
      const [existingProduct, ...existingMappings] = await tx.getAll(ref, ...skuRefs, slugRef);
      const currentCounter = await readProductNumberCounter(db, tx);

      if (existingProduct.exists || existingMappings.some(snapshot => snapshot.exists))
        throw Object.assign(new Error('Product identity is already in use.'), { status: 409 });

      const candidateCodes = [input.sku, ...input.variants.map(v => `${input.sku}-${skuPart(v.color)}-${skuPart(v.size)}`)].filter(Boolean).map(code => code.toLowerCase());
      for (const entry of catalog.docs) {
        const data = entry.data();
        const existing = [data.sku,
          ...(Array.isArray(data.variants) ? data.variants.flatMap((v: Variant | null) => [v?.sku]) : [])]
          .filter(Boolean).map((code: unknown) => String(code).trim().toLowerCase());
        if (candidateCodes.some(code => existing.includes(code)))
          throw Object.assign(new Error('SKU or barcode is already in use.'), { status: 409 });
      }

      // 2. COMPUTE VALUES:
      const productNumber = currentCounter + 1;
      const rootBarcode = formatBarcode(productNumber, 1);
      const variants = input.variants.map((variant, index) => {
        const variantSequence = index + 1;
        const barcode = formatBarcode(productNumber, variantSequence);
        return {
          ...variant,
          index,
          variantSequence,
          barcode,
          sku: `${input.sku}-${skuPart(variant.color)}-${skuPart(variant.size)}`
        };
      });

      // 3. ALL WRITES:
      writeProductNumberCounter(db, tx, productNumber);
      const now = FieldValue.serverTimestamp();
      const variantDocs = variants.map(variant => ({ id: `${productId}-v${variant.index + 1}`,
        variantSequence: variant.variantSequence,
        sku: variant.sku,
        barcode: variant.barcode, size: variant.size, color: variant.color,
        stock: variant.stock, quantity: variant.stock, reserved: 0, price: variant.price, salePrice: variant.price,
        isDefaultPrice: variant.index === 0 }));
      // Cost prices stay private (products are publicly readable by the website).
      writeCosts(db, tx, productId, { costPrice: input.costPrice,
        variants: variants.map(variant => ({ sku: variant.sku, costPrice: variant.costPrice })) });
      const totalStock = variants.reduce((sum, variant) => sum + variant.stock, 0);
      const colors = [...new Map(variants.map(variant => [variant.color.toLowerCase(),
        { name: variant.color, hex: (variant.colorHex || colorHex(variant.color)).toUpperCase() }])).values()];
      const images = (input.imageUrls || []).map((url, index) => ({ url, isPrimary: index === 0 }));
      const primaryImage = input.imageUrls?.[0] || '';
      const categoryKey = input.category.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const subCategoryKey = (input.subCategory || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      tx.create(ref, { webProductId: productId, integrationOrigin: 'admin-pos',
        productNumber, nextVariantSequence: variants.length + 1,
        name: input.name,
        brand: input.brand || '', design: input.design || '', fabric: input.fabric || '',
        sku: input.sku, barcode: rootBarcode, slug, category: input.category, categoryId: input.category,
        categoryKey, subCategory: input.subCategory || '', subCategoryKey, primaryColor: variants[0].color, colors,
        shortDescription: input.shortDescription || '', description: input.description || '', gsl: input.gsl || '',
        price: input.salePrice, salePrice: input.salePrice, mrp: input.mrp, compareAtPrice: input.mrp,
        gstEnabled: input.gstEnabled, gstPercent: input.gstEnabled ? input.gstPercent : 0, giftItem: input.giftItem,
        discountPercentage: input.mrp > input.salePrice ? Math.round((input.mrp - input.salePrice) / input.mrp * 100) : 0,
        variants: variantDocs, stock: totalStock, quantity: totalStock, reserved: 0,
        inStock: totalStock > 0, active: input.publish, isDeleted: false, isTrending: input.isTrending,
        offerEnabled: input.offerEnabled, offerDiscountPercentage: input.offerDiscountPercentage,
        offerStartAt: input.offerStartAt || '', offerEndAt: input.offerEndAt || '',
        offersConfig: { enabled: input.offerEnabled, useCustomOffers: Boolean(input.offerItems?.length),
          title: input.offerTitle || 'Offers for you', items: input.offerItems || [] },
        customOffers: input.offerItems || [], offersTitle: input.offerTitle || 'Offers for you',
        sizeGuide: input.sizeGuide || { enabled: false, unit: 'in', columns: [], rows: [] },
        sizes: [...new Set(variants.filter(variant => variant.stock > 0).map(variant => variant.size))],
        allSizes: [...new Set(variants.map(variant => variant.size))], images,
        thumbnailUrl: primaryImage, image: primaryImage,
        createdAt: now, updatedAt: now });
      if (input.customPrice !== undefined) tx.create(db.collection('erp_posPricing').doc(productId), { customPrice: input.customPrice, updatedAt: now });
      skuRefs.forEach((skuRef, index) => tx.create(skuRef, { normalizedSku: normalizedSkus[index],
        sku: skus[index], productId, webProductId: productId, updatedAt: now }));
      tx.create(slugRef, { normalizedSlug: slug, slug, productId, webProductId: productId, updatedAt: now });
      for (const variant of variants.filter(variant => variant.stock > 0)) {
        const movementId = `erp_${hash(`product_create:${input.requestId}:${variant.sku}`)}`;
        tx.create(db.collection('stockMovements').doc(movementId), { movementId, productId,
          webProductId: productId, sku: variant.sku, size: variant.size, color: variant.color,
          deltaChange: variant.stock, stockAfter: variant.stock, source: 'admin',
          reason: 'product_created', externalReference: input.requestId, createdAt: now });
      }
      tx.create(db.collection('erp_auditLog').doc(hash(`product_create:${input.requestId}`)), {
        actor: res.locals.owner?.uid || 'pin-owner', target: `products/${productId}`, fields: Object.keys(input),
        after: { ...input, productId, variantSkus: variants.map(variant => variant.sku), slug }, createdAt: now
      });
      return { productId, productNumber, barcode: rootBarcode, sku: variants[0].sku, slug, published: input.publish };
    });
    res.status(201).json(result);
  } catch (error) { fail(res, error); }
});

commerceRouter.post('/products/patch', async (req, res) => {
  const parsed = productPatchSchema.safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Invalid product edit.' }); return; }
  const { productId, patch, requestId } = parsed.data;
  try {
    const db = firebase().db;
    const result = await idempotent(db, 'product_patch', requestId, parsed.data, async tx => {
      const ref = db.collection('products').doc(productId);
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) throw Object.assign(new Error('Product not found.'), { status: 404 });
      const before = Object.fromEntries(Object.keys(patch).map(field => [field, snapshot.data()?.[field] ?? null]));
      const { primaryImageUrl, variantPatches, customPrice, ...direct } = patch;
      const pricingRef = db.collection('erp_posPricing').doc(productId);
      const [savedPricing, savedCosts] = await tx.getAll(pricingRef, costRef(db, productId));
      // Private costs win over any legacy cost fields still on the public product.
      const currentCosts = combineCosts(extractCosts(snapshot.data()), parseCostRecord(savedCosts.data()) || { costPrice: null, variants: [] });
      if ('costPrice' in patch) before.costPrice = currentCosts.costPrice;
      if ('customPrice' in patch) before.customPrice = savedPricing.data()?.customPrice ?? null;
      const effectiveCustomPrice = customPrice === undefined ? savedPricing.data()?.customPrice : customPrice;
      if (effectiveCustomPrice != null && effectiveCustomPrice > Number(patch.mrp ?? snapshot.data()?.mrp))
        throw Object.assign(new Error('Custom price cannot exceed MRP. Update or clear it first.'), { status: 422 });
      delete (direct as any).productNumber;
      const after: Record<string, unknown> = { ...direct,
        ...(patch.salePrice !== undefined ? { price: patch.salePrice } : {}),
        ...(patch.mrp !== undefined ? { compareAtPrice:patch.mrp, variants:(snapshot.data()?.variants||[]).map((v:Variant)=>({...v,mrp:patch.mrp})) } : {}),
        ...(patch.category !== undefined ? { categoryId: patch.category, categoryKey: patch.category.toLowerCase().replace(/[^a-z0-9]+/g, '-') } : {}),
        ...(patch.subCategory !== undefined ? { subCategoryKey: patch.subCategory.toLowerCase().replace(/[^a-z0-9]+/g, '-') } : {}),
        updatedAt: FieldValue.serverTimestamp() };
      if (primaryImageUrl) {
        const existing = Array.isArray(snapshot.data()?.images) ? snapshot.data()!.images : [];
        const rest = existing.filter((image: unknown) => (typeof image === 'string' ? image : (image as { url?: string })?.url) !== primaryImageUrl);
        after.images = [{ url: primaryImageUrl, isPrimary: true }, ...rest].slice(0, 20);
        after.thumbnailUrl = primaryImageUrl;
        after.image = primaryImageUrl;
      }
      if (variantPatches) {
        const existing = Array.isArray(snapshot.data()?.variants) ? snapshot.data()!.variants as Variant[] : [];
        if (variantPatches.length !== existing.length || new Set(variantPatches.map(v => v.sku)).size !== existing.length) {
          throw Object.assign(new Error('Variant list changed; refresh before editing.'), { status: 409 });
        }
        const changes = new Map(variantPatches.map(v => [v.sku, v]));
        after.variants = existing.map(variant => {
          const edit = changes.get(String(variant.sku || ''));
          if (!edit) throw Object.assign(new Error('Variant SKU changed; refresh before editing.'), { status: 409 });
          return { ...variant, ...(patch.mrp!==undefined?{mrp:patch.mrp}:{}), barcode: edit.barcode ?? variant.barcode ?? '', size: edit.size, color: edit.color, price: edit.price, salePrice: edit.price };
        });
        after.sizes = [...new Set((after.variants as Variant[]).filter(v => Number(v.stock ?? v.quantity ?? 0) > 0).map(v => v.size).filter(Boolean))];
        // Website matches variant colour to product colour exactly, so rewrite both in CAPITALS together.
        const oldColors = (Array.isArray(snapshot.data()?.colors) ? snapshot.data()!.colors : []) as unknown[];
        const oldHex = new Map(oldColors.map(c => typeof c === 'string' ? [colorName(c), ''] : [colorName((c as { name?: string })?.name), String((c as { hex?: string })?.hex || '')]));
        const renamed = new Map(existing.map(v => [colorName(v.color), colorName(changes.get(String(v.sku || ''))?.color)]));
        const names = [...new Set((after.variants as Variant[]).map(v => colorName(v.color)).filter(name => name && name !== 'Standard'))];
        after.colors = names.map(name => {
          const from = [...renamed].find(([, to]) => to === name)?.[0];
          return { name, hex: (oldHex.get(name) || (from ? oldHex.get(from) : '') || colorHex(name)).toUpperCase() };
        });
        after.primaryColor = names[0] || 'Standard';
        if (!('images' in patch) && Array.isArray(snapshot.data()?.images)) {
          after.images = (after.images as unknown[] || snapshot.data()!.images).map((image: unknown) => {
            if (!image || typeof image !== 'object' || !(image as { color?: string }).color) return image;
            const tag = colorName((image as { color?: string }).color);
            return { ...(image as object), color: renamed.get(tag) || tag };
          });
        }
      }
      if (patch.barcode !== undefined || variantPatches?.some(v => v.barcode !== undefined)) {
        const editedVariants = (after.variants || snapshot.data()?.variants || []) as Variant[];
        const variantOwners = new Map<string, string>();
        for (const variant of editedVariants) {
          for (const code of [variant.sku, variant.barcode].filter(Boolean)) {
            const normalized = String(code).toLowerCase();
            const owner = variantOwners.get(normalized);
            if (owner && owner !== variant.sku) throw Object.assign(new Error('Two variants cannot use the same SKU or barcode.'), { status: 409 });
            variantOwners.set(normalized, String(variant.sku));
          }
        }
        const ownCodes = new Set([String(snapshot.data()?.sku || ''), String(patch.barcode ?? snapshot.data()?.barcode ?? ''),
          ...editedVariants.flatMap(v => [String(v.sku || ''), String(v.barcode || '')])]
          .filter(Boolean).map(code => code.toLowerCase()));
        const catalog = await tx.get(db.collection('products'));
        for (const other of catalog.docs) {
          if (other.id === productId || other.data().isDeleted === true) continue;
          const data = other.data();
          const codes = [data.sku, data.barcode, data.posBarcode,
            ...(Array.isArray(data.variants) ? data.variants.flatMap((v: Variant | null) => [v?.sku, v?.barcode, v?.posBarcode]) : [])];
          if (codes.some((code: unknown) => typeof code === 'string' && ownCodes.has(code.toLowerCase())))
            throw Object.assign(new Error('SKU or barcode is already in use.'), { status: 409 });
        }
      }
      if(patch.mrp!==undefined||patch.salePrice!==undefined||variantPatches){const current=snapshot.data()!,mrp=Number(after.mrp??current.mrp),price=Number(after.salePrice??current.salePrice??current.price);if(!(price>0&&mrp>=price)||(after.variants as Variant[]||current.variants||[]).some((v:Variant)=>Number(v.price??v.salePrice??price)<=0||Number(v.price??v.salePrice??price)>Number(v.mrp??mrp)))throw Object.assign(new Error('Sale prices must be positive and cannot exceed MRP.'),{status:422});}
      if ((after.gstEnabled ?? snapshot.data()?.gstEnabled) === true && Number(after.gstPercent ?? snapshot.data()?.gstPercent ?? 0) <= 0)
        throw Object.assign(new Error('Choose a GST percentage for a GST-enabled product.'), { status: 422 });
      if (patch.gstEnabled === false) after.gstPercent = 0;
      if (customPrice !== undefined) tx.set(pricingRef, { customPrice, updatedAt: FieldValue.serverTimestamp() });
      writeCosts(db, tx, productId, combineCosts(currentCosts, { costPrice: patch.costPrice ?? null,
        variants: (variantPatches || []).flatMap(v => v.costPrice === undefined ? [] : [{ sku: v.sku, costPrice: v.costPrice }]) }));
      const publicAfter = stripCosts(after);
      const currentVariants = publicAfter.variants ?? snapshot.data()?.variants;
      if (Array.isArray(currentVariants)) publicAfter.variants = stripCosts({ variants: currentVariants }).variants;
      tx.update(ref, { ...publicAfter, ...deleteCostFields() });
      tx.create(db.collection('erp_auditLog').doc(hash(`product_patch:${requestId}`)), {
        actor: res.locals.owner?.uid || 'pin-owner', target: `products/${productId}`, fields: Object.keys(patch), before, after: patch,
        createdAt: FieldValue.serverTimestamp()
      });
      return { productId, fields: Object.keys(patch) };
    });
    res.json(result);
  } catch (error) { fail(res, error); }
});

commerceRouter.post('/inventory/adjust', async (req, res) => {
  const parsed = adjustmentSchema.safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Invalid stock adjustment.' }); return; }
  try {
    const input = parsed.data, db = firebase().db;
    const result = await idempotent(db, 'stock_adjustment', input.requestId, input, async tx => {
      const ref = db.collection('products').doc(input.productId), doc = await tx.get(ref);
      if (!doc.exists) throw Object.assign(new Error('Product not found.'), { status: 404 });
      const changed = changeStock(doc.data() as Product, input.sku, input.delta);
      tx.update(ref, { ...changed.product, updatedAt: FieldValue.serverTimestamp() });
      tx.create(db.collection('stockMovements').doc(`erp_${hash(input.requestId)}`), {
        movementId: `erp_${hash(input.requestId)}`, productId: input.productId, sku: input.sku,
        deltaChange: input.delta, stockAfter: changed.after, reason: input.reason,
        source: 'admin', note: input.note || '', createdAt: FieldValue.serverTimestamp()
      });
      return { productId: input.productId, sku: input.sku, stockAfter: changed.after };
    });
    res.json(result);
  } catch (error) { fail(res, error); }
});

commerceRouter.post('/inventory/adjust-batch', async (req, res) => {
  const parsed = batchAdjustmentSchema.safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Invalid variant stock adjustments.' }); return; }
  try {
    const input = parsed.data, db = firebase().db;
    const result = await idempotent(db, 'stock_adjustment_batch', input.requestId, input, async tx => {
      const ref = db.collection('products').doc(input.productId), doc = await tx.get(ref);
      if (!doc.exists) throw Object.assign(new Error('Product not found.'), { status: 404 });
      let current = doc.data() as Product;
      const changes: { sku: string; delta: number; stockAfter: number }[] = [];
      for (const adjustment of input.adjustments) {
        const changed = changeStock(current, adjustment.sku, adjustment.delta);
        current = changed.product;
        const movementId = `erp_${hash(`${input.requestId}:${adjustment.sku}`)}`;
        tx.create(db.collection('stockMovements').doc(movementId), {
          movementId, productId: input.productId, sku: adjustment.sku, deltaChange: adjustment.delta,
          stockAfter: changed.after, reason: 'adjustment', source: 'admin-product-edit',
          note: adjustment.note || 'Adjusted from Edit product', createdAt: FieldValue.serverTimestamp()
        });
        changes.push({ sku: adjustment.sku, delta: adjustment.delta, stockAfter: changed.after });
      }
      tx.update(ref, { ...current, updatedAt: FieldValue.serverTimestamp() });
      return { productId: input.productId, changes };
    });
    res.json(result);
  } catch (error) { fail(res, error); }
});

commerceRouter.post('/suppliers/create', async (req, res) => {
  const parsed = z.object({ requestId: key, name: z.string().trim().min(2).max(120),
    phone: z.string().trim().max(20).optional(), email: z.email().max(254).optional(),
    gstin: z.string().trim().max(15).optional() }).strict().safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Invalid supplier details.' }); return; }
  try {
    const input = parsed.data, db = firebase().db;
    const result = await idempotent(db, 'supplier_create', input.requestId, input, async tx => {
      const supplierId = `supplier_${hash(input.requestId).slice(0,24)}`;
      tx.create(db.collection('erp_suppliers').doc(supplierId), { name: input.name, phone: input.phone || '',
        email: input.email || '', gstin: input.gstin || '', active: true, createdAt: FieldValue.serverTimestamp() });
      return { supplierId };
    });
    res.status(201).json(result);
  } catch (error) { fail(res, error); }
});

commerceRouter.post('/pos/recover',async(req,res)=>{
 const parsed=z.object({requestId:key}).strict().safeParse(req.body);if(!parsed.success){res.status(422).json({error:'Invalid provisional bill.'});return;}
 try{const db=firebase().db;res.json(await db.runTransaction(async tx=>{const ref=db.collection('erp_commands').doc(hash(`pos_sale:${parsed.data.requestId}`)),doc=await tx.get(ref);if(doc.exists&&!doc.data()?.cancelled)return {state:'posted',...doc.data()?.result};if(!doc.exists)tx.create(ref,{scope:'pos_sale',requestId:parsed.data.requestId,cancelled:true,createdAt:FieldValue.serverTimestamp()});return {state:'editable'};}));}catch(e){fail(res,e);}
});
commerceRouter.get('/pos/rewards', async (req, res) => {
  const identity = customerKey(req.query.phone, '');
  if (!identity) { res.status(422).json({ error: 'Enter a valid mobile number.' }); return; }
  try {
    const db = firebase().db;
    const [profile, account] = await Promise.all([
      db.collection('erp_customerProfiles').doc(identity).get(), rewardAccount(db, identity).get()
    ]);
    res.set('Cache-Control', 'private, no-store').json({
      balance: Math.max(0, Number(account.data()?.balance || 0)),
      rule: { ...(configuredRewardRule(profile.data()?.rewardRule) ?? rewardRule((await rewardDefaults(db).get()).data()?.rule)), minimum: 0 }
    });
  } catch (error) { fail(res, error); }
});

commerceRouter.post('/pos/sale', async (req, res) => {
  const parsed = saleSchema.safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: parsed.error.issues.find(issue => issue.code === 'custom')?.message || 'Invalid sale.' }); return; }
  try {
    const input = parsed.data, db = firebase().db;
    const result = await idempotent(db, 'pos_sale', input.requestId, input, async tx => {
      const linked = Boolean(input.whatsappOptIn && input.customerPhone &&
        (await tx.get(db.collection('erp_privateDevices').doc('whatsapp'))).data()?.linked);
      const customerError = billingCustomerError(input.customerName || '', input.customerPhone || '');
      if (customerError) throw Object.assign(new Error(customerError), { status: 422 });
      const identity = customerKey(input.customerPhone, '');
      const creditState = (input.paymentMethod === 'credit' || (input.paymentMethod === 'split' && input.payments?.some(p => p.method === 'credit' && p.amount > 0))) ? await readCreditState(db, tx, identity) : null;
      const profile = await tx.get(db.collection('erp_customerProfiles').doc(identity));
      const rule = { ...(configuredRewardRule(profile.data()?.rewardRule) ?? rewardRule((await tx.get(rewardDefaults(db))).data()?.rule)), minimum: 0 };
      const rewardsAccount = await readRewardBalance(db, tx, identity);
      const issuedDate = input.invoiceDate && input.invoiceTime
        ? new Date(`${input.invoiceDate}T${input.invoiceTime}:00+05:30`)
        : new Date();
      if (!Number.isFinite(issuedDate.getTime())) throw Object.assign(new Error('Invalid bill date or time.'), { status: 422 });
      const fy = fiscalYear(issuedDate), counterRef = db.collection('erp_invoiceSequences').doc(fy);
      const orderId = `POS-${hash(input.requestId).slice(0,24)}`;
      const products = new Map<string, Product>();
      const refs = [...new Set(input.lines.map(line => line.productId))].sort().map(productId => db.collection('products').doc(productId));
      const [counter, ...snapshots] = await tx.getAll(counterRef, ...refs);
      snapshots.forEach((doc, index) => { if (!doc.exists) throw Object.assign(new Error('Product not found.'), { status: 404 }); products.set(refs[index].id, doc.data() as Product); });
      const pricing = await tx.getAll(...refs.map(ref => db.collection('erp_posPricing').doc(ref.id)));
      const privateCosts = await readCostsTx(db, tx, refs.map(ref => ref.id));
      const customPrices = new Map(pricing.map(doc => [doc.id, doc.data()?.customPrice]));
      const invoiceNumber = input.invoiceNumber ?? Number(counter.data()?.lastNumber || 0) + 1;
      const invoiceId = `BOG-${fy}-${String(invoiceNumber).padStart(5, '0')}`;
      if ((await tx.get(db.collection('erp_invoices').doc(invoiceId))).exists)
        throw Object.assign(new Error('That bill number is already used. Choose another number.'), { status: 409 });
      let subtotalPaise = 0;
      let totalLineDiscountPaise = 0;
      const lineSnapshots: DocumentData[] = [];
      // A gift item is free on the bill and is given in exchange for all of the customer's coins.
      const giftOnBill = input.lines.some(line => products.get(line.productId)?.giftItem === true);
      if (giftOnBill && !identity)
        throw Object.assign(new Error("Add the customer's mobile number to give a gift. Gifts reset that customer's coins."), { status: 422 });
      input.lines.forEach((line, index) => {
        const product = products.get(line.productId)!;
        const current = stockFor(product, line.sku);
        const variant = current.index >= 0 ? product.variants?.[current.index] : undefined;
        const gift = product.giftItem === true;
        const posPrice = customPrices.get(line.productId) ?? variant?.price ?? variant?.salePrice ?? product.salePrice ?? product.price;
        const giftMrpPaise = rupees(Math.max(Number(variant?.mrp ?? product.mrp ?? 0), Number(posPrice || 0)));
        // Gifts are always billed at MRP with a 100% discount, whatever the screen sent.
        const pricePaise = gift ? giftMrpPaise : line.price !== undefined ? rupees(line.price) : rupees(posPrice);
        if (!Number.isSafeInteger(pricePaise) || pricePaise < 0) throw Object.assign(new Error('Invalid product price.'), { status: 409 });
        const lineBasePaise = pricePaise * line.quantity;
        const lineDiscPaise = gift ? lineBasePaise : line.discount !== undefined ? rupees(line.discount) : 0;
        if (lineDiscPaise > lineBasePaise) throw Object.assign(new Error('Discount cannot exceed MRP total.'), { status: 422 });
        if (res.locals.owner?.role === 'cashier' && !gift) {
          const catalogSale = rupees(posPrice);
          const catalogMrp = Math.max(catalogSale, rupees(variant?.mrp ?? product.mrp ?? product.compareAtPrice ?? product.salePrice ?? product.price));
          const standardRate = pricePaise === catalogSale && lineDiscPaise === 0;
          const catalogDiscount = pricePaise === catalogMrp && lineDiscPaise === (catalogMrp - catalogSale) * line.quantity;
          if (!standardRate && !catalogDiscount) throw Object.assign(new Error('Manager approval is required for a custom discount.'), { status: 403 });
        }
        const taxPercent = 0;
        const lineTaxPaise = 0;
        subtotalPaise += lineBasePaise;
        totalLineDiscountPaise += lineDiscPaise;
        const changed = changeStock(product, line.sku, -line.quantity);
        products.set(line.productId, changed.product);
        // Costs are read from the private store (with legacy fallback) on a copy, never written to products.
        const costed = mergeCosts(product as DocumentData, privateCosts.get(line.productId));
        const costedVariant = (costed.variants || []).find((v: Variant) => v?.sku === line.sku);
        const rawCost = costedVariant?.costPrice ?? costed.costPrice;
        const costKnown = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0;
        const unitCost = costKnown ? Number(rawCost) : 0;
        const totalCost = costKnown ? Math.round(unitCost * line.quantity * 100) / 100 : 0;
        const costSource = costKnown ? (costedVariant?.costPrice !== undefined ? 'variant_cost' : 'product_cost') : 'missing';
        const sellingValue = lineBasePaise / 100;
        const netRevenue = (lineBasePaise - lineDiscPaise) / 100;
        lineSnapshots.push({
          ...(gift ? { gift: true } : {}),
          productId: line.productId,
          sku: line.sku,
          name: line.name || product.name || '',
          size: variant?.size || '',
          color: variant?.color || '',
          quantity: line.quantity,
          price: pricePaise / 100,
          sellingValue,
          discount: lineDiscPaise / 100,
          discountPercent: lineBasePaise > 0 ? Math.round(lineDiscPaise / lineBasePaise * 10_000) / 100 : 0,
          netRevenue,
          tax: lineTaxPaise / 100,
          taxPercent,
          amount: (lineBasePaise - lineDiscPaise + lineTaxPaise) / 100,
          unitCost,
          totalCost,
          costSource,
          costKnown
        });
        tx.create(db.collection('stockMovements').doc(`${orderId}_${index}`), {
          movementId: `${orderId}_${index}`, productId: line.productId, sku: line.sku, deltaChange: -line.quantity,
          stockAfter: changed.after, source: 'pos', reason: 'pos_sale', orderId, createdAt: FieldValue.serverTimestamp()
        });
      });
      const overallDiscountPaise = rupees(input.discount || 0);
      const baseDiscount = Math.min(subtotalPaise, totalLineDiscountPaise || overallDiscountPaise);
      const total = (subtotalPaise - baseDiscount) / 100;
      const previousCoins = Math.max(0, rewardsAccount.balance);
      const requestedRedeem = input.redeemPoints || 0;
      if (requestedRedeem > 0) {
        if (!identity) throw Object.assign(new Error('Select a customer with a mobile number to redeem coins.'), { status: 422 });
        if (giftOnBill) throw Object.assign(new Error('Cannot redeem extra coins on a gift bill.'), { status: 422 });
        if (requestedRedeem > previousCoins) throw Object.assign(new Error(`Insufficient coin balance. Available: ${previousCoins} coins.`), { status: 422 });
      }
      // A gift bill redeems every coin the customer has (balance becomes 0) and earns none.
      // Deleting the bill later returns the redeemed coins.
      const earned = giftOnBill ? 0 : earnedPoints(total, rule);
      const rewards = giftOnBill
        ? { earned: 0, redeemed: previousCoins, balance: writeRewardBalance(tx, rewardsAccount, -rewardsAccount.balance), rule, giftCoinsReset: true }
        : { earned, redeemed: requestedRedeem, balance: writeRewardBalance(tx, rewardsAccount, earned - requestedRedeem), rule };
      const discountPaise = baseDiscount;
      const taxPaise = 0;
      const pricedLines = setBillTotal(lineSnapshots.map(line => ({
        ...priceBillLine(line.quantity, line.price, line.amount, 'amount'),
        snapshot: line
      })), total).map(({ snapshot, amount, discount, discountPercent }) => ({
        ...snapshot, amount, discount, discountPercent, netRevenue: amount
      }));
      if(input.expectedTotal !== undefined && Math.round(input.expectedTotal*100)!==Math.round(total*100)) throw Object.assign(new Error('Prices changed. Restore this bill for review before collecting payment.'),{status:409});
      let settlement; try { settlement = paymentBreakdown(total, input.paymentMethod, input.payments, input.cashTendered); } catch (e) { throw Object.assign(e as Error, { status: 422 }); }
      for (const ref of refs) tx.update(ref, { ...products.get(ref.id), updatedAt: FieldValue.serverTimestamp() });
      tx.set(counterRef, { lastNumber: Math.max(Number(counter.data()?.lastNumber || 0), invoiceNumber), updatedAt: FieldValue.serverTimestamp() });
      tx.create(db.collection('orders').doc(orderId), {
        items: pricedLines, rewards, subtotal: subtotalPaise / 100, discount: discountPaise / 100, tax: taxPaise / 100, totalAmount: total,
        ...settlement, status: 'Delivered', paymentStatus: settlement.creditAmount ? (settlement.creditAmount === total ? 'Credit' : 'Part paid') : 'Paid',
        paymentMethod: input.paymentMethod, customerName: input.customerName || '', customerPhone: input.customerPhone || '',
        customerAddress: input.customerAddress || '',
        customerDateOfBirth: input.customerDateOfBirth || '',
        createdBy: 'admin-pos', inventoryDeducted: true, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
      });
      tx.create(db.collection('erp_orderMeta').doc(orderId), { channel: 'POS', invoiceId,
        customerKey: identity || null, createdAt: FieldValue.serverTimestamp() });
      if (identity) {
        markProfilesChanged(db, tx);
        tx.set(db.collection('erp_customerProfiles').doc(identity), {
          customerKey: identity, posCustomer: true, ...customerProfileFields(input),
          ...(creditState && input.creditWhatsAppOptIn !== undefined ? { creditWhatsAppOptIn: input.creditWhatsAppOptIn } : {}), updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
        if (requestedRedeem > 0) {
          tx.create(db.collection('erp_customerLedger').doc(`${orderId}_redeem`), {
            customerKey: identity, orderId, invoiceId, channel: 'POS', kind: 'coin_redeem',
            creditDelta: 0, loyaltyDelta: -requestedRedeem,
            note: `Redeemed ${requestedRedeem} coins on POS bill ${invoiceId}`,
            createdAt: FieldValue.serverTimestamp()
          });
        }
        if (creditState && settlement.creditAmount > 0) {
          const billDue = settlement.creditAmount;
          const billPaid = Math.max(0, Math.round((total - billDue) * 100) / 100);
          const summary = appendCreditEntry(db, tx, creditState, orderId, { kind: 'credit', creditDelta: billDue, loyaltyDelta: 0,
            orderId, invoiceId, dueDate: input.creditDueDate!, note: `POS bill ${invoiceId}`, paymentMethod: 'credit' });
          if (earned > 0) {
            tx.create(db.collection('erp_customerLedger').doc(`${orderId}_earn`), {
              customerKey: identity, orderId, invoiceId, channel: 'POS', kind: 'coin_earn',
              creditDelta: 0, loyaltyDelta: earned, note: `Earned ${earned} coins on POS bill ${invoiceId}`,
              createdAt: FieldValue.serverTimestamp()
            });
          }
          const duePart = input.creditDueDate ? ` Due date: ${input.creditDueDate}.` : '';
          const totalBalPart = summary.balance > billDue ? ` Total account udhar balance: ₹${summary.balance.toFixed(2)}.` : '';
          const udharText = `Namaste ${input.customerName!}, Brothers Outfit Gallery ke bill ${invoiceId} ka total ₹${total.toFixed(2)} hai. Jama ₹${billPaid.toFixed(2)} aur is bill ka baki ₹${billDue.toFixed(2)} hai.${duePart}${totalBalPart} Dhanyavaad.`;
          queueCustomerMessage(db, tx, `credit_${hash(input.requestId)}`, {
            customerKey: identity, name: input.customerName!, phone: mobileNumber(input.customerPhone!),
            action: 'Credit sale recorded', invoiceId, billTotal: total, paidAmount: billPaid,
            amount: billDue, balance: summary.balance, dueDate: input.creditDueDate!,
            message: udharText,
            consent: input.creditWhatsAppOptIn ?? profile.data()?.creditWhatsAppOptIn === true
          });
        } else tx.create(db.collection('erp_customerLedger').doc(orderId), {
          customerKey: identity, orderId, invoiceId, channel: 'POS',
          creditDelta: 0,
          loyaltyDelta: earned,
          createdAt: FieldValue.serverTimestamp()
        });
      }
      tx.create(db.collection('erp_invoices').doc(invoiceId), { orderId, invoiceNumber, fiscalYear: fy,
        customerName: input.customerName || '', customerPhone: input.customerPhone || '', customerEmail: input.customerEmail || '',
        customerAddress: input.customerAddress || '',
        customerDateOfBirth: input.customerDateOfBirth || '',
        customerKey: identity || null, lines: pricedLines, rewards,
        ...settlement, subtotal: subtotalPaise / 100, discount: discountPaise / 100, tax: taxPaise / 100, total, paymentMethod: input.paymentMethod,
        channel: 'POS', kind: 'sales_receipt', whatsappOptIn: input.whatsappOptIn,
        issuedAt: Timestamp.fromDate(issuedDate), createdAt: FieldValue.serverTimestamp(),
        ...(creditState ? { creditDueDate: input.creditDueDate } : {})
      });
      tx.create(db.collection('erp_syncLog').doc(`invoice_${hash(input.requestId)}`), { event: 'invoice_delivery',
        source: 'pos', provider: linked ? 'linked' : 'meta', status: input.whatsappOptIn && input.customerPhone ? 'awaiting_provider' : 'consent_missing',
        invoiceId, retryCount: 0, createdAt: FieldValue.serverTimestamp()
      });
      return { orderId, invoiceId, issuedAt: issuedDate.toISOString(), total, channel: 'POS', rewards, lines: pricedLines, ...settlement };
    });
    if (input.whatsappOptIn && input.customerPhone) await deliverInvoice(db, `invoice_${hash(input.requestId)}`).catch(() => {});
    const creditMsg = result.creditAmount > 0
      ? await deliverCustomerMessage(db, `credit_${hash(input.requestId)}`).catch(() => ({ status: 'failed' }))
      : null;
    res.status(201).json({ ...result, billUrl: customerBillUrl(result.invoiceId), ...(creditMsg ? { creditMessageStatus: creditMsg.status } : {}) });
  } catch (error) { fail(res, error); }
});

const billEditSchema = z.object({
  requestId: key, orderId: id, invoiceId: id, revision: z.number().int().nonnegative(),
  customerName: z.string().trim().min(1).max(120),
  customerEmail: z.union([z.literal(''), z.email().max(254)]).optional(),
  customerAddress: z.string().trim().max(500).optional(),
  paymentMethod: z.enum(['cash', 'upi', 'card']).optional(),
  // One entry per original bill line, in order. quantity 0 removes the line and puts it back in stock;
  // leaving quantity out keeps the billed quantity.
  lines: z.array(z.object({ mrp: money, amount: money, quantity: z.number().int().min(0).max(10_000).optional() }).strict()).min(1).max(100)
}).strict();
const editError = (message: string, status: number) => Object.assign(new Error(message), { status });

commerceRouter.post('/orders/edit-bill', async (req, res) => {
  const parsed = billEditSchema.safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Check the bill details and prices.' }); return; }
  try {
    const input = parsed.data;
    const db = firebase().db;
    const result = await idempotent(db, 'edit_bill', input.requestId, input, async tx => {
      const orderRef = db.collection('orders').doc(input.orderId);
      const invoiceRef = db.collection('erp_invoices').doc(input.invoiceId);
      const ledgerRef = db.collection('erp_customerLedger').doc(input.orderId);
      const earnRef = db.collection('erp_customerLedger').doc(`${input.orderId}_earn`);
      const [orderDoc, invoiceDoc, ledgerDoc, earnDoc] = await tx.getAll(orderRef, invoiceRef, ledgerRef, earnRef);
      const order = orderDoc.data();
      const invoice = invoiceDoc.data();
      if (!order || !invoice || invoice.orderId !== input.orderId) throw editError('Bill not found.', 404);
      if (order.createdBy !== 'admin-pos' || order.status !== 'Delivered' || order.stockRestoredAt ||
          Object.values(order.returnedQuantities ?? {}).some(quantity => Number(quantity) > 0) ||
          !Array.isArray(order.items) || !Array.isArray(invoice.lines) ||
          input.lines.length !== invoice.lines.length || input.lines.length !== order.items.length) {
        throw editError('Only completed POS bills without returns can be edited.', 409);
      }
      if ((invoice.revision ?? 0) !== input.revision) throw editError('This bill changed. Reopen it to load the latest version.', 409);

      const method = String(order.paymentMethod || '');
      const singlePayment = ['cash', 'upi', 'card'].includes(method) && !Number(order.creditAmount || 0);
      const creditBill = method === 'credit';
      const newMethod = input.paymentMethod ?? method;
      if (newMethod !== method && !singlePayment) throw editError('Only cash, UPI or card bills can change their payment method.', 422);

      const plan = input.lines.map((edit, index) => {
        const line = invoice.lines[index];
        const item = order.items[index];
        const billed = Number(line.quantity);
        const quantity = edit.quantity ?? billed;
        if (!Number.isSafeInteger(billed) || billed < 1 || item.quantity !== billed ||
            item.productId !== line.productId || item.sku !== line.sku) throw editError('Check the line amount and its original item.', 422);
        return { index, edit, line, item, billed, quantity, delta: quantity - billed };
      });
      const kept = plan.filter(p => p.quantity > 0);
      if (!kept.length) throw editError('A bill needs at least one item. Use Delete bill to remove the whole bill.', 422);
      const changedLines = plan.filter(p => p.delta !== 0);
      const giftBill = order.rewards?.giftCoinsReset === true || invoice.lines.some((line: DocumentData) => line.gift === true);
      if (changedLines.length && giftBill) throw editError('Items on a gift bill cannot be changed. Delete the bill and bill it again.', 409);

      let gross = 0;
      let net = 0;
      const prices = kept.map(({ edit, quantity, line }) => {
        const lineGross = rupees(edit.mrp) * quantity;
        const lineNet = rupees(edit.amount);
        if (lineNet > lineGross) throw editError('Check the line amount and its original item.', 422);
        gross += lineGross;
        net += lineNet;
        return {
          quantity, price: edit.mrp, sellingValue: lineGross / 100, amount: edit.amount, netRevenue: edit.amount,
          discount: (lineGross - lineNet) / 100,
          discountPercent: lineGross ? Math.round((lineGross - lineNet) * 10000 / lineGross) / 100 : 0,
          ...(typeof line.unitCost === 'number' ? { totalCost: rupees(line.unitCost) * quantity / 100 } : {})
        };
      });
      const total = net / 100;
      const amountChanged = net !== rupees(invoice.total);
      if (total < 0 || total > 10_000_000) throw editError('Enter a bill total of ₹0 or more within the supported limit.', 422);
      if (amountChanged && !singlePayment && !creditBill) throw editError('Keep the original total on bills paid by split payment.', 422);
      if (amountChanged && creditBill && net > rupees(invoice.total)) throw editError('An udhar bill can only be lowered here. Make a new bill for extra items.', 422);

      // Read every product whose quantity changes before any write.
      const productIds = [...new Set(changedLines.map(p => String(p.line.productId || '')))];
      if (productIds.some(productId => !productId) || changedLines.some(p => !p.line.sku))
        throw editError('A bill line has no product link, so its quantity cannot change.', 409);
      const productRefs = productIds.map(productId => db.collection('products').doc(productId));
      const productSnaps = productRefs.length ? await tx.getAll(...productRefs) : [];
      const working = new Map<string, Product>();
      productSnaps.forEach((snap, i) => {
        if (!snap.exists || snap.data()?.isDeleted === true) throw editError(`Product ${productIds[i]} no longer exists, so its quantity cannot change.`, 409);
        working.set(productIds[i], snap.data() as Product);
      });
      const stockChanges = changedLines.map(p => {
        const productId = String(p.line.productId), sku = String(p.line.sku);
        // Fewer pieces go back on the shelf; more pieces come off it.
        const changed = changeStock(working.get(productId)!, sku, -p.delta);
        working.set(productId, changed.product);
        return { index: p.index, productId, sku, deltaChange: -p.delta, stockAfter: changed.after };
      });

      // Udhar: lowering a credit bill lowers what the customer owes on it.
      const customerKeyValue = String(invoice.customerKey || '');
      const creditState = creditBill && amountChanged && customerKeyValue ? await readCreditState(db, tx, customerKeyValue) : null;
      const creditReduced = amountChanged && creditBill ? (rupees(invoice.total) - net) / 100 : 0;
      if (creditReduced > 0) {
        const remaining = creditState?.summary.debts.find(debt => debt.id === input.orderId)?.remaining ?? 0;
        if (!creditState || rupees(remaining) < rupees(creditReduced))
          throw editError('The customer already paid part of this udhar, so it cannot be lowered by that much. Record a return instead.', 409);
      }

      const methodChanged = newMethod !== method;
      const settlement = amountChanged || methodChanged ? paymentBreakdown(total, newMethod, undefined,
        newMethod === 'cash' ? Math.max(Number(order.cashTendered || 0), total) : undefined) : {};
      const details = {
        ...settlement, subtotal: gross / 100, discount: (gross - net) / 100,
        customerName: input.customerName,
        ...(input.customerEmail !== undefined ? { customerEmail: input.customerEmail } : {}),
        ...(input.customerAddress !== undefined ? { customerAddress: input.customerAddress } : {}),
        ...(methodChanged ? { paymentMethod: newMethod } : {}),
        updatedAt: FieldValue.serverTimestamp()
      };
      const originalRewards = order.rewards;
      let rewards = originalRewards;
      // Gift bills already redeemed all coins and earn none, so editing them never changes coins.
      if (originalRewards && originalRewards.giftCoinsReset !== true) {
        const redeemedRupees = Number(originalRewards.redeemedValue ?? 0);
        if (redeemedRupees > 0 && gross - net < Math.round(redeemedRupees * 100)) throw editError('Keep the redeemed rewards discount on this bill.', 422);
        if (amountChanged && invoice.customerKey) {
          const earned = earnedPoints(total, rewardRule(originalRewards.rule));
          const account = await readRewardBalance(db, tx, invoice.customerKey);
          rewards = { ...originalRewards, earned, balance: writeRewardBalance(tx, account, earned - originalRewards.earned) };
        }
      }
      const rewardChanges = rewards ? { rewards } : {};
      const lines = kept.map((p, i) => ({ ...p.line, ...prices[i] }));
      const items = kept.map((p, i) => ({ ...p.item, ...prices[i] }));
      const revision = input.revision + 1;

      // Writes.
      for (const ref of productRefs) tx.update(ref, { ...working.get(ref.id), updatedAt: FieldValue.serverTimestamp() });
      for (const change of stockChanges) {
        const movementId = `billedit_${hash(input.requestId)}_${change.index}`;
        tx.create(db.collection('stockMovements').doc(movementId), { movementId, productId: change.productId, sku: change.sku,
          deltaChange: change.deltaChange, stockAfter: change.stockAfter, source: 'pos',
          reason: change.deltaChange > 0 ? 'bill_edit_restock' : 'bill_edit_sale',
          orderId: input.orderId, invoiceId: input.invoiceId, createdAt: FieldValue.serverTimestamp() });
      }
      if (creditState && creditReduced > 0) appendCreditEntry(db, tx, creditState, `billedit_${hash(input.requestId)}`, {
        kind: 'return', creditDelta: -creditReduced, appliesTo: input.orderId, loyaltyDelta: 0, orderId: input.orderId,
        invoiceId: input.invoiceId, note: `Bill ${input.invoiceId} edited`, paymentMethod: 'credit' });
      tx.update(invoiceRef, { ...details, ...rewardChanges, revision, total, lines });
      tx.update(orderRef, { ...details, ...rewardChanges, totalAmount: total, items });
      // The bill's own ledger row on a cash bill carries its coins; an udhar bill keeps them in the _earn row.
      if (amountChanged && ledgerDoc.exists && ledgerDoc.data()?.kind !== 'credit' && typeof ledgerDoc.data()?.loyaltyDelta === 'number') {
        tx.update(ledgerRef, { loyaltyDelta: Math.floor(total / 100) });
      }
      if (amountChanged && creditBill && earnDoc.exists && rewards && rewards !== originalRewards) tx.update(earnRef, { loyaltyDelta: rewards.earned });
      tx.create(db.collection('erp_auditLog').doc(hash('edit_bill:' + input.requestId)), {
        action: 'bill_edit', actor: res.locals.owner?.uid ?? res.locals.owner?.name ?? null,
        invoiceId: input.invoiceId, orderId: input.orderId, revision,
        before: { customerName: invoice.customerName || '', paymentMethod: method, total: invoice.total, lines: invoice.lines },
        after: { customerName: input.customerName, paymentMethod: newMethod, total, lines },
        stockChanges, creditReduced,
        createdAt: FieldValue.serverTimestamp()
      });
      return { invoiceId: input.invoiceId, revision, total,
        restocked: stockChanges.filter(c => c.deltaChange > 0).reduce((sum, c) => sum + c.deltaChange, 0),
        removedLines: plan.length - kept.length, creditReduced };
    });
    res.json(result);
  } catch (error) { fail(res, error); }
});


const statusSchema = z.object({ requestId: key, orderId: id,
  status: z.enum(['Confirmed', 'Packed', 'Shipped', 'Delivered', 'Cancelled']) }).strict();
const transitions: Record<string, string[]> = {
  Processing: ['Confirmed', 'Packed', 'Cancelled'], Confirmed: ['Packed', 'Cancelled'],
  Packed: ['Shipped', 'Cancelled'], Shipped: ['Delivered', 'Cancelled'],
  Delivered: [], Cancelled: [], Returned: []
};
function itemSku(product: Product, item: DocumentData): string {
  if (item.sku) return String(item.sku);
  const variants = Array.isArray(product.variants) ? product.variants : [];
  if (!variants.length && product.sku) return product.sku;
  const size = String(item.size || item.selectedSize || '').trim().toLowerCase();
  const color = String(item.color || item.selectedColor || '').trim().toLowerCase();
  const matches = variants.filter(v => (!size || String(v.size || '').trim().toLowerCase() === size) &&
    (!color || String(v.color || '').trim().toLowerCase() === color));
  if (matches.length !== 1 || !matches[0].sku) throw Object.assign(new Error('Ambiguous order item; review stock before cancelling.'), { status: 409 });
  return matches[0].sku;
}
commerceRouter.post('/orders/status', async (req, res) => {
  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Invalid order status update.' }); return; }
  try {
    const input = parsed.data, db = firebase().db;
    const result = await idempotent(db, 'order_status', input.requestId, input, async tx => {
      const orderRef = db.collection('orders').doc(input.orderId), orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw Object.assign(new Error('Order not found.'), { status: 404 });
      const order = orderSnap.data()!;
      const current = String(order.status || 'Processing');
      if (current === input.status) return { orderId: input.orderId, status: current, duplicateState: true };
      if (!transitions[current]?.includes(input.status)) throw Object.assign(new Error('Invalid status transition.'), { status: 409 });
      const items = Array.isArray(order.items) ? order.items : [];
      const refs = input.status === 'Cancelled' && order.inventoryDeducted && !order.stockRestoredAt
        ? [...new Set(items.map((item: DocumentData) => String(item.productId || item.id || '')))].filter(Boolean).sort().map(productId => db.collection('products').doc(productId))
        : [];
      const snapshots = refs.length ? await tx.getAll(...refs) : [];
      const working = new Map<string, Product>();
      snapshots.forEach((doc, i) => {
        if (!doc.exists) throw Object.assign(new Error('Ordered product is missing; review cancellation.'), { status: 409 });
        working.set(refs[i].id, doc.data() as Product);
      });
      if (refs.length) {
        items.forEach((item: DocumentData, index: number) => {
          const productId = String(item.productId || item.id || '');
          const product = working.get(productId)!;
          const sku = itemSku(product, item);
          const quantity = Number(item.quantity);
          if (!Number.isSafeInteger(quantity) || quantity < 1) throw Object.assign(new Error('Invalid order quantity.'), { status: 409 });
          const changed = changeStock(product, sku, quantity);
          working.set(productId, changed.product);
          tx.create(db.collection('stockMovements').doc(`erp_cancel_${hash(input.orderId)}_${index}`), {
            movementId: `erp_cancel_${hash(input.orderId)}_${index}`, productId, sku,
            deltaChange: quantity, stockAfter: changed.after, source: 'website', reason: 'order_cancelled',
            orderId: input.orderId, createdAt: FieldValue.serverTimestamp()
          });
        });
        for (const ref of refs) tx.update(ref, { ...working.get(ref.id), updatedAt: FieldValue.serverTimestamp() });
      }
      tx.update(orderRef, { status: input.status, updatedAt: FieldValue.serverTimestamp(),
        ...(input.status === 'Cancelled' ? { cancelledAt: FieldValue.serverTimestamp(),
          ...(refs.length ? { stockRestoredAt: FieldValue.serverTimestamp(), inventoryRestored: true } : {}) } : {}),
        ...(input.status === 'Shipped' ? { shipmentStatus: 'IN_TRANSIT' } : {}),
        ...(input.status === 'Delivered' ? { shipmentStatus: 'DELIVERED', deliveredAt: FieldValue.serverTimestamp() } : {})
      });
      tx.create(db.collection('erp_auditLog').doc(hash(`order_status:${input.requestId}`)), {
        actor: res.locals.owner?.uid || 'pin-owner', target: `orders/${input.orderId}`, fields: ['status'], before: { status: current },
        after: { status: input.status }, createdAt: FieldValue.serverTimestamp()
      });
      return { orderId: input.orderId, status: input.status, stockRestored: refs.length > 0 };
    });
    res.json(result);
  } catch (error) { fail(res, error); }
});

commerceRouter.post('/orders/invoice', async (req, res) => {
  const parsed = z.object({ requestId: key, orderId: id }).strict().safeParse(req.body);
  if (!parsed.success) { res.status(422).json({ error: 'Invalid invoice request.' }); return; }
  try {
    const input = parsed.data, db = firebase().db;
    const result = await idempotent(db, 'online_invoice', input.requestId, input, async tx => {
      const orderRef = db.collection('orders').doc(input.orderId), metaRef = db.collection('erp_orderMeta').doc(input.orderId);
      const fy = fiscalYear(), counterRef = db.collection('erp_invoiceSequences').doc(fy);
      const [orderSnap, metaSnap, counter] = await tx.getAll(orderRef, metaRef, counterRef);
      if (!orderSnap.exists) throw Object.assign(new Error('Order not found.'), { status: 404 });
      if (metaSnap.data()?.invoiceId) return { orderId: input.orderId, invoiceId: metaSnap.data()?.invoiceId, duplicateState: true };
      const order = orderSnap.data()!;
      if (order.status === 'Cancelled' || !order.inventoryDeducted) throw Object.assign(new Error('Order cannot be invoiced.'), { status: 409 });
      const invoiceNumber = Number(counter.data()?.lastNumber || 0) + 1;
      const invoiceId = `BOG-${fy}-${String(invoiceNumber).padStart(5, '0')}`;
      tx.set(counterRef, { lastNumber: invoiceNumber, updatedAt: FieldValue.serverTimestamp() });
      tx.set(metaRef, { channel: 'Website', invoiceId, createdAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.create(db.collection('erp_invoices').doc(invoiceId), {
        orderId: input.orderId, invoiceNumber, fiscalYear: fy, lines: safe(order.items || []),
        subtotal: Number(order.subtotal || 0), discount: Number(order.discount || 0),
        total: Number(order.totalAmount || 0), customerName: order.shippingAddress?.fullName || '',
        customerPhone: order.userPhone || order.shippingAddress?.phone || '',
        paymentMethod: order.paymentMethod || '', paymentId: order.paymentId || null,
        channel: 'Website', kind: 'sales_receipt', whatsappOptIn: order.whatsappInvoiceOptIn === true,
        createdAt: FieldValue.serverTimestamp()
      });
      tx.create(db.collection('erp_syncLog').doc(`invoice_${hash(input.requestId)}`), { event: 'invoice_delivery',
        source: 'website', status: order.whatsappInvoiceOptIn === true ? 'awaiting_provider' : 'consent_missing',
        invoiceId, retryCount: 0, createdAt: FieldValue.serverTimestamp() });
      return { orderId: input.orderId, invoiceId, channel: 'Website' };
    });
    await deliverInvoice(db, `invoice_${hash(input.requestId)}`).catch(() => {});
    res.status(201).json(result);
  } catch (error) { fail(res, error); }
});

commerceRouter.get('/orders/stream', async (_req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(': connected\n\n');
  let initialized = false;
  const unsubscribe = firebase().db.collection('orders').orderBy('createdAt', 'desc').limit(40).onSnapshot(snapshot => {
    if (!initialized) { initialized = true; return; }
    for (const change of snapshot.docChanges()) {
      if (change.type === 'added') res.write(`event: new-order\ndata: ${JSON.stringify({ id: change.doc.id, total: change.doc.data().totalAmount || 0 })}\n\n`);
      if (change.type === 'modified' || change.type === 'removed') res.write(`event: order-updated\ndata: ${JSON.stringify({ id: change.doc.id })}\n\n`);
    }
  }, () => { res.write('event: unavailable\ndata: {}\n\n'); res.end(); });
  const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 25_000);
  _req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
});

function fail(res: import('express').Response, error: unknown) {
  const status = Number((error as { status?: number })?.status || 500);
  res.status(status >= 400 && status < 500 ? status : 503).json({ error: status >= 400 && status < 500 ? (error as Error).message : 'Operation unavailable. No change was confirmed.' });
}
