import { Router } from 'express';
import { isCancelledOrder } from '../shared/orderVisibility.js';
import { type DocumentData } from 'firebase-admin/firestore';
import { firebase } from './firebase.js';
import { customerKey } from './customerIdentity.js';
import { shopDate } from '../shared/customers.js';
import { stockValue, stockValueRows } from '../shared/stockGst.js';

import { paise, rupees, reject, fail, range } from './reportHelpers.js';

import { mergeCosts, readAllCosts } from './productCosts.js';
import { readCustomerProfileDocs } from './customerProfiles.js';
import { registerPurchaseReturnRoutes } from './purchaseReturns.js';
import { readCreditBook } from './creditLedger.js';
export const reportsRouter = Router();

reportsRouter.get('/reports/stock-gst', async (_req, res) => {
  try {
    const db = firebase().db;
    const [products, costs] = await Promise.all([db.collection('products').get(), readAllCosts(db)]);
    const rows = stockValueRows(products.docs.map(doc => ({ id: doc.id, ...mergeCosts(doc.data(), costs.get(doc.id)) })));
    const items = rows.filter(row => row.gstPercent > 0 && row.quantity > 0);
    const sum = (key: 'quantity' | 'baseValue' | 'gstValue' | 'totalValue') => Math.round(rows.reduce((total, row) => total + row[key], 0) * 100) / 100;
    res.json({ checkedAt: new Date().toISOString(), summary: {
      products: new Set(rows.map(row => row.productId)).size,
      gstProducts: new Set(items.map(row => row.productId)).size,
      units: sum('quantity'), baseValue: sum('baseValue'), gstValue: sum('gstValue'), totalValue: sum('totalValue')
    }, items });
  } catch { res.status(503).json({ error: 'Stock GST report is unavailable.' }); }
});

