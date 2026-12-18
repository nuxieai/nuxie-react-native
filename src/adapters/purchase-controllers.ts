import { NuxieError } from '../errors';
import type { NuxiePurchaseController, PurchaseResult, RestoreResult, StoreProduct } from '../types';

/** Structural duck-typed subset of `PurchasesStoreProduct` from `react-native-purchases`. */
export interface RevenueCatSubscriptionOptionLike {
  readonly id?: string;
  readonly storeProductId?: string;
  readonly basePlanId?: string | null;
  readonly offerId?: string | null;
}

/** Structural duck-typed subset of `PurchasesStoreProduct` from `react-native-purchases`. */
export interface RevenueCatStoreProductLike {
  readonly identifier: string;
  readonly subscriptionOptions?: readonly RevenueCatSubscriptionOptionLike[] | null;
  readonly defaultOption?: RevenueCatSubscriptionOptionLike | null;
}

/** Structural duck-typed subset of `CustomerInfo` from `react-native-purchases`. */
export interface RevenueCatCustomerInfoLike {
  readonly entitlements?: {
    readonly active?: Readonly<Record<string, unknown>>;
  } | null;
  readonly activeSubscriptions?: readonly string[] | null;
  readonly allPurchasedProductIdentifiers?: readonly string[] | null;
}

/** Structural duck-typed subset of `Purchases` from `react-native-purchases`. */
export interface RevenueCatPurchasesLike {
  getProducts?(productIdentifiers: string[], type?: string): Promise<readonly RevenueCatStoreProductLike[]>;
  purchaseStoreProduct?(product: RevenueCatStoreProductLike): Promise<unknown>;
  purchaseSubscriptionOption?(subscriptionOption: RevenueCatSubscriptionOptionLike): Promise<unknown>;
  purchaseDiscountedProduct?(product: RevenueCatStoreProductLike, discount: unknown): Promise<unknown>;
  purchaseProduct?(productIdentifier: string): Promise<unknown>;
  restorePurchases(): Promise<RevenueCatCustomerInfoLike | unknown>;
}

/** Optional hooks for advanced RevenueCat flows such as iOS promotional offer signing. */
export interface RevenueCatPurchaseControllerOptions {
  /** Resolves a `PurchasesPromotionalOffer` for iOS products carrying `product.offerId`. */
  readonly resolvePromotionalOffer?: (
    storeProduct: RevenueCatStoreProductLike,
    product: StoreProduct,
  ) => Promise<unknown>;
}

/** Structural duck-typed result returned by Superwall purchase delegates. */
export type SuperwallPurchaseResultLike =
  | 'purchased'
  | 'cancelled'
  | 'canceled'
  | 'pending'
  | 'failed'
  | {
      readonly type?: string;
      readonly state?: string;
      readonly message?: string;
      readonly error?: string | Error | { readonly message?: string } | null;
      readonly errorMessage?: string;
    };

/** Structural duck-typed result returned by Superwall restore delegates. */
export type SuperwallRestorationResultLike =
  | 'restored'
  | 'noPurchases'
  | 'failed'
  | {
      readonly type?: string;
      readonly state?: string;
      readonly message?: string;
      readonly error?: string | Error | { readonly message?: string } | null;
      readonly errorMessage?: string;
    };

/** Structural duck-typed subset of `@superwall/react-native-superwall`'s `PurchaseController`. */
export interface SuperwallPurchaseDelegateLike {
  purchaseFromAppStore?(productId: string): Promise<SuperwallPurchaseResultLike>;
  purchaseFromGooglePlay?(
    productId: string,
    basePlanId?: string,
    offerId?: string,
  ): Promise<SuperwallPurchaseResultLike>;
  purchase?(product: StoreProduct): Promise<SuperwallPurchaseResultLike>;
  restorePurchases(): Promise<SuperwallRestorationResultLike>;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  if (typeof error === 'string' && error.trim().length > 0) return error;
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim().length > 0) return rec.message;
    if (typeof rec.errorMessage === 'string' && rec.errorMessage.trim().length > 0) return rec.errorMessage;
    if (typeof rec.error === 'string' && rec.error.trim().length > 0) return rec.error;
    if (rec.error instanceof Error && rec.error.message.trim().length > 0) return rec.error.message;
    if (rec.error && typeof rec.error === 'object' && typeof (rec.error as Record<string, unknown>).message === 'string') {
      const nested = ((rec.error as Record<string, unknown>).message as string).trim();
      if (nested.length > 0) return nested;
    }
  }
  return fallback;
}

