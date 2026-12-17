// Screens and dialogs that billing does not need on first paint. Loading them on
// demand keeps the Commerce chunk (which opens the billing screen) smaller.
import { lazy, Suspense, type ComponentProps } from 'react';
import type { StockCount as StockCountView } from './StockCount';
import type { BillHistory as BillHistoryView } from './BillHistory';
import type { BarcodeBatch as BarcodeBatchView } from './BarcodeBatch';
import type { ProductEditor as ProductEditorView } from './ProductEditor';
import type { ProductFormDialog as ProductFormDialogView } from './ProductForm';
import type { PurchaseReceive as PurchaseReceiveView } from './PurchaseReceive';

const LazyStockCount = lazy(() => import('./StockCount').then(m => ({ default: m.StockCount })));
const LazyBillHistory = lazy(() => import('./BillHistory').then(m => ({ default: m.BillHistory })));
const LazyBarcodeBatch = lazy(() => import('./BarcodeBatch').then(m => ({ default: m.BarcodeBatch })));
const LazyProductEditor = lazy(() => import('./ProductEditor').then(m => ({ default: m.ProductEditor })));
const LazyProductFormDialog = lazy(() => import('./ProductForm').then(m => ({ default: m.ProductFormDialog })));
const LazyPurchaseReceive = lazy(() => import('./PurchaseReceive').then(m => ({ default: m.PurchaseReceive })));

const Loading = () => <p className="microcopy" role="status">Loading…</p>;

export const StockCount = (props: ComponentProps<typeof StockCountView>) =>
  <Suspense fallback={<Loading />}><LazyStockCount {...props} /></Suspense>;
export const BillHistory = (props: ComponentProps<typeof BillHistoryView>) =>
  <Suspense fallback={<Loading />}><LazyBillHistory {...props} /></Suspense>;
export const PurchaseReceive = (props: ComponentProps<typeof PurchaseReceiveView>) =>
  <Suspense fallback={<Loading />}><LazyPurchaseReceive {...props} /></Suspense>;
// Dialogs render nothing until their code arrives, so no placeholder flashes in the page.
export const BarcodeBatch = (props: ComponentProps<typeof BarcodeBatchView>) =>
  <Suspense fallback={null}><LazyBarcodeBatch {...props} /></Suspense>;
export const ProductEditor = (props: ComponentProps<typeof ProductEditorView>) =>
  <Suspense fallback={null}><LazyProductEditor {...props} /></Suspense>;
export const ProductFormDialog = (props: ComponentProps<typeof ProductFormDialogView>) =>
  <Suspense fallback={null}><LazyProductFormDialog {...props} /></Suspense>;
