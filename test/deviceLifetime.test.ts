import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { memoryFirestore } from './memoryFirestore.js';
import { deviceAccess } from '../server/deviceAccess.js';

const fbApp = getApps().find(app => app.name === 'brothers-admin') || initializeApp({ projectId: 'demo-device-lifetime' }, 'brothers-admin');
const { records } = memoryFirestore(getFirestore(fbApp));
const token = (n: number) => String(n).repeat(64).slice(0, 64);
const grantPath = (t: string) => `erp_authState/device_grant_${createHash('sha256').update(t).digest('hex')}`;
const yearsAgo = Date.now() - 5 * 365 * 86_400_000;

test('trusted devices stay trusted for life until revoked', async () => {
  records.set(grantPath(token(1)), { kind: 'device_grant', label: 'Shop laptop', createdAt: yearsAgo, expiresAt: null, lastUsedAt: yearsAgo, revokedAt: null });
  const id = await deviceAccess.verify(token(1), true);
  assert.ok(id, 'a grant created years ago is still valid');
  assert.equal(await deviceAccess.isGrantActive(id!), true);
  assert.equal(records.get(grantPath(token(1)))?.expiresAt, null);

  await deviceAccess.revoke(id!);
  assert.equal(await deviceAccess.verify(token(1)), null, 'revoking still ends trust');
  assert.equal(await deviceAccess.isGrantActive(id!), false);
});

test('existing 90-day grants become lifetime on their next use; lapsed ones stay lapsed', async () => {
  records.set(grantPath(token(2)), { kind: 'device_grant', label: 'Shop phone', createdAt: Date.now(), expiresAt: Date.now() + 86_400_000, lastUsedAt: null, revokedAt: null });
  assert.ok(await deviceAccess.verify(token(2)));
  assert.equal(records.get(grantPath(token(2)))?.expiresAt, null);

  records.set(grantPath(token(3)), { kind: 'device_grant', label: 'Old tablet', createdAt: yearsAgo, expiresAt: Date.now() - 1000, lastUsedAt: null, revokedAt: null });
  assert.equal(await deviceAccess.verify(token(3)), null);
});