function mapRevenueCatError(error: unknown): PurchaseResult {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    const code = rec.code;
    if (
      rec.userCancelled === true ||
      code === 'PURCHASE_CANCELLED_ERROR' ||
      code === '1' ||
      code === 1
    ) {
      return { type: 'cancelled' };
    }
    if (code === 'PAYMENT_PENDING_ERROR' || code === '20' || code === 20) {
      return { type: 'pending' };
    }
  }
  return { type: 'failed', message: errorMessage(error, 'RevenueCat purchase failed') };
}

function optionMatchesAndroidSelection(
  option: RevenueCatSubscriptionOptionLike,
  basePlanId: string | null,
  offerId: string | null,
): boolean {
  const optBasePlan = option.basePlanId ?? null;
  const optOfferId = option.offerId ?? null;
  if (offerId !== null) {
    if (optOfferId !== offerId) return false;
    if (basePlanId !== null && optBasePlan !== null && optBasePlan !== basePlanId) return false;
    if (basePlanId !== null && optBasePlan === null && option.id !== undefined) {
      return option.id === `${basePlanId}:${offerId}` || option.id === offerId;
    }
    return true;
  }
  if (optOfferId !== null) return false;
  if (basePlanId === null) return true;
  return optBasePlan === basePlanId || option.id === basePlanId;
}

function hasRestoredCustomerInfo(info: unknown): boolean {
  if (!info || typeof info !== 'object') return false;
  const record = info as RevenueCatCustomerInfoLike;
  const activeEntitlements = record.entitlements?.active;
  if (activeEntitlements && typeof activeEntitlements === 'object' && Object.keys(activeEntitlements).length > 0) {
    return true;
  }
  if (Array.isArray(record.activeSubscriptions) && record.activeSubscriptions.length > 0) {
    return true;
  }
  if (Array.isArray(record.allPurchasedProductIdentifiers) && record.allPurchasedProductIdentifiers.length > 0) {
    return true;
  }
  return false;
}

/**
 * Adapts a RevenueCat `Purchases` client (`react-native-purchases`) to Nuxie's
 * external `PurchaseController` interface without requiring a runtime dependency
 * on `react-native-purchases`.
 */
