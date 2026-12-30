import { BulkWhatsApp } from './BulkWhatsApp';
import { ShopWhatsApp } from './ShopWhatsApp';
import { MessageCircle } from 'lucide-react';

export function WhatsAppView({ onCustomers, isOwner }: { isOwner: boolean; onCustomers: () => void }) {
  return <div className="whatsapp-page"><div className="page-title"><div><span className="eyebrow">CUSTOMER COMMUNICATION</span><h1>WhatsApp</h1><p>Prepare customer messages and send them from your own WhatsApp.</p></div></div>
    {isOwner && <ShopWhatsApp />}
    {isOwner && <BulkWhatsApp />}
    <section className="glass whatsapp-manual-panel"><span className="eyebrow">FREE MANUAL SHARING</span><h2>We write the message. You tap Send.</h2>
      <p>Open Customers → WhatsApp, choose a message type and fill in the details. Review the prepared message, then open it in WhatsApp to send.</p>
      <div className="whatsapp-manual-actions"><button type="button" className="button whatsapp-send" onClick={onCustomers}><MessageCircle size={17} />Choose a customer</button><a className="button secondary" href="https://web.whatsapp.com/" target="_blank" rel="noopener noreferrer">Open WhatsApp Web</a></div>
      <p className="microcopy">On a computer, link your shop's WhatsApp account using WhatsApp Web and your phone's Linked devices option. On a phone, the message opens in WhatsApp. No API setup is needed. Your WhatsApp Web login status is shown in WhatsApp itself.</p>
    </section>
  </div>;
}
