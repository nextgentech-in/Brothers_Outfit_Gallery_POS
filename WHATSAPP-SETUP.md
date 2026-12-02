# Shop WhatsApp QR setup

Use Node.js 24 LTS. Keep your existing POS environment settings and Firebase project. This change does not require a database migration. Only one bridge process should run for the shop number.

## Local POS and bridge on the same PC

1. Extract this project. In the folder containing the main package.json, run `npm ci`.
2. Generate a private shared token by running `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
3. In the main POS folder, add the following lines to your existing .env. Replace TOKEN_HERE with the generated value.

   ```dotenv
   WA_BRIDGE_URL=http://127.0.0.1:4311
   WA_BRIDGE_TOKEN=http://localhost:4310
   ```

4. Inside whatsapp-bridge, copy .env.example to .env and paste the same token into WA_BRIDGE_TOKEN. Open a terminal in that folder and run:

   ```sh
   npm ci
   npm start
   ```

5. In another terminal in the main POS folder run `npm run dev` for local testing. If using a production Node deployment, rebuild with `npm run build` and restart it with `npm start` using your existing HTTPS setup.
6. Sign in as the POS owner. Open **WhatsApp → Link shop WhatsApp → Generate QR code**. On the shop phone, open **WhatsApp → Linked devices → Link a device** and scan the QR shown in the POS. Wait for **Connected**.

## Hosted POS (Vercel) or Windows desktop app

The Windows app in this project calls the hosted POS API. A hosted API needs an HTTPS address that reaches the bridge. Its localhost address points to the hosting environment.

1. Deploy the whatsapp-bridge folder as a single, always-running Node service with a persistent disk. Use `npm ci` for install and `npm start` for start. Set WA_SESSION_DIR to a private directory on the mounted disk. Set WA_BRIDGE_TOKEN in the service environment. For a managed HTTPS host, set WA_BRIDGE_HOST to 0.0.0.0 and WA_BRIDGE_PORT to the service's internal port. For a VPS, keep the default loopback bind and route HTTPS through a reverse proxy.
2. On the POS host set WA_BRIDGE_URL to the bridge HTTPS origin and WA_BRIDGE_TOKEN to the matching secret. Keep both settings server-side. Deploy the updated POS source with your existing project settings.
3. Open the deployed POS as owner and pair as above. For the installed desktop UI, also rebuild and distribute it using desktop/README.md. You can pair using the updated browser POS while preparing the desktop update.

## Test and use

- First create a small test sale using a second WhatsApp number you control. Select **Send receipt by WhatsApp** before saving. Confirm the received PDF has the correct number and total.
- With the bridge configured, new opted-in POS receipts use the linked device. Existing queued receipts keep their original provider. Credit notifications, website receipts and manual sharing retain their existing workflows.
- Check **Sync health** for the invoice event. A sent status records the provider message ID. Verify delivery on the receiving phone. If the bridge reports that the device is offline, the event waits in awaiting_device. A continuously running POS Node server retries it. On Vercel, use **Sync health → Retry** after connecting. If an attempt has an unknown outcome, check the shop chat before taking further action.
- Keep the bridge running while the shop operates. The bridge stores its WhatsApp login in its private SQLite directory. Keep this outside the web root and source repository. Protect the service account and disk. On restart the bridge reconnects with its saved session. To unlink, remove the device from WhatsApp on the shop phone.
- If the panel reports a connection error, check the bridge process, matching tokens, URL and its ability to reach WhatsApp over outbound secure WebSockets. Baileys is an unofficial WhatsApp Web client. The library is free, while hosted compute and storage may cost money.
