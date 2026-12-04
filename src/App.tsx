import { Component, lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDownUp, ArrowRight, BarChart3, ChevronRight, FileText,
  LayoutDashboard, LockKeyhole, LogOut, PanelLeftClose, PanelLeftOpen, MessageCircle, Moon, Package, RefreshCw, ShieldCheck,
  ShoppingBag, Sun, Truck, Users, Search, type LucideIcon } from 'lucide-react';
import type { Owner } from '../shared/contracts';
import { BrandLogo } from './BrandLogo';

const CommerceView = lazy(() => import('./Commerce').then(m => ({ default: m.CommerceView })));
const Dashboard = lazy(() => import('./Dashboard').then(m => ({ default: m.Dashboard })));
const StaffSettings = lazy(() => import('./StaffSettings').then(m => ({ default: m.StaffSettings })));
const CreditView = lazy(() => import('./CreditView').then(m => ({ default: m.CreditView })));
const WhatsAppView = lazy(() => import('./WhatsAppView').then(m => ({ default: m.WhatsAppView })));
const ReportsWorkspace = lazy(() => import('./reports/ReportsWorkspace').then(m => ({ default: m.ReportsWorkspace })));
const CommandPalette = lazy(() => import('./CommandPalette').then(m => ({ default: m.CommandPalette })));

