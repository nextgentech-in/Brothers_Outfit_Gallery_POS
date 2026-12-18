import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hkdfSync } from 'node:crypto';
import { z } from 'zod';

// Resolve the project root in both source and compiled distributions.
const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(here, here.includes(`${path.sep}dist-server${path.sep}`) ? '../..' : '..');
const localPath = path.join(root, '.env');
const local = existsSync(localPath) ? parseEnv(readFileSync(localPath, 'utf8')) : {};
const production = process.env.NODE_ENV === 'production' || process.argv.includes('--production');
// Development looks for the website checkout in both known layouts: the website repo
// beside this one (../brothers) or inside a sibling Brothers_Outfit folder.
const WEBSITE_ENV_CANDIDATES = ['../Brothers_Outfit/brothers/.env', '../brothers/.env'];
const configuredWebsiteEnv = process.env.EXISTING_WEBSITE_ENV || local.EXISTING_WEBSITE_ENV;
const inheritedPath = configuredWebsiteEnv
  ? path.resolve(root, configuredWebsiteEnv)
  : WEBSITE_ENV_CANDIDATES.map(candidate => path.resolve(root, candidate)).find(candidate => existsSync(candidate))
    ?? path.resolve(root, WEBSITE_ENV_CANDIDATES[0]);
// Production must be configured explicitly; it never reads a sibling checkout by default.
const useInherited = !production || Boolean(process.env.EXISTING_WEBSITE_ENV || local.EXISTING_WEBSITE_ENV);
const inherited = useInherited && existsSync(inheritedPath) ? parseEnv(readFileSync(inheritedPath, 'utf8')) : {};
const env = { ...inherited, ...local, ...process.env };
let serviceKey = env.FIREBASE_PRIVATE_KEY || '';
if (!serviceKey && env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try { const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    serviceKey = String(account.private_key || account.privateKey || ''); }
  catch { /* The Firebase initializer reports invalid service account JSON. */ }
}
// Keep hosted sessions stable across serverless invocations without requiring
// a second secret when the existing Firebase service key is already present.
// HKDF gives this use a separate key domain from Firebase signing.
const sessionSecret = env.ADMIN_SESSION_SECRET || (serviceKey
  ? Buffer.from(hkdfSync('sha256', serviceKey, 'brothers-outfit-pos-auth-v1', 'session-document-hmac', 32)).toString('hex')
  : (!production ? 'dev-insecure-secret-brothers-outfit-gallery-2026' : ''));
const port = z.coerce.number().int().min(1024).max(65535).parse(env.ADMIN_PORT || 4310);
const vercelHost = env.VERCEL_ENV === 'production' ? env.VERCEL_PROJECT_PRODUCTION_URL : env.VERCEL_URL;
// The production alias is known for this dedicated POS project. Vercel's
// system URL variables may be disabled, so an unset ADMIN_ORIGIN must not
// crash even the unauthenticated health endpoint during function startup.
const defaultOrigin = production ? 'https://brothers-outfit-gallery-pos.vercel.app' : `http://localhost:${port}`;
const origin = z.url().parse(env.ADMIN_ORIGIN || (vercelHost ? `https://${vercelHost}` : defaultOrigin));
if (new URL(origin).origin !== origin) throw new Error('ADMIN_ORIGIN must be an origin without a path or trailing slash.');
if (production && !origin.startsWith('https://')) throw new Error('Production ADMIN_ORIGIN must use HTTPS.');
const pairingOrigin = z.url().parse(env.ADMIN_PAIRING_ORIGIN || 'https://brothers-outfit-gallery-pos.vercel.app');
if (!pairingOrigin.startsWith('https://') || new URL(pairingOrigin).origin !== pairingOrigin)
  throw new Error('ADMIN_PAIRING_ORIGIN must be an HTTPS origin.');

// Whether requests without a session act as the owner. Local shop previews are
// open by default; a hosted (production) POS requires sign-in unless the
// operator explicitly sets POS_OPEN_ACCESS=true.
export function resolveOpenAccess(value: string | undefined, isProduction: boolean) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return !isProduction;
}

export const config = {
  backupDirectory: env.POS_BACKUP_DIR || '',
  production, port, origin, pairingOrigin, host: env.ADMIN_HOST || '127.0.0.1',
  projectId: env.FIREBASE_ADMIN_PROJECT_ID || env.VITE_FIREBASE_PROJECT_ID,
  serviceAccountJson: env.FIREBASE_SERVICE_ACCOUNT_JSON,
  clientEmail: env.FIREBASE_CLIENT_EMAIL,
  privateKey: env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  adminPin: env.ADMIN_PIN,
  sessionSecret,
  deviceAccessEnabled: env.ADMIN_DEVICE_ACCESS !== 'disabled',
  openAccess: resolveOpenAccess(env.POS_OPEN_ACCESS, production),
  erpSyncSecret: env.ERP_SYNC_SECRET || '',
  imagekitPrivateKey: env.IMAGEKIT_PRIVATE_KEY || '',
  delhivery: {
    apiKey: env.DELHIVERY_API_KEY || '',
    environment: z.enum(['production', 'staging']).parse(env.DELHIVERY_ENV || 'production')
  },
  whatsapp: {
    appSecret: env.WA_APP_SECRET || '',
    verifyToken: env.WA_WEBHOOK_VERIFY_TOKEN || '',
    paidTemplatesEnabled: env.WA_ALLOW_PAID_TEMPLATES === 'true',
    graphVersion: env.WA_GRAPH_VERSION || '', phoneNumberId: env.WA_PHONE_NUMBER_ID || '',
    accessToken: env.WA_ACCESS_TOKEN || '', templateName: env.WA_TEMPLATE_NAME || '',
    creditTemplateName: env.WA_CREDIT_TEMPLATE_NAME || '', businessAccountId: env.WA_BUSINESS_ACCOUNT_ID || '',
    templateLanguage: env.WA_TEMPLATE_LANGUAGE || 'en_US'
  },
  sessionMs: z.coerce.number().int().min(1).max(24).parse(env.SESSION_HOURS || 8) * 3600_000,
  trustProxyHops: z.coerce.number().int().min(0).max(3).parse(env.TRUST_PROXY_HOPS || 0)
};
