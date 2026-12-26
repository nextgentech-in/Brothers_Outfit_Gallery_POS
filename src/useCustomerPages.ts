import { useCallback, useEffect, useRef, useState } from 'react';
import { readAdmin } from './adminApi';
import type { Customer, CustomerFilter } from '../shared/customers';

export const CUSTOMERS_PER_PAGE = 100;
type CustomerList = { items: Customer[]; total: number; matched: number; nextCursor: string | null };
const empty: CustomerList = { items: [], total: 0, matched: 0, nextCursor: null };
// The unfiltered first page from last time, shown at once while a fresh copy loads. Cleared by a page reload.
let lastFirstPage = empty;

/** The Customers screen's list: 100 at a time from the server, which also searches and filters every customer. */
export function useCustomerPages(enabled: boolean, { query = '', source = 'all', birthday = 'all', sort = 'coins', missingRate = false }: CustomerFilter) {
  const [list, setList] = useState(lastFirstPage), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const latest = useRef(0), shown = useRef(list), loadedQuery = useRef(query);
  shown.current = list;

  const fetchPage = useCallback(async (limit: number, cursor: string | null) => {
    const request = ++latest.current;
    setBusy(true); setError('');
    try {
      const params = new URLSearchParams({ limit: String(limit), q: query.trim(), source, birthday, sort, missingRate: missingRate ? '1' : '0', ...(cursor ? { cursor } : {}) });
      const page = await readAdmin<CustomerList>(`customers?${params}`);
      // A newer search or page has started since; its answer is the one to show.
      if (request !== latest.current) return;
      if (!cursor && limit === CUSTOMERS_PER_PAGE && !query.trim() && source === 'all' && birthday === 'all' && sort === 'coins' && !missingRate) lastFirstPage = page;
      setList(old => {
        if (!cursor) return page;
        const known = new Set(old.items.map(customer => customer.id));
        return { ...page, items: [...old.items, ...page.items.filter(customer => !known.has(customer.id))] };
      });
    } catch (cause) { if (request === latest.current) setError((cause as Error).message); }
    finally { if (request === latest.current) setBusy(false); }
  }, [query, source, birthday, sort, missingRate]);

  useEffect(() => {
    if (!enabled) return;
    // Wait for a pause in typing; opening the screen or changing a filter loads straight away.
    const delay = loadedQuery.current === query ? 0 : 250;
    setList(empty);
    setBusy(true);
    const timer = window.setTimeout(() => { loadedQuery.current = query; void fetchPage(CUSTOMERS_PER_PAGE, null); }, delay);
    return () => { window.clearTimeout(timer); latest.current++; };
  }, [enabled, query, fetchPage]);

  return {
    ...list, busy, error,
    loadMore: () => { if (list.nextCursor) void fetchPage(CUSTOMERS_PER_PAGE, list.nextCursor); },
    /** After a change: reload every row already on screen, so the list does not jump back to the first page. */
    reload: () => fetchPage(Math.min(5000, Math.max(CUSTOMERS_PER_PAGE, shown.current.items.length)), null)
  };
}