export function createRevenueCatPurchaseController(
  purchases: RevenueCatPurchasesLike,
  options: RevenueCatPurchaseControllerOptions = {},
): NuxiePurchaseController {
  if (!purchases || typeof purchases !== 'object' || typeof purchases.restorePurchases !== 'function') {
    throw new NuxieError('invalidArgument', 'RevenueCat purchases client must implement restorePurchases().');
  }
  const hasPurchaseMethod =
    typeof purchases.purchaseStoreProduct === 'function' ||
    typeof purchases.purchaseSubscriptionOption === 'function' ||
    typeof purchases.purchaseProduct === 'function';
  if (!hasPurchaseMethod) {
    throw new NuxieError(
      'invalidArgument',
      'RevenueCat purchases client must implement purchaseStoreProduct(), purchaseSubscriptionOption(), or purchaseProduct().',
    );
  }

  return {
    async purchase(product: StoreProduct): Promise<PurchaseResult> {
      try {
        const needsAndroidSelection =
          product.platform === 'android' && (product.basePlanId !== null || product.offerId !== null);
        const needsIosOffer = product.platform === 'ios' && product.offerId !== null;

        if (needsAndroidSelection) {
          if (typeof purchases.getProducts !== 'function') {
            return {
              type: 'failed',
              message: `RevenueCat getProducts() is required to select exact Android plan/offer for '${product.storeProductId}'.`,
            };
          }
          const identifiers = product.basePlanId
            ? [product.storeProductId, `${product.storeProductId}:${product.basePlanId}`]
            : [product.storeProductId];
          const catalog = await purchases.getProducts(identifiers);

          for (const item of catalog) {
            const optionsList = Array.isArray(item.subscriptionOptions) ? item.subscriptionOptions : [];
            const matched = optionsList.find(opt =>
              optionMatchesAndroidSelection(opt, product.basePlanId, product.offerId),
            );
            if (matched) {
              if (typeof purchases.purchaseSubscriptionOption !== 'function') {
                return {
                  type: 'failed',
                  message: `RevenueCat purchaseSubscriptionOption() is required to purchase Android option '${matched.id ?? product.offerId ?? product.basePlanId}'.`,
                };
              }
              await purchases.purchaseSubscriptionOption(matched);
              return { type: 'purchased' };
            }
          }

          if (product.offerId === null && product.basePlanId !== null && typeof purchases.purchaseStoreProduct === 'function') {
            const compositeId = `${product.storeProductId}:${product.basePlanId}`;
            const exactBaseProduct = catalog.find(item => item.identifier === compositeId);
            if (exactBaseProduct) {
              await purchases.purchaseStoreProduct(exactBaseProduct);
              return { type: 'purchased' };
            }
          }

          return {
            type: 'failed',
            message: `RevenueCat did not return matching Android subscription option for '${product.storeProductId}' (basePlanId=${product.basePlanId ?? 'null'}, offerId=${product.offerId ?? 'null'}).`,
          };
        }

        if (needsIosOffer) {
          if (
            typeof purchases.getProducts !== 'function' ||
            typeof purchases.purchaseDiscountedProduct !== 'function' ||
            typeof options.resolvePromotionalOffer !== 'function'
          ) {
            return {
              type: 'failed',
              message: `RevenueCat promotional offer '${product.offerId}' on '${product.storeProductId}' requires getProducts(), purchaseDiscountedProduct(), and options.resolvePromotionalOffer.`,
            };
          }
          const catalog = await purchases.getProducts([product.storeProductId]);
          const matched = catalog.find(item => item.identifier === product.storeProductId);
          if (!matched) {
            return { type: 'failed', message: `RevenueCat product '${product.storeProductId}' was not found.` };
          }
          const discount = await options.resolvePromotionalOffer(matched, product);
          if (discount == null) {
            return { type: 'failed', message: `Promotional offer '${product.offerId}' could not be resolved.` };
          }
          await purchases.purchaseDiscountedProduct(matched, discount);
          return { type: 'purchased' };
        }

        if (typeof purchases.getProducts === 'function' && typeof purchases.purchaseStoreProduct === 'function') {
          const catalog = await purchases.getProducts([product.storeProductId]);
          const matched = catalog.find(item => item.identifier === product.storeProductId);
          if (!matched) {
            return { type: 'failed', message: `RevenueCat product '${product.storeProductId}' was not found.` };
          }
          await purchases.purchaseStoreProduct(matched);
          return { type: 'purchased' };
        }

        if (typeof purchases.purchaseProduct === 'function') {
          await purchases.purchaseProduct(product.storeProductId);
          return { type: 'purchased' };
        }

        return { type: 'failed', message: 'RevenueCat purchases client has no compatible purchase method.' };
      } catch (error) {
        return mapRevenueCatError(error);
      }
    },

    async restorePurchases(): Promise<RestoreResult> {
      try {
        const info = await purchases.restorePurchases();
        return hasRestoredCustomerInfo(info) ? { type: 'restored' } : { type: 'noPurchases' };
      } catch (error) {
        return { type: 'failed', message: errorMessage(error, 'RevenueCat restore failed') };
      }
    },
  };
}

function normalizeSuperwallPurchaseResult(result: SuperwallPurchaseResultLike): PurchaseResult {
  const token =
    typeof result === 'string'
      ? result
      : result && typeof result === 'object'
        ? (typeof result.type === 'string' ? result.type : typeof result.state === 'string' ? result.state : '')
        : '';
  switch (token.toLowerCase()) {
    case 'purchased':
      return { type: 'purchased' };
    case 'cancelled':
    case 'canceled':
      return { type: 'cancelled' };
    case 'pending':
      return { type: 'pending' };
    case 'failed':
      return { type: 'failed', message: errorMessage(result, 'Superwall purchase failed') };
    default:
      return { type: 'failed', message: `Unknown Superwall purchase result: ${String(token || result)}` };
  }
}

