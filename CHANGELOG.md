# Changelog

## [0.12.0]

- Upgraded `NATIVE-PINS.json` to unified `schemaVersion: 2` pinned to `nuxie-ios` `d1899937186b4b0d58c6814440e7bcc92d863854` (`0.12.0`) and `nuxie-android` `7365977f6d060f74150edada867d5fd14ce03025` (`0.12.0`).
- Migrated Web Funnel APIs to generic Web Surface Sessions (`WebSessionRequest`, `WebSession`, `WebSessionStatus`, `prepareWebSession`, `openWebSession`, `getWebSessionStatus`, `reconcilePendingWebSession`), removing legacy `WebCheckoutRouting` and `Breakout` APIs.
- Migrated iOS `NuxStandaloneBridge.swift` and Android `NuxStandaloneBridge.kt` to thin adapters over the shared native `NuxStandaloneBridgeCore` and `NuxBridgeWire` runtimes.
- Added `onIntrinsicSizeChange` callback support on `<NuxView>` wired to native `nuxIntrinsicSize` layout updates.
- Updated `android/build.gradle` to resolve staged `android/maven` exact-pin artifacts when present and fall back seamlessly to Maven Central `ai.nuxie:nuxie-android:0.12.0` (or when `NUXIE_ANDROID_USE_MAVEN_CENTRAL=1`).
- Broadened `peerDependencies` to `react >=18.0.0` and `react-native >=0.76.0`.
- Enhanced the Expo Config Plugin (`app.plugin.cjs`) with optional declarative Web2App deep-link options (`urlScheme`, `associatedDomains`, `androidAppLinksHosts`) while preserving zero-config `withNuxie(config)` behavior.
- Added zero-dependency `createRevenueCatPurchaseController` and `createSuperwallPurchaseController` adapters and `nuxie.diagnose()` diagnostics helper.
- Added canonical cross-wrapper wire conformance tests (`tests/nux-bridge-conformance.test.ts`).

## [0.11.0]

- Reset package version to `0.11.0` aligned with native `nuxie-ios` and `nuxie-android` `0.11.0` releases.
- Updated `NATIVE-PINS.json` to `nuxie-ios` `7366c7cac09ba0b0cade666b357fb02a5bb356c0` and `nuxie-android` `bc7cadb0c93dc22c326ee4acdaa864326af1ca95`.
- Cut over native Bazel artifact verification and preparation to `Nux` / `NuxC` + `NuxMachine` / `NuxMachineC` and `NUX_RUNTIME_USE_LOCAL` / `NUX_MACHINE_USE_LOCAL`.
- Updated the TypeScript, iOS, and Android bridges to the unified Sync APIs (`experiencesEnabled`, `redactSensitiveData`, `testStoreEnabled`, `navigate`, `hasFeature(..., { refresh })`, `spendFeature`, `refreshFeatures`, `onFeatureChange`, `useNuxieFeatureChange`, async `reset()`).

## 1.0.0

First public stable release of the Nuxie React Native SDK for iOS and Android.
