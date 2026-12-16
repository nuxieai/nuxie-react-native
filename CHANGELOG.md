# Changelog

## [0.11.0]

- Reset package version to `0.11.0` aligned with native `nuxie-ios` and `nuxie-android` `0.11.0` releases.
- Updated `NATIVE-PINS.json` to `nuxie-ios` `7366c7cac09ba0b0cade666b357fb02a5bb356c0` and `nuxie-android` `bc7cadb0c93dc22c326ee4acdaa864326af1ca95`.
- Cut over native Bazel artifact verification and preparation to `Nux` / `NuxC` + `NuxMachine` / `NuxMachineC` and `NUX_RUNTIME_USE_LOCAL` / `NUX_MACHINE_USE_LOCAL`.
- Updated the TypeScript, iOS, and Android bridges to the unified Sync APIs (`experiencesEnabled`, `redactSensitiveData`, `testStoreEnabled`, `navigate`, `hasFeature(..., { refresh })`, `spendFeature`, `refreshFeatures`, `onFeatureChange`, `useNuxieFeatureChange`, async `reset()`).

## 1.0.0

First public stable release of the Nuxie React Native SDK for iOS and Android.
