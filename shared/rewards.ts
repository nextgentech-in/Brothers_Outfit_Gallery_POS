export type RewardRule = {
  rate: number;
  minimum: number;
  coinValue?: number;
  maxRedeemPercent?: number;
};
export type BillRewards = {
  earned: number;
  redeemed: number;
  redeemedValue?: number;
  balance: number;
  rule: RewardRule;
  giftCoinsReset?: boolean;
};

export const noRewards: RewardRule = { rate: 0, minimum: 0, coinValue: 1, maxRedeemPercent: 100 };

export function coinUnitValue(rule?: RewardRule) {
  const value = Number(rule?.coinValue);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

export function maxRedeemPercentValue(rule?: RewardRule) {
  const pct = Number(rule?.maxRedeemPercent);
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : 100;
}

export function coinDiscountPaise(coins: number, rule?: RewardRule) {
  if (!Number.isInteger(coins) || coins <= 0) return 0;
  return Math.round(coins * Math.round(coinUnitValue(rule) * 100));
}

export function earnedPoints(amount: number, rule: RewardRule) {
  const paise = Math.round(amount * 100);
  return paise >= Math.round(rule.minimum * 100)
    ? Math.floor(paise * Math.round(rule.rate * 100) / 1_000_000)
    : 0;
}

export function redeemablePoints(balance: number, amount: number, rule?: RewardRule) {
  const billPaise = Math.max(0, Math.round(amount * 100));
  const pct = maxRedeemPercentValue(rule);
  const maxDiscountPaise = Math.floor(billPaise * Math.round(pct * 100) / 10_000);
  const perCoinPaise = Math.round(coinUnitValue(rule) * 100);
  if (perCoinPaise <= 0 || maxDiscountPaise <= 0) return 0;
  const maxByBill = Math.floor(maxDiscountPaise / perCoinPaise);
  return Math.max(0, Math.min(Math.floor(balance), maxByBill));
}
