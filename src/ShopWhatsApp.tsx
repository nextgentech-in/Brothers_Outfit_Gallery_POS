import { useEffect, useRef, useState } from 'react';
import { readAdmin, writeAdmin } from './adminApi';

export function ShopWhatsApp() {
  const [linked,setLinked] = useState(false), [busy,setBusy] = useState(false);
  const [qr,setQr] = useState(''), [error,setError] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    readAdmin<{linked:boolean}>('whatsapp/device/status', controller.signal)
      .then(data => { if (!controller.signal.aborted) setLinked(data.linked); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => { controller.abort(); active.current?.abort(); };
  }, []);
  async function pair() {
    if (active.current) return;
    const controller = new AbortController(); active.current = controller;
    setBusy(true); setError(''); setQr('');
    try {
      const {token} = await readAdmin<{token:string}>('auth/csrf',controller.signal);
      const res = await fetch('/api/whatsapp/device/pair',{method:'POST',signal:controller.signal,
        headers:{'x-csrf-token':token,'Content-Type':'application/json'},body:'{}'});
      if (!res.ok || !res.body) throw new Error('Pairing request failed. Sign in as the owner and try again.');
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '', confirmed = false;
      for (;;) {
        const {done,value} = await reader.read(); if (done) break;
        buffer += value;
        const lines = buffer.split('\n'); buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line) continue;
          const event = JSON.parse(line);
          if (event.state === 'qr') setQr(event.qr);
          if (event.state === 'linked') { confirmed = true; setLinked(true); setQr(''); }
          if (event.state === 'error') throw new Error(event.error);
        }
      }
      if (!confirmed) throw new Error('Pairing timed out. Generate a fresh code.');
    } catch (cause) { if (!controller.signal.aborted) setError((cause as Error).message); }
    finally { if (!controller.signal.aborted) { setBusy(false); setQr(''); } active.current = null; }
  }
  async function forget() {
    if (!window.confirm('Stop using this linked device for new POS receipts? Also remove it in Linked devices on your phone.')) return;
    setBusy(true); setError('');
    try { await writeAdmin('whatsapp/device/forget',{}); setLinked(false); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="glass whatsapp-manual-panel"><h2>Link shop WhatsApp</h2>
    <p role="status">{qr ? 'On the shop phone, open WhatsApp → Linked devices → Link a device and scan this code.' :
      busy ? 'Connecting to WhatsApp. Keep this page open.' : linked ? 'Shop device paired. Select Send receipt by WhatsApp during billing.' :
      'Pair the shop phone to send receipt PDFs from billing.'}</p>
    {qr && <div><img width="260" height="260" src={qr} alt="WhatsApp device pairing QR code" /></div>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    <button className="button primary" disabled={busy} onClick={()=>void pair()}>{busy ? 'Pairing…' : linked ? 'Check linked device' : 'Generate QR code'}</button>
    {linked && <button className="button secondary" disabled={busy} onClick={()=>void forget()}>Forget device</button>}
  </section>;
}
