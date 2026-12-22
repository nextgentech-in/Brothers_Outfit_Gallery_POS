import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { readAdmin, writeAdmin } from './adminApi';
import { exchangeBill, returnAmounts } from '../shared/returns';

const MAX_PRODUCTS = 30;
const money = (value: unknown) => `₹${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const paise = (value: number) => Math.round(value * 100);

type CatalogItem = {
  key: string; productId: string; sku: string; name: string; detail: string;
  price: number; stock: number; codes: string[]; search: string;
};

function catalogItems(products: any[]): CatalogItem[] {
  return products.flatMap(product => {
    const variants = product.variants?.length ? product.variants : [{ sku: product.sku, barcode: product.barcode, price: product.price, stock: product.stock }];
    return variants.map((variant: any) => {
      const detail = [variant.size, variant.color].filter(Boolean).join(' ');
      const codes = [variant.sku, variant.barcode, ...(variants.length === 1 ? [product.sku, product.barcode] : [])]
        .filter(Boolean).map(code => String(code).toLowerCase());
      return {
        key: `${product.id}:${variant.sku}`, productId: product.id, sku: variant.sku, name: product.name, detail,
        // Same price the billing screen charges.
        price: Number(product.customPrice ?? variant.price), stock: Number(variant.stock || 0), codes,
        search: `${product.productNumber ? `#${product.productNumber}` : ''} ${product.name} ${detail} ${product.sku} ${codes.join(' ')}`.toLowerCase()
      };
    });
  });
}

export function ReturnDialog({ order, onClose, onSaved }: {
  order: any; onClose: () => void; onSaved: (result: any) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const command = useRef<any>(null);
  const storageKey = `return-pending-${order.id}`;
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [restock, setRestock] = useState<Record<string, boolean>>({});
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<{ key: string; quantity: string }[]>([]);
  // null follows the product prices; a value is the total agreed with the customer.
  const [agreedTotal, setAgreedTotal] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [method, setMethod] = useState('cash');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);

  async function loadCatalog() {
    try { setCatalog(catalogItems((await readAdmin<{ items: any[] }>('products')).items)); }
    catch { setError('Replacement catalog unavailable.'); }
  }
  useEffect(() => {
    const element = dialog.current!, previous = document.activeElement;
    element.showModal();
    void loadCatalog();
    try {
      command.current = JSON.parse(localStorage.getItem(storageKey) || 'null');
      if (command.current) setUncertain(true);
    } catch { /* An unreadable saved return is ignored. */ }
    return () => { element.close(); if (previous instanceof HTMLElement) previous.focus(); };
  }, []);

  const returnable = (index: number) => order.items[index].quantity - (order.returnedQuantities?.[index] || 0);
  const lines = Object.entries(quantities).filter(([, quantity]) => Number(quantity) > 0)
    .map(([index, quantity]) => ({ index: Number(index), quantity: Number(quantity), restock: restock[index] !== false }));
  let returnValue = 0;
  try { returnValue = returnAmounts(order.items, order.totalAmount, order.returnedQuantities || {}, lines); } catch { /* Nothing valid chosen yet. */ }

  const byKey = useMemo(() => new Map(catalog.map(item => [item.key, item])), [catalog]);
  // Sellable items coming back in this return can go straight out again.
  const available = (item: CatalogItem) => item.stock + lines.reduce((sum, line) => {
    const returned = order.items[line.index];
    return sum + (line.restock && (returned.productId || returned.id) === item.productId && returned.sku === item.sku ? line.quantity : 0);
  }, 0);
  const replacements = chosen.flatMap(line => {
    const item = byKey.get(line.key);
    return item ? [{ ...item, quantity: Number(line.quantity) || 0 }] : [];
  });
  const listed = exchangeBill(replacements);
  const bill = agreedTotal === null ? listed : exchangeBill(replacements, Number(agreedTotal));
  const difference = (paise(bill.total) - paise(returnValue)) / 100;

  const query = search.trim().toLowerCase();
  const results = useMemo(() => {
    if (!query) return [];
    const words = query.split(/\s+/);
    return catalog.filter(item => words.every(word => item.search.includes(word)))
      .sort((a, b) => Number(b.codes.includes(query)) - Number(a.codes.includes(query)) || Number(b.stock > 0) - Number(a.stock > 0))
      .slice(0, 20);
  }, [catalog, query]);

  function changeProducts(update: (previous: typeof chosen) => typeof chosen) {
    setChosen(update);
    setError('');
    setAgreedTotal(null);
  }
  function addProduct(item: CatalogItem) {
    const current = Number(chosen.find(line => line.key === item.key)?.quantity || 0);
    if (current + 1 > available(item)) { setError(`${item.name} ${item.detail}: only ${Math.max(0, available(item))} in stock.`); return; }
    if (!current && chosen.length >= MAX_PRODUCTS) { setError(`An exchange can have up to ${MAX_PRODUCTS} products.`); return; }
    setError('');
    setSearch('');
    changeProducts(previous => previous.some(line => line.key === item.key)
      ? previous.map(line => line.key === item.key ? { ...line, quantity: String(current + 1) } : line)
      : [...previous, { key: item.key, quantity: '1' }]);
  }
  // Barcode scanners type the code and press Enter, which must not submit the return.
  function scan(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const match = catalog.find(item => item.codes.includes(query)) ?? (results.length === 1 ? results[0] : undefined);
    if (match) addProduct(match);
    else if (query) setError(results.length ? 'Choose the product from the list.' : 'No product matches this search or barcode.');
  }
  function returnWholeBill() {
    setQuantities(Object.fromEntries(order.items.map((_item: unknown, index: number) => [index, String(returnable(index))])));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (!command.current) {
      if (!lines.length) { setError('Choose quantities to return.'); return; }
      command.current = {
        requestId: crypto.randomUUID(), orderId: order.id, reason, lines,
        replacements: replacements.map(({ productId, sku, quantity }) => ({ productId, sku, quantity })),
        differenceMethod: method,
        ...(replacements.length ? { expectedDifference: difference } : {}),
        ...(replacements.length && bill.discount > 0 ? { replacementTotal: bill.total } : {})
      };
    }
    setBusy(true);
    try {
      localStorage.setItem(storageKey, JSON.stringify(command.current));
      const result = await writeAdmin('orders/return', command.current);
      localStorage.removeItem(storageKey);
      onSaved(result);
    } catch (cause) {
      const status = (cause as { status?: number }).status ?? 0;
      if ([400, 403, 404, 409, 422].includes(status)) {
        command.current = null;
        localStorage.removeItem(storageKey);
        setUncertain(false);
        // Stock or prices moved since the dialog opened: show the current ones.
        if (status === 409) void loadCatalog();
      } else setUncertain(true);
      setError((cause as Error).message);
    } finally { setBusy(false); }
  }

  const creditBill = order.paymentMethod === 'credit' || Number(order.creditAmount) > 0;
  return <dialog ref={dialog} className="credit-dialog glass return-dialog" aria-label="Return or exchange items"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      <header><h2>Return / exchange</h2><button type="button" className="icon-button" aria-label="Close" disabled={busy} onClick={onClose}>×</button></header>
      <fieldset disabled={busy || uncertain}>
        <div className="return-heading">
          <p>{order.invoice?.id || order.id} · Total bill <strong>{money(order.totalAmount)}</strong></p>
          <button type="button" className="button secondary" onClick={returnWholeBill}>Return total bill</button>
        </div>
        {order.items.map((item: any, index: number) => <div className="return-line" key={index}>
          <strong>{item.name || item.sku}</strong>
          <small>{item.size} {item.color} · {returnable(index)} returnable</small>
          <label>Return quantity<input aria-label={`Return quantity ${index + 1}`} type="number" min="0" max={returnable(index)} step="1"
            value={quantities[index] || ''} onChange={event => setQuantities(old => ({ ...old, [index]: event.target.value }))} /></label>
          <label className="check-row"><input type="checkbox" checked={restock[index] !== false}
            onChange={event => setRestock(old => ({ ...old, [index]: event.target.checked }))} />Sellable — return to stock</label>
        </div>)}
        <label>Reason<input required minLength={3} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>
        <p>Return value after original discount: <strong>{money(returnValue)}</strong></p>

        {!creditBill && <section className="exchange-products">
          <h3>New products (optional)</h3>
          <label>Search or scan a product<input type="search" autoComplete="off" value={search} placeholder="Name, size, colour, SKU or barcode"
            onChange={event => setSearch(event.target.value)} onKeyDown={scan} /></label>
          {query && (results.length
            ? <ul className="exchange-results" aria-label="Matching products">{results.map(item => <li key={item.key}>
              <button type="button" disabled={available(item) < 1} onClick={() => addProduct(item)}>
                <span>{item.name}<small>{[item.detail, available(item) > 0 ? `${available(item)} in stock` : 'Out of stock'].filter(Boolean).join(' · ')}</small></span>
                <strong>{money(item.price)}</strong>
              </button></li>)}</ul>
            : <p className="microcopy">No matching products.</p>)}
          {replacements.map((item, index) => {
            const label = `${item.name} ${item.detail}`.trim();
            return <div className="exchange-line" key={item.key}>
              <div><strong>{item.name}</strong><small>{[item.detail, `${money(item.price)} each`, `${available(item)} in stock`].filter(Boolean).join(' · ')}</small></div>
              <input type="number" required min="1" max={Math.max(1, available(item))} step="1" aria-label={`Quantity for ${label}`} value={chosen.find(line => line.key === item.key)?.quantity ?? ''}
                onChange={event => { const quantity = event.target.value; changeProducts(previous => previous.map(line => line.key === item.key ? { ...line, quantity } : line)); }} />
              <span>{money(listed.lines[index].amount)}</span>
              <button type="button" className="icon-button" aria-label={`Remove ${label}`}
                onClick={() => changeProducts(previous => previous.filter(line => line.key !== item.key))}>×</button>
            </div>;
          })}
          {replacements.length > 0 && <>
            <div className="exchange-summary">
              {bill.discount > 0 && <>
                <div><span>Product prices</span><span>{money(bill.subtotal)}</span></div>
                <div><span>Discount</span><span>− {money(bill.discount)}</span></div>
              </>}
              <label>Total bill ₹<input type="number" required min="0.01" max={listed.total} step="0.01"
                value={agreedTotal ?? listed.total} onChange={event => setAgreedTotal(event.target.value)} /></label>
              <div><span>Less return value</span><span>− {money(returnValue)}</span></div>
              <div className="exchange-due"><span>{difference >= 0 ? 'Collect from customer' : 'Refund to customer'}</span><span>{money(Math.abs(difference))}</span></div>
            </div>
            {difference > 0 && <label>Payment method<select value={method} onChange={event => setMethod(event.target.value)}>
              <option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option></select></label>}
            {difference !== 0 && <p className="microcopy">{difference > 0
              ? 'Collect this payment before recording the exchange.'
              : 'After paying the customer, record the refund under “Refunds to record”.'}</p>}
          </>}
        </section>}
      </fieldset>
      {error && <p className="error-banner" role="alert">{error}</p>}
      {uncertain && <p>The previous result is unconfirmed. Retry uses the saved return reference.</p>}
      <footer><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Close</button>
        <button className="button primary" disabled={busy}>{busy ? 'Saving…' : uncertain ? 'Retry saved return' : 'Record return / exchange'}</button></footer>
    </form>
  </dialog>;
}
