import { forwardRef, useEffect, useImperativeHandle } from 'react';
import type {
  NuxColorSchemeMode,
  NuxExternHandlerMap,
  NuxIntrinsicSize,
  NuxOutcome,
  NuxPresentationMode,
  NuxSource,
  NuxStoreConfig,
  NuxValue,
  NuxViewRef,
} from './nux-types';

export interface NuxViewProps {
  readonly source: NuxSource;
  readonly resources?: Readonly<Record<string, NuxValue>>;
  readonly startEvent?: string;
  readonly startArguments?: Readonly<Record<string, NuxValue>>;
  readonly presentationMode?: NuxPresentationMode;
  readonly colorScheme?: NuxColorSchemeMode;
  readonly persistencePath?: string;
  readonly useDefaultAppAdapter?: boolean;
  readonly store?: NuxStoreConfig;
  readonly sendHandlers?: NuxExternHandlerMap;
  readonly sourceHandlers?: NuxExternHandlerMap;
  readonly onOutcome?: (outcome: NuxOutcome) => void;
  readonly onIntrinsicSizeChange?: (size: NuxIntrinsicSize) => void;
  readonly style?: unknown;
  readonly testID?: string;
}

// Metro resolves nux-view.native.tsx on iOS/Android. Keep Node/SSR and Web
// imports free of React Native's native component registry.
export const NuxView = forwardRef<NuxViewRef, NuxViewProps>(function NuxView(props, ref) {
  useImperativeHandle(ref, () => ({
    async updateResources() {},
    async setResource() {},
    async setColorScheme() {},
    async dismiss() {},
  }), []);

  useEffect(() => {
    props.onOutcome?.({
      kind: 'failed',
      code: 'unsupportedPlatform',
      message: 'NuxView supports iOS and Android native builds.',
    });
    // Report unsupported platform once on mount.
  }, []);

  return null;
});
