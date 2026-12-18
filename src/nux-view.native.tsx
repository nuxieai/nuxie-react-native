import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, Platform, View, type StyleProp, type ViewStyle } from 'react-native';
import { asError, NuxieError } from './errors';
import NuxViewNativeComponent from './specs/NuxViewNativeComponent';
import { Nux } from './nux';
import {
  encodeNuxValueMap,
  serializeNuxSource,
  type NuxColorSchemeMode,
  type NuxConfiguration,
  type NuxExternHandlerMap,
  type NuxIntrinsicSize,
  type NuxOutcome,
  type NuxPresentationMode,
  type NuxSource,
  type NuxStoreConfig,
  type NuxValue,
  type NuxViewRef,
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
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

interface MountedSession {
  readonly generation: number;
  readonly sessionId: string;
  readonly startPayloadJson: string;
  readonly initialResourcesKey: string;
  readonly initialColorScheme: NuxColorSchemeMode;
  readonly initialHandlersSig: string;
}

interface QueuedCommand {
  readonly generation: number;
  readonly run: (sessionId: string) => Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

function computeHandlersSignature(config: NuxConfiguration): string {
  return JSON.stringify({
    send: Object.keys(config.sendHandlers ?? {}).sort(),
    source: Object.keys(config.sourceHandlers ?? {}).sort(),
    app: config.useDefaultAppAdapter ?? true,
    store: config.store?.mode ?? 'default',
  });
}

function safeResourcesKey(resources?: Readonly<Record<string, NuxValue>>): {
  key: string | null;
  error: NuxieError | null;
} {
  try {
    return { key: JSON.stringify(encodeNuxValueMap(resources ?? {})), error: null };
  } catch (error) {
    return { key: null, error: asError(error) };
  }
}

export const NuxView = forwardRef<NuxViewRef, NuxViewProps>(function NuxView(props, ref) {
  const {
    source,
    resources,
    startEvent,
    startArguments,
    presentationMode = 'automatic',
    colorScheme = 'system',
    persistencePath,
    useDefaultAppAdapter = true,
    store,
    sendHandlers,
    sourceHandlers,
    onOutcome,
    onIntrinsicSizeChange,
    style,
    testID,
  } = props;

  const isSupported = Platform.OS === 'ios' || Platform.OS === 'android';

  const mountState = useMemo((): { key: string; error: NuxieError | null } => {
    try {
      const serializedSource = JSON.stringify(serializeNuxSource(source));
      const serializedArgs = JSON.stringify(encodeNuxValueMap(startArguments ?? {}));
      return {
        key: JSON.stringify([serializedSource, startEvent ?? null, serializedArgs, presentationMode, persistencePath ?? null]),
        error: null,
      };
    } catch (error) {
      const normalized = asError(error);
      return {
        key: `invalid:${normalized.code}:${normalized.message}`,
        error: normalized,
      };
    }
  }, [source, startEvent, startArguments, presentationMode, persistencePath]);
  const mountKey = mountState.key;

  const resourcesState = useMemo(() => safeResourcesKey(resources), [resources]);

  const latestConfigRef = useRef<NuxConfiguration & { readonly onIntrinsicSizeChange?: (size: NuxIntrinsicSize) => void }>({
    resources,
    startEvent,
    startArguments,
    presentationMode,
    colorScheme,
    persistencePath,
    useDefaultAppAdapter,
    store,
    sendHandlers,
    sourceHandlers,
    onOutcome,
    onIntrinsicSizeChange,
  });
  latestConfigRef.current = {
    resources,
    startEvent,
    startArguments,
    presentationMode,
    colorScheme,
    persistencePath,
    useDefaultAppAdapter,
    store,
    sendHandlers,
    sourceHandlers,
    onOutcome,
    onIntrinsicSizeChange,
  };

  const [session, setSession] = useState<MountedSession | null>(null);
  const sessionId = session?.sessionId ?? null;
  const generationRef = useRef(0);
  const committedMountKeyRef = useRef<string | null>(null);
  const activeSessionRef = useRef<{ generation: number; sessionId: string } | null>(null);
  const registrationErrorRef = useRef<NuxieError | null>(null);
  const pendingCommandsRef = useRef<QueuedCommand[]>([]);
  const commandChainRef = useRef<Promise<void>>(Promise.resolve());
  const unmountedRef = useRef(false);

  const rejectQueuedCommands = (error: unknown, onlyOlderThanGeneration?: number): void => {
    const remaining: QueuedCommand[] = [];
    const queued = pendingCommandsRef.current.splice(0);
    for (const cmd of queued) {
      if (onlyOlderThanGeneration !== undefined && cmd.generation >= onlyOlderThanGeneration) {
        remaining.push(cmd);
      } else {
        cmd.reject(error);
      }
    }
    if (remaining.length > 0) {
      pendingCommandsRef.current.push(...remaining);
    }
  };

  // Invalidate the previous session target synchronously in the layout phase
  // before any parent useLayoutEffect responds to a source / mountKey change.
  useLayoutEffect(() => {
    if (committedMountKeyRef.current !== null && committedMountKeyRef.current !== mountKey) {
      generationRef.current += 1;
      activeSessionRef.current = null;
      registrationErrorRef.current = null;
      rejectQueuedCommands(
        new NuxieError('sessionClosed', 'NuxView source changed before the previous inline session became ready.'),
        generationRef.current,
      );
    }
    committedMountKeyRef.current = mountKey;
  }, [mountKey]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      activeSessionRef.current = null;
      rejectQueuedCommands(new NuxieError('sessionClosed', 'NuxView unmounted before the inline session became ready.'));
    };
  }, []);

  useEffect(() => {
    const generation = generationRef.current;
    registrationErrorRef.current = null;

    if (!isSupported) {
      const unsupported = new NuxieError('unsupportedPlatform', 'NuxView supports iOS and Android native builds.');
      registrationErrorRef.current = unsupported;
      rejectQueuedCommands(unsupported);
      latestConfigRef.current.onOutcome?.({
        kind: 'failed',
        code: unsupported.code,
        message: unsupported.message,
      });
      return;
    }

    if (mountState.error !== null) {
      registrationErrorRef.current = mountState.error;
      rejectQueuedCommands(mountState.error);
      latestConfigRef.current.onOutcome?.({
        kind: 'failed',
        code: mountState.error.code,
        message: mountState.error.message,
      });
      return;
    }

    const configAtRegistration = latestConfigRef.current;
    const initialResources = safeResourcesKey(configAtRegistration.resources);
    if (initialResources.error !== null || initialResources.key === null) {
      const resourceErr = initialResources.error ?? new NuxieError('invalidValue', 'Invalid NuxView resources.');
      registrationErrorRef.current = resourceErr;
      rejectQueuedCommands(resourceErr);
      configAtRegistration.onOutcome?.({
        kind: 'failed',
        code: resourceErr.code,
        message: resourceErr.message,
      });
      return;
    }

    let cancelled = false;
    let registeredSessionId: string | null = null;
    const initialResourcesKey = initialResources.key;
    const initialColorScheme = configAtRegistration.colorScheme ?? 'system';
    const initialHandlersSig = computeHandlersSignature(configAtRegistration);

    void Nux._registerInlineSession(source, configAtRegistration).then(
      created => {
        if (cancelled || generation !== generationRef.current) {
          void Nux._disposeInlineSession(created.sessionId);
          return;
        }
        registeredSessionId = created.sessionId;
        setSession({
          generation,
          sessionId: created.sessionId,
          startPayloadJson: created.startPayloadJson,
          initialResourcesKey,
          initialColorScheme,
          initialHandlersSig,
        });
      },
      error => {
        if (cancelled || generation !== generationRef.current) return;
        const normalized = asError(error);
        registrationErrorRef.current = normalized;
        rejectQueuedCommands(normalized);
        latestConfigRef.current.onOutcome?.({
          kind: 'failed',
          code: normalized.code,
          message: normalized.message,
        });
      },
    );

    return () => {
      cancelled = true;
      if (activeSessionRef.current?.generation === generation) {
        activeSessionRef.current = null;
      }
      if (registeredSessionId) {
        const disposeId = registeredSessionId;
        setSession(prev => (prev?.sessionId === disposeId ? null : prev));
        void Nux._disposeInlineSession(disposeId);
      } else {
        setSession(prev => (prev?.generation === generation ? null : prev));
      }
      rejectQueuedCommands(
        new NuxieError('sessionClosed', 'NuxView session restarted or unmounted before ready.'),
        generation + 1,
      );
    };
  }, [isSupported, mountKey, mountState.error]);

  // Once the <NuxViewNativeComponent> for `session` has committed, flush any
  // imperative commands queued for this generation in FIFO order. Native
  // buffers any calls that race ahead of Fabric's async view mount.
  useEffect(() => {
    if (!session || session.generation !== generationRef.current) {
      activeSessionRef.current = null;
      return;
    }
    const readySessionId = session.sessionId;
    activeSessionRef.current = { generation: session.generation, sessionId: readySessionId };
    const queued = pendingCommandsRef.current.splice(0);
    for (const cmd of queued) {
      if (cmd.generation !== session.generation) {
        cmd.reject(new NuxieError('sessionClosed', 'NuxView session changed before command ran.'));
        continue;
      }
      commandChainRef.current = commandChainRef.current.then(
        () => cmd.run(readySessionId).then(cmd.resolve, cmd.reject),
        () => cmd.run(readySessionId).then(cmd.resolve, cmd.reject),
      );
    }
  }, [session]);

  // Forward legacy Android Back presses (API <= 32, where ReactActivity emits
  // hardwareBackPress before OnBackPressedDispatcher) so NuxView gets first
  // refusal before enclosing React Native navigation listeners.
  useEffect(() => {
    if (Platform.OS !== 'android' || !sessionId) return;
    if (typeof BackHandler?.addEventListener !== 'function') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => Nux._handleInlineBackPress(sessionId));
    return () => {
      sub.remove();
    };
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    Nux._updateInlineCallbacks(sessionId, latestConfigRef.current);
  }, [sessionId, sendHandlers, sourceHandlers, useDefaultAppAdapter, store, onOutcome, onIntrinsicSizeChange]);

  const appliedResourcesRef = useRef<{ sessionId: string | null; key: string }>({
    sessionId: null,
    key: '',
  });
  useEffect(() => {
    if (!session || session.generation !== generationRef.current) return;
    if (resourcesState.error !== null || resourcesState.key === null) return;
    if (appliedResourcesRef.current.sessionId !== session.sessionId) {
      appliedResourcesRef.current = {
        sessionId: session.sessionId,
        key: session.initialResourcesKey,
      };
    }
    if (appliedResourcesRef.current.key === resourcesState.key) return;
    appliedResourcesRef.current.key = resourcesState.key;
    if (resources && Object.keys(resources).length > 0) {
      void Nux._updateInlineResources(session.sessionId, resources).catch(() => {});
    }
  }, [session, resources, resourcesState.key, resourcesState.error]);

  const appliedColorRef = useRef<{ sessionId: string | null; mode: NuxColorSchemeMode }>({
    sessionId: null,
    mode: 'system',
  });
  useEffect(() => {
    if (!session || session.generation !== generationRef.current) return;
    if (appliedColorRef.current.sessionId !== session.sessionId) {
      appliedColorRef.current = {
        sessionId: session.sessionId,
        mode: session.initialColorScheme,
      };
    }
    if (appliedColorRef.current.mode === colorScheme) return;
    appliedColorRef.current.mode = colorScheme;
    void Nux._setInlineColorScheme(session.sessionId, colorScheme).catch(() => {});
  }, [session, colorScheme]);

  const handlersSignature = useMemo(
    () =>
      JSON.stringify({
        send: Object.keys(sendHandlers ?? {}).sort(),
        source: Object.keys(sourceHandlers ?? {}).sort(),
        app: useDefaultAppAdapter,
        store: store?.mode ?? 'default',
      }),
    [sendHandlers, sourceHandlers, useDefaultAppAdapter, store],
  );
  const appliedHandlersRef = useRef<{ sessionId: string | null; sig: string }>({
    sessionId: null,
    sig: '',
  });
  useEffect(() => {
    if (!session || session.generation !== generationRef.current) return;
    if (appliedHandlersRef.current.sessionId !== session.sessionId) {
      appliedHandlersRef.current = {
        sessionId: session.sessionId,
        sig: session.initialHandlersSig,
      };
    }
    if (appliedHandlersRef.current.sig === handlersSignature) return;
    appliedHandlersRef.current.sig = handlersSignature;
    void Nux._updateInlineHandlers(session.sessionId, latestConfigRef.current).catch(() => {});
  }, [session, handlersSignature]);

  useImperativeHandle(
    ref,
    () => {
      const dispatchCommand = (run: (sid: string) => Promise<void>): Promise<void> => {
        if (!isSupported) {
          return Promise.reject(new NuxieError('unsupportedPlatform', 'NuxView supports iOS and Android native builds.'));
        }
        if (unmountedRef.current) {
          return Promise.reject(new NuxieError('sessionClosed', 'NuxView is unmounted.'));
        }
        if (registrationErrorRef.current !== null) {
          return Promise.reject(registrationErrorRef.current);
        }
        const active = activeSessionRef.current;
        if (active && active.generation === generationRef.current) {
          const readyId = active.sessionId;
          return new Promise<void>((resolve, reject) => {
            commandChainRef.current = commandChainRef.current.then(
              () => run(readyId).then(resolve, reject),
              () => run(readyId).then(resolve, reject),
            );
          });
        }
        const generation = generationRef.current;
        return new Promise<void>((resolve, reject) => {
          pendingCommandsRef.current.push({ generation, run, resolve, reject });
        });
      };

      return {
        updateResources(nextResources) {
          return dispatchCommand(sid => Nux._updateInlineResources(sid, nextResources));
        },
        setResource(name, value) {
          return dispatchCommand(sid => Nux._updateInlineResources(sid, { [name]: value }));
        },
        setColorScheme(mode) {
          return dispatchCommand(sid => Nux._setInlineColorScheme(sid, mode));
        },
        dismiss(reason?: string) {
          return dispatchCommand(sid => Nux._dismissInlineSession(sid, reason));
        },
      };
    },
    [isSupported],
  );

  if (!isSupported || mountState.error !== null) return null;
  if (!session || session.generation !== generationRef.current) return <View style={style} testID={testID} />;

  return (
    <NuxViewNativeComponent
      key={session.sessionId}
      style={style}
      testID={testID}
      startPayloadJson={session.startPayloadJson}
    />
  );
});