// -------------------------------------------------------------------------
// DASHBOARD UNIFIED SUMMARY & TODAY'S TASKS
// -------------------------------------------------------------------------
reportsRouter.get('/reports/dashboard-summary', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end, from, to } = range(req.query.from, req.query.to);
    const channel = String(req.query.channel || '').toLowerCase(); // 'pos', 'website', or ''
    const today = shopDate();

    // Concurrently fetch period transactions and standing balances
    const [
      ordersSnap,
      returnsSnap,
      expensesSnap,
      purchasesSnap,
      customerLedgerSnap,
      supplierRefundsSnap,
      customerRefundsSnap,
      creditBook,
      allPurchasesSnap,
      productsSnap,
      productCosts,
      pendingRefundsSnap,
      customerProfilesSnap
    ] = await Promise.all([
      db.collection('orders').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_returns').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_expenses').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_purchases').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      // Filter kind in memory so a fresh store does not need a composite index
      // before the daily dashboard can load.
      db.collection('erp_customerLedger').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_supplierRefunds').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_refunds').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      readCreditBook(db),
      db.collection('erp_purchases').where('payable', '>', 0).get(),
      db.collection('products').get(),
      readAllCosts(db),
      db.collection('erp_returns').where('refundStatus', '==', 'review_required').get(),
      readCustomerProfileDocs(db)
    ]);

    // 1. Process Orders in period
    let grossSalesPaise = 0;
    let discountsPaise = 0;
    let taxesPaise = 0;
    let orderCogsPaise = 0;
    let hasIncompleteCost = false;
    let salesCollectionsPaise = 0;
    let posSalesPaise = 0;
    let posCount = 0;
    let webSalesPaise = 0;
    let webCount = 0;
    const pendingOrdersList: any[] = [];

    for (const doc of ordersSnap.docs) {
      const o = doc.data();
      const status = String(o.status || '').toLowerCase();
      if (isCancelledOrder(o)) continue;

      if (['pending', 'processing', 'unconfirmed'].includes(status)) {
        pendingOrdersList.push({
          id: doc.id,
          customer: o.customerName || 'Walk-in',
          total: Number(o.totalAmount || o.total || 0),
          status: o.status || 'Pending',
          date: o.createdAt?.toDate ? o.createdAt.toDate().toISOString() : null
        });
      }

      const isPos = o.createdBy === 'admin-pos' || String(o.channel).toLowerCase() === 'pos' || /^(POS|EX)-/.test(doc.id);
      const orderChannel = isPos ? 'pos' : 'website';
      if (channel && orderChannel !== channel) continue;

      const subtotal = paise(o.subtotal ?? o.totalAmount ?? 0);
      const discount = paise(o.discount ?? 0);
      const total = paise(o.totalAmount ?? o.total ?? 0);
      const tax = paise(o.tax ?? 0);

      grossSalesPaise += subtotal > 0 ? subtotal : total;
      discountsPaise += discount;
      taxesPaise += tax;

      if (isPos) {
        posSalesPaise += total;
        posCount++;
      } else {
        webSalesPaise += total;
        webCount++;
      }

      // Calculate COGS
      const items = Array.isArray(o.items) ? o.items : [];
      for (const item of items) {
        const qty = Number(item.quantity || 1);
        if (item.costKnown === true && typeof item.unitCost === 'number') {
          orderCogsPaise += paise(item.unitCost) * qty;
        } else if (item.costPrice !== undefined && typeof item.costPrice === 'number' && item.costPrice > 0) {
          orderCogsPaise += paise(item.costPrice) * qty;
        } else {
          hasIncompleteCost = true;
        }
      }

      // Payments collected on orders
      if (Array.isArray(o.payments) && o.payments.length > 0) {
        for (const p of o.payments) {
          if (['cash', 'upi', 'card'].includes(String(p.method).toLowerCase())) {
            salesCollectionsPaise += paise(p.amount || 0);
          }
        }
      } else if (o.paymentMethod !== 'credit') {
        const creditAmt = paise(o.creditAmount || 0);
        salesCollectionsPaise += Math.max(0, total - creditAmt);
      }
    }

    // 2. Returns in period
    let customerReturnsPaise = 0;
    let returnCostReversedPaise = 0;
    for (const doc of returnsSnap.docs) {
      const r = doc.data();
      customerReturnsPaise += paise(r.total || 0);
      const lines = Array.isArray(r.lines) ? r.lines : [];
      for (const l of lines) {
        if (l.restock !== false) {
          const cost = paise(l.unitCost || l.costPrice || 0);
          returnCostReversedPaise += cost * Number(l.quantity || 1);
        }
      }
    }

    const netSalesPaise = Math.max(0, grossSalesPaise - discountsPaise - customerReturnsPaise);
    const netCogsPaise = Math.max(0, orderCogsPaise - returnCostReversedPaise);
    const grossProfitPaise = netSalesPaise - netCogsPaise;
    const grossMarginPercent = netSalesPaise > 0 ? (grossProfitPaise / netSalesPaise) * 100 : 0;

    // 3. Money Received
    let udharRepaidPaise = 0;
    for (const doc of customerLedgerSnap.docs) {
      const l = doc.data();
      if (l.kind !== 'payment') continue;
      udharRepaidPaise += -paise(l.creditDelta || 0);
    }

    let supplierRefundsPaise = 0;
    for (const doc of supplierRefundsSnap.docs) {
      supplierRefundsPaise += paise(doc.data().amount || 0);
    }

    let customerRefundsPaise = 0;
    for (const doc of customerRefundsSnap.docs) {
      customerRefundsPaise += paise(doc.data().amount || 0);
    }

    const totalMoneyReceivedPaise = salesCollectionsPaise + udharRepaidPaise + supplierRefundsPaise - customerRefundsPaise;

    // 4. Purchases received in period
    let purchasesReceivedPaise = 0;
    for (const doc of purchasesSnap.docs) {
      purchasesReceivedPaise += paise(doc.data().total || 0);
    }

    // 5. Expenses in period
    let operatingExpensesPaise = 0;
    let ownerWithdrawalsPaise = 0;
    for (const doc of expensesSnap.docs) {
      const e = doc.data();
      if (e.category === 'withdrawal') ownerWithdrawalsPaise += paise(e.amount || 0);
      else operatingExpensesPaise += paise(e.amount || 0);
    }

    // 6. Current Balances
    let customerOutstandingPaise = 0;
    const overdueUdharTasks: any[] = [];
    const dueTodayUdharTasks: any[] = [];

    for (const acc of creditBook) {
      const bal = paise(acc.summary.balance);
      if (bal > 0) customerOutstandingPaise += bal;

      const debts = acc.summary.debts;
      let custOverdue = 0;
      let custDueToday = 0;

      for (const d of debts) {
        const rem = paise(d.remaining || 0);
        if (rem <= 0) continue;
        if (d.dueDate && d.dueDate < today) custOverdue += rem;
        else if (d.dueDate && d.dueDate === today) custDueToday += rem;
      }

      if (custOverdue > 0) {
        overdueUdharTasks.push({
          customerKey: acc.customerKey,
          name: acc.name || 'Customer',
          phone: acc.phone || '',
          amount: rupees(custOverdue),
          totalBalance: rupees(bal)
        });
      }
      if (custDueToday > 0) {
        dueTodayUdharTasks.push({
          customerKey: acc.customerKey,
          name: acc.name || 'Customer',
          phone: acc.phone || '',
          amount: rupees(custDueToday),
          totalBalance: rupees(bal)
        });
      }
    }

    let supplierPayablePaise = 0;
    const supplierPaymentTasks: any[] = [];
    for (const doc of allPurchasesSnap.docs) {
      const p = doc.data();
      const pay = paise(p.payable || 0);
      if (pay > 0) {
        supplierPayablePaise += pay;
        supplierPaymentTasks.push({
          purchaseId: doc.id,
          supplierName: p.supplierName || 'Supplier',
          supplierInvoice: p.supplierInvoice || doc.id,
          payable: rupees(pay),
          date: p.createdAt?.toDate ? p.createdAt.toDate().toISOString() : null
        });
      }
    }

    // 7. Inventory Summary
    let totalStockUnits = 0;
    let stockCostTotalPaise = 0;
    let stockRetailTotalPaise = 0;
    let stockGstTotalPaise = 0;
    let productCount = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;
    const lowStockItems: any[] = [];

    for (const doc of productsSnap.docs) {
      const p = mergeCosts(doc.data(), productCosts.get(doc.id));
      if (p.isDeleted === true) continue;
      const pName = p.name || 'Product';
      const pSku = p.sku || doc.id;
      const lower = `${doc.id} ${pName} ${pSku}`.toLowerCase();
      if (lower.includes('demo') || lower.includes('sample')) continue;
      productCount++;
      const gstPercent = p.gstEnabled === true ? Number(p.gstPercent || 0) : 0;

      if (Array.isArray(p.variants) && p.variants.length > 0) {
        for (const v of p.variants) {
          const stk = Math.max(0, Number(v.stock ?? v.onHand ?? 0) - Number(v.reserved ?? 0));
          const cost = Number(v.costPrice ?? p.costPrice ?? 0);
          totalStockUnits += stk;
          stockCostTotalPaise += Math.round(stk * cost * 100);
          const value = stockValue(stk, cost, gstPercent);
          stockRetailTotalPaise += paise(value.baseValue);
          stockGstTotalPaise += paise(value.gstValue);
          if (stk <= 0) {
            outOfStockCount++;
            if (lowStockItems.length < 15) {
              lowStockItems.push({ id: doc.id, name: pName, sku: v.sku, available: stk, status: 'Out of stock' });
            }
          } else if (stk <= 5) {
            lowStockCount++;
            if (lowStockItems.length < 15) {
              lowStockItems.push({ id: doc.id, name: pName, sku: v.sku, available: stk, status: 'Low stock' });
            }
          }
        }
      } else {
        const stk = Math.max(0, Number(p.stock ?? p.onHand ?? 0) - Number(p.reserved ?? 0));
        const cost = Number(p.costPrice || 0);
        totalStockUnits += stk;
        stockCostTotalPaise += Math.round(stk * cost * 100);
        const value = stockValue(stk, cost, gstPercent);
        stockRetailTotalPaise += paise(value.baseValue);
        stockGstTotalPaise += paise(value.gstValue);
        if (stk <= 0) {
          outOfStockCount++;
          if (lowStockItems.length < 15) {
            lowStockItems.push({ id: doc.id, name: pName, sku: pSku, available: stk, status: 'Out of stock' });
          }
        } else if (stk <= 5) {
          lowStockCount++;
          if (lowStockItems.length < 15) {
            lowStockItems.push({ id: doc.id, name: pName, sku: pSku, available: stk, status: 'Low stock' });
          }
        }
      }
    }

    // 8. Birthdays Today
    const birthdaysToday: any[] = [];
    const todayMMDD = today.slice(5);
    for (const doc of customerProfilesSnap.docs) {
      const c = doc.data();
      if (c.dateOfBirth && String(c.dateOfBirth).slice(5) === todayMMDD) {
        birthdaysToday.push({
          name: c.name || 'Customer',
          phone: c.phone || '',
          dateOfBirth: c.dateOfBirth,
          birthdayOffersOptIn: c.birthdayOffersOptIn === true
        });
      }
    }

    // 9. Pending refunds
    const pendingRefunds = pendingRefundsSnap.docs.map(d => {
      const r = d.data();
      return {
        returnId: d.id,
        orderId: r.orderId,
        amount: rupees(paise(r.refundAmountToReview || 0) - paise(r.refundedAmount || 0))
      };
    });

    res.json({
      period: { from, to, channel },
      checkedAt: new Date().toISOString(),
      summary: {
        grossSales: rupees(grossSalesPaise),
        discounts: rupees(discountsPaise),
        customerReturns: rupees(customerReturnsPaise),
        netSales: rupees(netSalesPaise),
        taxCollected: rupees(taxesPaise),
        cogs: rupees(netCogsPaise),
        grossProfit: rupees(grossProfitPaise),
        grossMarginPercent: Math.round(grossMarginPercent * 10) / 10,
        hasIncompleteCost,
        moneyReceived: rupees(totalMoneyReceivedPaise),
        customerOutstanding: rupees(customerOutstandingPaise),
        purchasesReceived: rupees(purchasesReceivedPaise),
        supplierPayable: rupees(supplierPayablePaise),
        operatingExpenses: rupees(operatingExpensesPaise),
        ownerWithdrawals: rupees(ownerWithdrawalsPaise)
      },
      inventory: {
        availableUnits: totalStockUnits,
        productCount,
        stockCostValue: rupees(stockCostTotalPaise),
        stockRetailValue: rupees(stockRetailTotalPaise),
        stockGstValue: rupees(stockGstTotalPaise),
        stockTotalWithGst: rupees(stockRetailTotalPaise + stockGstTotalPaise),
        lowStockCount,
        outOfStockCount,
        lowStockItems
      },
      channelBreakdown: {
        pos: { sales: rupees(posSalesPaise), count: posCount },
        website: { sales: rupees(webSalesPaise), count: webCount }
      },
      tasks: {
        overdueUdhar: overdueUdharTasks,
        dueTodayUdhar: dueTodayUdharTasks,
        supplierPaymentsDue: supplierPaymentTasks.slice(0, 10),
        pendingOrders: pendingOrdersList.slice(0, 10),
        pendingRefunds: pendingRefunds.slice(0, 10),
        birthdaysToday: birthdaysToday.slice(0, 50),
        lowStock: lowStockItems.slice(0, 10)
      }
    });
  } catch (e) {
    fail(res, e);
  }
});

