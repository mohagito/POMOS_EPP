import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Delete,
  Lock,
  Eye,
  EyeOff,
  LogIn,
  AlertTriangle,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import {
  InventoryAdjustmentRecord,
  MaterialReceiptRecord,
  MaterialTransferRecord,
  PlasticPartWithStock,
  ProductionEntryRecord,
  ProductWithStock,
  PvcProductWithStock,
  StockInventoryItemUpdate,
  StockMovementHistoryRecord,
  WorkspaceSection,
} from '../../types/index.ts';
import {
  syncProductCatalogue,
  updateStockInventory,
} from '../../services/productService.ts';
import {
  fetchStockMovementHistory,
  fetchWorkspaceSnapshot,
  WorkspaceSnapshotResponse,
} from '../../services/stockService.ts';
import { recordDirectProduction } from '../../services/productionService.ts';
import { SidebarNav } from '../../components/layout/SidebarNav.tsx';
import {
  FactoryDashboardView,
  TraceabilityDrilldownSeed,
} from '../../components/dashboard/FactoryDashboardView.tsx';
import type { TransferSelectionSeed } from '../../components/wrapping/WrappingOperationView.tsx';
import type { StockStageTab } from '../../components/stock/StockCatalogueViews.tsx';
import {
  notifyInsufficientLineStockModal,
  notifyProductionApproved,
  notifyQrError,
  notifyToastSuccess,
  preloadSwal,
} from '../../lib/swal.ts';
import { AUTHORITATIVE_CATALOGUE } from '../../config/catalogueData.ts';

const loadProduceView = () =>
  import('../../components/scanner/SingleQrProductionView.tsx');
const loadTransferView = () =>
  import('../../components/wrapping/WrappingOperationView.tsx');
const loadReceiveView = () =>
  import('../../components/receipts/MaterialReceiptsView.tsx');
const loadStockView = () =>
  import('../../components/stock/StockCatalogueViews.tsx');
const loadTraceabilityView = () =>
  import('../../components/traceability/TraceabilityReportView.tsx');

const SingleQrProductionView = React.lazy(() =>
  loadProduceView().then((m) => ({ default: m.SingleQrProductionView }))
);
const WrappingOperationView = React.lazy(() =>
  loadTransferView().then((m) => ({ default: m.WrappingOperationView }))
);
const MaterialReceiptsView = React.lazy(() =>
  loadReceiveView().then((m) => ({ default: m.MaterialReceiptsView }))
);
const StockStageView = React.lazy(() =>
  loadStockView().then((m) => ({ default: m.StockStageView }))
);
const TraceabilityReportView = React.lazy(() =>
  loadTraceabilityView().then((m) => ({ default: m.TraceabilityReportView }))
);

function prefetchWorkspaceSection(section: WorkspaceSection): void {
  switch (section) {
    case 'produce':
      void loadProduceView();
      break;
    case 'transfer':
      void loadTransferView();
      break;
    case 'receive':
      void loadReceiveView();
      break;
    case 'stock':
      void loadStockView();
      break;
    case 'traceability':
      void loadTraceabilityView();
      break;
    default:
      break;
  }
}

const INITIAL_CATALOGUE_PRODUCTS: ProductWithStock[] =
  AUTHORITATIVE_CATALOGUE.map((item, idx) => ({
    id: idx + 1,
    reference: item.reference,
    denomination: item.denomination,
    color: item.color,
    imageUrl: item.imageUrl,
    isActive: true,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    stockBalance: 0,
    movementCount: 0,
  }));

const SECTION_TITLES: Record<WorkspaceSection, { title: string }> = {
  dashboard: {
    title: 'DASHBOARD',
  },
  produce: {
    title: 'PRODUCE (S2 → S3)',
  },
  transfer: {
    title: 'TRANSFER (S1 → S2)',
  },
  receive: {
    title: 'RECEIVE INTO S1 WAREHOUSE',
  },
  stock: {
    title: 'STOCK (S1 · S2 · S3)',
  },
  traceability: {
    title: 'TRACEABILITY & HISTORY',
  },
};

