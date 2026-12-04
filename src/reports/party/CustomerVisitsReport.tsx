import { useState, useEffect, useCallback, useMemo } from 'react';
import { readAdmin } from '../../adminApi';
import { ReportHeader } from '../shared/ReportHeader';
import { ReportFilters, type FilterState, computeDatePreset } from '../shared/ReportFilters';
import { SummaryCards, type MetricCardItem } from '../shared/SummaryCards';
import { DataTable, type ColumnDef } from '../shared/DataTable';
import { downloadCsv, formatINR, formatDateINR, formatDateTimeINR } from '../shared/exportUtils';

type View = 'daily' | 'new' | 'visits' | 'customers';
const dayNames = (r: DailyRow) => r.customerList.map(c => `${c.name}${c.phone ? ` (${c.phone})` : ''}${c.bills > 1 ? ` ×${c.bills}` : ''}${c.isNew ? ' [new]' : ''}`).join('; ');

type DayCustomer = { name: string; phone: string; bills: number; isNew: boolean };
type DailyRow = { date: string; bills: number; uniqueCustomers: number; newCustomers: number; returningCustomers: number; walkInBills: number; sales: number; averageBill: number; customerList: DayCustomer[] };
type VisitRow = { id: string; invoiceId: string; date: string | null; customerName: string; phone: string; type: 'New' | 'Returning' | 'Walk-in'; channel: string; amount: number };
type CustomerRow = { customerKey: string; name: string; phone: string; visits: number; spend: number; lastVisit: string | null; isNew: boolean };
type NewCustomer = { customerKey: string; name: string; phone: string; firstVisit: string | null; firstBillId: string; firstBillAmount: number; channel: string; visitsInPeriod: number; spendInPeriod: number };
type NewDayRow = { date: string; count: number; firstBillTotal: number; customers: NewCustomer[] };
type VisitsData = {
  summary: { totalVisits: number; uniqueCustomers: number; newCustomers: number; returningCustomers: number; walkInBills: number; activeDays: number; averageVisitsPerDay: number; totalSales: number };
  daily: DailyRow[];
  customers: CustomerRow[];
  newCustomersDaily: NewDayRow[];
  visits: VisitRow[];
};

const EMPTY: VisitsData = {
  summary: { totalVisits: 0, uniqueCustomers: 0, newCustomers: 0, returningCustomers: 0, walkInBills: 0, activeDays: 0, averageVisitsPerDay: 0, totalSales: 0 },
  daily: [],
  customers: [],
  newCustomersDaily: [],
  visits: []
};