// -------------------------------------------------------------------------
// 1. SALES REPORT
// -------------------------------------------------------------------------
reportsRouter.get('/reports/sales', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);
    const channel = String(req.query.channel || '').toLowerCase(); // 'pos', 'website', or ''
    const payment = String(req.query.payment || '').toLowerCase(); // 'cash', 'upi', 'card', 'credit', or ''
    const search = String(req.query.q || '').toLowerCase().trim();

    const [orderSnaps, invoiceSnaps, returnSnaps] = await Promise.all([
      db.collection('orders').where('createdAt', '>=', start).where('createdAt', '<', end).orderBy('createdAt', 'desc').get(),
      db.collection('erp_invoices').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_returns').where('createdAt', '>=', start).where('createdAt', '<', end).get()
    ]);

    const invoicesByOrder = new Map(invoiceSnaps.docs.map(d => [d.data().orderId, { id: d.id, ...d.data() }]));
    const returnsByOrder = new Map<string, number>();
    for (const r of returnSnaps.docs) {
      const data = r.data();
      returnsByOrder.set(data.orderId, (returnsByOrder.get(data.orderId) || 0) + paise(data.total || 0));
    }

    let grossPaise = 0;
    let discountPaise = 0;
    let returnedPaise = 0;
    let netPaise = 0;
    let settledPaise = 0;
    let receivablePaise = 0;

    const items: any[] = [];

    for (const doc of orderSnaps.docs) {
      const order = doc.data();
      const invoice = invoicesByOrder.get(doc.id);
      const isPos = order.createdBy === 'admin-pos' || (invoice as any)?.channel === 'POS';
      const orderChannel = isPos ? 'POS' : 'Website';

      if (channel && orderChannel.toLowerCase() !== channel) continue;
      if (payment && String(order.paymentMethod || '').toLowerCase() !== payment) continue;

      const customerName = order.customerName || order.shippingAddress?.fullName || 'Walk-in';
      const customerPhone = order.customerPhone || order.shippingAddress?.phone || '';
      const invoiceId = invoice?.id || doc.id;

      if (search) {
        const text = `${invoiceId} ${customerName} ${customerPhone}`.toLowerCase();
        if (!text.includes(search)) continue;
      }

      const orderSubtotal = paise(order.subtotal ?? order.totalAmount ?? 0);
      const orderDiscount = paise(order.discount ?? 0);
      const orderTotal = paise(order.totalAmount ?? order.total ?? 0);
      const orderReturned = returnsByOrder.get(doc.id) || paise(order.returnedAmount || 0);

      const creditAmt = paise(order.creditAmount || (order.paymentMethod === 'credit' ? order.totalAmount : 0));
      const paidAmt = Math.max(0, orderTotal - creditAmt);

      grossPaise += orderSubtotal > 0 ? orderSubtotal : orderTotal;
      discountPaise += orderDiscount;
      returnedPaise += orderReturned;
      netPaise += Math.max(0, orderTotal - orderReturned);
      settledPaise += paidAmt;
      receivablePaise += creditAmt;

      items.push({
        id: doc.id,
        invoiceId,
        date: order.createdAt?.toDate ? order.createdAt.toDate().toISOString() : null,
        customerName,
        customerPhone,
        channel: orderChannel,
        paymentMethod: order.paymentMethod || 'cash',
        grossAmount: rupees(orderSubtotal > 0 ? orderSubtotal : orderTotal),
        discount: rupees(orderDiscount),
        netAmount: rupees(orderTotal),
        returnedAmount: rupees(orderReturned),
        settledAmount: rupees(paidAmt),
        balanceAmount: rupees(creditAmt),
        status: order.status || 'Delivered',
        paymentStatus: order.paymentStatus || (creditAmt > 0 ? 'Credit' : 'Paid'),
        items: order.items || []
      });
    }

    res.json({
      summary: {
        grossSales: rupees(grossPaise),
        discounts: rupees(discountPaise),
        customerReturns: rupees(returnedPaise),
        netSales: rupees(netPaise),
        amountSettled: rupees(settledPaise),
        remainingReceivable: rupees(receivablePaise),
        count: items.length
      },
      items
    });
  } catch (e) {
    fail(res, e);
  }
});

// -------------------------------------------------------------------------
// 2. PURCHASES REPORT
// -------------------------------------------------------------------------
reportsRouter.get('/reports/purchases', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);
    const supplierId = String(req.query.supplierId || '').trim();
    const search = String(req.query.q || '').toLowerCase().trim();

    const [purchasesSnaps, returnsSnaps] = await Promise.all([
      db.collection('erp_purchases').where('createdAt', '>=', start).where('createdAt', '<', end).orderBy('createdAt', 'desc').get(),
      db.collection('erp_supplierReturns').where('createdAt', '>=', start).where('createdAt', '<', end).get()
    ]);

    const returnsByPurchase = new Map<string, number>();
    for (const r of returnsSnaps.docs) {
      const data = r.data();
      returnsByPurchase.set(data.purchaseId, (returnsByPurchase.get(data.purchaseId) || 0) + paise(data.totalReturnValue || 0));
    }

    let receivedPaise = 0;
    let returnsPaise = 0;
    let paymentsPaise = 0;
    let creditsAppliedPaise = 0;
    let payablePaise = 0;

    const items: any[] = [];

    for (const doc of purchasesSnaps.docs) {
      const p = doc.data();
      if (supplierId && p.supplierId !== supplierId) continue;

      if (search) {
        const text = `${p.supplierName || ''} ${p.supplierInvoice || ''} ${doc.id}`.toLowerCase();
        if (!text.includes(search)) continue;
      }

      const total = paise(p.total || 0);
      const paid = paise(p.amountPaid || 0);
      const payable = paise(p.payable || 0);
      const returned = returnsByPurchase.get(doc.id) || paise(p.returnedAmount || 0);
      const creditsApplied = paise(p.creditsApplied || 0);

      receivedPaise += total;
      returnsPaise += returned;
      paymentsPaise += paid;
      creditsAppliedPaise += creditsApplied;
      payablePaise += payable;

      items.push({
        id: doc.id,
        date: p.createdAt?.toDate ? p.createdAt.toDate().toISOString() : null,
        supplierId: p.supplierId,
        supplierName: p.supplierName || '—',
        supplierInvoice: p.supplierInvoice || '—',
        total: rupees(total),
        amountPaid: rupees(paid),
        payable: rupees(payable),
        returnedAmount: rupees(returned),
        creditsApplied: rupees(creditsApplied),
        netPurchaseValue: rupees(Math.max(0, total - returned)),
        status: p.status || 'received',
        lines: p.lines || []
      });
    }

    res.json({
      summary: {
        receivedPurchaseValue: rupees(receivedPaise),
        supplierPurchaseReturns: rupees(returnsPaise),
        netPurchaseValue: rupees(Math.max(0, receivedPaise - returnsPaise)),
        paymentsAllocated: rupees(paymentsPaise),
        creditsApplied: rupees(creditsAppliedPaise),
        remainingPayable: rupees(payablePaise),
        count: items.length
      },
      items
    });
  } catch (e) {
    fail(res, e);
  }
});

