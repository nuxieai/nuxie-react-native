import { describe, expect, test } from 'bun:test';
import {
  createRevenueCatPurchaseController,
  createSuperwallPurchaseController,
  type RevenueCatPurchasesLike,
  type SuperwallPurchaseDelegateLike,
} from '../src/adapters/purchase-controllers';
import { NuxieError } from '../src/errors';
import type { StoreProduct } from '../src/types';

function makeProduct(overrides: Partial<StoreProduct> = {}): StoreProduct {
  return {
    platform: 'ios',
    productId: 'nuxie_pro_annual',
    storeProductId: 'pro_annual',
    basePlanId: null,
    purchaseOptionId: null,
    offerId: null,
    placementId: 'paywall_main',
    displayName: 'Pro Annual',
    description: 'Annual Pro access',
    displayPrice: '$49.99',
    productType: 'subscription',
    period: 'year',
    periodCount: 1,
    billingPlan: null,
    eligibilityJws: null,
    pricingPhases: null,
    introductoryTerms: null,
    ...overrides,
  };
}

describe('createRevenueCatPurchaseController', () => {
  test('validates required RevenueCat client methods upfront', () => {
    expect(() => createRevenueCatPurchaseController({} as RevenueCatPurchasesLike)).toThrow(NuxieError);
    expect(() =>
      createRevenueCatPurchaseController({ restorePurchases: async () => ({}) } as RevenueCatPurchasesLike),
    ).toThrow(NuxieError);
  });

  test('purchases iOS store product via getProducts + purchaseStoreProduct and maps errors cleanly', async () => {
    const purchased: string[] = [];
    let nextError: unknown = null;
    const rc: RevenueCatPurchasesLike = {
      async getProducts(ids) {
        return ids.map(identifier => ({ identifier }));
      },
      async purchaseStoreProduct(product) {
        if (nextError) throw nextError;
        purchased.push(product.identifier);
        return { customerInfo: {} };
      },
      async restorePurchases() {
        return { entitlements: { active: { pro: { isActive: true } } } };
      },
    };

    const controller = createRevenueCatPurchaseController(rc);
    expect(await controller.purchase(makeProduct())).toEqual({ type: 'purchased' });
    expect(purchased).toEqual(['pro_annual']);

    nextError = { userCancelled: true, message: 'User cancelled' };
    expect(await controller.purchase(makeProduct())).toEqual({ type: 'cancelled' });

    nextError = { code: 'PURCHASE_CANCELLED_ERROR' };
    expect(await controller.purchase(makeProduct())).toEqual({ type: 'cancelled' });

    nextError = { code: 'PAYMENT_PENDING_ERROR' };
    expect(await controller.purchase(makeProduct())).toEqual({ type: 'pending' });

    nextError = new Error('StoreKit network error');
    expect(await controller.purchase(makeProduct())).toEqual({
      type: 'failed',
      message: 'StoreKit network error',
    });

    expect(await controller.restorePurchases()).toEqual({ type: 'restored' });
  });

  test('selects exact Android basePlanId + offerId subscriptionOption and fails closed when missing', async () => {
    const chosenOptions: string[] = [];
    const rc: RevenueCatPurchasesLike = {
      async getProducts() {
        return [
          {
            identifier: 'pro_sub:annual',
            subscriptionOptions: [
              { id: 'annual', basePlanId: 'annual', offerId: null },
              { id: 'annual:intro-7d', basePlanId: 'annual', offerId: 'intro-7d' },
            ],
          },
        ];
      },
      async purchaseSubscriptionOption(option) {
        chosenOptions.push(option.id ?? '');
      },
      async purchaseStoreProduct() {
        throw new Error('Should not fall back to purchaseStoreProduct when exact option exists');
      },
      async restorePurchases() {
        return { entitlements: { active: {} }, activeSubscriptions: [], allPurchasedProductIdentifiers: [] };
      },
    };

    const controller = createRevenueCatPurchaseController(rc);

    const exactOffer = makeProduct({
      platform: 'android',
      storeProductId: 'pro_sub',
      basePlanId: 'annual',
      offerId: 'intro-7d',
    });
    expect(await controller.purchase(exactOffer)).toEqual({ type: 'purchased' });
    expect(chosenOptions).toEqual(['annual:intro-7d']);

    const exactBasePlan = makeProduct({
      platform: 'android',
      storeProductId: 'pro_sub',
      basePlanId: 'annual',
      offerId: null,
    });
    expect(await controller.purchase(exactBasePlan)).toEqual({ type: 'purchased' });
    expect(chosenOptions).toEqual(['annual:intro-7d', 'annual']);

    const missingOffer = makeProduct({
      platform: 'android',
      storeProductId: 'pro_sub',
      basePlanId: 'annual',
      offerId: 'nonexistent-offer',
    });
    const failed = await controller.purchase(missingOffer);
    expect(failed.type).toBe('failed');
    expect(chosenOptions).toHaveLength(2);

    expect(await controller.restorePurchases()).toEqual({ type: 'noPurchases' });
  });

  test('handles iOS promotional offers only when resolvePromotionalOffer is provided', async () => {
    const calls: string[] = [];
    const rc: RevenueCatPurchasesLike = {
      async getProducts(ids) {
        return ids.map(identifier => ({ identifier }));
      },
      async purchaseStoreProduct() {},
      async purchaseDiscountedProduct(product, discount) {
        calls.push(`${product.identifier}:${String(discount)}`);
      },
      async restorePurchases() {
        throw new Error('offline');
      },
    };

    const withoutHook = createRevenueCatPurchaseController(rc);
    const rejected = await withoutHook.purchase(makeProduct({ platform: 'ios', offerId: 'winback_50' }));
    expect(rejected.type).toBe('failed');

    const withHook = createRevenueCatPurchaseController(rc, {
      async resolvePromotionalOffer(_storeProduct, product) {
        return `signed-${product.offerId}`;
      },
    });
    expect(await withHook.purchase(makeProduct({ platform: 'ios', offerId: 'winback_50' }))).toEqual({
      type: 'purchased',
    });
    expect(calls).toEqual(['pro_annual:signed-winback_50']);

    expect(await withHook.restorePurchases()).toEqual({ type: 'failed', message: 'offline' });
  });
});

