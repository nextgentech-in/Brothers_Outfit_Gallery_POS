import { billTermsText } from '../shared/billTerms.js';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { config } from './config.js';
import { invoicePdf } from './invoicePdf.js';

const phoneDigits = (phone: unknown) => {
  const digits = String(phone || '').replace(/\D/g, '');
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  return /^\d{10,15}$/.test(normalized) ? normalized : '';
};
export const WHATSAPP_GROUP_LINK = 'https://chat.whatsapp.com/HuUrqwT0uVP4qmHRljcm6c';
const inr = (value = 0) => '₹' + Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Format a WhatsApp message caption accompanying a customer's receipt PDF. */
export function receiptCaption(invoice: FirebaseFirestore.DocumentData & { id: string }): string {
  const lines = Array.isArray(invoice.lines) ? invoice.lines : [];
  const subtotal = Number(invoice.subtotal ?? lines.reduce((sum: number, l: { price?: number; quantity?: number }) => sum + Number(l.price || 0) * Number(l.quantity || 0), 0));
  const total = Number(invoice.total || 0);
  const discount = Number(invoice.discount ?? Math.max(0, subtotal - total));
  const customer = String(invoice.customerName || '').trim();
  const payment = String(invoice.paymentMethod || '').trim();
  const header = `*Brothers Outfit Gallery*\nInvoice: *${invoice.id}*`;
  const greeting = customer ? `Hello ${customer}, thank you for shopping with us!` : 'Thank you for shopping with us!';
  const itemLines = lines.slice(0, 15).map((l: { name?: string; sku?: string; quantity?: number; amount?: number; price?: number }) => {
    const qty = Number(l.quantity || 0);
    const lineAmount = Number(l.amount ?? Number(l.price || 0) * qty);
    return `• ${l.name || l.sku || 'Item'} × ${qty}: ${inr(lineAmount)}`;
  });
  if (lines.length > 15) itemLines.push(`• ...and ${lines.length - 15} more item(s)`);
  const summary = [
    discount > 0 ? `Discount: -${inr(discount)}` : '',
    `*Total: ${inr(total)}*`,
    payment ? `Payment: ${payment.toUpperCase()}` : '',
    Number(invoice.creditAmount) > 0 && invoice.creditDueDate ? `Udhar due (${invoice.creditDueDate}): ${inr(invoice.creditAmount)}` : ''
  ].filter(Boolean).join('\n');
  const caption = () => [header, greeting, itemLines.join('\n'), summary, 'Your receipt PDF is attached above.',
    billTermsText, `Join our WhatsApp group for new arrivals and offers:\n${WHATSAPP_GROUP_LINK}`].filter(Boolean).join('\n\n');
  // Keep the complete terms in the document caption on long bills. The PDF lists every item.
  while (itemLines.length && caption().length > 1024) itemLines.pop();
  return caption();
}
const cloudReady = () => /^v\d+\.\d+$/.test(config.whatsapp.graphVersion) &&
  /^\d+$/.test(config.whatsapp.phoneNumberId) && Boolean(config.whatsapp.accessToken);
export const whatsappReplyReady = () => cloudReady() && Boolean(config.whatsapp.appSecret && config.whatsapp.verifyToken);
export const whatsappReady = () => config.whatsapp.paidTemplatesEnabled && /^v\d+\.\d+$/.test(config.whatsapp.graphVersion) &&
  /^\d+$/.test(config.whatsapp.phoneNumberId) && Boolean(config.whatsapp.accessToken && config.whatsapp.templateName);
const api = () => `https://graph.facebook.com/${config.whatsapp.graphVersion}/${config.whatsapp.phoneNumberId}`;

