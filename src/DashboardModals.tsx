// Quick-action modals opened from the dashboard (receive udhar, receive purchase,
// barcode print, pay supplier). Split out of Dashboard.tsx.
import React, { useEffect, useState, useMemo } from 'react';
import { readAdmin, writeAdmin } from './adminApi';
import { PurchaseReceive, type PurchaseInput } from './PurchaseReceive';
import { BarcodeBatch, type BatchLabelProduct } from './BarcodeBatch';
import { SupplierPaymentDialog } from './Commerce';

export function ReceiveUdharModal({
  initialCustomer,
  onClose,
  onSuccess
}: {
  initialCustomer: { key: string; name: string; phone: string; balance: number } | null;
  onClose: () => void;
  onSuccess: (msg: string) => void;
}) {
  const [customers, setCustomers] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedKey, setSelectedKey] = useState(initialCustomer?.key || '');
  const [amount, setAmount] = useState(initialCustomer && initialCustomer.balance > 0 ? String(initialCustomer.balance) : '');
  const [method, setMethod] = useState<'cash' | 'upi' | 'card'>('cash');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setLoading(true);
    readAdmin<{ items: any[] }>('credit/customers')
      .then(res => {
        setCustomers(res.items || []);
      })
      .catch(err => setError((err as Error).message))
      .finally(() => setLoading(false));
  }, []);

  const selectedCustomer = useMemo(() => {
    return customers.find(c => c.customerKey === selectedKey) || (initialCustomer ? {
      customerKey: initialCustomer.key,
      name: initialCustomer.name,
      phone: initialCustomer.phone,
      summary: { balance: initialCustomer.balance }
    } : null);
  }, [customers, selectedKey, initialCustomer]);

  const filteredCustomers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return customers.filter(c => {
      const match = `${c.name} ${c.phone}`.toLowerCase().includes(q);
      return match;
    });
  }, [customers, search]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedKey) {
      setError('Please select a customer.');
      return;
    }
    const num = Number(amount);
    if (!num || num <= 0) {
      setError('Enter a valid repayment amount.');
      return;
    }
    if (selectedCustomer && num > selectedCustomer.summary.balance) {
      setError(`Amount cannot exceed customer's outstanding balance of ₹${selectedCustomer.summary.balance}.`);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await writeAdmin('credit/entries', {
        requestId: crypto.randomUUID(),
        customerKey: selectedKey,
        kind: 'payment',
        amount: num,
        paymentMethod: method,
        note: note.trim()
      });
      onSuccess(`Udhar payment of ₹${num.toLocaleString('en-IN')} recorded for ${selectedCustomer?.name || 'customer'}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dashboard-modal-backdrop" onClick={onClose}>
      <div className="dashboard-modal-panel" onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <h2 style={{ margin: 0, fontSize: 18 }}>Receive Udhar Payment</h2>
          <button type="button" className="icon-button" onClick={onClose}>×</button>
        </div>

        {error && <div className="error-banner" style={{ marginBottom: 14 }}>{error}</div>}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Customer Selection */}
          <div>
            <label style={{ display: 'block', fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
              Select Customer *
            </label>
            {!initialCustomer && (
              <input
                type="text"
                placeholder="Search by customer name or phone…"
                value={search}
                onChange={e => setSearch(e.target.value)}
                style={{
                  width: '100%',
                  padding: '8px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--line)',
                  background: 'var(--bg)',
                  color: 'var(--text)',
                  marginBottom: 8
                }}
              />
            )}
            <select
              required
              value={selectedKey}
              onChange={e => {
                setSelectedKey(e.target.value);
                const found = customers.find(c => c.customerKey === e.target.value);
                if (found && found.summary?.balance > 0) {
                  setAmount(String(found.summary.balance));
                }
              }}
              style={{
                width: '100%',
                padding: '8px 12px',
                borderRadius: 8,
                border: '1px solid var(--line)',
                background: 'var(--bg)',
                color: 'var(--text)'
              }}
            >
              <option value="">-- Choose Customer --</option>
              {filteredCustomers.map(c => (
                <option key={c.customerKey} value={c.customerKey}>
                  {c.name} ({c.phone}) - Outstanding: ₹{c.summary?.balance || 0}
                </option>
              ))}
            </select>
          </div>

          {selectedCustomer && (
            <div style={{ padding: '10px 14px', borderRadius: 8, background: 'var(--accent-bg)', border: '1px solid var(--line)' }}>
              <div style={{ fontSize: 13 }}>
                <strong>{selectedCustomer.name}</strong> · {selectedCustomer.phone}
              </div>
              <div style={{ fontSize: 14, marginTop: 4 }}>
                Current Outstanding: <strong style={{ color: '#EF4444' }}>₹{selectedCustomer.summary?.balance || 0}</strong>
              </div>
            </div>
          )}

          {/* Amount */}
          <div>
            <label style={{ display: 'block', fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
              Payment Received Amount (₹) *
            </label>
            <input
              type="number"
              required
              min="0.01"
              step="0.01"
              placeholder="Enter amount"
              value={amount}
              onChange={e => setAmount(e.target.value)}
              style={{
                width: '100%',
                padding: '8px 12px',
                borderRadius: 8,
                border: '1px solid var(--line)',
                background: 'var(--bg)',
                color: 'var(--text)'
              }}
            />
          </div>

          {/* Payment Method */}
          <div>
            <label style={{ display: 'block', fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
              Payment Method *
            </label>
            <select
              value={method}
              onChange={e => setMethod(e.target.value as any)}
              style={{
                width: '100%',
                padding: '8px 12px',
                borderRadius: 8,
                border: '1px solid var(--line)',
                background: 'var(--bg)',
                color: 'var(--text)'
              }}
            >
              <option value="cash">Cash</option>
              <option value="upi">UPI / QR Code</option>
              <option value="card">Card / POS Terminal</option>
            </select>
          </div>

          {/* Note */}
          <div>
            <label style={{ display: 'block', fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
              Payment Reference / Note (Optional)
            </label>
            <input
              type="text"
              maxLength={200}
              placeholder="e.g. Cleared bill or UPI transaction ID"
              value={note}
              onChange={e => setNote(e.target.value)}
              style={{
                width: '100%',
                padding: '8px 12px',
                borderRadius: 8,
                border: '1px solid var(--line)',
                background: 'var(--bg)',
                color: 'var(--text)'
              }}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 10 }}>
            <button type="button" className="button secondary" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="button primary" disabled={busy || !selectedKey || !Number(amount)}>
              {busy ? 'Saving…' : 'Record Payment'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function PurchaseReceiveModal({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) {
  const [products, setProducts] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all([
      readAdmin<{ items: any[] }>('products'),
      readAdmin<{ items: any[] }>('suppliers')
    ])
      .then(([prodRes, suppRes]) => {
        setProducts(prodRes.items || []);
        setSuppliers(suppRes.items || []);
      })
      .catch(e => setError((e as Error).message))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="dashboard-modal-backdrop" onClick={onClose}>
      <div className="dashboard-modal-panel" style={{ width: 'min(920px, 96vw)' }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <h2 style={{ margin: 0, fontSize: 18 }}>Receive Stock</h2>
          <button type="button" className="icon-button" onClick={onClose}>×</button>
        </div>

        {error && <div className="error-banner" style={{ marginBottom: 14 }}>{error}</div>}

        {loading ? (
          <p>Loading suppliers and product catalog…</p>
        ) : (
          <PurchaseReceive
            products={products}
            suppliers={suppliers}
            receive={async (input: PurchaseInput) => {
              await writeAdmin('purchases/receive', input);
              onSuccess();
            }}
          />
        )}
      </div>
    </div>
  );
}

export function BarcodeModal({ onClose }: { onClose: () => void }) {
  const [products, setProducts] = useState<BatchLabelProduct[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    readAdmin<{ items: any[] }>('products')
      .then(res => setProducts(res.items || []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="dashboard-modal-backdrop" onClick={onClose}>
      <div className="dashboard-modal-panel" style={{ width: 'min(1080px, 96vw)' }} onClick={e => e.stopPropagation()}>
        {loading ? (
          <p>Loading product catalog for barcodes…</p>
        ) : (
          <BarcodeBatch products={products} onClose={onClose} />
        )}
      </div>
    </div>
  );
}

export function PaySupplierModal({
  preselectedPurchaseId,
  onClose,
  onSuccess
}: {
  preselectedPurchaseId: string | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [balances, setBalances] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all([
      readAdmin<{ items: any[] }>('suppliers'),
      readAdmin<{ items: Array<{ id: string; balance: number }> }>('suppliers/balances').catch(() => ({ items: [] }))
    ])
      .then(([suppRes, balRes]) => {
        setSuppliers(suppRes.items || []);
        const map: Record<string, number> = {};
        for (const item of balRes.items || []) {
          map[item.id] = item.balance;
        }
        setBalances(map);
      })
      .catch(e => setError((e as Error).message))
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="dashboard-modal-backdrop" onClick={onClose}>
        <div className="dashboard-modal-panel" onClick={e => e.stopPropagation()}>
          <p>Loading supplier balances…</p>
        </div>
      </div>
    );
  }

  return (
    <SupplierPaymentDialog
      initialSupplierId={preselectedPurchaseId ? suppliers.find(s => s.id === preselectedPurchaseId)?.id : undefined}
      suppliers={suppliers}
      balances={balances}
      onClose={onClose}
      onPaid={onSuccess}
    />
  );
}
