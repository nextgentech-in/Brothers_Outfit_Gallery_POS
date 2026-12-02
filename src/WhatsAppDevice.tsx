import { useEffect, useState } from 'react';
import { readAdmin, writeAdmin } from './adminApi';

type Device = { state: 'setup' | 'connecting' | 'disconnected' | 'pairing' | 'connected'; qr?: string; detail?: string };
export function WhatsAppDevice() {
  const [device, setDevice] = useState<Device>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      let delay = 15000;
      try {
        const data = await readAdmin<Device>('whatsapp/device/status', controller.signal);
        if (controller.signal.aborted) return;
        setDevice(data); setError('');
        if (['connecting','pairing'].includes(data.state)) delay = 2000;
      } catch (cause) {
        if (controller.signal.aborted) return;
        setDevice(undefined); setError((cause as Error).message);
      }
      timer = setTimeout(refresh, delay);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [revision]);
  async function pair() {
    setBusy(true);
    try { await writeAdmin('whatsapp/device/connect', {}); setRevision(value => value + 1); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="glass whatsapp-manual-panel"><h2>Link shop WhatsApp</h2>
    {error && <p role="alert" className="error-banner">{error}</p>}
    <p role="status">{device?.state === 'setup' ? 'Set up the WhatsApp bridge to enable QR pairing. See WHATSAPP-SETUP.md in the project folder.' :
      device?.state === 'connected' ? 'Connected. Select “Send receipt by WhatsApp” during billing to send the receipt PDF.' :
      device?.state === 'pairing' ? 'On the shop phone, open WhatsApp → Linked devices → Link a device and scan this code.' :
      device?.state === 'connecting' ? 'Connecting to WhatsApp…' : device?.state === 'disconnected' ? device.detail || 'Link the shop phone to send receipt PDFs.' :
      error ? '' : 'Checking connection…'}</p>
    {device?.state === 'pairing' && device.qr && <img width="280" height="280" style={{ maxWidth: '100%', height: 'auto' }} src={device.qr} alt="Shop WhatsApp pairing QR code" />}
    {device?.state === 'disconnected' && <button className="button primary" disabled={busy} onClick={() => void pair()}>Generate QR code</button>}
  </section>;
}
