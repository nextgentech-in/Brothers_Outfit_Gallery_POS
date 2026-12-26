import { configuredRewardRule } from './rewards.js';
import { customerKey } from './customerIdentity.js';
import { decodeCursor, encodeCursor } from './paging.js';
import { mobileNumber, shopDate, validBirthDate, type Customer, type CustomerSort } from '../shared/customers.js';

type CustomerRecord = { id: string; data: Record<string, unknown> };
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function customerProfileFields(input: {
  customerName?: string; customerPhone?: string; customerEmail?: string;
  customerDateOfBirth?: string; birthdayOffersOptIn?: boolean;
  customerAddress?: string;
}) {
  return {
    ...(input.customerName?.trim() ? { name: input.customerName.trim() } : {}),
    ...(input.customerPhone?.trim() ? { phone: mobileNumber(input.customerPhone) } : {}),
    ...(input.customerEmail?.trim() ? { email: input.customerEmail.trim() } : {}),
    ...(input.customerAddress?.trim() ? { address: input.customerAddress.trim() } : {}),
    ...(input.customerDateOfBirth ? { dateOfBirth: input.customerDateOfBirth } : {}),
    ...(input.birthdayOffersOptIn !== undefined ? { birthdayOffersOptIn: input.birthdayOffersOptIn } : {})
  };
}

export function customerDirectory(users: CustomerRecord[], profiles: CustomerRecord[]): Customer[] {
  const customers = new Map<string, Customer>(), today = shopDate();
  for (const [source, records] of [['website', users], ['pos', profiles]] as const) {
    for (const { id, data } of records) {
      const phone = text(data.phone), email = text(data.email);
      const identity = customerKey(phone, email) || `${source}:${id}`;
      const existing = customers.get(identity);
      const sources = new Set(existing?.sources);
      if (source === 'website' || data.websiteUserId) sources.add('website');
      if (source === 'pos' && (!data.websiteUserId || data.posCustomer === true || data.dateOfBirth)) sources.add('pos');
      customers.set(identity, {
        sources: [...sources],
        id: existing?.id || `${source}:${id}`, customerKey: identity,
        fullName: text(data.fullName) || text(data.name) || existing?.fullName || '',
        phone: phone || existing?.phone || '',
        email: email || existing?.email || '',
        rewardRule: source === 'pos' ? configuredRewardRule(data.rewardRule) : existing?.rewardRule,
        address: text(data.address) || text(data.customerAddress) || existing?.address || '',
        dateOfBirth: validBirthDate(data.dateOfBirth, today) ? data.dateOfBirth : existing?.dateOfBirth || '',
        birthdayOffersOptIn: source === 'pos' && typeof data.birthdayOffersOptIn === 'boolean'
          ? data.birthdayOffersOptIn : existing?.birthdayOffersOptIn || false
      });
    }
  }
  return [...customers.values()].sort(compareCustomers);
}

/** List order: name, then ID, so customers with the same name keep one fixed order across pages. */
function compareCustomers(a: Pick<Customer, 'fullName' | 'id'>, b: Pick<Customer, 'fullName' | 'id'>) {
  return a.fullName.localeCompare(b.fullName) || a.id.localeCompare(b.id);
}

/** One page of the directory. The position is the last customer shown, not a row number, so customers
 *  added or removed between two pages never cause a repeat or a gap. */
export function customerPage(directory: Customer[], limit: number, cursor?: string, sort: CustomerSort = 'name') {
  const position = decodeCursor(cursor);
  if (position && (typeof position[0] !== 'string' || typeof position[1] !== 'string' ||
      (sort === 'coins' ? position.length !== 3 || !Number.isFinite(position[2]) : position.length !== 2))) decodeCursor('!');
  const compare = (a: Pick<Customer, 'fullName' | 'id' | 'coinBalance'>, b: typeof a) =>
    (sort === 'coins' ? (b.coinBalance ?? 0) - (a.coinBalance ?? 0) : 0) || compareCustomers(a, b);
  const ordered = sort === 'coins' ? [...directory].sort(compare) : directory;
  const after = position && { fullName: position[0] as string, id: position[1] as string, coinBalance: position[2] as number };
  const start = after ? ordered.findIndex(customer => compare(customer, after) > 0) : 0;
  const items = start < 0 ? [] : ordered.slice(start, start + limit), last = items.at(-1);
  const nextCursor = last && start + limit < ordered.length
    ? encodeCursor([last.fullName, last.id, ...(sort === 'coins' ? [last.coinBalance ?? 0] : [])]) : null;
  return { items, nextCursor };
}
