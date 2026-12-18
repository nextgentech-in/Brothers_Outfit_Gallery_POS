// Supplier purchase returns: what can go back, creating a return, applying the
// supplier credit to another purchase and recording a refund. Moved out of reports.ts.
import { FieldValue, type Transaction, type DocumentData } from 'firebase-admin/firestore';
import { z } from 'zod';
import { firebase } from './firebase.js';
import { idempotent } from './transactions.js';
import { changeStock, fiscalYear } from './commerce.js';
import { lineValuePaise } from '../shared/purchases.js';
import type { Router } from 'express';
import { hash, paise, rupees, reject, fail, range } from './reportHelpers.js';

export function registerPurchaseReturnRoutes(router: Router) {
  // -------------------------------------------------------------------------
  // 4. SUPPLIER PURCHASE RETURNS & WORKFLOW
  // -------------------------------------------------------------------------
  router.get('/purchases/returns', async (req, res) => {
    try {
      const db = firebase().db;
      const { start, end } = range(req.query.from, req.query.to);
      const supplierId = String(req.query.supplierId || '').trim();
      const search = String(req.query.q || '').toLowerCase().trim();

      const [returnsSnaps, refundSnaps] = await Promise.all([
        db.collection('erp_supplierReturns').where('createdAt', '>=', start).where('createdAt', '<', end).orderBy('createdAt', 'desc').get(),
        db.collection('erp_supplierRefunds').where('createdAt', '>=', start).where('createdAt', '<', end).get()
      ]);

      const refundsBySupplier = new Map<string, number>();
      for (const r of refundSnaps.docs) {
        const data = r.data();
        refundsBySupplier.set(data.supplierId, (refundsBySupplier.get(data.supplierId) || 0) + paise(data.amount || 0));
      }

      let totalReturnPaise = 0;
      let payablesReducedPaise = 0;
      let creditsCreatedPaise = 0;
      let refundsRecordedPaise = 0;

      for (const amt of refundsBySupplier.values()) {
        refundsRecordedPaise += amt;
      }

      const items: any[] = [];

      for (const doc of returnsSnaps.docs) {
        const r = doc.data();
        if (supplierId && r.supplierId !== supplierId) continue;

        if (search) {
          const text = `${r.returnNumber || doc.id} ${r.supplierName || ''} ${r.supplierInvoice || ''} ${r.purchaseId || ''}`.toLowerCase();
          if (!text.includes(search)) continue;
        }

        const returnVal = paise(r.totalReturnValue || 0);
        const reduced = paise(r.payableReduction || 0);
        const credit = paise(r.excessCredit || 0);
        const applied = paise(r.creditApplied || 0);

        totalReturnPaise += returnVal;
        payablesReducedPaise += reduced;
        creditsCreatedPaise += credit;

        items.push({
          id: doc.id,
          returnNumber: r.returnNumber || doc.id,
          date: r.createdAt?.toDate ? r.createdAt.toDate().toISOString() : null,
          supplierId: r.supplierId,
          supplierName: r.supplierName || '—',
          supplierInvoice: r.supplierInvoice || '—',
          purchaseId: r.purchaseId,
          returnedQuantity: r.lines?.reduce((s: number, l: any) => s + Number(l.quantity || 0), 0) || 0,
          totalReturnValue: rupees(returnVal),
          payableReduction: rupees(reduced),
          excessCredit: rupees(credit),
          creditApplied: rupees(applied),
          supplierCreditNoteRef: r.supplierCreditNoteRef || '',
          generalNote: r.generalNote || '',
          staff: r.staff || 'Store Staff',
          lines: r.lines || []
        });
      }

      // Get current total available supplier credit balance
      const accountsSnap = await db.collection('erp_supplierAccounts').get();
      let currentSupplierCreditsPaise = 0;
      accountsSnap.forEach(d => {
        currentSupplierCreditsPaise += paise(d.data().availableCredit || 0);
      });

      res.json({
        summary: {
          totalReturnValue: rupees(totalReturnPaise),
          payablesReduced: rupees(payablesReducedPaise),
          supplierCreditsCreated: rupees(creditsCreatedPaise),
          supplierRefundsRecorded: rupees(refundsRecordedPaise),
          currentAvailableCreditBalance: rupees(currentSupplierCreditsPaise),
          count: items.length
        },
        items
      });
    } catch (e) {
      fail(res, e);
    }
  });

  function shelfStock(product: DocumentData, sku: string) {
    const variants = Array.isArray(product.variants) ? product.variants : [];
    const target = variants.length ? variants.find((v: any) => v.sku === sku) : product.sku === sku || !product.sku ? product : null;
    if (!target) return { onHand: 0, reserved: 0, available: 0, found: false };
    const onHand = Number(target.stock ?? target.quantity ?? 0), reserved = Number(target.reserved ?? 0);
    return { onHand, reserved, available: Math.max(0, onHand - reserved), found: true };
  }

  // HOW MUCH OF A PURCHASE CAN STILL GO BACK (per line: not yet returned AND still unsold in stock)
  router.get('/purchases/:purchaseId/returnable', async (req, res) => {
    try {
      const db = firebase().db;
      const purchase = await db.collection('erp_purchases').doc(String(req.params.purchaseId)).get();
      if (!purchase.exists) reject('Original purchase not found.', 404);
      const p = purchase.data()!;
      const lines = Array.isArray(p.lines) ? p.lines : [];
      const ids = [...new Set(lines.map((l: any) => String(l.productId || '')).filter(Boolean))] as string[];
      const snaps = ids.length ? await db.getAll(...ids.map(id => db.collection('products').doc(id))) : [];
      const products = new Map(snaps.filter(s => s.exists).map(s => [s.id, s.data()!]));
      const returned = p.returnedQuantities || {};
      // Several lines of one purchase can share a SKU; they draw on the same shelf stock.
      const shelfLeft = new Map<string, number>();
      const items = lines.map((l: any, lineIndex: number) => {
        const purchased = Number(l.quantity || 0), alreadyReturned = Number(returned[lineIndex] || 0);
        const product = products.get(String(l.productId || ''));
        const shelf = product ? shelfStock(product, l.sku) : { onHand: 0, reserved: 0, available: 0, found: false };
        const key = `${l.productId}:${l.sku}`;
        const left = shelfLeft.get(key) ?? shelf.available;
        const returnable = Math.max(0, Math.min(purchased - alreadyReturned, left));
        shelfLeft.set(key, left - returnable);
        return {
          lineIndex, productId: l.productId, sku: l.sku, name: l.name || l.sku, unitCost: Number(l.unitCost || 0),
          purchased, alreadyReturned, inStock: shelf.onHand, reserved: shelf.reserved, returnable,
          blockedReason: !product ? 'Product no longer exists' : purchased - alreadyReturned <= 0 ? 'Already fully returned' : shelf.available <= 0 ? 'No unsold stock left' : ''
        };
      });
      res.json({
        purchase: { id: purchase.id, supplierId: p.supplierId, supplierName: p.supplierName || '', supplierInvoice: p.supplierInvoice || '', total: Number(p.total || 0), payable: Number(p.payable || 0), returnedAmount: Number(p.returnedAmount || 0) },
        items
      });
    } catch (e) {
      fail(res, e);
    }
  });

  // CREATE PURCHASE RETURN
  router.post('/purchases/return', async (req, res) => {
    const schema = z.object({
      requestId: z.string().min(12).max(128).regex(/^[\w.:-]+$/),
      purchaseId: z.string().min(1).max(128),
      supplierCreditNoteRef: z.string().trim().max(100).optional().default(''),
      generalNote: z.string().trim().max(500).optional().default(''),
      lines: z.array(z.object({
        lineIndex: z.number().int().min(0),
        productId: z.string().min(1),
        sku: z.string().min(1),
        quantity: z.number().int().min(1).max(100000),
        reason: z.enum(['damaged', 'wrong_item', 'excess_stock', 'quality_issue', 'other']),
        note: z.string().trim().max(300).optional().default('')
      })).min(1).max(50)
    }).strict();

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: parsed.error.issues[0]?.message || 'Invalid return details.' });
      return;
    }

    try {
      const db = firebase().db;
      const input = parsed.data;

      const result = await idempotent(db, 'purchase_return_v1', input.requestId, input, async (tx: Transaction) => {
        const purchaseRef = db.collection('erp_purchases').doc(input.purchaseId);
        const purchaseSnap = await tx.get(purchaseRef);
        if (!purchaseSnap.exists) reject('Original purchase not found.', 404);
        const purchase = purchaseSnap.data()!;

        const supplierId = String(purchase.supplierId || '');
        const supplierName = String(purchase.supplierName || '');
        const supplierInvoice = String(purchase.supplierInvoice || '');

        const purchaseLines = Array.isArray(purchase.lines) ? purchase.lines : [];
        const returnedQuantities = { ...(purchase.returnedQuantities || {}) };

        // Load products
        const productIds = [...new Set(input.lines.map(l => l.productId))];
        const productRefs = productIds.map(pid => db.collection('products').doc(pid));
        const productSnaps = await tx.getAll(...productRefs);
        const productMap = new Map<string, DocumentData>();
        productSnaps.forEach((snap, idx) => {
          if (!snap.exists) reject(`Product ${productIds[idx]} not found.`, 404);
          productMap.set(productIds[idx], snap.data()!);
        });

        let totalReturnPaise = 0;
        const movements: DocumentData[] = [];
        const processedLines: any[] = [];

        for (const line of input.lines) {
          const origLine = purchaseLines[line.lineIndex];
          if (!origLine) reject(`Invalid purchase line index ${line.lineIndex}.`, 422);
          if (String(origLine.productId) !== line.productId || String(origLine.sku) !== line.sku) reject('Returned item does not match the purchase line.', 422);

          const alreadyReturned = Number(returnedQuantities[line.lineIndex] || 0);
          const returnableQty = Number(origLine.quantity || 0) - alreadyReturned;
          if (line.quantity > returnableQty) {
            reject(`Return quantity for ${origLine.name || line.sku} exceeds remaining returnable quantity (${returnableQty}).`, 422);
          }

          // Only unsold stock can go back: what is on the shelf now, less units held for open orders.
          const product = productMap.get(line.productId)!;
          const { onHand: currentStock, available } = shelfStock(product, line.sku);
          if (line.quantity > available) {
            reject(`Only ${Math.max(0, available)} unsold unit(s) of ${origLine.name || line.sku} are in stock to return.`, 422);
          }

          const unitCost = Number(origLine.unitCost || 0);
          const lineTotalPaise = lineValuePaise(unitCost, line.quantity);
          totalReturnPaise += lineTotalPaise;

          // Deduct stock
          const changed = changeStock(product, line.sku, -line.quantity).product;
          productMap.set(line.productId, changed);

          movements.push({
            movementId: `pr_${hash(`${input.requestId}:${line.lineIndex}`).slice(0, 24)}`,
            productId: line.productId,
            sku: line.sku,
            deltaChange: -line.quantity,
            stockAfter: currentStock - line.quantity,
            reason: 'purchase_return',
            source: 'admin',
            purchaseId: input.purchaseId,
            supplierId,
            createdAt: FieldValue.serverTimestamp()
          });

          returnedQuantities[line.lineIndex] = alreadyReturned + line.quantity;

          processedLines.push({
            lineIndex: line.lineIndex,
            productId: line.productId,
            sku: line.sku,
            name: origLine.name || line.sku,
            quantity: line.quantity,
            unitCost,
            returnValue: lineTotalPaise / 100,
            reason: line.reason,
            note: line.note
          });
        }

        // Accounting: First reduce outstanding payable on this purchase
        const currentPayablePaise = paise(purchase.payable || 0);
        const payableReductionPaise = Math.min(totalReturnPaise, currentPayablePaise);
        const newPayablePaise = Math.max(0, currentPayablePaise - payableReductionPaise);
        const excessCreditPaise = Math.max(0, totalReturnPaise - payableReductionPaise);

        // Supplier account update
        const accountRef = db.collection('erp_supplierAccounts').doc(supplierId);
        const accountSnap = await tx.get(accountRef);
        const prevCreditPaise = paise(accountSnap.data()?.availableCredit || 0);
        const newCreditPaise = prevCreditPaise + excessCreditPaise;

        tx.set(accountRef, {
          supplierId,
          supplierName,
          availableCredit: newCreditPaise / 100,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });

        // Update purchase
        tx.update(purchaseRef, {
          payable: newPayablePaise / 100,
          returnedQuantities,
          returnedAmount: (paise(purchase.returnedAmount || 0) + totalReturnPaise) / 100,
          updatedAt: FieldValue.serverTimestamp()
        });

        // Update products
        for (const [pid, pdata] of productMap.entries()) {
          tx.update(db.collection('products').doc(pid), {
            ...pdata,
            updatedAt: FieldValue.serverTimestamp()
          });
        }

        // Record stock movements
        for (const m of movements) {
          tx.create(db.collection('stockMovements').doc(m.movementId), m);
        }

        // Sequence for return number
        const fy = fiscalYear();
        const returnNumber = `BOG-PR-${fy}-${hash(input.requestId).slice(0, 8).toUpperCase()}`;
        const returnId = `PR-${hash(input.requestId).slice(0, 24)}`;

        // Record return in erp_supplierReturns
        tx.create(db.collection('erp_supplierReturns').doc(returnId), {
          id: returnId,
          returnNumber,
          purchaseId: input.purchaseId,
          supplierId,
          supplierName,
          supplierInvoice,
          lines: processedLines,
          totalReturnValue: totalReturnPaise / 100,
          payableReduction: payableReductionPaise / 100,
          excessCredit: excessCreditPaise / 100,
          supplierCreditNoteRef: input.supplierCreditNoteRef,
          generalNote: input.generalNote,
          staff: res.locals.owner?.name || res.locals.owner?.uid || 'Store Staff',
          createdAt: FieldValue.serverTimestamp()
        });

        return {
          returnId,
          returnNumber,
          totalReturnValue: totalReturnPaise / 100,
          payableReduction: payableReductionPaise / 100,
          excessCredit: excessCreditPaise / 100,
          newPayable: newPayablePaise / 100
        };
      });

      res.status(201).json(result);
    } catch (e) {
      fail(res, e);
    }
  });

  // APPLY SUPPLIER CREDIT TO ANOTHER PURCHASE
  router.post('/purchases/return/apply-credit', async (req, res) => {
    const schema = z.object({
      requestId: z.string().min(12).max(128).regex(/^[\w.:-]+$/),
      supplierId: z.string().min(1),
      targetPurchaseId: z.string().min(1),
      amount: z.number().finite().min(0.01).max(10000000)
    }).strict();

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: parsed.error.issues[0]?.message || 'Invalid credit application.' });
      return;
    }

    try {
      const db = firebase().db;
      const input = parsed.data;

      const result = await idempotent(db, 'supplier_credit_apply', input.requestId, input, async (tx: Transaction) => {
        const accountRef = db.collection('erp_supplierAccounts').doc(input.supplierId);
        const purchaseRef = db.collection('erp_purchases').doc(input.targetPurchaseId);

        const [accountSnap, purchaseSnap] = await tx.getAll(accountRef, purchaseRef);
        if (!accountSnap.exists) reject('Supplier account not found.', 404);
        if (!purchaseSnap.exists) reject('Target purchase not found.', 404);

        const applyPaise = paise(input.amount);
        const availablePaise = paise(accountSnap.data()?.availableCredit || 0);
        const payablePaise = paise(purchaseSnap.data()?.payable || 0);

        if (applyPaise > availablePaise) reject('Applied amount exceeds available supplier credit.', 422);
        if (applyPaise > payablePaise) reject('Applied amount exceeds outstanding purchase payable.', 422);

        tx.update(accountRef, {
          availableCredit: (availablePaise - applyPaise) / 100,
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.update(purchaseRef, {
          payable: (payablePaise - applyPaise) / 100,
          creditsApplied: (paise(purchaseSnap.data()?.creditsApplied || 0) + applyPaise) / 100,
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.create(db.collection('erp_supplierCreditUsage').doc(hash(input.requestId)), {
          supplierId: input.supplierId,
          purchaseId: input.targetPurchaseId,
          amount: input.amount,
          action: 'credit_applied_to_purchase',
          createdAt: FieldValue.serverTimestamp()
        });

        return { applied: true, remainingCredit: (availablePaise - applyPaise) / 100 };
      });

      res.json(result);
    } catch (e) {
      fail(res, e);
    }
  });

  // RECORD REFUND RECEIVED FROM SUPPLIER
  router.post('/purchases/return/refund', async (req, res) => {
    const schema = z.object({
      requestId: z.string().min(12).max(128).regex(/^[\w.:-]+$/),
      supplierId: z.string().min(1),
      amount: z.number().finite().min(0.01).max(10000000),
      method: z.enum(['cash', 'upi', 'card', 'bank']),
      reference: z.string().trim().min(1).max(100),
      note: z.string().trim().max(300).optional().default('')
    }).strict();

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: parsed.error.issues[0]?.message || 'Invalid refund details.' });
      return;
    }

    try {
      const db = firebase().db;
      const input = parsed.data;

      const result = await idempotent(db, 'supplier_refund', input.requestId, input, async (tx: Transaction) => {
        const accountRef = db.collection('erp_supplierAccounts').doc(input.supplierId);
        const accountSnap = await tx.get(accountRef);
        if (!accountSnap.exists) reject('Supplier account not found.', 404);

        const refundPaise = paise(input.amount);
        const availablePaise = paise(accountSnap.data()?.availableCredit || 0);

        if (refundPaise > availablePaise) reject('Refund amount exceeds available supplier credit.', 422);

        tx.update(accountRef, {
          availableCredit: (availablePaise - refundPaise) / 100,
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.create(db.collection('erp_supplierRefunds').doc(hash(input.requestId)), {
          supplierId: input.supplierId,
          amount: input.amount,
          method: input.method,
          reference: input.reference,
          note: input.note,
          createdAt: FieldValue.serverTimestamp()
        });

        return { recorded: true, remainingCredit: (availablePaise - refundPaise) / 100 };
      });

      res.json(result);
    } catch (e) {
      fail(res, e);
    }
  });
}