function normalizeSuperwallRestoreResult(result: SuperwallRestorationResultLike): RestoreResult {
  const token =
    typeof result === 'string'
      ? result
      : result && typeof result === 'object'
        ? (typeof result.state === 'string' ? result.state : typeof result.type === 'string' ? result.type : '')
        : '';
  switch (token.toLowerCase()) {
    case 'restored':
      return { type: 'restored' };
    case 'nopurchases':
    case 'no_purchases':
      return { type: 'noPurchases' };
    case 'failed':
      return { type: 'failed', message: errorMessage(result, 'Superwall restore failed') };
    default:
      return { type: 'failed', message: `Unknown Superwall restoration result: ${String(token || result)}` };
  }
}

/**
 * Adapts a Superwall purchase delegate (`@superwall/react-native-superwall` /
 * `expo-superwall` `PurchaseController`) to Nuxie's external `PurchaseController`
 * interface without requiring a runtime dependency on Superwall.
 */
export function createSuperwallPurchaseController(
  delegate: SuperwallPurchaseDelegateLike,
): NuxiePurchaseController {
  if (!delegate || typeof delegate !== 'object' || typeof delegate.restorePurchases !== 'function') {
    throw new NuxieError('invalidArgument', 'Superwall purchase delegate must implement restorePurchases().');
  }
  const hasPurchaseMethod =
    typeof delegate.purchaseFromAppStore === 'function' ||
    typeof delegate.purchaseFromGooglePlay === 'function' ||
    typeof delegate.purchase === 'function';
  if (!hasPurchaseMethod) {
    throw new NuxieError(
      'invalidArgument',
      'Superwall purchase delegate must implement purchaseFromAppStore(), purchaseFromGooglePlay(), or purchase().',
    );
  }

  return {
    async purchase(product: StoreProduct): Promise<PurchaseResult> {
      try {
        if (product.platform === 'ios') {
          if (product.offerId !== null) {
            if (typeof delegate.purchase === 'function') {
              return normalizeSuperwallPurchaseResult(await delegate.purchase(product));
            }
            return {
              type: 'failed',
              message: `Superwall purchaseFromAppStore() cannot carry iOS offerId '${product.offerId}'; provide delegate.purchase(product) to handle exact iOS offers.`,
            };
          }
          if (typeof delegate.purchaseFromAppStore === 'function') {
            return normalizeSuperwallPurchaseResult(await delegate.purchaseFromAppStore(product.storeProductId));
          }
          if (typeof delegate.purchase === 'function') {
            return normalizeSuperwallPurchaseResult(await delegate.purchase(product));
          }
          return {
            type: 'failed',
            message: 'Superwall delegate does not implement purchaseFromAppStore() or purchase() for iOS.',
          };
        }

        if (typeof delegate.purchaseFromGooglePlay === 'function') {
          return normalizeSuperwallPurchaseResult(
            await delegate.purchaseFromGooglePlay(
              product.storeProductId,
              product.basePlanId ?? undefined,
              product.offerId ?? undefined,
            ),
          );
        }
        if (typeof delegate.purchase === 'function') {
          return normalizeSuperwallPurchaseResult(await delegate.purchase(product));
        }
        return {
          type: 'failed',
          message: 'Superwall delegate does not implement purchaseFromGooglePlay() or purchase() for Android.',
        };
      } catch (error) {
        return { type: 'failed', message: errorMessage(error, 'Superwall purchase failed') };
      }
    },

    async restorePurchases(): Promise<RestoreResult> {
      try {
        return normalizeSuperwallRestoreResult(await delegate.restorePurchases());
      } catch (error) {
        return { type: 'failed', message: errorMessage(error, 'Superwall restore failed') };
      }
    },
  };
}