export function CustomerVisitsReport() {
  const [filters, setFilters] = useState<FilterState>(() => {
    const range = computeDatePreset('thisMonth');
    return { preset: 'thisMonth', fromDate: range.fromDate, toDate: range.toDate, searchQuery: '' };
  });
  const [channel, setChannel] = useState('');
  const [view, setView] = useState<View>('daily');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState<VisitsData>(EMPTY);
  const [lastUpdated, setLastUpdated] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const q = new URLSearchParams({ from: filters.fromDate, to: filters.toDate, channel });
      const res = await readAdmin<VisitsData>(`reports/party/customer-visits?${q.toString()}`);
      setData({ ...EMPTY, ...res, newCustomersDaily: res.newCustomersDaily || [], daily: (res.daily || []).map(d => ({ ...d, customerList: d.customerList || [] })) });
      setLastUpdated(new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [filters, channel]);

  useEffect(() => { loadData(); }, [loadData]);

  const handleExportCsv = () => {
    if (view === 'daily') {
      downloadCsv(`Customer_Visits_Daily_${filters.fromDate}_to_${filters.toDate}`,
        ['Date', 'Bills (Visits)', 'Unique Customers', 'New Customers', 'Returning Customers', 'Walk-in Bills', 'Sales', 'Average Bill', 'Customers (phone)'],
        data.daily.map(r => [r.date, r.bills, r.uniqueCustomers, r.newCustomers, r.returningCustomers, r.walkInBills, r.sales, r.averageBill, dayNames(r)]));
    } else if (view === 'new') {
      downloadCsv(`New_Customers_${filters.fromDate}_to_${filters.toDate}`,
        ['First Visit Date', 'Time', 'Customer', 'Phone', 'First Bill #', 'First Bill Amount', 'Channel', 'Visits in Period', 'Spend in Period'],
        data.newCustomersDaily.flatMap(d => d.customers.map(c => [d.date, formatDateTimeINR(c.firstVisit), c.name, c.phone, c.firstBillId, c.firstBillAmount, c.channel, c.visitsInPeriod, c.spendInPeriod])));
    } else if (view === 'visits') {
      downloadCsv(`Customer_Visits_Log_${filters.fromDate}_to_${filters.toDate}`,
        ['Date & Time', 'Customer', 'Phone', 'Type', 'Bill #', 'Channel', 'Amount'],
        data.visits.map(r => [formatDateTimeINR(r.date), r.customerName, r.phone, r.type, r.invoiceId, r.channel, r.amount]));
    } else {
      downloadCsv(`Customer_Visits_Customers_${filters.fromDate}_to_${filters.toDate}`,
        ['Customer', 'Phone', 'Visits', 'Spend', 'Last Visit', 'New / Returning'],
        data.customers.map(r => [r.name, r.phone, r.visits, r.spend, formatDateINR(r.lastVisit), r.isNew ? 'New' : 'Returning']));
    }
  };

  const s = data.summary;
  const summaryCards: MetricCardItem[] = useMemo(() => [
    { label: 'Total Visits', value: s.totalVisits, isCurrency: false, subtext: `${s.averageVisitsPerDay} per active day (${s.activeDays} days)` },
    { label: 'Unique Customers', value: s.uniqueCustomers, isCurrency: false, subtext: 'Identified by mobile / email', variant: 'info' },
    { label: 'New Customers', value: s.newCustomers, isCurrency: false, subtext: 'First-ever bill in this period', variant: 'positive' },
    { label: 'Returning Customers', value: s.returningCustomers, isCurrency: false, subtext: 'Had bought before this period' },
    { label: 'Walk-in Bills', value: s.walkInBills, isCurrency: false, subtext: 'Bills without customer details', variant: s.walkInBills ? 'warning' : 'default' },
    { label: 'Sales from Visits', value: s.totalSales, subtext: 'Total of non-cancelled bills' }
  ], [s]);

  const dailyColumns: ColumnDef<DailyRow>[] = useMemo(() => [
    { key: 'date', header: 'Date', sortable: true, render: r => <strong>{formatDateINR(r.date)}</strong> },
    { key: 'bills', header: 'Visits (Bills)', align: 'right', sortable: true },
    { key: 'uniqueCustomers', header: 'Unique Customers', align: 'right', sortable: true },
    { key: 'newCustomers', header: 'New', align: 'right', sortable: true, render: r => r.newCustomers ? <span className="badge badge-green">{r.newCustomers}</span> : '—' },
    { key: 'returningCustomers', header: 'Returning', align: 'right', sortable: true },
    {
      key: 'customerList', header: 'Customers who visited',
      render: r => r.customerList.length ? (
        <div style={{ display: 'grid', gap: 4, minWidth: 260 }}>
          {r.customerList.map((c, i) => (
            <div key={`${c.phone}-${i}`} style={{ display: 'flex', alignItems: 'center', gap: 8, whiteSpace: 'nowrap' }}>
              <strong>{c.name}</strong>
              {c.phone ? <a href={`tel:${c.phone}`} style={{ color: '#475569', fontVariantNumeric: 'tabular-nums' }}>{c.phone}</a> : <span style={{ color: '#94A3B8' }}>No phone</span>}
              {c.bills > 1 && <span style={{ color: '#788398', fontSize: 12 }}>×{c.bills} bills</span>}
              {c.isNew && <span className="badge badge-green">New</span>}
            </div>
          ))}
        </div>
      ) : <span style={{ color: '#788398' }}>Walk-ins only</span>
    },
    { key: 'walkInBills', header: 'Walk-in Bills', align: 'right', sortable: true },
    { key: 'sales', header: 'Sales (₹)', align: 'right', sortable: true, render: r => formatINR(r.sales) },
    { key: 'averageBill', header: 'Avg Bill (₹)', align: 'right', sortable: true, render: r => formatINR(r.averageBill) }
  ], []);

  const newColumns: ColumnDef<NewDayRow>[] = useMemo(() => [
    { key: 'date', header: 'Date', sortable: true, render: r => <strong>{formatDateINR(r.date)}</strong> },
    { key: 'count', header: 'New Customers', align: 'right', sortable: true, render: r => <span className="badge badge-green">{r.count}</span> },
    {
      key: 'customers', header: 'First-time customers',
      render: r => (
        <div style={{ display: 'grid', gap: 4, minWidth: 320 }}>
          {r.customers.map(c => (
            <div key={c.customerKey} style={{ display: 'flex', alignItems: 'center', gap: 8, whiteSpace: 'nowrap' }}>
              <strong>{c.name}</strong>
              {c.phone ? <a href={`tel:${c.phone}`} style={{ color: '#475569', fontVariantNumeric: 'tabular-nums' }}>{c.phone}</a> : <span style={{ color: '#94A3B8' }}>No phone</span>}
              <span style={{ color: '#788398', fontSize: 12 }}>{c.firstBillId} · {formatINR(c.firstBillAmount)} · {c.channel}</span>
              {c.visitsInPeriod > 1 && <span className="badge badge-gray">Came back ×{c.visitsInPeriod - 1}</span>}
            </div>
          ))}
        </div>
      )
    },
    { key: 'firstBillTotal', header: 'First Bills (₹)', align: 'right', sortable: true, render: r => formatINR(r.firstBillTotal) }
  ], []);

  const visitColumns: ColumnDef<VisitRow>[] = useMemo(() => [
    { key: 'date', header: 'Date & Time', sortable: true, render: r => formatDateTimeINR(r.date) },
    { key: 'customerName', header: 'Customer', sortable: true, render: r => <strong>{r.customerName}</strong> },
    { key: 'phone', header: 'Phone', render: r => r.phone || '—' },
    { key: 'type', header: 'Type', render: r => <span className={`badge ${r.type === 'New' ? 'badge-green' : r.type === 'Walk-in' ? 'badge-amber' : 'badge-gray'}`}>{r.type}</span> },
    { key: 'invoiceId', header: 'Bill #' },
    { key: 'channel', header: 'Channel' },
    { key: 'amount', header: 'Amount (₹)', align: 'right', sortable: true, render: r => formatINR(r.amount) }
  ], []);

  const customerColumns: ColumnDef<CustomerRow>[] = useMemo(() => [
    { key: 'name', header: 'Customer', sortable: true, render: r => <strong>{r.name}</strong> },
    { key: 'phone', header: 'Phone', render: r => r.phone || '—' },
    { key: 'visits', header: 'Visits', align: 'right', sortable: true },
    { key: 'spend', header: 'Spend (₹)', align: 'right', sortable: true, render: r => formatINR(r.spend) },
    { key: 'lastVisit', header: 'Last Visit', sortable: true, render: r => formatDateINR(r.lastVisit) },
    { key: 'isNew', header: 'Type', render: r => <span className={`badge ${r.isNew ? 'badge-green' : 'badge-gray'}`}>{r.isNew ? 'New' : 'Returning'}</span> }
  ], []);

  const selectStyle = { padding: '7px 12px', borderRadius: 6, border: '1px solid #DDE4ED', background: '#F8FAFC', fontSize: 13 };

  return (
    <>
      <ReportHeader
        title="Customer Visits"
        description="Date-wise footfall: how many customers visited, new vs returning, walk-in bills and sales for any period."
        lastUpdated={lastUpdated}
        loading={loading}
        onRefresh={loadData}
        onExportCsv={handleExportCsv}
      />

      <div style={{ background: '#FFFFFF', border: '1px solid #DDE4ED', borderRadius: 12, padding: 16, display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>Channel:</span>
          <select value={channel} onChange={e => setChannel(e.target.value)} style={selectStyle}>
            <option value="">All (Store + Website)</option>
            <option value="pos">Store (POS)</option>
            <option value="website">Website</option>
          </select>
        </label>
        <label style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>View:</span>
          <select value={view} onChange={e => setView(e.target.value as View)} style={selectStyle}>
            <option value="daily">Date-wise (with customer names)</option>
            <option value="new">New customers (first-time, date-wise)</option>
            <option value="visits">Visit log (every bill)</option>
            <option value="customers">Customer-wise totals</option>
          </select>
        </label>
      </div>

      <ReportFilters filters={filters} onChange={setFilters} showSearch={false} />

      {error && <div className="error-banner" style={{ margin: '0 0 16px' }}>{error}</div>}

      <SummaryCards cards={summaryCards} />

      {view === 'daily' && <DataTable columns={dailyColumns} data={data.daily} keyField="date" loading={loading} emptyMessage="No customer visits in the selected period." />}
      {view === 'new' && <DataTable columns={newColumns} data={data.newCustomersDaily} keyField="date" loading={loading} emptyMessage="No first-time customers in the selected period." />}
      {view === 'visits' && <DataTable columns={visitColumns} data={data.visits} keyField="id" loading={loading} emptyMessage="No customer visits in the selected period." />}
      {view === 'customers' && <DataTable columns={customerColumns} data={data.customers} keyField="customerKey" loading={loading} emptyMessage="No identified customers visited in the selected period." />}
    </>
  );
}