// -------------------------------------------------------------------------
// 3. CUSTOMER RETURNS REPORT
// -------------------------------------------------------------------------
reportsRouter.get('/reports/customer-returns', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);
    const search = String(req.query.q || '').toLowerCase().trim();

    const [returnsSnaps, creditNotesSnaps] = await Promise.all([
      db.collection('erp_returns').where('createdAt', '>=', start).where('createdAt', '<', end).orderBy('createdAt', 'desc').get(),
      db.collection('erp_creditNotes').where('createdAt', '>=', start).where('createdAt', '<', end).get()
    ]);

    const cnByReturn = new Map(creditNotesSnaps.docs.map(d => [d.data().returnId, d.id]));

    let totalReturnsPaise = 0;
    let creditCancelledPaise = 0;
    let refundedPaise = 0;
    let pendingRefundPaise = 0;

    const items: any[] = [];

    for (const doc of returnsSnaps.docs) {
      const r = doc.data();
      const creditNoteId = r.creditNoteId || cnByReturn.get(doc.id) || '—';

      if (search) {
        const text = `${doc.id} ${r.orderId} ${creditNoteId} ${r.reason || ''}`.toLowerCase();
        if (!text.includes(search)) continue;
      }

      const total = paise(r.total || 0);
      const creditCancelled = paise(r.creditCancelled || 0);
      const refunded = paise(r.refundedAmount || 0);
      const refundToReview = paise(r.refundAmountToReview || 0);

      totalReturnsPaise += total;
      creditCancelledPaise += creditCancelled;
      refundedPaise += refunded;
      pendingRefundPaise += Math.max(0, refundToReview - refunded);

      items.push({
        id: doc.id,
        orderId: r.orderId,
        creditNoteId,
        date: r.createdAt?.toDate ? r.createdAt.toDate().toISOString() : null,
        reason: r.reason || 'General Return',
        total: rupees(total),
        creditCancelled: rupees(creditCancelled),
        refundedAmount: rupees(refunded),
        pendingRefund: rupees(Math.max(0, refundToReview - refunded)),
        refundStatus: r.refundStatus || 'not_required',
        lines: r.lines || []
      });
    }

    res.json({
      summary: {
        totalReturnsValue: rupees(totalReturnsPaise),
        creditCancelled: rupees(creditCancelledPaise),
        refundsPaid: rupees(refundedPaise),
        pendingRefunds: rupees(pendingRefundPaise),
        count: items.length
      },
      items
    });
  } catch (e) {
    fail(res, e);
  }
});

// 4. Supplier purchase returns live in purchaseReturns.ts (registered here to keep route order).
registerPurchaseReturnRoutes(reportsRouter);

// -------------------------------------------------------------------------
// 5. PROFIT & LOSS REPORT
// -------------------------------------------------------------------------
reportsRouter.get('/reports/profit-loss', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);

    const [orderSnaps, returnSnaps, expenseSnaps] = await Promise.all([
      db.collection('orders').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_returns').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_expenses').where('createdAt', '>=', start).where('createdAt', '<', end).get()
    ]);

    let grossSalesPaise = 0;
    let discountsPaise = 0;
    let cogsPaise = 0;
    let knownLines = 0;
    let unknownLines = 0;
    let totalLines = 0;

    for (const doc of orderSnaps.docs) {
      const o = doc.data();
      const status = String(o.status || '').toLowerCase();
      if (status === 'cancelled') continue;

      const items = Array.isArray(o.items) ? o.items : [];
      const orderSubtotal = paise(o.subtotal ?? o.totalAmount ?? 0);
      const orderDiscount = paise(o.discount ?? 0);

      grossSalesPaise += orderSubtotal;
      discountsPaise += orderDiscount;

      for (const item of items) {
        totalLines++;
        if (item.costKnown === true && typeof item.unitCost === 'number') {
          knownLines++;
          cogsPaise += paise(item.unitCost) * Number(item.quantity || 1);
        } else if (item.costPrice !== undefined && typeof item.costPrice === 'number' && item.costPrice > 0) {
          knownLines++;
          cogsPaise += paise(item.costPrice) * Number(item.quantity || 1);
        } else {
          unknownLines++;
        }
      }
    }

    let customerReturnsPaise = 0;
    let returnCostReversedPaise = 0;
    let damagedWriteOffPaise = 0;

    for (const r of returnSnaps.docs) {
      const data = r.data();
      customerReturnsPaise += paise(data.total || 0);

      // Lines restocked vs damaged
      const lines = Array.isArray(data.lines) ? data.lines : [];
      for (const line of lines) {
        const itemCost = paise(line.unitCost || line.costPrice || 0);
        if (line.restock === false) {
          damagedWriteOffPaise += itemCost * Number(line.quantity || 1);
        } else {
          returnCostReversedPaise += itemCost * Number(line.quantity || 1);
        }
      }
    }

    // Net COGS = COGS - Restocked Cost Reversals
    const netCogsPaise = Math.max(0, cogsPaise - returnCostReversedPaise);
    const netRevenuePaise = Math.max(0, grossSalesPaise - discountsPaise - customerReturnsPaise);
    const grossProfitPaise = netRevenuePaise - netCogsPaise;
    const grossMarginPercent = netRevenuePaise > 0 ? (grossProfitPaise / netRevenuePaise) * 100 : 0;

    // Operating expenses (category === 'expense' only; 'withdrawal' excluded from OPEX!)
    let operatingExpensesPaise = 0;
    let ownerWithdrawalsPaise = 0;

    for (const doc of expenseSnaps.docs) {
      const e = doc.data();
      if (e.category === 'withdrawal') {
        ownerWithdrawalsPaise += paise(e.amount || 0);
      } else {
        operatingExpensesPaise += paise(e.amount || 0);
      }
    }

    const resultAfterExpensesPaise = grossProfitPaise - operatingExpensesPaise - damagedWriteOffPaise;
    const completenessPercent = totalLines > 0 ? Math.round((knownLines / totalLines) * 1000) / 10 : 100;

    res.json({
      figures: {
        grossSales: rupees(grossSalesPaise),
        discounts: rupees(discountsPaise),
        customerReturns: rupees(customerReturnsPaise),
        netRevenue: rupees(netRevenuePaise),
        cogs: rupees(netCogsPaise),
        grossProfit: rupees(grossProfitPaise),
        grossMarginPercent: Math.round(grossMarginPercent * 100) / 100,
        operatingExpenses: rupees(operatingExpensesPaise),
        damagedWriteOffs: rupees(damagedWriteOffPaise),
        resultAfterRecordedExpenses: rupees(resultAfterExpensesPaise),
        ownerWithdrawals: rupees(ownerWithdrawalsPaise)
      },
      completeness: {
        totalLines,
        knownLines,
        unknownLines,
        completenessPercent,
        isComplete: unknownLines === 0
      }
    });
  } catch (e) {
    fail(res, e);
  }
});

// -------------------------------------------------------------------------
// 6. BILL-WISE PROFIT REPORT
// -------------------------------------------------------------------------
reportsRouter.get('/reports/bill-profit', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);
    const view = String(req.query.view || 'lifetime').toLowerCase(); // 'lifetime' or 'period'
    const search = String(req.query.q || '').toLowerCase().trim();

    const [orderSnaps, invoiceSnaps, returnSnaps] = await Promise.all([
      db.collection('orders').where('createdAt', '>=', start).where('createdAt', '<', end).orderBy('createdAt', 'desc').get(),
      db.collection('erp_invoices').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_returns').where('createdAt', '>=', start).where('createdAt', '<', end).get()
    ]);

    const invoicesByOrder = new Map(invoiceSnaps.docs.map(d => [d.data().orderId, d.id]));
    const returnsByOrder = new Map<string, number>();
    for (const r of returnSnaps.docs) {
      const data = r.data();
      returnsByOrder.set(data.orderId, (returnsByOrder.get(data.orderId) || 0) + paise(data.total || 0));
    }

    let totalRevenuePaise = 0;
    let totalCogsPaise = 0;
    let totalGrossProfitPaise = 0;
    let billsWithFullCost = 0;

    const items: any[] = [];

    for (const doc of orderSnaps.docs) {
      const o = doc.data();
      const invoiceId = invoicesByOrder.get(doc.id) || doc.id;
      const customer = o.customerName || 'Walk-in';

      if (search && !`${invoiceId} ${customer}`.toLowerCase().includes(search)) continue;

      const subtotal = paise(o.subtotal ?? o.totalAmount ?? 0);
      const discount = paise(o.discount ?? 0);
      const returned = returnsByOrder.get(doc.id) || paise(o.returnedAmount || 0);
      const net = Math.max(0, subtotal - discount - returned);

      const lines = Array.isArray(o.items) ? o.items : [];
      let billCogs = 0;
      let hasMissingCost = false;

      for (const line of lines) {
        if (line.costKnown === true && typeof line.unitCost === 'number') {
          billCogs += paise(line.unitCost) * Number(line.quantity || 1);
        } else if (line.costPrice !== undefined && typeof line.costPrice === 'number' && line.costPrice > 0) {
          billCogs += paise(line.costPrice) * Number(line.quantity || 1);
        } else {
          hasMissingCost = true;
        }
      }

      if (!hasMissingCost) billsWithFullCost++;

      const grossProfit = net - billCogs;
      const margin = net > 0 ? (grossProfit / net) * 100 : 0;

      totalRevenuePaise += net;
      totalCogsPaise += billCogs;
      totalGrossProfitPaise += grossProfit;

      items.push({
        orderId: doc.id,
        invoiceId,
        date: o.createdAt?.toDate ? o.createdAt.toDate().toISOString() : null,
        customer,
        channel: o.createdBy === 'admin-pos' ? 'POS' : 'Website',
        saleValue: rupees(subtotal),
        discount: rupees(discount),
        returnedRevenue: rupees(returned),
        netRevenue: rupees(net),
        cogs: rupees(billCogs),
        grossProfit: rupees(grossProfit),
        marginPercent: Math.round(margin * 10) / 10,
        costStatus: hasMissingCost ? (billCogs > 0 ? 'partial' : 'unavailable') : 'complete'
      });
    }

    res.json({
      summary: {
        netRevenue: rupees(totalRevenuePaise),
        cogs: rupees(totalCogsPaise),
        grossProfit: rupees(totalGrossProfitPaise),
        overallMarginPercent: totalRevenuePaise > 0 ? Math.round((totalGrossProfitPaise / totalRevenuePaise) * 1000) / 10 : 0,
        costCompletenessPercent: items.length > 0 ? Math.round((billsWithFullCost / items.length) * 100) : 100,
        count: items.length,
        view
      },
      items
    });
  } catch (e) {
    fail(res, e);
  }
});

