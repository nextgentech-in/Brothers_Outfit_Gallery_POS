// One shared live connection that tells open screens when an order is added or
// changed, so they reload only then instead of re-reading Firestore on a timer.
// Every screen that subscribes shares the same connection.
export type OrderChange = { type: 'new-order' | 'order-updated'; id?: string; total?: number };
type Listener = (change: OrderChange) => void;

const listeners = new Set<Listener>();
let stream: EventSource | null = null;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const RETRY_MS = 60_000;

function closeStream() {
  stream?.close();
  stream = null;
}

function retryLater() {
  closeStream();
  if (retryTimer !== undefined || !listeners.size) return;
  retryTimer = setTimeout(() => { retryTimer = undefined; openStream(); }, RETRY_MS);
}

function openStream() {
  if (stream || retryTimer !== undefined || !listeners.size || typeof EventSource === 'undefined') return;
  const source = new EventSource('/api/orders/stream');
  stream = source;
  const forward = (type: OrderChange['type']) => (event: MessageEvent) => {
    let data: { id?: string; total?: number } = {};
    try { data = JSON.parse(event.data || '{}'); } catch { /* Keep the bare notification. */ }
    for (const listener of [...listeners]) listener({ type, ...data });
  };
  source.addEventListener('new-order', forward('new-order') as EventListener);
  source.addEventListener('order-updated', forward('order-updated') as EventListener);
  source.addEventListener('unavailable', retryLater);
  // The browser reconnects by itself after a dropped connection. When the server
  // refuses the connection it gives up instead, so try again a minute later.
  source.addEventListener('error', () => { if (source.readyState === EventSource.CLOSED) retryLater(); });
}

export function subscribeOrderChanges(listener: Listener) {
  listeners.add(listener);
  openStream();
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    closeStream();
    if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined; }
  };
}