describe('createSuperwallPurchaseController', () => {
  test('validates required Superwall delegate methods upfront', () => {
    expect(() => createSuperwallPurchaseController({} as SuperwallPurchaseDelegateLike)).toThrow(NuxieError);
    expect(() =>
      createSuperwallPurchaseController({ restorePurchases: async () => 'restored' } as SuperwallPurchaseDelegateLike),
    ).toThrow(NuxieError);
  });

  test('routes iOS and Android purchases and normalizes Superwall result objects', async () => {
    const calls: Array<{ platform: string; args: unknown[] }> = [];
    const delegate: SuperwallPurchaseDelegateLike = {
      async purchaseFromAppStore(productId) {
        calls.push({ platform: 'ios', args: [productId] });
        if (productId === 'cancel_me') return { type: 'canceled' };
        if (productId === 'pending_me') return { type: 'pending' };
        if (productId === 'fail_me') return { type: 'failed', error: 'Declined' };
        return { type: 'purchased' };
      },
      async purchaseFromGooglePlay(productId, basePlanId, offerId) {
        calls.push({ platform: 'android', args: [productId, basePlanId, offerId] });
        return { type: 'purchased' };
      },
      async restorePurchases() {
        return { state: 'restored' };
      },
    };

    const controller = createSuperwallPurchaseController(delegate);

    expect(await controller.purchase(makeProduct({ platform: 'ios', storeProductId: 'pro_annual' }))).toEqual({
      type: 'purchased',
    });
    expect(await controller.purchase(makeProduct({ platform: 'ios', storeProductId: 'cancel_me' }))).toEqual({
      type: 'cancelled',
    });
    expect(await controller.purchase(makeProduct({ platform: 'ios', storeProductId: 'pending_me' }))).toEqual({
      type: 'pending',
    });
    expect(await controller.purchase(makeProduct({ platform: 'ios', storeProductId: 'fail_me' }))).toEqual({
      type: 'failed',
      message: 'Declined',
    });

    // iOS product with explicit offerId fails closed when delegate lacks unified purchase(product)
    const offerRejected = await controller.purchase(makeProduct({ platform: 'ios', offerId: 'promo_1' }));
    expect(offerRejected.type).toBe('failed');

    expect(
      await controller.purchase(
        makeProduct({
          platform: 'android',
          storeProductId: 'pro_sub',
          basePlanId: 'annual',
          offerId: 'intro',
        }),
      ),
    ).toEqual({ type: 'purchased' });
    expect(calls.at(-1)).toEqual({ platform: 'android', args: ['pro_sub', 'annual', 'intro'] });

    expect(await controller.restorePurchases()).toEqual({ type: 'restored' });
  });

  test('supports Superwall failed/noPurchases restoration states and thrown errors', async () => {
    const failedController = createSuperwallPurchaseController({
      async purchase() {
        throw new Error('Play Store unavailable');
      },
      async restorePurchases() {
        return { state: 'failed', error: 'Restore timed out' };
      },
    });
    expect(await failedController.purchase(makeProduct())).toEqual({
      type: 'failed',
      message: 'Play Store unavailable',
    });
    expect(await failedController.restorePurchases()).toEqual({
      type: 'failed',
      message: 'Restore timed out',
    });

    const emptyRestoreController = createSuperwallPurchaseController({
      async purchase() {
        return 'purchased';
      },
      async restorePurchases() {
        return 'noPurchases';
      },
    });
    expect(await emptyRestoreController.restorePurchases()).toEqual({ type: 'noPurchases' });
  });
});