// -------------------------------------------------------------------------
// 7. ITEM-WISE PROFIT REPORT
// -------------------------------------------------------------------------
reportsRouter.get('/reports/item-profit', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);
    const sortBy = String(req.query.sortBy || 'profit_desc');
    const search = String(req.query.q || '').toLowerCase().trim();

    const orderSnaps = await db.collection('orders').where('createdAt', '>=', start).where('createdAt', '<', end).get();

    type ItemAgg = {
      productId: string;
      productName: string;
      sku: string;
      size: string;
      color: string;
      qtySold: number;
      qtyReturned: number;
      netRevenuePaise: number;
      cogsPaise: number;
      knownCost: boolean;
    };

    const map = new Map<string, ItemAgg>();

    for (const doc of orderSnaps.docs) {
      const o = doc.data();
      const items = Array.isArray(o.items) ? o.items : [];
      for (const item of items) {
        const sku = String(item.sku || 'UNKNOWN');
        const key = sku;

        const existing = map.get(key) || {
          productId: item.productId || '',
          productName: item.name || sku,
          sku,
          size: item.size || '—',
          color: item.color || '—',
          qtySold: 0,
          qtyReturned: 0,
          netRevenuePaise: 0,
          cogsPaise: 0,
          knownCost: true
        };

        const qty = Number(item.quantity || 1);
        const linePricePaise = paise(item.price || 0) * qty;
        const lineDiscPaise = paise(item.discount || 0);
        const netLinePaise = Math.max(0, linePricePaise - lineDiscPaise);

        existing.qtySold += qty;
        existing.netRevenuePaise += netLinePaise;

        if (item.costKnown === true && typeof item.unitCost === 'number') {
          existing.cogsPaise += paise(item.unitCost) * qty;
        } else if (item.costPrice !== undefined && typeof item.costPrice === 'number' && item.costPrice > 0) {
          existing.cogsPaise += paise(item.costPrice) * qty;
        } else {
          existing.knownCost = false;
        }

        map.set(key, existing);
      }
    }

    let rows = Array.from(map.values()).map(r => {
      const grossProfitPaise = r.netRevenuePaise - r.cogsPaise;
      const margin = r.netRevenuePaise > 0 ? (grossProfitPaise / r.netRevenuePaise) * 100 : 0;
      return {
        ...r,
        netRevenue: rupees(r.netRevenuePaise),
        cogs: rupees(r.cogsPaise),
        grossProfit: rupees(grossProfitPaise),
        marginPercent: Math.round(margin * 10) / 10,
        costStatus: r.knownCost ? 'complete' : 'unavailable'
      };
    });

    if (search) {
      rows = rows.filter(r => `${r.productName} ${r.sku}`.toLowerCase().includes(search));
    }

    if (sortBy === 'profit_desc') rows.sort((a, b) => b.grossProfit - a.grossProfit);
    else if (sortBy === 'profit_asc') rows.sort((a, b) => a.grossProfit - b.grossProfit);
    else if (sortBy === 'qty_desc') rows.sort((a, b) => b.qtySold - a.qtySold);
    else if (sortBy === 'revenue_desc') rows.sort((a, b) => b.netRevenue - a.netRevenue);

    res.json({
      items: rows,
      totalItems: rows.length
    });
  } catch (e) {
    fail(res, e);
  }
});

// -------------------------------------------------------------------------
// 8. PARTY REPORTS
// -------------------------------------------------------------------------

// Party statements query by one equality field only and filter dates in memory, so
// they work without Firestore composite indexes (equality + createdAt range/orderBy).
const millis = (v: any): number => v?.toMillis ? v.toMillis() : v?.toDate ? v.toDate().getTime() : typeof v === 'string' ? new Date(v).getTime() || 0 : 0;
const iso = (ms: number) => ms ? new Date(ms).toISOString() : null;

// CUSTOMER STATEMENT (built from the udhar ledger, the same source as Credit / Udhar)
reportsRouter.get('/reports/party/customer-statement', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);
    const phone = String(req.query.phone || '').trim();
    const key = String(req.query.customerKey || '').trim() || customerKey(phone, '');
    if (!key) reject('Customer phone number required for statement.');

    const ledger = await db.collection('erp_customerLedger').where('customerKey', '==', key).get();
    const startMs = start.getTime(), endMs = end.getTime();
    const entries = ledger.docs
      .map(d => ({ id: d.id, data: d.data(), at: millis(d.data().createdAt) }))
      .filter(e => paise(e.data.creditDelta) !== 0)
      .sort((a, b) => a.at - b.at || Number(a.data.sequence || 0) - Number(b.data.sequence || 0));

    let openingPaise = 0;
    for (const e of entries) if (e.at < startMs) openingPaise += paise(e.data.creditDelta);

    let runningPaise = openingPaise;
    const txs: any[] = [];
    for (const e of entries) {
      if (e.at < startMs || e.at >= endMs) continue;
      const delta = paise(e.data.creditDelta);
      runningPaise += delta;
      const type = delta > 0 ? (e.data.orderId ? 'Sale / Bill' : 'Credit Given') : e.data.kind === 'return' ? 'Return Adjustment' : 'Payment Received';
      txs.push({
        id: e.id,
        date: iso(e.at),
        type,
        reference: e.data.invoiceId || e.data.note || e.data.appliesTo || e.id,
        totalAmount: delta > 0 ? rupees(delta) : 0,
        creditDelta: delta > 0 ? rupees(delta) : 0,
        paymentDelta: delta < 0 ? rupees(-delta) : 0,
        runningBalance: rupees(runningPaise)
      });
    }

    res.json({ customerPhone: phone, customerKey: key, openingBalance: rupees(openingPaise), closingBalance: rupees(runningPaise), transactions: txs });
  } catch (e) {
    fail(res, e);
  }
});