export async function sendPdf(invoice: FirebaseFirestore.DocumentData & { id: string }, reply = false) {
  const recipient = phoneDigits(invoice.customerPhone);
  if (!recipient) throw Object.assign(new Error('invalid_phone'), { code: 'invalid_phone' });
  const pdf = invoicePdf(invoice);
  const form = new FormData();
  form.set('messaging_product', 'whatsapp');
  form.set('type', 'application/pdf');
  form.set('file', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), `${invoice.id}.pdf`);
  const headers = { Authorization: `Bearer ${config.whatsapp.accessToken}` };
  const media = await fetch(`${api()}/media`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(15_000) });
  if (!media.ok) throw Object.assign(new Error('media_upload_failed'), { code: 'media_upload_failed', permanent: media.status < 500 });
  const mediaId = String((await media.json() as { id?: string }).id || '');
  if (!mediaId) throw Object.assign(new Error('media_id_missing'), { code: 'media_id_missing' });
  const message = await fetch(`${api()}/messages`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: recipient,
      ...(reply ? { type: 'document', document: { id: mediaId, filename: `${invoice.id}.pdf`, caption: receiptCaption(invoice) } } :
      { type: 'template', template: { name: config.whatsapp.templateName,
        language: { code: config.whatsapp.templateLanguage }, components: [{ type: 'header', parameters: [
          { type: 'document', document: { id: mediaId, filename: `${invoice.id}.pdf` } }
        ] }] } }) }), signal: AbortSignal.timeout(15_000) });
  if (!message.ok) throw Object.assign(new Error('message_rejected'), { code: 'message_rejected', permanent: message.status < 500 });
  const body = await message.json() as { messages?: { id?: string }[] };
  const messageId = String(body.messages?.[0]?.id || '');
  if (!messageId) throw Object.assign(new Error('message_id_missing'), { code: 'message_id_missing' });
  return messageId;
}

// The Firestore outbox is claimed before the provider call. An ambiguous
// timeout is marked unknown for review rather than automatically sending twice.
export async function deliverInvoice(db: Firestore, eventId: string) {
  const ref = db.collection('erp_syncLog').doc(eventId);
  const claim = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const event = snap.data();
    if (!event || event.event !== 'invoice_delivery') return null;
    if (event.provider !== 'linked' && !whatsappReady()) return { waiting: true } as const;
    if (event.status === 'sent' || event.status === 'consent_missing' || event.status === 'unknown') return null;
    if (event.status === 'processing') {
      if (event.leaseUntil?.toMillis() > Date.now()) return null;
      tx.update(ref, { status: 'unknown', error: 'worker_interrupted', updatedAt: FieldValue.serverTimestamp() });
      return null;
    }
    tx.update(ref, { status: 'processing', leaseUntil: new Date(Date.now() + 60_000),
      updatedAt: FieldValue.serverTimestamp() });
    return { linked: event.provider === 'linked', invoiceId: String(event.invoiceId || '') };
  });
  if (!claim) return { status: 'skipped' };
  if ('waiting' in claim) return { status: 'awaiting_provider' };
  try {
    const invoiceSnap = await db.collection('erp_invoices').doc(claim.invoiceId).get();
    const invoice = { id: invoiceSnap.id, ...(invoiceSnap.data() || {}) } as FirebaseFirestore.DocumentData & { id: string };
    if (!invoiceSnap.exists || !invoice.whatsappOptIn || !phoneDigits(invoice.customerPhone)) {
      await ref.update({ status: 'consent_missing', leaseUntil: null, updatedAt: FieldValue.serverTimestamp() });
      return { status: 'consent_missing' };
    }
    const providerMessageId = claim.linked
      ? await (await import('./waDevice.js')).runDevice(db, {
          receipt: {
            phone: phoneDigits(invoice.customerPhone),
            id: invoice.id,
            pdf: invoicePdf(invoice),
            caption: receiptCaption(invoice)
          }
        })
      : await sendPdf(invoice);
    await ref.update({ status: 'sent', providerMessageId, leaseUntil: null, sentAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp() });
    return { status: 'sent', providerMessageId };
  } catch (error) {
    const code = String((error as { code?: string }).code || 'provider_outcome_unknown');
    const status = (error as { permanent?: boolean }).permanent ? 'failed' : 'unknown';
    await ref.update({ status, error: code, leaseUntil: null, updatedAt: FieldValue.serverTimestamp() });
    return { status, error: code };
  }
}
