import { useEffect, useRef, useState } from 'react';
import { readAdmin, writeAdmin } from './adminApi';

type Progress = { id: string; running: boolean; stopped?: boolean; total: number; sent: number; failed: number; unknown: number; nextAt: number; leaseUntil: number; message: string };

export function BulkWhatsApp() {
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<Progress | null>(null);
  const [busy, setBusy] = useState(false), [ready, setReady] = useState(false), [error, setError] = useState('');
  const request = useRef('');
  useEffect(() => {
    let closed = false;
    let timer: number;
    async function refresh(dispatch: boolean) {
      try {
        const job = dispatch ? await writeAdmin<Progress | null>('whatsapp/bulk/tick', {}) : await readAdmin<Progress | null>('whatsapp/bulk');
        if (closed) return;
        setProgress(job); setReady(true); setError('');
        if (job?.running) {
          const delay = Math.max(500, Math.min(10_000, Math.max(job.nextAt, job.leaseUntil) - Date.now()));
          timer = window.setTimeout(() => void refresh(true), delay);
        }
      } catch (e) {
        if (closed) return;
        setError((e as Error).message);
        timer = window.setTimeout(() => void refresh(false), 5000);
      }
    }
    void refresh(false);
    return () => { closed = true; window.clearTimeout(timer); };
  }, [progress?.id]);

  async function start() {
    setBusy(true); setError('');
    request.current ||= crypto.randomUUID();
    try {
      await writeAdmin('whatsapp/bulk/start', { id: request.current, message: message.trim() });
      const job = await readAdmin<Progress>('whatsapp/bulk');
      setProgress(job); setMessage(''); request.current = '';
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function stop() {
    if (!progress) return;
    setBusy(true);
    try { setProgress(await writeAdmin<Progress>('whatsapp/bulk/stop', { id: progress.id })); setError(''); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="glass whatsapp-manual-panel">
    <h2>Send a bulk WhatsApp message</h2>
    <p>Send to every customer with a valid mobile number. Keep this page open. The first send starts after 10 seconds, then each number is contacted once with a 10-second gap. After every 50 successful sends, the next customer waits one minute.</p>
    <label>Message<textarea rows={4} maxLength={2000} value={message} disabled={busy || progress?.running}
      onChange={event => { setMessage(event.target.value); request.current = ''; }} /></label>
    <div className="bulk-message-actions">
      <button type="button" className="button secondary" disabled={busy || !progress?.running || progress.stopped} onClick={() => void stop()}>Stop sending</button>
      <button type="button" className="button whatsapp-send" disabled={!ready || busy || progress?.running || !message.trim()} onClick={() => void start()}>
        {busy && !progress?.running ? 'Starting…' : 'Send to all customers'}
      </button>
    </div>
    {progress && <p role="status"><strong>{progress.stopped ? (progress.running ? 'Stopping after current send' : 'Stopped') : progress.running ? (progress.sent > 0 && progress.sent % 50 === 0 && progress.nextAt > Date.now() ? 'Batch break' : 'Sending') : 'Finished'}</strong> · {progress.total} recipients · {progress.sent} sent · {progress.failed} failed · {progress.unknown} unconfirmed</p>}
    {error && <p className="error-banner" role="alert">{error}</p>}
  </section>;
}