// SUPPLIER STATEMENT
reportsRouter.get('/reports/party/supplier-statement', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);
    const supplierId = String(req.query.supplierId || '').trim();
    if (!supplierId) reject('Supplier selection required.');

    const bySupplier = (c: string) => db.collection(c).where('supplierId', '==', supplierId).get();
    const [purchases, payments, returns, creditUsage, accSnap] = await Promise.all([
      bySupplier('erp_purchases'), bySupplier('erp_supplierPayments'), bySupplier('erp_supplierReturns'), bySupplier('erp_supplierCreditUsage'),
      db.collection('erp_supplierAccounts').doc(supplierId).get()
    ]);

    // delta > 0 raises what we owe the supplier, delta < 0 reduces it.
    const rows: { id: string; at: number; type: string; reference: string; delta: number }[] = [];
    for (const d of purchases.docs) {
      const p = d.data();
      rows.push({ id: d.id, at: millis(p.createdAt), type: 'Purchase Invoice', reference: p.supplierInvoice || d.id, delta: paise(p.total) });
    }
    for (const d of payments.docs) {
      const p = d.data();
      rows.push({ id: d.id, at: millis(p.createdAt), type: 'Payment Made', reference: p.note || p.method || d.id, delta: -paise(p.amount) });
    }
    for (const d of returns.docs) {
      const r = d.data();
      rows.push({ id: d.id, at: millis(r.createdAt), type: 'Purchase Return', reference: r.returnNumber || d.id, delta: -paise(r.payableReduction) });
    }
    for (const d of creditUsage.docs) {
      const c = d.data();
      rows.push({ id: d.id, at: millis(c.createdAt), type: 'Credit Applied', reference: c.purchaseId || d.id, delta: -paise(c.amount) });
    }
    rows.sort((a, b) => a.at - b.at);

    const startMs = start.getTime(), endMs = end.getTime();
    let openingPaise = 0;
    for (const r of rows) if (r.at < startMs) openingPaise += r.delta;

    let runningPaise = openingPaise;
    const txs: any[] = [];
    for (const r of rows) {
      if (r.at < startMs || r.at >= endMs || r.delta === 0) continue;
      runningPaise += r.delta;
      txs.push({
        id: r.id,
        date: iso(r.at),
        type: r.type,
        reference: r.reference,
        debit: r.delta < 0 ? rupees(-r.delta) : 0,
        credit: r.delta > 0 ? rupees(r.delta) : 0,
        runningBalance: rupees(runningPaise)
      });
    }

    res.json({
      supplierId,
      openingPayable: rupees(openingPaise),
      closingPayable: rupees(runningPaise),
      availableCredit: rupees(paise(accSnap.data()?.availableCredit || 0)),
      transactions: txs
    });
  } catch (e) {
    fail(res, e);
  }
});

// CUSTOMER VISITS (date-wise footfall from bills; each non-cancelled bill is one visit)
reportsRouter.get('/reports/party/customer-visits', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end, from, to } = range(req.query.from, req.query.to);
    const channel = String(req.query.channel || '').toLowerCase(); // 'pos', 'website', or ''

    // Earlier bills are read too, so a customer's first-ever visit marks them as new.
    const orders = await db.collection('orders').where('createdAt', '<', end).get();
    const startMs = start.getTime();
    const firstVisit = new Map<string, number>();
    type Day = { date: string; bills: number; walkInBills: number; salesPaise: number; customers: Set<string>; newCustomers: Set<string>;
      people: Map<string, { name: string; phone: string; bills: number; isNew: boolean }> };
    const days = new Map<string, Day>();
    type Cust = { key: string; name: string; phone: string; visits: number; spendPaise: number; lastVisit: number; firstVisit: number;
      firstBill?: { invoiceId: string; amountPaise: number; channel: string } };
    const customers = new Map<string, Cust>();
    const periodBills: { id: string; key: string; at: number; data: DocumentData; isPos: boolean }[] = [];

    for (const doc of orders.docs) {
      const o = doc.data();
      if (isCancelledOrder(o)) continue;
      const isPos = o.createdBy === 'admin-pos' || String(o.channel).toLowerCase() === 'pos' || /^(POS|EX)-/.test(doc.id);
      if (channel && (isPos ? 'pos' : 'website') !== channel) continue;
      const at = millis(o.createdAt);
      const phone = o.customerPhone || o.userPhone || o.shippingAddress?.phone || '';
      const key = String(o.customerKey || '') || customerKey(phone, o.customerEmail || o.userEmail || '');
      if (key) firstVisit.set(key, Math.min(firstVisit.get(key) ?? Infinity, at));
      if (at >= startMs) periodBills.push({ id: doc.id, key, at, data: o, isPos });
    }
    periodBills.sort((a, b) => a.at - b.at);
    const visits: any[] = [];

    for (const { id, key, at, data: o, isPos } of periodBills) {
      const date = shopDate(new Date(at));
      const day = days.get(date) || { date, bills: 0, walkInBills: 0, salesPaise: 0, customers: new Set(), newCustomers: new Set(), people: new Map() };
      const total = paise(o.totalAmount ?? o.total ?? 0);
      const name = String(o.customerName || o.shippingAddress?.fullName || '').trim();
      const phone = String(o.customerPhone || o.userPhone || o.shippingAddress?.phone || '');
      const isNew = Boolean(key) && shopDate(new Date(firstVisit.get(key)!)) === date;
      visits.push({ id, invoiceId: o.invoiceId || o.invoiceNumber || id, date: iso(at), customerName: name || (key ? 'Customer' : 'Walk-in'), phone,
        type: !key ? 'Walk-in' : isNew ? 'New' : 'Returning', channel: isPos ? 'POS' : 'Website', amount: rupees(total) });
      if (key) {
        const person = day.people.get(key) || { name: name || 'Customer', phone, bills: 0, isNew };
        person.bills++;
        if (name) person.name = name;
        day.people.set(key, person);
      }
      day.bills++;
      day.salesPaise += total;
      if (!key) day.walkInBills++;
      else {
        day.customers.add(key);
        if (isNew) day.newCustomers.add(key);
        const c = customers.get(key) || { key, name: '', phone: '', visits: 0, spendPaise: 0, lastVisit: 0, firstVisit: firstVisit.get(key)! };
        c.visits++;
        c.spendPaise += total;
        if (at === c.firstVisit && !c.firstBill) c.firstBill = { invoiceId: o.invoiceId || o.invoiceNumber || id, amountPaise: total, channel: isPos ? 'POS' : 'Website' };
        if (at >= c.lastVisit) {
          c.lastVisit = at;
          c.name = o.customerName || o.shippingAddress?.fullName || c.name || 'Customer';
          c.phone = o.customerPhone || o.userPhone || o.shippingAddress?.phone || c.phone;
        }
        customers.set(key, c);
      }
      days.set(date, day);
    }

    const daily = [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map(d => ({
      date: d.date,
      bills: d.bills,
      uniqueCustomers: d.customers.size,
      newCustomers: d.newCustomers.size,
      returningCustomers: d.customers.size - d.newCustomers.size,
      walkInBills: d.walkInBills,
      sales: rupees(d.salesPaise),
      averageBill: d.bills ? rupees(Math.round(d.salesPaise / d.bills)) : 0,
      customerList: [...d.people.values()].sort((a, b) => a.name.localeCompare(b.name))
    }));
    const customerRows = [...customers.values()].sort((a, b) => b.visits - a.visits || b.spendPaise - a.spendPaise).map(c => ({
      customerKey: c.key, name: c.name, phone: c.phone, visits: c.visits, spend: rupees(c.spendPaise),
      lastVisit: iso(c.lastVisit), isNew: c.firstVisit >= startMs
    }));
    // First-time customers grouped by the day of their first-ever bill.
    const newByDay = new Map<string, any[]>();
    for (const c of [...customers.values()].filter(c => c.firstVisit >= startMs).sort((a, b) => a.firstVisit - b.firstVisit)) {
      const date = shopDate(new Date(c.firstVisit));
      const list = newByDay.get(date) || [];
      list.push({ customerKey: c.key, name: c.name, phone: c.phone, firstVisit: iso(c.firstVisit),
        firstBillId: c.firstBill?.invoiceId || '', firstBillAmount: rupees(c.firstBill?.amountPaise || 0), channel: c.firstBill?.channel || '',
        visitsInPeriod: c.visits, spendInPeriod: rupees(c.spendPaise) });
      newByDay.set(date, list);
    }
    const newCustomersDaily = [...newByDay].sort(([a], [b]) => a.localeCompare(b)).map(([date, list]) => ({
      date, count: list.length, firstBillTotal: Math.round(list.reduce((s, c) => s + c.firstBillAmount, 0) * 100) / 100, customers: list
    }));
    const totalSalesPaise = periodBills.reduce((s, b) => s + paise(b.data.totalAmount ?? b.data.total ?? 0), 0);

    res.json({
      period: { from, to, channel },
      summary: {
        totalVisits: periodBills.length,
        uniqueCustomers: customers.size,
        newCustomers: customerRows.filter(c => c.isNew).length,
        returningCustomers: customerRows.filter(c => !c.isNew).length,
        walkInBills: periodBills.filter(b => !b.key).length,
        activeDays: daily.length,
        averageVisitsPerDay: daily.length ? Math.round((periodBills.length / daily.length) * 10) / 10 : 0,
        totalSales: rupees(totalSalesPaise)
      },
      daily,
      customers: customerRows,
      newCustomersDaily,
      visits: visits.reverse()
    });
  } catch (e) {
    fail(res, e);
  }
});