export const ProductionEntryPage: React.FC = () => {
  const {
    profile,
    accountRole,
    loading: authLoading,
    authError,
    getToken,
    consumeInitialSnapshot,
    signInWithPin,
    clearAuthError,
  } = useAuth();

  const [activeSection, setActiveSection] =
    useState<WorkspaceSection>('dashboard');
  const [stockStageSeed, setStockStageSeed] = useState<StockStageTab>('S1');
  const [stockSearchSeed, setStockSearchSeed] = useState<{
    query: string;
    seq: number;
  } | null>(null);
  const [transferSeed, setTransferSeed] =
    useState<TransferSelectionSeed | null>(null);
  const [traceabilitySeed, setTraceabilitySeed] =
    useState<TraceabilityDrilldownSeed | null>(null);

  const [loginPin, setLoginPin] = useState<string>('');
  const [showPin, setShowPin] = useState<boolean>(false);
  const [isSigningIn, setIsSigningIn] = useState<boolean>(false);

  const [catalogueProducts, setCatalogueProducts] = useState<
    ProductWithStock[]
  >(INITIAL_CATALOGUE_PRODUCTS);
  const [pvcStock, setPvcStock] = useState<PvcProductWithStock[]>([]);
  const [plasticPartsStock, setPlasticPartsStock] = useState<
    PlasticPartWithStock[]
  >([]);
  const [recentEntries, setRecentEntries] = useState<ProductionEntryRecord[]>(
    []
  );
  const [materialReceipts, setMaterialReceipts] = useState<
    MaterialReceiptRecord[]
  >([]);
  const [materialTransfers, setMaterialTransfers] = useState<
    MaterialTransferRecord[]
  >([]);
  const [recentMovements, setRecentMovements] = useState<
    StockMovementHistoryRecord[]
  >([]);
  const [isLoadingWorkspace, setIsLoadingWorkspace] = useState<boolean>(false);
  const [isLoadingReceipts, setIsLoadingReceipts] = useState<boolean>(false);
  const [isLoadingTransfers, setIsLoadingTransfers] = useState<boolean>(false);
  const [isSyncingCatalogue, setIsSyncingCatalogue] = useState<boolean>(false);
  const [isSavingInventory, setIsSavingInventory] = useState<boolean>(false);
  const [submittingProductId, setSubmittingProductId] = useState<number | null>(
    null
  );
  const isSubmittingRef = useRef<boolean>(false);
  const snapshotSeqRef = useRef<number>(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refreshWarning, setRefreshWarning] = useState<string | null>(null);

  const isManager = accountRole === 'MANAGER';
  const isOperatorAllowedSection = (sec: WorkspaceSection) =>
    sec === 'dashboard' ||
    sec === 'produce' ||
    sec === 'transfer' ||
    sec === 'stock';

  const stageTotals = useMemo(() => {
    const s1 =
      pvcStock.reduce(
        (acc, p) => acc + (p.warehouseStockBalance ?? p.stockBalance),
        0
      ) +
      plasticPartsStock.reduce(
        (acc, pp) => acc + (pp.warehouseStockBalance ?? pp.stockBalance),
        0
      );
    const s2 =
      pvcStock.reduce(
        (acc, p) => acc + (p.productionLineStockBalance ?? 0),
        0
      ) +
      plasticPartsStock.reduce(
        (acc, pp) => acc + (pp.productionLineStockBalance ?? 0),
        0
      );
    const s3 = catalogueProducts.reduce((acc, p) => acc + p.stockBalance, 0);
    return { s1, s2, s3 };
  }, [pvcStock, plasticPartsStock, catalogueProducts]);

  // Ensure Operator only accesses Dashboard, Produce, Transfer, or Stock views; reset UI state on sign-out
  useEffect(() => {
    if (!profile) {
      setActiveSection('dashboard');
      setStockStageSeed('S1');
      setStockSearchSeed(null);
      setTraceabilitySeed(null);
      setRecentMovements([]);
      setErrorMessage(null);
      setRefreshWarning(null);
      return;
    }
    if (accountRole === 'OPERATOR' && !isOperatorAllowedSection(activeSection)) {
      setActiveSection('dashboard');
    }
  }, [profile, accountRole, activeSection]);

  const applyWorkspaceSnapshot = useCallback(
    (snapshot: WorkspaceSnapshotResponse) => {
      setCatalogueProducts(snapshot.products);
      setPvcStock(snapshot.pvcStock);
      setPlasticPartsStock(snapshot.plasticPartsStock);
      setMaterialTransfers(snapshot.materialTransfers);
      if (accountRole === 'MANAGER') {
        setRecentEntries(snapshot.recentEntries);
        setMaterialReceipts(snapshot.materialReceipts);
        setRecentMovements(snapshot.recentMovements);
      } else {
        setRecentEntries([]);
        setMaterialReceipts([]);
        setRecentMovements([]);
      }
    },
    [accountRole]
  );

  const syncWorkspaceSnapshot = useCallback(
    async (providedToken?: string | null) => {
      const token = providedToken ?? (await getToken());
      if (!token) return;
      const requestSeq = ++snapshotSeqRef.current;
      const snapshot = await fetchWorkspaceSnapshot(token);
      if (snapshotSeqRef.current === requestSeq) {
        applyWorkspaceSnapshot(snapshot);
      }
    },
    [getToken, applyWorkspaceSnapshot]
  );

  const loadAllData = useCallback(async () => {
    if (!profile || !accountRole) return;
    setIsLoadingWorkspace(true);
    setErrorMessage(null);
    try {
      await syncWorkspaceSnapshot();
    } catch (err: any) {
      setErrorMessage(
        err?.message || 'Unable to synchronize with production database.'
      );
    } finally {
      setIsLoadingWorkspace(false);
    }
  }, [profile, accountRole, syncWorkspaceSnapshot]);

  useEffect(() => {
    if (!profile || !accountRole) return;
    const bundledSnapshot = consumeInitialSnapshot();
    if (bundledSnapshot) {
      snapshotSeqRef.current += 1;
      applyWorkspaceSnapshot(bundledSnapshot);
      setIsLoadingWorkspace(false);
      setErrorMessage(null);
      return;
    }
    loadAllData();
  }, [
    profile,
    accountRole,
    consumeInitialSnapshot,
    applyWorkspaceSnapshot,
    loadAllData,
  ]);

  // Quietly preload role-permitted view modules and toast library during idle so tab switches and first toast are instant
  useEffect(() => {
    if (!profile || !accountRole) return;
    const sectionsToPreload: WorkspaceSection[] =
      accountRole === 'MANAGER'
        ? ['produce', 'transfer', 'stock', 'receive', 'traceability']
        : ['produce', 'transfer', 'stock'];

    const runPrefetch = () => {
      preloadSwal();
      for (const sec of sectionsToPreload) {
        prefetchWorkspaceSection(sec);
      }
    };

    const win = window as Window & {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number }
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(runPrefetch, { timeout: 800 });
      return () => {
        win.cancelIdleCallback?.(idleId);
      };
    }

    const timerId = window.setTimeout(runPrefetch, 250);
    return () => window.clearTimeout(timerId);
  }, [profile, accountRole]);

  const handleValidateProduction = useCallback(
    async (params: {
      product: ProductWithStock;
      operatorFaceA: string;
      operatorFaceB: string;
      idempotencyKey?: string;
    }) => {
      if (isSubmittingRef.current) return null;
      isSubmittingRef.current = true;
      setSubmittingProductId(params.product.id);
      setErrorMessage(null);
      setRefreshWarning(null);

      try {
        const token = await getToken();
        const result = await recordDirectProduction(
          {
            productId: params.product.id,
            operatorFaceA: params.operatorFaceA,
            operatorFaceB: params.operatorFaceB,
            quantity: 1,
            idempotencyKey: params.idempotencyKey,
          },
          token
        );

        snapshotSeqRef.current += 1;
        setCatalogueProducts((prev) =>
          prev.map((p) => (p.id === result.product.id ? result.product : p))
        );

        if (result.updatedMaterialBalances) {
          const b = result.updatedMaterialBalances;
          setPvcStock((prev) =>
            prev.map((p) =>
              p.id === b.pvcProductId
                ? {
                    ...p,
                    productionLineStockBalance: b.pvcProductionLineBalance,
                    warehouseStockBalance: b.pvcWarehouseBalance,
                    stockBalance: b.pvcTotalBalance,
                    availableQuantity: b.pvcTotalBalance,
                  }
                : p
            )
          );
          setPlasticPartsStock((prev) =>
            prev.map((pp) =>
              pp.id === b.plasticPartId
                ? {
                    ...pp,
                    productionLineStockBalance:
                      b.plasticPartProductionLineBalance,
                    warehouseStockBalance: b.plasticPartWarehouseBalance,
                    stockBalance: b.plasticPartTotalBalance,
                    availableQuantity: b.plasticPartTotalBalance,
                  }
                : pp
            )
          );
        }

        if (isManager) {
          setRecentEntries((prev) => {
            const exists = prev.some((e) => e.id === result.entry.id);
            return exists ? prev : [result.entry, ...prev].slice(0, 500);
          });
          fetchStockMovementHistory({ limit: 80 }, token)
            .then(setRecentMovements)
            .catch(() => {});
        }

        void notifyProductionApproved({
          reference: result.product.reference,
          denomination: result.product.denomination,
          color: result.product.color,
          serialNumber: result.qrRecord.serialNumber,
          newStockBalance: result.product.stockBalance,
        });

        return {
          product: result.product,
          entry: result.entry,
          qrRecord: result.qrRecord,
          updatedMaterialBalances: result.updatedMaterialBalances,
        };
      } catch (err: any) {
        const msg = err?.message || 'Failed to validate production entry.';
        const errCode = typeof err?.code === 'string' ? err.code : '';

        if (errCode.startsWith('INSUFFICIENT_')) {
          syncWorkspaceSnapshot().catch(() => {});

          const pvcItem =
            pvcStock.find((p) => p.id === params.product.id) || null;
          const denomUpper = params.product.denomination.toUpperCase();
          const fallbackPpCode =
            pvcItem?.compatiblePlasticPartCode ||
            `PLASTIC-${
              denomUpper.includes('PASSENGER') ? 'PASSENGER' : 'DRIVER'
            }-${denomUpper.includes('RHD') ? 'RHD' : 'LHD'}`;
          const ppItem =
            plasticPartsStock.find((pp) => pp.code === fallbackPpCode) || null;

          const pvcS2 = pvcItem?.productionLineStockBalance ?? 0;
          const pvcS1 = pvcItem?.warehouseStockBalance ?? 0;
          const ppS2 = ppItem?.productionLineStockBalance ?? 0;
          const ppS1 = ppItem?.warehouseStockBalance ?? 0;

          void notifyInsufficientLineStockModal({
            productReference: params.product.reference,
            productDenomination: params.product.denomination,
            pvcReference: params.product.reference,
            pvcS2,
            pvcS1,
            plasticPartCode: ppItem?.code || fallbackPpCode,
            plasticPartS2: ppS2,
            plasticPartS1: ppS1,
            showTransferAction: true,
          }).then((goToTransfer) => {
            if (!goToTransfer) return;
            const needPvc =
              errCode === 'INSUFFICIENT_LINE_PVC_STOCK' ||
              (errCode !== 'INSUFFICIENT_LINE_PLASTIC_PART_STOCK' && pvcS2 < 1);
            if (needPvc) {
              setTransferSeed({
                category: 'PVC',
                productId: pvcItem?.id ?? params.product.id,
                seq: Date.now(),
              });
            } else {
              setTransferSeed({
                category: 'PLASTIC_PART',
                plasticPartId: ppItem?.id ?? null,
                seq: Date.now(),
              });
            }
            setActiveSection('transfer');
            setErrorMessage(null);
          });
        } else {
          void notifyQrError('Production Rejected', msg);
        }
        return null;
      } finally {
        isSubmittingRef.current = false;
        setSubmittingProductId(null);
      }
    },
    [getToken, isManager, pvcStock, plasticPartsStock, syncWorkspaceSnapshot]
  );

  const handleSyncCatalogue = async () => {
    setIsSyncingCatalogue(true);
    try {
      const token = await getToken();
      const res = await syncProductCatalogue(undefined, token);
      snapshotSeqRef.current += 1;
      setCatalogueProducts(res.products);
      notifyToastSuccess(
        'Catalogue Synchronized',
        `${res.products.length} official references verified`
      );
    } catch (err: any) {
      const msg = err?.message || 'Failed to synchronize catalogue.';
      setErrorMessage(msg);
      notifyQrError('Catalogue Sync Failed', msg);
    } finally {
      setIsSyncingCatalogue(false);
    }
  };

  const handleSaveInventory = async (
    updates: StockInventoryItemUpdate[],
    reason: string,
    idempotencyKey?: string
  ): Promise<{
    success: boolean;
    error?: string;
    code?: string;
    adjustments?: InventoryAdjustmentRecord[];
    updatedCount?: number;
  }> => {
    if (updates.length === 0) {
      return { success: false, error: 'No modified quantities to save.' };
    }
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmedReason) {
      const msg = 'A non-empty adjustment reason is required.';
      setErrorMessage(msg);
      notifyQrError('Adjustment Reason Required', msg);
      return {
        success: false,
        error: msg,
        code: 'MISSING_ADJUSTMENT_REASON',
      };
    }

    setIsSavingInventory(true);
    setErrorMessage(null);
    setRefreshWarning(null);
    try {
      const token = await getToken();
      const res = await updateStockInventory(updates, token, {
        reason: trimmedReason,
        idempotencyKey,
      });

      if (!res || res.success !== true) {
        const msg = 'Inventory update confirmation was not received from the server.';
        setErrorMessage(msg);
        notifyQrError('Stock Update Failed', msg);
        return { success: false, error: msg };
      }

      // Authoritative DB commit succeeded: update all three stock category balances immediately.
      snapshotSeqRef.current += 1;
      if (Array.isArray(res.products) && res.products.length > 0) {
        setCatalogueProducts(res.products);
      }
      const committedAdjustments = res.adjustments ?? [];
      if (committedAdjustments.length > 0) {
        const pvcUpdates = new Map<number, number>();
        const plasticUpdates = new Map<number, number>();
        for (const adj of committedAdjustments) {
          if (adj.stockCategory === 'PVC' && adj.productId != null) {
            pvcUpdates.set(adj.productId, adj.newBalance);
          } else if (
            adj.stockCategory === 'PLASTIC_PART' &&
            adj.plasticPartId != null
          ) {
            plasticUpdates.set(adj.plasticPartId, adj.newBalance);
          }
        }
        if (pvcUpdates.size > 0) {
          setPvcStock((prev) =>
            prev.map((item) => {
              if (!pvcUpdates.has(item.id)) return item;
              const nextTotal = pvcUpdates.get(item.id)!;
              const s2 = item.productionLineStockBalance ?? 0;
              return {
                ...item,
                warehouseStockBalance: Math.max(0, nextTotal - s2),
                stockBalance: nextTotal,
              };
            })
          );
        }
        if (plasticUpdates.size > 0) {
          setPlasticPartsStock((prev) =>
            prev.map((item) => {
              if (!plasticUpdates.has(item.id)) return item;
              const nextTotal = plasticUpdates.get(item.id)!;
              const s2 = item.productionLineStockBalance ?? 0;
              return {
                ...item,
                warehouseStockBalance: Math.max(0, nextTotal - s2),
                stockBalance: nextTotal,
              };
            })
          );
        }
      }

      notifyToastSuccess(
        'Stock Inventory Updated',
        `${res.updatedCount} reference${res.updatedCount === 1 ? '' : 's'} updated`
      );

      // Authoritative balances are already applied above; reconcile full history non-blockingly in 1 query
      void (async () => {
        try {
          await syncWorkspaceSnapshot(token);
        } catch (refreshErr: any) {
          console.warn(
            'Inventory committed, but secondary stock/history refresh failed:',
            refreshErr
          );
          setRefreshWarning(
            'Stock adjustment was saved and confirmed, but refreshing full stock balances or movement history failed. No repeat save is needed — click Refresh Balances to reload.'
          );
        }
      })();

      return {
        success: true,
        adjustments: committedAdjustments,
        updatedCount: res.updatedCount,
      };
    } catch (err: any) {
      const code = typeof err?.code === 'string' ? err.code : undefined;
      const msg =
        err?.message || 'Failed to update stock inventory quantities.';
      setErrorMessage(msg);
      notifyQrError('Stock Update Failed', msg);
      return { success: false, error: msg, code };
    } finally {
      setIsSavingInventory(false);
    }
  };

  const handleReceiptCreated = useCallback(
    async (receipt: MaterialReceiptRecord) => {
      setRefreshWarning(null);
      snapshotSeqRef.current += 1;

      if (receipt.materialCategory === 'PVC' && receipt.productId != null) {
        const nextWarehouse =
          receipt.updatedWarehouseBalance ?? receipt.updatedStockBalance;
        setPvcStock((prev) =>
          prev.map((p) =>
            p.id === receipt.productId
              ? {
                  ...p,
                  warehouseStockBalance: nextWarehouse,
                  stockBalance:
                    nextWarehouse + (p.productionLineStockBalance ?? 0),
                }
              : p
          )
        );
      } else if (
        receipt.materialCategory === 'PLASTIC_PART' &&
        receipt.plasticPartId != null
      ) {
        const nextWarehouse =
          receipt.updatedWarehouseBalance ?? receipt.updatedStockBalance;
        setPlasticPartsStock((prev) =>
          prev.map((pp) =>
            pp.id === receipt.plasticPartId
              ? {
                  ...pp,
                  warehouseStockBalance: nextWarehouse,
                  stockBalance:
                    nextWarehouse + (pp.productionLineStockBalance ?? 0),
                }
              : pp
          )
        );
      }

      setMaterialReceipts((prev) => [
        receipt,
        ...prev.filter((r) => r.id !== receipt.id),
      ]);

      // Authoritative state already applied above; reconcile full snapshot non-blockingly in 1 query
      void (async () => {
        try {
          await syncWorkspaceSnapshot();
        } catch (refreshErr: any) {
          console.warn(
            'Material receipt committed, but secondary refresh failed:',
            refreshErr
          );
          setRefreshWarning(
            'Material receipt was saved and confirmed, but refreshing full stock or receipt history failed. Click Refresh to reload.'
          );
        }
      })();
    },
    [syncWorkspaceSnapshot]
  );

  const handleReceiptsBatchCreated = useCallback(
    async (receipts: MaterialReceiptRecord[]) => {
      setRefreshWarning(null);
      if (receipts.length === 0) return;
      snapshotSeqRef.current += 1;

      const pvcById = new Map<number, MaterialReceiptRecord>();
      const ppById = new Map<number, MaterialReceiptRecord>();
      for (const receipt of receipts) {
        if (receipt.materialCategory === 'PVC' && receipt.productId != null) {
          pvcById.set(receipt.productId, receipt);
        } else if (
          receipt.materialCategory === 'PLASTIC_PART' &&
          receipt.plasticPartId != null
        ) {
          ppById.set(receipt.plasticPartId, receipt);
        }
      }

      if (pvcById.size > 0) {
        setPvcStock((prev) =>
          prev.map((p) => {
            const matched = pvcById.get(p.id);
            if (!matched) return p;
            const nextWarehouse =
              matched.updatedWarehouseBalance ?? matched.updatedStockBalance;
            return {
              ...p,
              warehouseStockBalance: nextWarehouse,
              stockBalance:
                nextWarehouse + (p.productionLineStockBalance ?? 0),
            };
          })
        );
      }

      if (ppById.size > 0) {
        setPlasticPartsStock((prev) =>
          prev.map((pp) => {
            const matched = ppById.get(pp.id);
            if (!matched) return pp;
            const nextWarehouse =
              matched.updatedWarehouseBalance ?? matched.updatedStockBalance;
            return {
              ...pp,
              warehouseStockBalance: nextWarehouse,
              stockBalance:
                nextWarehouse + (pp.productionLineStockBalance ?? 0),
            };
          })
        );
      }

      const newIds = new Set(receipts.map((r) => r.id));
      setMaterialReceipts((prev) => [
        ...receipts,
        ...prev.filter((r) => !newIds.has(r.id)),
      ]);

      // Authoritative state already applied above; reconcile full snapshot non-blockingly in 1 query
      void (async () => {
        try {
          await syncWorkspaceSnapshot();
        } catch (refreshErr: any) {
          console.warn(
            'Batch material receipts committed, but secondary refresh failed:',
            refreshErr
          );
          setRefreshWarning(
            'Material receipts were saved and confirmed, but refreshing full stock or receipt history failed. Click Refresh to reload.'
          );
        }
      })();
    },
    [syncWorkspaceSnapshot]
  );

  const handleTransferCompleted = useCallback(
    async (transfer: MaterialTransferRecord) => {
      setRefreshWarning(null);
      snapshotSeqRef.current += 1;

      if (transfer.materialCategory === 'PVC' && transfer.productId != null) {
        setPvcStock((prev) =>
          prev.map((p) =>
            p.id === transfer.productId
              ? {
                  ...p,
                  warehouseStockBalance: transfer.updatedWarehouseBalance,
                  productionLineStockBalance:
                    transfer.updatedProductionLineBalance,
                  stockBalance:
                    transfer.updatedWarehouseBalance +
                    transfer.updatedProductionLineBalance,
                }
              : p
          )
        );
      } else if (
        transfer.materialCategory === 'PLASTIC_PART' &&
        transfer.plasticPartId != null
      ) {
        setPlasticPartsStock((prev) =>
          prev.map((pp) =>
            pp.id === transfer.plasticPartId
              ? {
                  ...pp,
                  warehouseStockBalance: transfer.updatedWarehouseBalance,
                  productionLineStockBalance:
                    transfer.updatedProductionLineBalance,
                  stockBalance:
                    transfer.updatedWarehouseBalance +
                    transfer.updatedProductionLineBalance,
                }
              : pp
          )
        );
      }

      setMaterialTransfers((prev) => [
        transfer,
        ...prev.filter((t) => t.id !== transfer.id),
      ]);

      // Authoritative state already applied above; reconcile full snapshot non-blockingly in 1 query
      void (async () => {
        try {
          await syncWorkspaceSnapshot();
        } catch (refreshErr: any) {
          console.warn(
            'Material transfer committed, but secondary stock/history refresh failed:',
            refreshErr
          );
          setRefreshWarning(
            'Material transfer was saved and confirmed, but refreshing full stock lists or transfer history failed. Click Refresh to reload.'
          );
        }
      })();
    },
    [syncWorkspaceSnapshot]
  );

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSigningIn) return;
    setIsSigningIn(true);
    try {
      const ok = await signInWithPin(loginPin);
      if (!ok) {
        setLoginPin('');
      } else {
        setLoginPin('');
        setShowPin(false);
      }
    } finally {
      setIsSigningIn(false);
    }
  };

  const handlePinKeypadAppend = (digit: string) => {
    if (isSigningIn) return;
    if (authError) clearAuthError();
    setLoginPin((prev) => (prev.length >= 24 ? prev : prev + digit));
  };

  const handlePinKeypadBackspace = () => {
    if (isSigningIn) return;
    setLoginPin((prev) => prev.slice(0, -1));
  };

  const handlePinKeypadClear = () => {
    if (isSigningIn) return;
    if (authError) clearAuthError();
    setLoginPin('');
  };

  const handleOpenQuickTransfer = useCallback(
    (target: {
      category: 'PVC' | 'PLASTIC_PART';
      productId?: number | null;
      plasticPartId?: number | null;
    }) => {
      setTransferSeed({
        ...target,
        seq: Date.now(),
      });
      setActiveSection('transfer');
      setErrorMessage(null);
    },
    []
  );

  const handleOpenStockFromDashboard = useCallback(
    (stage: StockStageTab, searchQuery?: string) => {
      setStockStageSeed(stage);
      setStockSearchSeed(
        searchQuery ? { query: searchQuery, seq: Date.now() } : null
      );
      setActiveSection('stock');
      setErrorMessage(null);
    },
    []
  );

  const handleSelectSection = useCallback(
    (sec: WorkspaceSection) => {
      if (!isManager && !isOperatorAllowedSection(sec)) return;
      if (sec === 'stock') setStockSearchSeed(null);
      if (sec === 'transfer') setTransferSeed(null);
      if (sec === 'traceability') setTraceabilitySeed(null);
      setActiveSection(sec);
      setErrorMessage(null);
    },
    [isManager]
  );

  const handleOpenProduce = useCallback(() => {
    setActiveSection('produce');
    setErrorMessage(null);
  }, []);

  const handleOpenReceive = useCallback(() => {
    setActiveSection('receive');
    setErrorMessage(null);
  }, []);

  const handleOpenTraceability = useCallback(
    (seed: TraceabilityDrilldownSeed) => {
      setTraceabilitySeed(seed);
      setActiveSection('traceability');
      setErrorMessage(null);
    },
    []
  );

  // Loading state while verifying active Firebase session
  if (authLoading) {
    return (
      <div className="min-h-screen bg-[#1E162B] flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white rounded-3xl p-8 shadow-xl border-2 border-[#7F58AF] text-center space-y-4">
          <div className="px-6 py-3 bg-white rounded-none border-none flex justify-center">
            <img
              src="/assets/aistudio/EPP_NATUR_LOGO_ef7b83ec.webp"
              alt="E.P.P. Natur Logo"
              className="h-16 w-auto object-contain"
            />
          </div>
          <p className="text-sm font-bold font-mono text-[#7F58AF] uppercase">
            Verifying Session...
          </p>
        </div>
      </div>
    );
  }

  // Clean Industrial PIN-Only Login Screen (Operator or Manager PIN)
  if (!profile || !accountRole) {
    const keypadDigits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
    return (
      <div className="min-h-screen bg-[#1E162B] flex items-center justify-center p-4 sm:p-6">
        <div className="max-w-sm w-full bg-white rounded-3xl p-7 sm:p-8 shadow-xl border-2 border-[#7F58AF] space-y-5 text-center">
          <div className="flex flex-col items-center space-y-2.5">
            <div className="px-4 py-2 bg-white flex justify-center">
              <img
                src="/assets/aistudio/EPP_NATUR_LOGO_ef7b83ec.webp"
                alt="E.P.P. Natur Logo"
                className="h-14 w-auto object-contain"
              />
            </div>
            <div>
              <h1 className="text-xl font-extrabold text-[#1E162B] font-display uppercase tracking-wide">
                ENTER PIN
              </h1>
              <p className="text-xs font-medium text-[#1E162B]/60 mt-0.5">
                Operator or Manager access
              </p>
            </div>
          </div>

          {authError && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-[#E84D8A]/10 border border-[#E84D8A]/40 text-left flex items-start gap-2.5 text-xs font-semibold text-[#1E162B]"
            >
              <AlertTriangle className="w-4 h-4 text-[#E84D8A] shrink-0 mt-0.5" />
              <div className="flex-1">{authError}</div>
              <button
                type="button"
                onClick={clearAuthError}
                className="text-[#E84D8A] font-bold hover:underline cursor-pointer"
              >
                ×
              </button>
            </div>
          )}

          <form onSubmit={handleLoginSubmit} className="space-y-4">
            <div className="relative">
              <Lock className="w-4 h-4 text-[#7F58AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                id="pomos-login-pin"
                type={showPin ? 'text' : 'password'}
                inputMode="numeric"
                autoComplete="off"
                autoFocus
                disabled={isSigningIn}
                value={loginPin}
                onChange={(e) => {
                  if (authError) clearAuthError();
                  setLoginPin(e.target.value);
                }}
                placeholder="••••••"
                aria-label="Access PIN"
                className="w-full pl-10 pr-10 py-3.5 text-center text-lg font-mono font-extrabold tracking-[0.35em] text-[#1E162B] bg-[#FAF9F6] border-2 border-[#7F58AF]/35 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF] disabled:opacity-60 placeholder:tracking-[0.35em] placeholder:text-[#1E162B]/30"
              />
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setShowPin((prev) => !prev)}
                aria-label={showPin ? 'Hide PIN' : 'Show PIN'}
                className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-[#7F58AF] hover:text-[#1E162B] rounded-lg cursor-pointer"
              >
                {showPin ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {keypadDigits.map((digit) => (
                <button
                  key={digit}
                  type="button"
                  disabled={isSigningIn}
                  onClick={() => handlePinKeypadAppend(digit)}
                  className="h-12 rounded-xl bg-[#FAF9F6] hover:bg-[#7F58AF]/10 active:bg-[#7F58AF]/20 border border-[#7F58AF]/25 text-lg font-mono font-extrabold text-[#1E162B] transition-colors cursor-pointer disabled:opacity-50"
                >
                  {digit}
                </button>
              ))}
              <button
                type="button"
                disabled={isSigningIn || !loginPin}
                onClick={handlePinKeypadClear}
                className="h-12 rounded-xl bg-[#FAF9F6] hover:bg-[#E84D8A]/10 border border-[#7F58AF]/25 text-xs font-extrabold uppercase tracking-wider text-[#1E162B]/70 hover:text-[#E84D8A] transition-colors cursor-pointer disabled:opacity-40"
              >
                CLR
              </button>
              <button
                type="button"
                disabled={isSigningIn}
                onClick={() => handlePinKeypadAppend('0')}
                className="h-12 rounded-xl bg-[#FAF9F6] hover:bg-[#7F58AF]/10 active:bg-[#7F58AF]/20 border border-[#7F58AF]/25 text-lg font-mono font-extrabold text-[#1E162B] transition-colors cursor-pointer disabled:opacity-50"
              >
                0
              </button>
              <button
                type="button"
                disabled={isSigningIn || !loginPin}
                onClick={handlePinKeypadBackspace}
                aria-label="Backspace"
                className="h-12 rounded-xl bg-[#FAF9F6] hover:bg-[#7F58AF]/10 border border-[#7F58AF]/25 flex items-center justify-center text-[#1E162B]/70 hover:text-[#1E162B] transition-colors cursor-pointer disabled:opacity-40"
              >
                <Delete className="w-5 h-5" />
              </button>
            </div>

            <button
              type="submit"
              disabled={isSigningIn || !loginPin.trim()}
              className="w-full py-3.5 px-5 rounded-xl bg-[#7F58AF] hover:bg-[#6B469B] active:scale-[0.99] text-white font-extrabold text-sm tracking-wider uppercase flex items-center justify-center gap-2 shadow-xs transition-colors duration-75 cursor-pointer disabled:opacity-50"
            >
              <LogIn className="w-4 h-4 text-[#FEB326]" />
              <span>{isSigningIn ? 'SIGNING IN...' : 'SIGN IN'}</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  const effectiveSection: WorkspaceSection =
    isManager || isOperatorAllowedSection(activeSection)
      ? activeSection
      : 'dashboard';
  const sectionHeader = SECTION_TITLES[effectiveSection];

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-[#FAF9F6] text-[#1E162B]">
      <SidebarNav
        activeSection={effectiveSection}
        onPrefetchSection={prefetchWorkspaceSection}
        onSelectSection={handleSelectSection}
      />

      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Workspace Header with Live S1 -> S2 -> S3 Flow Indicator */}
        <header className="no-print bg-white border-b border-[#7F58AF]/20 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-base sm:text-lg font-bold tracking-tight text-[#1E162B] font-display">
            {sectionHeader.title}
          </h1>

          <nav
            aria-label="Factory stages S1 to S3"
            className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums"
          >
            <button
              type="button"
              onClick={() => {
                setStockStageSeed('S1');
                setStockSearchSeed(null);
                setActiveSection('stock');
              }}
              className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                effectiveSection === 'receive' ||
                (effectiveSection === 'stock' && stockStageSeed === 'S1')
                  ? 'bg-[#7F58AF] text-white font-bold'
                  : 'bg-[#FAF9F6] text-[#1E162B] hover:bg-[#7F58AF]/10'
              }`}
            >
              S1 Warehouse: <strong>{stageTotals.s1}</strong>
            </button>

            <span className="text-slate-400" aria-hidden="true">
              →
            </span>

            <button
              type="button"
              onClick={() => {
                setStockStageSeed('S2');
                setStockSearchSeed(null);
                setActiveSection('stock');
              }}
              className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                effectiveSection === 'produce' ||
                (effectiveSection === 'stock' && stockStageSeed === 'S2')
                  ? 'bg-[#7F58AF] text-white font-bold'
                  : 'bg-[#FAF9F6] text-[#1E162B] hover:bg-[#7F58AF]/10'
              }`}
            >
              S2 Line: <strong>{stageTotals.s2}</strong>
            </button>

            <span className="text-slate-400" aria-hidden="true">
              →
            </span>

            <button
              type="button"
              onClick={() => {
                setStockStageSeed('S3');
                setStockSearchSeed(null);
                setActiveSection('stock');
              }}
              className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                effectiveSection === 'stock' && stockStageSeed === 'S3'
                  ? 'bg-[#7F58AF] text-white font-bold'
                  : 'bg-[#FEB326]/30 text-[#1E162B] hover:bg-[#FEB326]/50'
              }`}
            >
              S3 Finished: <strong>{stageTotals.s3}</strong>
            </button>
          </nav>
        </header>

        <main className="flex-1 p-4 sm:p-5 max-w-[1650px] w-full mx-auto">
          {refreshWarning && (
            <div
              role="status"
              className="mb-4 p-3.5 rounded-xl bg-[#FEB326]/20 border border-[#FEB326] flex items-start justify-between gap-3 text-xs text-[#1E162B]"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-[#7F58AF] shrink-0 mt-0.5" />
                <span className="font-semibold">{refreshWarning}</span>
              </div>
              <button
                type="button"
                onClick={() => setRefreshWarning(null)}
                className="text-[#7F58AF] font-bold hover:underline cursor-pointer shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {effectiveSection === 'dashboard' && (
            <FactoryDashboardView
              isManager={isManager}
              isLoading={isLoadingWorkspace}
              errorMessage={errorMessage}
              products={catalogueProducts}
              pvcStock={pvcStock}
              plasticPartsStock={plasticPartsStock}
              recentEntries={recentEntries}
              materialTransfers={materialTransfers}
              materialReceipts={materialReceipts}
              recentMovements={recentMovements}
              onRefresh={loadAllData}
              onOpenStockStage={handleOpenStockFromDashboard}
              onOpenTransfer={handleOpenQuickTransfer}
              onOpenProduce={handleOpenProduce}
              onOpenReceive={isManager ? handleOpenReceive : undefined}
              onOpenTraceability={isManager ? handleOpenTraceability : undefined}
            />
          )}

          {effectiveSection !== 'dashboard' && (
            <Suspense
              fallback={
                <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-8 text-center">
                  <p className="text-xs font-mono font-bold uppercase tracking-wider text-[#7F58AF]">
                    Loading workspace module...
                  </p>
                </div>
              }
            >
              {effectiveSection === 'produce' && (
                <SingleQrProductionView
                  products={catalogueProducts}
                  pvcStock={pvcStock}
                  plasticPartsStock={plasticPartsStock}
                  isLoadingStock={isLoadingWorkspace}
                  isSubmittingId={submittingProductId}
                  errorMessage={errorMessage}
                  onQuickTransfer={handleOpenQuickTransfer}
                  onValidateProduction={handleValidateProduction}
                  onDismissError={() => setErrorMessage(null)}
                />
              )}

              {effectiveSection === 'transfer' && (
                <WrappingOperationView
                  pvcStock={pvcStock}
                  plasticPartsStock={plasticPartsStock}
                  transfers={materialTransfers}
                  isLoadingStock={isLoadingWorkspace}
                  isLoadingTransfers={isLoadingTransfers}
                  initialSelection={transferSeed}
                  onRefreshAll={async () => {
                    setRefreshWarning(null);
                    setIsLoadingTransfers(true);
                    try {
                      await syncWorkspaceSnapshot();
                    } catch (err: any) {
                      setRefreshWarning(
                        err?.message ||
                          'Failed to refresh stock balances and transfers.'
                      );
                    } finally {
                      setIsLoadingTransfers(false);
                    }
                  }}
                  onTransferCompleted={handleTransferCompleted}
                />
              )}

              {isManager && effectiveSection === 'receive' && (
                <MaterialReceiptsView
                  pvcStock={pvcStock}
                  plasticPartsStock={plasticPartsStock}
                  receipts={materialReceipts}
                  isLoadingStock={isLoadingWorkspace}
                  isLoadingReceipts={isLoadingReceipts}
                  onRefreshAll={async () => {
                    setRefreshWarning(null);
                    setIsLoadingReceipts(true);
                    try {
                      await syncWorkspaceSnapshot();
                    } catch (err: any) {
                      setRefreshWarning(
                        err?.message ||
                          'Failed to refresh stock balances and receipts.'
                      );
                    } finally {
                      setIsLoadingReceipts(false);
                    }
                  }}
                  onReceiptCreated={handleReceiptCreated}
                  onReceiptsBatchCreated={handleReceiptsBatchCreated}
                />
              )}

              {effectiveSection === 'stock' && (
                <StockStageView
                  products={catalogueProducts}
                  pvcStock={pvcStock}
                  plasticPartsStock={plasticPartsStock}
                  isLoading={isLoadingWorkspace}
                  isManager={isManager}
                  isSavingInventory={isSavingInventory}
                  isSyncingCatalogue={isSyncingCatalogue}
                  initialStage={stockStageSeed}
                  initialSearchSeed={stockSearchSeed}
                  onStageChange={setStockStageSeed}
                  onRefresh={loadAllData}
                  onGoToTransfer={handleOpenQuickTransfer}
                  onGoToReceive={
                    isManager ? () => setActiveSection('receive') : undefined
                  }
                  onSyncCatalogue={isManager ? handleSyncCatalogue : undefined}
                  onSaveInventory={isManager ? handleSaveInventory : undefined}
                />
              )}

              {isManager && effectiveSection === 'traceability' && (
                <TraceabilityReportView
                  entries={recentEntries}
                  products={catalogueProducts}
                  isLoading={isLoadingWorkspace}
                  initialSeed={traceabilitySeed}
                  onRefresh={loadAllData}
                />
              )}
            </Suspense>
          )}
        </main>
      </div>
    </div>
  );
};
