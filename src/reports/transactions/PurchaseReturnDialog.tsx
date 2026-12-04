import { useEffect, useMemo, useState } from 'react';
import { readAdmin, writeAdmin } from '../../adminApi';
import { formatDateINR, formatINR } from '../shared/exportUtils';
import '../reports.css';

type PurchaseRow = { id: string; supplierId?: string; supplierName: string; supplierInvoice: string; total: number; payable: number; returnedAmount?: number; createdAt?: { _seconds?: number; seconds?: number } };
type ReturnableLine = { lineIndex: number; productId: string; sku: string; name: string; unitCost: number; purchased: number; alreadyReturned: number; inStock: number; reserved: number; returnable: number; blockedReason: string };
type Returnable = { purchase: { id: string; supplierName: string; supplierInvoice: string; total: number; payable: number; returnedAmount: number }; items: ReturnableLine[] };
type LineInput = { quantity: number; reason: string; note: string };

const REASONS = [
  ['damaged', 'Damaged / Defect'], ['wrong_item', 'Wrong Item Sent'], ['excess_stock', 'Excess Stock'], ['quality_issue', 'Quality Issue'], ['other', 'Other']
] as const;
const seconds = (p: PurchaseRow) => p.createdAt?.seconds ?? p.createdAt?._seconds;
const cell = { padding: '8px 10px' };
const input = { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid #DDE4ED' };

/** Return unsold stock from a received purchase to its supplier. Stock, payable and supplier credit update together on the server. */
export function PurchaseReturnDialog({ supplierId, supplierName, purchaseId, onClose, onSuccess }: {
  supplierId?: string;
  supplierName?: string;
  purchaseId?: string;
  onClose: () => void;
  onSuccess: (message: string) => void;
}) {
  const [purchases, setPurchases] = useState<PurchaseRow[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Returnable | null>(null);
  const [inputs, setInputs] = useState<Record<number, LineInput>>({});
  const [creditNoteRef, setCreditNoteRef] = useState('');
  const [generalNote, setGeneralNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [requestId] = useState(() => `PR-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  const openPurchase = async (id: string) => {
    setLoading(true);
    setError('');
    try {
      const data = await readAdmin<Returnable>(`purchases/${encodeURIComponent(id)}/returnable`);
      setSelected(data);
      setInputs(Object.fromEntries(data.items.map(l => [l.lineIndex, { quantity: 0, reason: 'damaged', note: '' }])));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (purchaseId) { void openPurchase(purchaseId); return; }
    setLoading(true);
    readAdmin<{ items: PurchaseRow[] }>('purchases')
      .then(res => setPurchases(res.items || []))
      .catch(err => setError((err as Error).message))
      .finally(() => setLoading(false));
  }, [purchaseId]);

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    return purchases
      .filter(p => !supplierId || p.supplierId === supplierId)
      .filter(p => !q || `${p.supplierName} ${p.supplierInvoice} ${p.id}`.toLowerCase().includes(q));
  }, [purchases, search, supplierId]);

  const preview = useMemo(() => {
    if (!selected) return { units: 0, total: 0, payableReduction: 0, excessCredit: 0 };
    let units = 0, totalPaise = 0;
    for (const l of selected.items) {
      const qty = inputs[l.lineIndex]?.quantity || 0;
      units += qty;
      totalPaise += Math.round(l.unitCost * 100) * qty;
    }
    const total = totalPaise / 100;
    const payableReduction = Math.min(total, selected.purchase.payable);
    return { units, total, payableReduction, excessCredit: Math.max(0, total - payableReduction) };
  }, [selected, inputs]);

  const setLine = (idx: number, patch: Partial<LineInput>) => setInputs(prev => ({ ...prev, [idx]: { ...prev[idx], ...patch } }));

  const submit = async () => {
    if (!selected) return;
    const lines = selected.items
      .filter(l => (inputs[l.lineIndex]?.quantity || 0) > 0)
      .map(l => ({ lineIndex: l.lineIndex, productId: l.productId, sku: l.sku, ...inputs[l.lineIndex] }));
    if (!lines.length) { setError('Enter a return quantity for at least one item.'); return; }
    setBusy(true);
    setError('');
    try {
      const result = await writeAdmin<{ returnNumber: string; totalReturnValue: number }>('purchases/return', {
        requestId, purchaseId: selected.purchase.id, supplierCreditNoteRef: creditNoteRef, generalNote, lines
      });
      onSuccess(`Return ${result.returnNumber} recorded: ${preview.units} unit(s), ${formatINR(result.totalReturnValue)}. Stock reduced.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const title = selected ? `Return to ${selected.purchase.supplierName}` : `Return Stock to Supplier${supplierName ? ` · ${supplierName}` : ''}`;
  const nothingReturnable = selected && selected.items.every(l => l.returnable <= 0);

  return (
    <div className="report-modal-backdrop" onClick={onClose}>
      <div className="report-modal-content" role="dialog" aria-modal="true" aria-label={title} style={{ maxWidth: 940 }} onClick={e => e.stopPropagation()}>
        <div className="report-modal-header">
          <h2>{title}</h2>
          <button type="button" className="filter-clear-btn" style={{ fontSize: 22 }} onClick={onClose} aria-label="Close">×</button>
        </div>

        <div className="report-modal-body">
          {error && <div className="error-banner">{error}</div>}

          {!selected && (
            <div>
              <p style={{ margin: '0 0 12px', fontSize: 13, color: '#788398' }}>
                Pick the stock receipt the goods came on. Only units still unsold in stock can be returned.
              </p>
              {!purchaseId && (
                <input type="text" placeholder="Search supplier, invoice # or receipt ID…" value={search} onChange={e => setSearch(e.target.value)}
                  style={{ ...input, padding: '8px 12px', borderRadius: 8, marginBottom: 12 }} />
              )}
              <div style={{ maxHeight: 380, overflowY: 'auto', border: '1px solid #EDF2F7', borderRadius: 8 }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                  <thead>
                    <tr style={{ background: '#F8FAFC', borderBottom: '1px solid #DDE4ED', textAlign: 'left' }}>
                      <th style={cell}>Supplier</th><th style={cell}>Invoice #</th><th style={cell}>Date</th>
                      <th style={{ ...cell, textAlign: 'right' }}>Total</th><th style={{ ...cell, textAlign: 'right' }}>Returned</th>
                      <th style={{ ...cell, textAlign: 'right' }}>Payable</th><th style={cell} />
                    </tr>
                  </thead>
                  <tbody>
                    {loading ? <tr><td colSpan={7} style={{ padding: 20, textAlign: 'center' }}>Loading…</td></tr>
                      : !list.length ? <tr><td colSpan={7} style={{ padding: 20, textAlign: 'center' }}>No stock receipts found{supplierName ? ` for ${supplierName}` : ''}.</td></tr>
                      : list.map(p => (
                        <tr key={p.id} style={{ borderBottom: '1px solid #EDF2F7' }}>
                          <td style={cell}><strong>{p.supplierName}</strong></td>
                          <td style={cell}>{p.supplierInvoice}</td>
                          <td style={cell}>{formatDateINR(seconds(p) ? new Date(seconds(p)! * 1000).toISOString() : null)}</td>
                          <td style={{ ...cell, textAlign: 'right' }}>{formatINR(p.total)}</td>
                          <td style={{ ...cell, textAlign: 'right' }}>{p.returnedAmount ? formatINR(p.returnedAmount) : '—'}</td>
                          <td style={{ ...cell, textAlign: 'right', fontWeight: 600, color: p.payable > 0 ? '#DC2626' : '#16A34A' }}>{formatINR(p.payable)}</td>
                          <td style={{ ...cell, textAlign: 'center' }}>
                            <button type="button" className="report-btn primary" style={{ padding: '3px 10px', fontSize: 12 }} onClick={() => void openPurchase(p.id)}>Select</button>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {selected && (
            <div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12, padding: 12, background: '#F8FAFC', borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
                <div><strong>Invoice #:</strong> {selected.purchase.supplierInvoice}</div>
                <div><strong>Already returned:</strong> {formatINR(selected.purchase.returnedAmount)}</div>
                <div><strong>Payable now:</strong> <span style={{ color: '#DC2626', fontWeight: 700 }}>{formatINR(selected.purchase.payable)}</span></div>
              </div>

              {nothingReturnable && <div className="error-banner">Nothing on this receipt can be returned: every unit is already returned or sold.</div>}

              <div style={{ maxHeight: 300, overflowY: 'auto', border: '1px solid #EDF2F7', borderRadius: 8, marginBottom: 14 }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                  <thead>
                    <tr style={{ background: '#F8FAFC', borderBottom: '1px solid #DDE4ED', textAlign: 'left' }}>
                      <th style={cell}>Item / SKU</th>
                      <th style={{ ...cell, textAlign: 'center' }}>Received</th>
                      <th style={{ ...cell, textAlign: 'center' }}>Returned</th>
                      <th style={{ ...cell, textAlign: 'center' }} title="Units on the shelf now, not sold and not held for an order">Unsold in stock</th>
                      <th style={{ ...cell, textAlign: 'center' }}>Can return</th>
                      <th style={{ ...cell, textAlign: 'right' }}>Unit cost</th>
                      <th style={{ ...cell, width: 90 }}>Return qty</th>
                      <th style={cell}>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.items.map(l => {
                      const inp = inputs[l.lineIndex] || { quantity: 0, reason: 'damaged', note: '' };
                      const disabled = l.returnable <= 0;
                      return (
                        <tr key={l.lineIndex} style={{ borderBottom: '1px solid #EDF2F7', opacity: disabled ? 0.55 : 1 }}>
                          <td style={cell}><strong>{l.name}</strong><div style={{ fontSize: 11, color: '#788398' }}>{l.sku}</div></td>
                          <td style={{ ...cell, textAlign: 'center' }}>{l.purchased}</td>
                          <td style={{ ...cell, textAlign: 'center' }}>{l.alreadyReturned || '—'}</td>
                          <td style={{ ...cell, textAlign: 'center' }}>{Math.max(0, l.inStock - l.reserved)}{l.reserved > 0 && <div style={{ fontSize: 10.5, color: '#788398' }}>{l.reserved} held for orders</div>}</td>
                          <td style={{ ...cell, textAlign: 'center', fontWeight: 700, color: disabled ? '#788398' : '#16A34A' }}>
                            {l.returnable}{disabled && l.blockedReason && <div style={{ fontSize: 10.5, fontWeight: 400 }}>{l.blockedReason}</div>}
                          </td>
                          <td style={{ ...cell, textAlign: 'right' }}>{formatINR(l.unitCost)}</td>
                          <td style={cell}>
                            <input type="number" min={0} max={l.returnable} step={1} disabled={disabled} value={inp.quantity}
                              aria-label={`Return quantity for ${l.name}`}
                              onChange={e => setLine(l.lineIndex, { quantity: Math.min(l.returnable, Math.max(0, Math.floor(Number(e.target.value) || 0))) })}
                              style={input} />
                          </td>
                          <td style={cell}>
                            <select value={inp.reason} disabled={disabled} onChange={e => setLine(l.lineIndex, { reason: e.target.value })} style={input}>
                              {REASONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                            </select>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 14 }}>
                <label style={{ fontSize: 12.5, fontWeight: 600 }}>Supplier credit note ref
                  <input type="text" placeholder="e.g. CN-1049" value={creditNoteRef} onChange={e => setCreditNoteRef(e.target.value)} style={{ ...input, marginTop: 4, padding: '7px 10px' }} />
                </label>
                <label style={{ fontSize: 12.5, fontWeight: 600 }}>Note
                  <input type="text" placeholder="Transport details or remarks" value={generalNote} onChange={e => setGeneralNote(e.target.value)} style={{ ...input, marginTop: 4, padding: '7px 10px' }} />
                </label>
              </div>

              <div style={{ background: '#F8FAFC', border: '1px solid #DDE4ED', borderRadius: 8, padding: 14 }}>
                <h4 style={{ margin: '0 0 10px', fontSize: 12.5, textTransform: 'uppercase', color: '#151526' }}>What this return will do</h4>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10, fontSize: 13 }}>
                  <div><span style={{ color: '#788398' }}>Stock reduced</span><strong style={{ display: 'block', fontSize: 16 }}>−{preview.units} unit(s)</strong></div>
                  <div><span style={{ color: '#788398' }}>Return value</span><strong style={{ display: 'block', fontSize: 16 }}>{formatINR(preview.total)}</strong></div>
                  <div><span style={{ color: '#788398' }}>Payable reduced</span><strong style={{ display: 'block', fontSize: 16, color: '#16A34A' }}>{formatINR(preview.payableReduction)}</strong></div>
                  <div><span style={{ color: '#788398' }}>Supplier credit</span><strong style={{ display: 'block', fontSize: 16 }}>{formatINR(preview.excessCredit)}</strong></div>
                </div>
                <p style={{ margin: '10px 0 0', fontSize: 11.5, color: '#788398' }}>
                  Stock drops on the product itself, so POS, inventory and the website all show the new quantity. A stock movement is logged and the supplier statement updates.
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="report-modal-footer">
          {selected && !purchaseId && <button type="button" className="report-btn secondary" onClick={() => { setSelected(null); setError(''); }} disabled={busy}>Back</button>}
          <button type="button" className="report-btn secondary" onClick={onClose} disabled={busy}>Cancel</button>
          {selected && (
            <button type="button" className="report-btn primary" onClick={() => void submit()} disabled={busy || preview.units <= 0}>
              {busy ? 'Recording return…' : `Return ${preview.units || ''} unit(s)`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
