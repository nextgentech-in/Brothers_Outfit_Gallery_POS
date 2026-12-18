import { useEffect, useRef, useState, type FormEvent } from 'react';
import { priceBillLine, setBillTotal, billPaise, type BillPricing } from '../shared/billPricing';
import { writeAdmin } from './adminApi';

type EditableReceipt = {
  id: string;
  revision?: number;
  total: number;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  customerAddress?: string;
  paymentMethod?: string;
  lines: { name?: string; sku?: string; quantity: number; price: number; discount?: number; amount?: number; gift?: boolean }[];
};

const methods = [{ value: 'cash', label: 'Cash' }, { value: 'upi', label: 'UPI' }, { value: 'card', label: 'Card' }];

/**
 * Edit a completed POS bill: prices, quantities, removing items, customer details and payment method.
 * Fewer pieces (or a removed item) go back into stock when saved; more pieces come out of stock.
 * Cash, UPI and card bills can change their total. Udhar bills can only be lowered, which lowers
 * what the customer owes. Split-payment bills keep their total.
 */
export function EditBillDialog({ orderId, invoice, canChangeTotal, creditBill = false, onClose, onSaved }: {
  orderId: string;
  invoice: EditableReceipt;
  canChangeTotal: boolean;
  creditBill?: boolean;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [lines, setLines] = useState(() => setBillTotal(invoice.lines.map(line => priceBillLine(
    line.quantity, line.price, line.amount ?? line.price * line.quantity - (line.discount ?? 0), 'amount'
  )), invoice.total));
  const [removed, setRemoved] = useState<boolean[]>(() => invoice.lines.map(() => false));
  const [name, setName] = useState(invoice.customerName ?? '');
  const [email, setEmail] = useState(invoice.customerEmail ?? '');
  const [address, setAddress] = useState(invoice.customerAddress ?? '');
  const [method, setMethod] = useState(invoice.paymentMethod ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const storageKey = 'bill-edit-' + invoice.id;
  const [pending, setPending] = useState(() => localStorage.getItem(storageKey));

  const giftBill = invoice.lines.some(line => line.gift === true);
  // Items can change whenever the total can: freely on cash/UPI/card bills, downwards on udhar bills.
  const canChangeItems = (canChangeTotal || creditBill) && !giftBill;
  const kept = lines.filter((_, index) => !removed[index]);
  const total = kept.reduce((sum, line) => sum + billPaise(line.amount), 0) / 100;
  const gross = kept.reduce((sum, line) => sum + billPaise(line.mrp) * line.quantity, 0) / 100;
  const quantityOf = (index: number) => removed[index] ? 0 : lines[index].quantity;
  const stockBack = invoice.lines.reduce((sum, line, index) => sum + Math.max(0, line.quantity - quantityOf(index)), 0);
  const stockOut = invoice.lines.reduce((sum, line, index) => sum + Math.max(0, quantityOf(index) - line.quantity), 0);
  const totalAllowed = canChangeTotal || (creditBill && billPaise(total) <= billPaise(invoice.total)) || billPaise(total) === billPaise(invoice.total);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function changeLine(index: number, field: 'mrp' | 'salePrice' | 'discountPercent' | 'amount', value: number) {
    setLines(previous => previous.map((line, i) => {
      if (i !== index) return line;
      if (field === 'mrp') return priceBillLine(line.quantity, value, line.amount, 'amount');
      const basis = field === 'salePrice' ? 'price' : field === 'discountPercent' ? 'percent' : 'amount';
      return priceBillLine(line.quantity, line.mrp, value, basis);
    }));
  }

  function changeQuantity(index: number, value: number) {
    const max = creditBill ? invoice.lines[index].quantity : 10_000;
    const quantity = Math.min(max, Math.max(0, Math.floor(value || 0)));
    if (quantity === 0) { toggleRemoved(index, true); return; }
    // Keep the customer's price per piece; the line total follows the quantity.
    setLines(previous => previous.map((line, i) => i === index ? priceBillLine(quantity, line.mrp, line.salePrice, 'price') : line));
  }

  function toggleRemoved(index: number, value: boolean) {
    if (value && removed.filter(Boolean).length === lines.length - 1) {
      setError('A bill needs at least one item. To cancel the whole bill, close this and use Delete bill.');
      return;
    }
    setError('');
    setRemoved(previous => previous.map((flag, i) => i === index ? value : flag));
  }

  function changeTotal(value: number) {
    setLines(previous => {
      const keptIndexes = previous.map((_, index) => index).filter(index => !removed[index]);
      const adjusted = setBillTotal(keptIndexes.map(index => previous[index]), value);
      return previous.map((line, index) => {
        const position = keptIndexes.indexOf(index);
        return position >= 0 ? adjusted[position] : line;
      });
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const command = pending ?? JSON.stringify({
        requestId: crypto.randomUUID(), orderId, invoiceId: invoice.id, revision: invoice.revision ?? 0,
        customerName: name, customerEmail: email.trim(), customerAddress: address.trim(),
        ...(canChangeTotal && method && method !== invoice.paymentMethod ? { paymentMethod: method } : {}),
        lines: lines.map(({ mrp, amount }, index) => ({ mrp, amount: removed[index] ? 0 : amount, quantity: quantityOf(index) }))
      });
      localStorage.setItem(storageKey, command);
      setPending(command);
      const result = await writeAdmin<{ restocked?: number; removedLines?: number; creditReduced?: number }>('orders/edit-bill', JSON.parse(command));
      localStorage.removeItem(storageKey);
      const parts = ['Bill updated.'];
      if (result?.removedLines) parts.push(`${result.removedLines} item${result.removedLines === 1 ? '' : 's'} removed.`);
      if (result?.restocked) parts.push(`${result.restocked} piece${result.restocked === 1 ? '' : 's'} back in stock.`);
      if (result?.creditReduced) parts.push(`Udhar lowered by ₹${result.creditReduced.toFixed(2)}.`);
      onSaved(parts.join(' '));
    } catch (cause) {
      const error = cause as Error & { status?: number };
      if ([400, 401, 403, 404, 409, 422].includes(error.status ?? 0)) {
        localStorage.removeItem(storageKey);
        setPending(null);
      }
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  const fields: { key: keyof Pick<BillPricing, 'mrp' | 'salePrice' | 'discountPercent' | 'amount'>; label: string }[] = [
    { key: 'mrp', label: 'MRP / piece' }, { key: 'salePrice', label: 'Customer price / piece' },
    { key: 'discountPercent', label: 'Discount %' }, { key: 'amount', label: 'Line total' }
  ];

  return <dialog ref={dialog} className="credit-dialog glass return-dialog edit-bill-dialog" aria-labelledby="edit-bill-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      <header><h2 id="edit-bill-title">Edit bill {invoice.id}</h2></header>
      <fieldset disabled={busy || Boolean(pending)}>
        <div className="edit-bill-details">
          <label>Customer name<input required maxLength={120} value={name} onChange={event => setName(event.target.value)} /></label>
          <label>Mobile<input value={invoice.customerPhone || 'Walk-in'} readOnly title="The mobile number links coins and udhar, so it stays as billed." /></label>
          <label>Email<input type="email" maxLength={254} value={email} onChange={event => setEmail(event.target.value)} /></label>
          <label>Address<input maxLength={500} value={address} onChange={event => setAddress(event.target.value)} /></label>
          {canChangeTotal && <label>Payment method<select value={method} onChange={event => setMethod(event.target.value)}>
            {methods.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select></label>}
        </div>
        <div className="table-wrap"><table>
          <thead><tr><th>Product</th><th>Qty</th>{fields.map(field => <th key={field.key}>{field.label}</th>)}<th><span className="sr-only">Remove</span></th></tr></thead>
          <tbody>{lines.map((line, index) => {
            const label = invoice.lines[index].name || invoice.lines[index].sku || `Line ${index + 1}`;
            if (removed[index]) return <tr key={index} className="removed-line">
              <td><s>{label}</s><small>Removed — {invoice.lines[index].quantity} back in stock when saved</small></td>
              <td>0</td><td colSpan={fields.length}></td>
              <td><button type="button" className="button secondary" onClick={() => toggleRemoved(index, false)}>Undo</button></td>
            </tr>;
            return <tr key={index}>
              <td>{label}</td>
              <td>{canChangeItems
                ? <input type="number" min="0" max={creditBill ? invoice.lines[index].quantity : 10_000} step="1" className="qty-input"
                    aria-label={'Quantity, line ' + (index + 1)} value={line.quantity}
                    onChange={event => changeQuantity(index, Number(event.target.value))} />
                : line.quantity}</td>
              {fields.map(field => <td key={field.key}><input type="number" min="0" step="0.01"
                aria-label={field.label + ', line ' + (index + 1)} value={line[field.key]}
                onChange={event => changeLine(index, field.key, Number(event.target.value))} /></td>)}
              <td>{canChangeItems && <button type="button" className="button secondary danger-action"
                aria-label={`Remove ${label} from bill`} onClick={() => toggleRemoved(index, true)}>Remove</button>}</td>
            </tr>;
          })}</tbody>
        </table></div>
        <label>Total amount ₹<input type="number" min="0.01" max={gross} step="0.01" value={total}
          disabled={!canChangeTotal && !creditBill} onChange={event => changeTotal(Number(event.target.value))} /></label>
        {(stockBack > 0 || stockOut > 0) && <p className="microcopy" role="status">
          {stockBack > 0 && `${stockBack} piece${stockBack === 1 ? '' : 's'} will go back into stock. `}
          {stockOut > 0 && `${stockOut} more piece${stockOut === 1 ? '' : 's'} will come out of stock.`}
        </p>}
        {canChangeTotal && total !== invoice.total && <p>Original payment total ₹{invoice.total.toFixed(2)}. Save after reconciling the difference with the customer.</p>}
        {creditBill && total !== invoice.total && <p>{totalAllowed
          ? `Udhar on this bill goes down by ₹${(invoice.total - total).toFixed(2)}.`
          : 'An udhar bill can only be lowered. Make a new bill for extra items.'}</p>}
        {!canChangeTotal && !creditBill && <p>Split payment bills must keep their original total and items.</p>}
        {giftBill && <p>Items on a gift bill cannot be changed. Delete the bill and bill it again.</p>}
      </fieldset>
      {error && <p className="error-banner" role="alert">{error}</p>}
      {pending && <p>Retry the saved changes to confirm the previous result.</p>}
      <footer><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Close</button>
        <button className="button primary" disabled={busy || (!pending && !totalAllowed)}>
          {busy ? 'Saving…' : pending ? 'Retry saved changes' : 'Save changes'}
        </button></footer>
    </form>
  </dialog>;
}
