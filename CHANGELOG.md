# Changelog

## [0.18.0]

- Updated `NATIVE-PINS.json` to `0.18.0` (bridge contract `4`) pinned to `nuxie-ios` `793ca4daec7762de51340d12e3a9f39d74137728` (`0.18.0`) and `nuxie-android` `b754d0be31d749d138027f51931a482930e5432e` (`0.18.0`), upgrading the embedded `nux` runtime to `0.20.0` (`nux-apple-v0.20.0` / `nux-android-v0.20.0`, source `26d4eb69370589345adfd748b0766772d41bbe01`), and synced package metadata, `WRAPPER_VERSION`, SwiftPM `Package.resolved`, `examples/bare/ios/Podfile.lock`, `README.md`, and native batch provenance fixtures.
- Inherited native `0.18.0` iOS and Android updates: TalkBack semantic accessibility for engine-drawn Android Experiences, live-synthesized Luau audio (`Audio.start(...)`) on Android via AAudio/AudioTrack, Wave A `passiveStoreSync` coexistence & Adapty adapter support, Wave E sync migration directives & opt-in remote `billingAuthority`, and `nux` `0.20.0` rendering/Primer improvements (direct-to-screen leading shaders, static leaf box filter & shader caches, Primer-native instance overrides, preview route jump, and native `appId` verification on identity-bound v1 manifests).

## [0.17.0]

- Updated `NATIVE-PINS.json` to `0.17.0` (bridge contract `4`) pinned to `nuxie-ios` `a1f1b651e87fc5359ae095d2613b06e14ead2bc4` (`0.17.0`) and `nuxie-android` `691dc594c63e2cdbc14d55647574a49a57aea374` (`0.17.0`), upgrading the embedded `nux` runtime to `0.19.0` (`nux-apple-v0.19.0` / `nux-android-v0.19.0`, source `ff814b3301eff225168321ec459d9e501bcb3a19`), and synced package metadata, `WRAPPER_VERSION`, SwiftPM `Package.resolved`, `examples/bare/ios/Podfile.lock`, `README.md`, and native batch provenance fixtures.
- **Breaking standalone bundle & wire format change (`PRMP` v37 → v44, wire v7 → v8):** Native standalone `.nux` runtimes now enforce a strict `PRMP` v44 / wire v8 floor to match `nux` `0.19.0` (adding named slots & `has_slot`, `match` variant destructuring, declarative resource `retry`, `append` list mutations, anchored overlays & declarative focus). Standalone `.nux` bundles built for `0.16.x` (`planFormat: 37`) or earlier pre-v44 plans are rejected fail-closed and must be rebuilt with a PRMP v44-compatible `nux` compiler (`0.19.0+`), re-signed when signed, and bumped in `version` when anti-rollback protection is enabled.
- Inherited native `0.17.0` iOS and Android changes, including Wave 6B anchored overlay hit-test yielding and declarative focus/blur plumbing, native presentation settlement (`nux_machine_presentation_settled`), iOS store ownership recovery (`transactionRecoverySources` override consultation in `NuxieStoreService.owned`), and Android custom-data SQLite resilience and atomic `410`/`421` fencing fixes.

## [0.16.0]

- Updated `NATIVE-PINS.json` to `0.16.0` (bridge contract `4`) pinned to `nuxie-ios` `2f59535ac2a631735a2bf490333f3da97afb5c7b` (`0.16.0`) and `nuxie-android` `69c6ac7827a9de7d72d0bd338c002b9dc53fd981` (`0.16.0`), upgrading the embedded `nux` runtime to `0.18.0` (`nux-apple-v0.18.0` / `nux-android-v0.18.0`, source `f8ddd659a0dbf21eb2e18356ce8a972ceed98eec`), and synced package metadata, `WRAPPER_VERSION`, SwiftPM `Package.resolved`, `examples/bare/ios/Podfile.lock`, `README.md`, and native batch provenance fixtures.
- **Breaking standalone bundle format change (`PRMP` v36 → v37, wire v7):** Native standalone `.nux` runtimes now enforce a strict `PRMP` v37 / wire v7 floor to match `nux` `0.18.0`. Standalone `.nux` bundles built for `0.15.x` (`planFormat: 36`) or earlier pre-v37 plans are rejected and must be rebuilt with a PRMP v37-compatible `nux` compiler (`0.18.0+`), re-signed when signed, and bumped in `version` when anti-rollback protection is enabled.
- Inherited native `0.15.1` and `0.16.0` iOS and Android changes, including preview `Show` live-swap timing and modal teardown fixes from `0.15.1`, SDK custom data (`sdk_public_read`, `GET /v1/custom-data`) and in-memory signed customer identity proof runtime support (`X-Nuxie-Identity-Proof`), plus iOS Scene3d/Luau audio routing and component artboard materialization & transition improvements.
- Improved CI and release native bundle caching: reuses validated native SDK bundles across protected CI and release jobs on the same agent while preserving explicit overrides and clean source pins, validates precise variants before reusing prepared directories, and recognizes the Android producer lock in populated Maven outputs.

