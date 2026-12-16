import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineValuePaise, purchaseLineSchema } from '../shared/purchases.js';

const line = (unitCost: number) => purchaseLineSchema.safeParse({ productId: 'p1', sku: 'SKU-1', quantity: 21, unitCost });

test('purchase rate accepts up to six decimals and rejects more', () => {
  assert.equal(line(104.761905).success, true);
  assert.equal(line(104.76).success, true);
  assert.equal(line(104.7619047).success, false);
});

test('line value multiplies the full rate before rounding to paise', () => {
  assert.equal(lineValuePaise(104.761905, 21), 220000);
  assert.equal(lineValuePaise(125.25, 4), 50100);
});
