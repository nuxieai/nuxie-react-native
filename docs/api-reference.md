# API reference

Import the client, hooks, and public types from `@nuxie/react-native`. [Type definitions](../src/types.ts) are the exact contract.

## Client

| Method | Result / behavior |
| --- | --- |
| `configure(configuration)` | `Promise<void>`; identical concurrent setup shares work. Supports `experiencesEnabled`, `redactSensitiveData`, `testStoreEnabled`, `webCheckoutRouting`, and `billing`. |
| `getStatus()` / `subscribeStatus(listener)` | Cached immutable lifecycle state / unsubscribe function. |
| `getFeatures()` / `subscribeFeatures(listener)` | Coherent global snapshot / unsubscribe function. |
| `identify(customerId, { properties?, propertiesSetOnce? })` | Changes identity through native. |
| `reset()` | Resets install state and rotates to a new anonymous identity. |
| `getDistinctId()` / `getAnonymousId()` / `getIsIdentified()` | Async identity reads. |
| `trigger(event, properties?)` | Tracks an event and offers it to the local Experience runner. |
| `navigate(url)` | `Promise<boolean>`; routes a deep link to the currently presented Experience. |
| `dismiss()` | Dismisses the presented Experience. |
| `hasFeature(featureId, { requiredBalance?, refresh? })` | `Promise<FeatureAccess>`; reads cached facts by default, or refreshes from Sync when `refresh: true`. |
| `spendFeature(featureId, { amount?, operation? })` | `Promise<SpendResult>`; check `spent`. Supply a stable `operation` ID for idempotent retries. |
| `refreshFeatures()` | `Promise<Readonly<Record<string, FeatureAccess>>>`; forces a fresh sync and returns evaluated access. |
| `restorePurchases()` | `Promise<RestoreResult>`. |
| `canHandleWebClaimUrl(url, options?)` | `Promise<boolean>`; checks whether a URL carries a Nuxie Web2App `/r/<token>` or query claim link (safe to call before `configure()`). |
| `handleDeepLink(url, options?)` | `Promise<WebClaimRedemptionResult \| null>`; redeems a claim URL if present and refreshes entitlements. |
| `handleIntent(options?)` | `Promise<WebClaimRedemptionResult \| null>`; Android helper that inspects and redeems the current launch/resume Activity `Intent` (`null` on iOS). |
| `redeemWebClaim(token)` | `Promise<WebClaimRedemptionResult>`; redeems a raw claim token directly. |
| `prepareWebBreakout(request)` | `Promise<WebBreakoutSession>`; pre-stages an App2Web Breakout checkout session. |
| `openWebBreakout(session)` | `Promise<void>`; opens a prepared Breakout session in the external browser and arms foreground reconciliation. |
| `startWebBreakout(request)` | `Promise<WebBreakoutSession>`; prepares and immediately opens an App2Web Breakout checkout session. |
| `onFeatureChange(listener)` / `onAppAction(listener)` / `onWebClaimRedeemed(listener)` / `onError(listener)` | Live subscriptions returning unsubscribe functions. |
| `shutdown()` | Explicit native teardown and JS state cleanup. |

## React

- `NuxieProvider`: optional `client`, optional `configuration`, and `onFeatureChange`, `onAppAction`, `onWebClaimRedeemed`, `onError` callbacks. Children render during initialization.
- `useNuxie()`: provider client, or the process singleton.
- `useNuxieStatus()`: immutable lifecycle status.
- `useFeatures()`: global immutable snapshot.
- `useFeature(id)`: stable `{ state, access }` selection; never fetches or spends.
- `useNuxieFeatureChange(handler)` / `useNuxieAppAction(handler)` / `useNuxieWebClaim(handler)`: live subscription with the latest callback and automatic unsubscribe.

## State and errors

`FeatureSnapshot` combines `state`, `all`, `identityGeneration`, and `revision`. Native counters are decimal strings to avoid losing precision above JavaScript's safe-integer limit.

`NuxieError` extends `Error` with a stable `code`. `WebFunnelError` extends `NuxieError` with optional `statusCode`, `manageUrl`, `retryAfterMs`, and `isRetryable` fields for structured Web2App/Breakout failures. Native errors retain their cause. Invalid arguments reject before native invocation. Results arriving after session/customer transitions reject as stale rather than being applied to the new customer.

Native bridge DTOs, purchase request IDs, completion functions, module injection, and constructor factories are private implementation details.