// OUTSTANDING UDHAR
reportsRouter.get('/reports/party/outstanding-udhar', async (_req, res) => {
  try {
    const db = firebase().db;
    const book = await readCreditBook(db);
    const today = shopDate();

    let totalOutstandingPaise = 0;
    let notYetDuePaise = 0;
    let overduePaise = 0;
    let undatedPaise = 0;

    const customers: any[] = [];

    for (const acc of book) {
      const balance = paise(acc.summary.balance);
      if (balance <= 0) continue;

      totalOutstandingPaise += balance;
      const debts = acc.summary.debts;

      let custOverduePaise = 0;
      let custNotDuePaise = 0;
      let custUndatedPaise = 0;

      for (const debt of debts) {
        const rem = paise(debt.remaining || 0);
        if (rem <= 0) continue;
        if (!debt.dueDate) {
          custUndatedPaise += rem;
        } else if (debt.dueDate < today) {
          custOverduePaise += rem;
        } else {
          custNotDuePaise += rem;
        }
      }

      overduePaise += custOverduePaise;
      notYetDuePaise += custNotDuePaise;
      undatedPaise += custUndatedPaise;

      customers.push({
        customerKey: acc.customerKey,
        name: acc.name || 'Walk-in',
        phone: acc.phone || '—',
        balance: rupees(balance),
        notYetDue: rupees(custNotDuePaise),
        overdue: rupees(custOverduePaise),
        undated: rupees(custUndatedPaise),
        status: custOverduePaise > 0 ? 'Overdue' : 'Due Later'
      });
    }

    customers.sort((a, b) => b.balance - a.balance);

    res.json({
      summary: {
        totalOutstanding: rupees(totalOutstandingPaise),
        notYetDue: rupees(notYetDuePaise),
        overdue: rupees(overduePaise),
        undated: rupees(undatedPaise),
        customerCount: customers.length
      },
      customers
    });
  } catch (e) {
    fail(res, e);
  }
});

// SUPPLIER PAYABLES & CREDITS
reportsRouter.get('/reports/party/supplier-payables', async (_req, res) => {
  try {
    const db = firebase().db;
    const [suppliersSnap, purchasesSnap, accountsSnap] = await Promise.all([
      db.collection('erp_suppliers').get(),
      db.collection('erp_purchases').get(),
      db.collection('erp_supplierAccounts').get()
    ]);

    const accountsMap = new Map(accountsSnap.docs.map(d => [d.id, d.data()]));
    const purchasesBySupplier = new Map<string, { totalPaise: number; paidPaise: number; payablePaise: number }>();

    for (const d of purchasesSnap.docs) {
      const p = d.data();
      const supId = p.supplierId;
      const prev = purchasesBySupplier.get(supId) || { totalPaise: 0, paidPaise: 0, payablePaise: 0 };
      prev.totalPaise += paise(p.total || 0);
      prev.paidPaise += paise(p.amountPaid || 0);
      prev.payablePaise += paise(p.payable || 0);
      purchasesBySupplier.set(supId, prev);
    }

    let totalPayablesPaise = 0;
    let totalCreditsPaise = 0;
    const items: any[] = [];

    for (const d of suppliersSnap.docs) {
      const s = d.data();
      const pStats = purchasesBySupplier.get(d.id) || { totalPaise: 0, paidPaise: 0, payablePaise: 0 };
      const acc = accountsMap.get(d.id);
      const creditPaise = paise(acc?.availableCredit || 0);

      totalPayablesPaise += pStats.payablePaise;
      totalCreditsPaise += creditPaise;

      items.push({
        id: d.id,
        name: s.name || '—',
        phone: s.phone || '—',
        totalPurchases: rupees(pStats.totalPaise),
        totalPaid: rupees(pStats.paidPaise),
        outstandingPayable: rupees(pStats.payablePaise),
        availableCredit: rupees(creditPaise)
      });
    }

    items.sort((a, b) => b.outstandingPayable - a.outstandingPayable);

    res.json({
      summary: {
        totalOutstandingPayable: rupees(totalPayablesPaise),
        totalAvailableCredits: rupees(totalCreditsPaise),
        supplierCount: items.length
      },
      items
    });
  } catch (e) {
    fail(res, e);
  }
});