## [0.15.0]

- Updated `NATIVE-PINS.json` to `0.15.0` (bridge contract `4`) pinned to `nuxie-ios` `e66aa593a13edb5033c68f7c0112d588ac16ce79` (`0.15.0`) and `nuxie-android` `e8edf8b787b6bdf921ddc78054feffdd58da9a65` (`0.15.0`), keeping embedded `nux` `0.17.0` (`nux-apple-v0.17.0` / `nux-android-v0.17.0`, ABI v5, `PRMP` v36), and synced package metadata, `WRAPPER_VERSION`, SwiftPM `Package.resolved`, `examples/bare/ios/Podfile.lock`, `README.md`, and native batch provenance fixtures.
- Added Host-App QR preview bridge support (`canHandlePreviewUrl`, `startPreviewSession`, `resetPreviewSession`, `exitPreviewSession`, `usePreviewSession`, `useNuxiePreviewSession`), automatic React Native `Linking` handling in `NuxieProvider`, and the `withNuxiePreview` (`@nuxie/react-native/preview-plugin`) Expo config plugin.
- Hardened preview transition handling across iOS and Android: fenced feature snapshots and identity/configure operations across preview transitions, suppressed ended preview snapshots, tracked per-URL deep-link deduplication, restored Production features on preview exit (including offline iOS Production snapshot preservation across preview-entry reset), and reconciled initial/promise-first identity and claim generation.
- Inherited native `0.15.0` iOS and Android changes, including retiring `NuxieRuntimeMode.staging` / `pk_draft` staging namespace handling and Android API 23–25 dialog navigation bar scrim fixes.

## [0.14.0]

- Updated `NATIVE-PINS.json` to `0.14.0` pinned to `nuxie-ios` `12540acde66275422ecb6579f76e158bf3fa1143` (`0.14.0`) and `nuxie-android` `820f6f6f3c6879dcaff7d1753b6d79324a79ec87` (`0.14.0`), and synced package metadata, `WRAPPER_VERSION`, SwiftPM `Package.resolved`, `examples/bare/ios/Podfile.lock`, `README.md`, and native batch provenance fixtures.
- Upgraded the embedded native iOS and Android runtimes to `nux` `0.17.0` (`nux-apple-v0.17.0` / `nux-android-v0.17.0`, source `a9f419961e97c3181dd49ce5e6e725c03d7400d9`), moving to C-API ABI v5 with zero legacy `.riv` engine code and ~24% smaller mobile runtimes (`Nux.xcframework` `aarch64-apple-ios`: 8.9 MB → 6.7 MB; Android `arm64-v8a/libnux_capi.so`: 6.24 MB → 4.78 MB).
- **Breaking standalone bundle format change (`PRMP` v35 → v36):** Native standalone `.nux` runtimes now enforce a strict `PRMP` v36 floor. Standalone `.nux` bundles built for `0.13.0` (`planFormat: 35`) or earlier pre-v36 formats are rejected and must be rebuilt with a PRMP v36-compatible `nux` compiler (`0.17.0+`), re-signed when signed, and bumped in `version` when anti-rollback protection is enabled.
- Inherited native `0.14.0` iOS and Android runtime improvements including Primer root `status-bar` and `home-bar` appearance wired to UIKit and Android `WindowInsetsControllerCompat`, plus `pk_draft` staging preview keys, W25 `PreviewSession` redemption, `show_experience` push delivery, and fail-closed HTTP `410` handling.

## [0.13.0]

- Updated `NATIVE-PINS.json` to `0.13.0` pinned to `nuxie-ios` `0617d83b8e8e8c7eac2095e1a2da0c2b13d4db2a` (`0.13.0`) and `nuxie-android` `da04c2d15ba0881372da40c0200cc5176ecd219a` (`0.13.0`), and synced package metadata, `WRAPPER_VERSION`, SwiftPM `Package.resolved`, `README.md`, and native batch provenance fixtures.
- Upgraded the embedded native iOS and Android runtimes to `nux` `0.16.0` (`nux-apple-v0.16.0` / `nux-android-v0.16.0`), unifying `Nux` and `NuxMachine` into a single native runtime artifact.
- **Breaking standalone bundle format change (`PRMP` v30 → v35):** Native standalone `.nux` runtimes now enforce a strict `PRMP` v35 floor. Standalone `.nux` bundles built for `0.12.0` (`planFormat: 30`) or earlier pre-v35 formats are rejected and must be rebuilt with a PRMP v35-compatible `nux` compiler (`0.16.0+`), re-signed when signed, and bumped in `version` when anti-rollback protection is enabled.
- Inherited native `0.13.0` iOS and Android runtime improvements including Core Haptics / Android `Vibrator` haptic playback, expanded system permission and capability manifests, Phase 3C auth/health/system adapters, Screen-1 asset priority scheduling, and media streaming/prefetch hardening.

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