async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  if (response.status === 401 && !url.includes('/auth/')) window.location.assign('/login');
  if (!(response.headers.get('content-type') || '').includes('application/json')) throw new Error('The admin API is not connected on this deployment. Check the Vercel function and environment settings.');
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please retry.'), { status: response.status });
  return data;
}
async function post<T>(url: string, body: unknown): Promise<T> {
  const { token } = await api<{ token: string }>('/api/auth/csrf');
  return api<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': token }, body: JSON.stringify(body) });
}
function Brand({ compact = false }: { compact?: boolean }) {
  return <div className="brand"><BrandLogo /><span className="sr-only">{compact ? 'Store' : 'Admin studio'}</span></div>;
}
export function App() {
  const [dark, setDark] = useState(() => localStorage.getItem('bo-theme-v2') === 'dark');
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#131315' : '#ffffff');
    localStorage.setItem('bo-theme-v2', dark ? 'dark' : 'light');
  }, [dark]);
  return <><div className="ambient ambient-one" /><div className="ambient ambient-two" />{window.location.pathname === '/login' ? <Login /> : window.location.pathname === '/enroll' ? <EnrollDevice /> : <Workspace dark={dark} toggleTheme={() => setDark(!dark)} />}</>;
}
function Login() {
  if (new URLSearchParams(location.search).has('desktop-pair')) return <DesktopPairing />;
  return <PinLogin />;
}
function DesktopPairing() {
  const [invite, setInvite] = useState('');
  const [error, setError] = useState('');
  function open(event: FormEvent) {
    event.preventDefault();
    try {
      const url = new URL(invite.trim());
      if (url.origin !== location.origin || url.pathname !== '/enroll' || !new URLSearchParams(url.hash.slice(1)).has('token')) throw new Error();
      location.assign(url.href);
    } catch { setError('Paste the one-time device invitation from the POS owner.'); }
  }
  return <main className="device-enroll-page"><form className="login-card glass" onSubmit={open}>
    <h1>Pair this PC</h1><label htmlFor="desktop-invite">Device invitation</label>
    <input id="desktop-invite" value={invite} onChange={e => setInvite(e.target.value)} required autoComplete="off" />
    {error && <p role="alert">{error}</p>}
    <button className="button primary">Open invitation</button> <a href="/login">Back to sign in</a>
  </form></main>;
}
function PinLogin() {
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deviceStatus, setDeviceStatus] = useState<{ loginAvailable: boolean; disabled?: boolean } | null>(null);
  const pinInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!busy) pinInput.current?.focus(); }, [busy]);
  useEffect(() => { api<{ loginAvailable: boolean; disabled?: boolean }>('/api/auth/device/status').then(setDeviceStatus).catch(cause => setError((cause as Error).message)); }, []);
  async function signIn(value: string) {
    if (busy) return;
    setBusy(true); setError('');
    try { await post('/api/auth/login', { pin: value }); window.location.assign('/'); }
    catch (cause) { setError((cause as Error).message); setPin(''); setBusy(false); }
  }
  function submit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); void signIn(pin); }
  function changePin(value: string) {
    const digits = value.replace(/\D/g, '').slice(0, 4);
    setPin(digits);
    if (digits.length === 4 && deviceStatus?.loginAvailable) void signIn(digits);
  }
  return <main className="login-page"><section className="login-side"><div className="login-card glass"><Brand /><span className="pill"><LockKeyhole size={14} /> Shop access</span><h1>Billing starts here</h1><p>Enter your four-digit shop PIN.</p><form onSubmit={submit}><label htmlFor="pin">Shop PIN</label><input id="pin" ref={pinInput} type="password" inputMode="numeric" pattern="[0-9]{4}" minLength={4} maxLength={4} autoComplete="off" required autoFocus disabled={busy} className="pin-input" placeholder="••••" value={pin} onChange={event => changePin(event.target.value)} />{deviceStatus?.disabled && <p role="status">Hosted access is disabled.</p>}{deviceStatus && !deviceStatus.loginAvailable && !deviceStatus.disabled && <p role="status">This device needs a one-time trust link from the shop owner.</p>}{new URLSearchParams(window.location.search).has('paired') && <p role="status">Device trusted. Enter your PIN.</p>}{error && <p className="error" role="alert">{error}</p>}<button className="button primary login-submit" disabled={busy || !deviceStatus?.loginAvailable}>{busy ? 'Signing in…' : 'Open billing'}<ArrowRight size={17} /></button></form></div></section></main>;
}
function EnrollDevice() {
  const [token] = useState(() => {
    const value = new URLSearchParams(window.location.hash.slice(1)).get('token') || '';
    history.replaceState(null, '', '/enroll');
    return value;
  });
  const [label, setLabel] = useState('My device');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(token ? '' : 'This invitation link is missing its one-time token.');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError('');
    try { await post('/api/auth/device/enroll', { token, label }); window.location.assign('/login?paired=1'); }
    catch (cause) { setError((cause as Error).message); setBusy(false); }
  }
  return <main className="device-enroll-page"><div className="login-card glass"><Brand /><span className="eyebrow">ONE-TIME SETUP</span><h1>Trust this device</h1><p>Pair this browser with the shop POS. After pairing, daily sign-in uses only your PIN.</p><form onSubmit={event => void submit(event)}><label htmlFor="device-label">Device name</label><input id="device-label" value={label} onChange={event => setLabel(event.target.value)} maxLength={60} minLength={1} required placeholder="Shop laptop or my phone" />{error && <p className="error" role="alert">{error}</p>}<button className="button primary login-submit" disabled={busy || !token}>{busy ? 'Pairing…' : 'Trust this device'}<ArrowRight size={17} /></button></form><p className="muted">This invitation works once and expires after 10 minutes.</p></div></main>;
}
const primaryTabs: { id: string; label: string; icon: LucideIcon }[] = [
  { id: 'pos', label: 'Billing', icon: ShoppingBag },
  { id: 'purchase-orders', label: 'Purchase Orders', icon: FileText },
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'products', label: 'Products', icon: Package },
  { id: 'customers', label: 'Customers', icon: Users },
  { id: 'suppliers', label: 'Suppliers', icon: Truck },
  { id: 'credit', label: 'Credit / Udhar', icon: ArrowDownUp },
  { id: 'inventory', label: 'Inventory', icon: ArrowDownUp },
  { id: 'orders', label: 'Orders', icon: FileText }
];
const moreTabs: { id: string; label: string; icon: LucideIcon }[] = [
  { id: 'reports', label: 'Reports', icon: BarChart3 },
  { id: 'whatsapp', label: 'WhatsApp', icon: MessageCircle },
  { id: 'sync', label: 'Sync health', icon: RefreshCw },
  { id: 'security', label: 'Backup & security', icon: ShieldCheck }
];
const tabs = [...primaryTabs, ...moreTabs];
function Workspace({ dark, toggleTheme }: { dark: boolean; toggleTheme: () => void }) {
  const initial = window.location.pathname.slice(1);
  const [tab, setTab] = useState(tabs.some(t => t.id === initial && t.id !== 'login') ? initial : 'pos');
  const [owner, setOwner] = useState<Owner | null>(null);
  const [offlineSession, setOfflineSession] = useState(false);
  const [error, setError] = useState('');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(() => localStorage.getItem('bo-workspace-navigation') === 'hidden');
  const allowed=(id:string)=>owner?.role!=='cashier'||['pos','customers','credit','sync'].includes(id);
  useEffect(()=>{if(owner?.role==='cashier'&&!allowed(tab))navigate('pos');},[owner,tab]);
  const moreMenu = useRef<HTMLDetailsElement>(null);
  function navigate(id: string) {
    if (moreMenu.current) moreMenu.current.open = false;
    if (id === tab) return;
    setTab(id); history.pushState(null, '', id === 'pos' ? '/' : `/${id}`);
    window.scrollTo({ top: 0 });
  }
  useEffect(() => {
    let disposed = false;
    let expiryTimer: number | undefined;
    const verify = () => api<Owner & { desktopOffline?: boolean; offlineUntil?: number }>('/api/auth/me').then(identity => {
      if (disposed) return;
      if (identity) {
        setOwner(identity);
        setOfflineSession(identity.desktopOffline === true);
        window.clearTimeout(expiryTimer);
        if (identity.desktopOffline && identity.offlineUntil) {
          expiryTimer = window.setTimeout(() => window.location.assign('/login'), Math.max(0, identity.offlineUntil - Date.now()));
        }
      }
    }).catch(cause => {
      if (disposed) return;
      // A hosted POS that requires sign-in answers 401: go to the PIN screen.
      if ((cause as { status?: number }).status === 401) { window.location.assign('/login'); return; }
      setOwner({ uid: 'local-owner', email: 'owner@local', role: 'owner', name: 'Owner' });
    });
    void verify();
    window.addEventListener('online', verify);
    const pop = () => {
      const current = window.location.pathname.slice(1);
      setTab(tabs.some(t => t.id === current && t.id !== 'login') ? current : 'pos');
    };
    window.addEventListener('popstate', pop);
    return () => {
      disposed = true;
      window.clearTimeout(expiryTimer);
      window.removeEventListener('online', verify);
      window.removeEventListener('popstate', pop);
    };
  }, []);

  useEffect(() => {
    const handleGlobalKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setPaletteOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleGlobalKey);
    return () => window.removeEventListener('keydown', handleGlobalKey);
  }, []);

  useEffect(() => {
    const label = tabs.find(t => t.id === tab)?.label;
    document.title = label ? `${label} · Brothers Outfit` : 'Brothers Outfit · Studio';
  }, [tab]);
  async function logout() {
    if (!window.confirm('Sign out of the shop workspace?')) return;
    try { await post('/api/auth/logout', {}); } catch (cause) { setError((cause as Error).message); return; }
    localStorage.removeItem('pos-offline-session');
    localStorage.removeItem('pos-activation-cache');
    window.location.assign('/login');
  }
  if (!owner) return <LoadingScreen label="Checking shop access…" />;
  return <div className="workspace" data-sidebar-hidden={sidebarHidden}>
    <aside className="sidebar glass" id="workspace-navigation"><Brand compact /><div className="workspace-label">YOUR WORKSPACE</div><nav aria-label="Main navigation">{primaryTabs.filter(item=>allowed(item.id)).map(item => <button key={item.id} onClick={() => navigate(item.id)} className={`nav-item ${tab === item.id ? 'selected' : ''}`} aria-current={tab === item.id ? 'page' : undefined}><item.icon size={19} />{item.label}{tab === item.id && <span className="nav-dot" />}</button>)}<details className="sidebar-more" ref={moreMenu}><summary>More tools</summary><div className="more-menu">{moreTabs.filter(item=>allowed(item.id)&&(item.id!=='security'||owner?.role==='owner')).map(item => <button key={item.id} onClick={() => navigate(item.id)} className={`nav-item ${tab === item.id ? 'selected' : ''}`}><item.icon size={19} />{item.label}</button>)}</div></details></nav>
      <div className="sidebar-bottom"><div className="sidebar-connection">Shared website catalog · Live store</div>
      <div className="owner"><span className="avatar">BO</span><div><strong>{owner?.name || (owner?.role === 'cashier' ? 'Cashier' : owner?.role === 'manager' ? 'Manager' : 'Store owner')}</strong><small>{owner ? 'Active session' : 'Ready'}</small></div><button className="icon-button" onClick={() => void logout()} aria-label="Sign out" title="Sign out"><LogOut size={17} /></button></div></div>
    </aside>
    <div className="main-area"><header className="topbar">
      <div className="breadcrumbs"><button type="button" className="icon-button workspace-navigation-toggle" title={sidebarHidden ? 'Show workspace menu' : 'Hide workspace menu'} aria-label={sidebarHidden ? 'Show workspace menu' : 'Hide workspace menu'} aria-controls="workspace-navigation" aria-expanded={!sidebarHidden} onClick={() => {
        localStorage.setItem('bo-workspace-navigation', sidebarHidden ? 'visible' : 'hidden');
        setSidebarHidden(!sidebarHidden);
      }}>{sidebarHidden ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}</button>Workspace <ChevronRight size={14} /><strong>{tabs.find(t => t.id === tab)?.label || 'Dashboard'}</strong></div>
      <div
        className="topbar-search-trigger"
        onClick={() => setPaletteOpen(true)}
        title="Global Search (Ctrl+K)"
        role="button"
        tabIndex={0}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') setPaletteOpen(true); }}
      >
        <Search size={15} style={{ color: 'var(--gold)' }} />
        <span>Search actions, products, bills...</span>
        <kbd>Ctrl+K</kbd>
      </div>
      <div className="top-actions">
        <button
          onClick={() => setPaletteOpen(true)}
          className="icon-button topbar-search-icon-btn"
          aria-label="Search actions, products, bills"
        >
          <Search size={18} />
        </button>
        <button onClick={() => void logout()} className="icon-button top-logout" aria-label="Sign out" title="Sign out"><LogOut size={18} /></button>
        <button onClick={toggleTheme} className="icon-button theme-button" aria-label={dark ? 'Use light theme' : 'Use dark theme'}>{dark ? <Sun size={19} /> : <Moon size={19} />}</button>
      </div>
    </header>
    <main className="content" id="main-content">{error && <div className="error-banner" role="alert">{error}<button onClick={() => setError('')}>Dismiss</button></div>}
      {offlineSession && <p role="status">Offline session. Bills queue on this PC. Other operations may require a connection.</p>}
      <ErrorBoundary key={tab}><Suspense fallback={<LoadingScreen label="Loading…" inline />}>
      {tab === 'dashboard' && <Dashboard navigate={navigate} role={owner?.role} />}
      {tab === 'security' && owner?.role === 'owner' && <><StaffSettings /><TrustedDevices /></>}
      {tab === 'reports' && <ReportsWorkspace />}
      {tab === 'credit' && <CreditView />}
      {tab === 'whatsapp' && <WhatsAppView isOwner={owner?.role === 'owner'} onCustomers={() => navigate('customers')} />}
      {['products', 'pos', 'inventory', 'orders', 'customers', 'suppliers', 'purchase-orders', 'sync'].includes(tab) && <CommerceView tab={tab} role={owner?.role} />}
      </Suspense></ErrorBoundary>
      <footer className="page-footer"><span>BROTHERS OUTFIT GALLERY <span className="footer-separator">/</span> STUDIO</span><span>A little more clarity. Every day.</span></footer>
    </main></div>
    {paletteOpen && <Suspense fallback={null}><CommandPalette
      isOpen={paletteOpen}
      onClose={() => setPaletteOpen(false)}
      navigate={navigate}
      role={owner?.role}
    /></Suspense>}
  </div>;
}
type DeviceInfo = { id: string; label: string; createdAt: number; expiresAt: number | null; lastUsedAt: number | null };
function TrustedDevices() {
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [invite, setInvite] = useState<{ url: string; expiresAt: number } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [local] = useState(() => ['localhost', '127.0.0.1'].includes(window.location.hostname));
  async function load() {
    try { setDevices((await api<{ devices: DeviceInfo[] }>('/api/auth/device/list')).devices); }
    catch (cause) { setError((cause as Error).message); }
  }
  useEffect(() => { void load(); }, []);
  async function createInvite() {
    setBusy(true); setError('');
    try { setInvite(await post<{ url: string; expiresAt: number }>('/api/auth/device/invite', {})); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  async function revoke(id: string) {
    setBusy(true); setError('');
    try { await post('/api/auth/device/revoke', { id }); await load(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  return <><PageTitle eyebrow="DEVICE ACCESS" title="Trusted devices" description="Pair your own browsers once. Daily sign-in uses the shop PIN; lost devices can be revoked here." />
    {error && <div className="error-banner" role="alert">{error}</div>}
    <section className="glass device-panel"><h2>Pair a new device</h2><p>Open the invitation link on the phone or computer you want to use. It works once and expires after 10 minutes.</p>{local ? <button className="button primary" disabled={busy} onClick={() => void createInvite()}>Create one-time link</button> : <div className="notice"><LockKeyhole size={18} />Create invitations from the local shop preview at localhost:4310.</div>}
    {invite && <div className="device-invite"><strong>Open this link on the new device before {new Date(invite.expiresAt).toLocaleTimeString('en-IN')}:</strong><a href={invite.url} target="_blank" rel="noreferrer">{invite.url}</a><button className="button secondary" onClick={() => void navigator.clipboard.writeText(invite.url)}>Copy link</button><small>Keep this link private. It grants one device access to the PIN screen.</small></div>}</section>
    <section className="glass device-panel"><h2>Active trusted devices</h2>{devices.length ? devices.map(device => <div className="device-row" key={device.id}><div><strong>{device.label}</strong><small>Trusted {new Date(device.createdAt).toLocaleDateString('en-IN')} · {device.expiresAt == null ? 'Trusted until revoked' : `Expires ${new Date(device.expiresAt).toLocaleDateString('en-IN')}`}</small></div><button className="button secondary" disabled={busy} onClick={() => void revoke(device.id)}>Revoke</button></div>) : <p>No active trusted devices yet.</p>}</section></>;
}
function PageTitle({ eyebrow, title, description }: { eyebrow: string; title: string; description: string }) {
  return <div className="page-title"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1><p>{description}</p></div></div>;
}

function LoadingScreen({ label, inline = false }: { label: string; inline?: boolean }) {
  return <div className={inline ? 'loading-state' : 'loading-state loading-full'} role="status" aria-live="polite"><span className="loading-spinner" aria-hidden="true" /><span>{label}</span></div>;
}
const RELOAD_KEY = 'bo-chunk-reload';
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) {
    // After a new deployment, an open tab can request old code chunks that no longer exist. Reload once automatically.
    const staleChunk = /dynamically imported module|Importing a module script failed|Failed to fetch|error loading/i.test(error.message);
    try {
      const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
      if (staleChunk && Date.now() - last > 30_000) { sessionStorage.setItem(RELOAD_KEY, String(Date.now())); window.location.reload(); return; }
    } catch { /* Storage can be unavailable; fall through to the manual reload screen. */ }
    console.error(error);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return <section className="glass crash-panel" role="alert"><h2>This screen could not load</h2>
      <p>Nothing was saved or changed. Check the internet connection, then reload. Bills already queued on this device stay safe.</p>
      <div className="crash-actions"><button className="button primary" onClick={() => window.location.reload()}><RefreshCw size={16} /> Reload</button>
        <button className="button secondary" onClick={() => this.setState({ error: null })}>Try again</button></div></section>;
  }
}