// -------------------------------------------------------------------------
// 9. CASH FLOW REPORT
// -------------------------------------------------------------------------
reportsRouter.get('/reports/cash-flow', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);

    const [orders, creditLedger, refunds, expenses, supplierPayments, supplierRefunds] = await Promise.all([
      db.collection('orders').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_customerLedger').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_refunds').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_expenses').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_supplierPayments').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_supplierRefunds').where('createdAt', '>=', start).where('createdAt', '<', end).get()
    ]);

    type MethodFlow = { cash: number; upi: number; card: number; bank?: number; total: number };
    const createFlow = (): MethodFlow => ({ cash: 0, upi: 0, card: 0, bank: 0, total: 0 });

    const salesInflow = createFlow();
    const udharInflow = createFlow();
    const supplierRefundInflow = createFlow();

    const customerRefundOutflow = createFlow();
    const expenseOutflow = createFlow();
    const supplierPaymentOutflow = createFlow();
    const ownerWithdrawalOutflow = createFlow();

    // Sales inflows
    for (const d of orders.docs) {
      const o = d.data();
      if (['delivered', 'returned', 'partially returned'].includes(String(o.status || '').toLowerCase())) {
        if (Array.isArray(o.payments)) {
          for (const p of o.payments) {
            const m = String(p.method || 'cash').toLowerCase() as keyof MethodFlow;
            const amt = paise(p.amount || 0);
            if (m in salesInflow) (salesInflow as any)[m] += amt;
            salesInflow.total += amt;
          }
        } else if (o.paymentMethod) {
          const m = String(o.paymentMethod).toLowerCase() as keyof MethodFlow;
          const amt = paise(o.totalAmount || 0);
          if (m in salesInflow) (salesInflow as any)[m] += amt;
          salesInflow.total += amt;
        }
      }
    }

    // Udhar repayments
    for (const d of creditLedger.docs) {
      const l = d.data();
      if (l.kind === 'payment') {
        const m = String(l.paymentMethod || 'cash').toLowerCase() as keyof MethodFlow;
        const amt = -paise(l.creditDelta || 0);
        if (m in udharInflow) (udharInflow as any)[m] += amt;
        udharInflow.total += amt;
      }
    }

    // Supplier refunds
    for (const d of supplierRefunds.docs) {
      const r = d.data();
      const m = String(r.method || 'cash').toLowerCase() as keyof MethodFlow;
      const amt = paise(r.amount || 0);
      if (m in supplierRefundInflow) (supplierRefundInflow as any)[m] += amt;
      supplierRefundInflow.total += amt;
    }

    // Customer refunds
    for (const d of refunds.docs) {
      const r = d.data();
      const m = String(r.method || 'cash').toLowerCase() as keyof MethodFlow;
      const amt = paise(r.amount || 0);
      if (m in customerRefundOutflow) (customerRefundOutflow as any)[m] += amt;
      customerRefundOutflow.total += amt;
    }

    // Expenses & Withdrawals
    for (const d of expenses.docs) {
      const e = d.data();
      const m = String(e.method || 'cash').toLowerCase() as keyof MethodFlow;
      const amt = paise(e.amount || 0);
      if (e.category === 'withdrawal') {
        if (m in ownerWithdrawalOutflow) (ownerWithdrawalOutflow as any)[m] += amt;
        ownerWithdrawalOutflow.total += amt;
      } else {
        if (m in expenseOutflow) (expenseOutflow as any)[m] += amt;
        expenseOutflow.total += amt;
      }
    }

    // Supplier payments
    for (const d of supplierPayments.docs) {
      const p = d.data();
      const m = String(p.method || 'cash').toLowerCase() as keyof MethodFlow;
      const amt = paise(p.amount || 0);
      if (m in supplierPaymentOutflow) (supplierPaymentOutflow as any)[m] += amt;
      supplierPaymentOutflow.total += amt;
    }

    const totalInflowPaise = salesInflow.total + udharInflow.total + supplierRefundInflow.total;
    const totalOutflowPaise = customerRefundOutflow.total + expenseOutflow.total + supplierPaymentOutflow.total + ownerWithdrawalOutflow.total;
    const netCashMovementPaise = totalInflowPaise - totalOutflowPaise;

    res.json({
      inflows: {
        salesCollections: { cash: rupees(salesInflow.cash), upi: rupees(salesInflow.upi), card: rupees(salesInflow.card), total: rupees(salesInflow.total) },
        udharRepayments: { cash: rupees(udharInflow.cash), upi: rupees(udharInflow.upi), card: rupees(udharInflow.card), total: rupees(udharInflow.total) },
        supplierRefunds: { cash: rupees(supplierRefundInflow.cash), upi: rupees(supplierRefundInflow.upi), card: rupees(supplierRefundInflow.card), total: rupees(supplierRefundInflow.total) },
        totalInflow: rupees(totalInflowPaise)
      },
      outflows: {
        customerRefunds: { cash: rupees(customerRefundOutflow.cash), upi: rupees(customerRefundOutflow.upi), card: rupees(customerRefundOutflow.card), total: rupees(customerRefundOutflow.total) },
        operatingExpenses: { cash: rupees(expenseOutflow.cash), upi: rupees(expenseOutflow.upi), card: rupees(expenseOutflow.card), total: rupees(expenseOutflow.total) },
        supplierPayments: { cash: rupees(supplierPaymentOutflow.cash), upi: rupees(supplierPaymentOutflow.upi), card: rupees(supplierPaymentOutflow.card), total: rupees(supplierPaymentOutflow.total) },
        ownerWithdrawals: { cash: rupees(ownerWithdrawalOutflow.cash), upi: rupees(ownerWithdrawalOutflow.upi), card: rupees(ownerWithdrawalOutflow.card), total: rupees(ownerWithdrawalOutflow.total) },
        totalOutflow: rupees(totalOutflowPaise)
      },
      netCashMovement: {
        cash: rupees(salesInflow.cash + udharInflow.cash + supplierRefundInflow.cash - customerRefundOutflow.cash - expenseOutflow.cash - supplierPaymentOutflow.cash - ownerWithdrawalOutflow.cash),
        upi: rupees(salesInflow.upi + udharInflow.upi + supplierRefundInflow.upi - customerRefundOutflow.upi - expenseOutflow.upi - supplierPaymentOutflow.upi - ownerWithdrawalOutflow.upi),
        card: rupees(salesInflow.card + udharInflow.card + supplierRefundInflow.card - customerRefundOutflow.card - expenseOutflow.card - supplierPaymentOutflow.card - ownerWithdrawalOutflow.card),
        total: rupees(netCashMovementPaise)
      }
    });
  } catch (e) {
    fail(res, e);
  }
});

// -------------------------------------------------------------------------
// 10. DAY BOOK REPORT
// -------------------------------------------------------------------------
reportsRouter.get('/reports/day-book', async (req, res) => {
  try {
    const db = firebase().db;
    const { start, end } = range(req.query.from, req.query.to);

    const [orders, returns, ledger, expenses, supplierPayments, supplierRefunds] = await Promise.all([
      db.collection('orders').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_returns').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_customerLedger').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_expenses').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_supplierPayments').where('createdAt', '>=', start).where('createdAt', '<', end).get(),
      db.collection('erp_supplierRefunds').where('createdAt', '>=', start).where('createdAt', '<', end).get()
    ]);

    const events: any[] = [];

    for (const d of orders.docs) {
      const o = d.data();
      events.push({
        id: d.id,
        timestamp: o.createdAt?.toDate ? o.createdAt.toDate().toISOString() : null,
        type: 'Sale',
        reference: o.invoiceNumber || d.id,
        party: o.customerName || 'Walk-in',
        paymentMethod: o.paymentMethod || 'cash',
        amount: rupees(paise(o.totalAmount || 0)),
        direction: 'inflow'
      });
    }

    for (const d of returns.docs) {
      const r = d.data();
      events.push({
        id: d.id,
        timestamp: r.createdAt?.toDate ? r.createdAt.toDate().toISOString() : null,
        type: 'Customer Return',
        reference: r.creditNoteId || d.id,
        party: r.orderId,
        paymentMethod: 'credit_note',
        amount: rupees(paise(r.total || 0)),
        direction: 'adjustment'
      });
    }

    for (const d of ledger.docs) {
      const l = d.data();
      if (l.kind === 'payment') {
        events.push({
          id: d.id,
          timestamp: l.createdAt?.toDate ? l.createdAt.toDate().toISOString() : null,
          type: 'Udhar Repayment',
          reference: l.note || d.id,
          party: l.customerName || l.phone || 'Customer',
          paymentMethod: l.paymentMethod || 'cash',
          amount: rupees(-paise(l.creditDelta || 0)),
          direction: 'inflow'
        });
      }
    }

    for (const d of expenses.docs) {
      const e = d.data();
      events.push({
        id: d.id,
        timestamp: e.createdAt?.toDate ? e.createdAt.toDate().toISOString() : null,
        type: e.category === 'withdrawal' ? 'Owner Withdrawal' : 'Expense',
        reference: e.note || d.id,
        party: 'Shop Operating',
        paymentMethod: e.method || 'cash',
        amount: rupees(paise(e.amount || 0)),
        direction: 'outflow'
      });
    }

    for (const d of supplierPayments.docs) {
      const p = d.data();
      events.push({
        id: d.id,
        timestamp: p.createdAt?.toDate ? p.createdAt.toDate().toISOString() : null,
        type: 'Supplier Payment',
        reference: p.note || d.id,
        party: p.supplierName || p.supplierId || 'Supplier',
        paymentMethod: p.method || 'cash',
        amount: rupees(paise(p.amount || 0)),
        direction: 'outflow'
      });
    }

    for (const d of supplierRefunds.docs) {
      const r = d.data();
      events.push({
        id: d.id,
        timestamp: r.createdAt?.toDate ? r.createdAt.toDate().toISOString() : null,
        type: 'Supplier Refund',
        reference: r.reference || d.id,
        party: r.supplierId || 'Supplier',
        paymentMethod: r.method || 'cash',
        amount: rupees(paise(r.amount || 0)),
        direction: 'inflow'
      });
    }

    events.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    res.json({
      events,
      totalCount: events.length
    });
  } catch (e) {
    fail(res, e);
  }
});
