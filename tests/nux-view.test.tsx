import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { act, create } from 'react-test-renderer';
import type { ReactTestRenderer } from 'react-test-renderer';
import { Nux } from '../src/nux';
import {
  NuxSource,
  NuxStoreConfig,
  NuxTrustPolicy,
  NuxValue,
  type NuxColorSchemeMode,
  type NuxOutcome,
  type NuxViewRef,
} from '../src/nux-types';
import { NuxieError } from '../src/errors';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

mock.module('react-native', () => ({
  Platform: { OS: 'ios' },
  BackHandler: { addEventListener: () => ({ remove: () => {} }) },
  View: (props: Record<string, unknown>) => React.createElement('RNView', props),
}));

mock.module('../src/specs/NuxViewNativeComponent', () => ({
  default: (props: Record<string, unknown>) => React.createElement('NuxViewNative', props),
}));

const { NuxView } = await import('../src/nux-view.native');

describe('NuxView inline lifecycle', () => {
  const spies: Array<{ mockRestore(): void }> = [];

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()?.mockRestore();
    }
  });

  test('preserves prop updates batched with session creation and flushes queued imperative commands', async () => {
    const ops: Array<{ op: string; sessionId: string; arg?: unknown }> = [];
    spies.push(
      spyOn(Nux, '_registerInlineSession').mockImplementation(async (source, config) => {
        ops.push({ op: 'register', sessionId: 'sess-1', arg: { source, config } });
        return { sessionId: 'sess-1', startPayloadJson: JSON.stringify({ sessionId: 'sess-1' }) };
      }),
      spyOn(Nux, '_updateInlineCallbacks').mockImplementation(() => {}),
      spyOn(Nux, '_updateInlineResources').mockImplementation(async (sessionId, resources) => {
        ops.push({ op: 'resources', sessionId, arg: resources });
      }),
      spyOn(Nux, '_setInlineColorScheme').mockImplementation(async (sessionId, colorScheme) => {
        ops.push({ op: 'colorScheme', sessionId, arg: colorScheme });
      }),
      spyOn(Nux, '_updateInlineHandlers').mockImplementation(async (sessionId, config) => {
        ops.push({ op: 'handlers', sessionId, arg: config.store?.mode });
      }),
      spyOn(Nux, '_dismissInlineSession').mockImplementation(async (sessionId, reason) => {
        ops.push({ op: 'dismiss', sessionId, arg: reason });
      }),
      spyOn(Nux, '_disposeInlineSession').mockImplementation(async sessionId => {
        ops.push({ op: 'dispose', sessionId });
      }),
    );

    let setResourceResolved = false;
    function Host() {
      const ref = useRef<NuxViewRef>(null);
      const [resources, setResources] = useState({ step: NuxValue.number(1) });
      const [colorScheme, setColorScheme] = useState<NuxColorSchemeMode>('system');
      const [store, setStore] = useState<NuxStoreConfig>(NuxStoreConfig.nativeDefault());

      useEffect(() => {
        setResources({ step: NuxValue.number(2) });
        setColorScheme('dark');
        setStore(NuxStoreConfig.disabled());
        void ref.current?.setResource('queued', NuxValue.string('yes')).then(() => {
          setResourceResolved = true;
        });
      }, []);

      return (
        <NuxView
          ref={ref}
          source={NuxSource.appBundle('welcome.nux')}
          resources={resources}
          colorScheme={colorScheme}
          store={store}
        />
      );
    }

    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(<Host />);
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });

    expect(setResourceResolved).toBe(true);
    expect(ops.some(o => o.op === 'resources' && (o.arg as Record<string, unknown>)?.step !== undefined)).toBe(true);
    expect(ops.some(o => o.op === 'resources' && (o.arg as Record<string, unknown>)?.queued !== undefined)).toBe(true);
    expect(ops.some(o => o.op === 'colorScheme' && o.arg === 'dark')).toBe(true);
    expect(ops.some(o => o.op === 'handlers' && o.arg === 'disabled')).toBe(true);

    await act(async () => tree.unmount());
    expect(ops.some(o => o.op === 'dispose' && o.sessionId === 'sess-1')).toBe(true);
  });

  test('reports failed outcome, never mounts native view, and rejects subsequent ref commands after registration failure', async () => {
    spies.push(
      spyOn(Nux, '_registerInlineSession').mockImplementation(async () => {
        throw new NuxieError('nativeError', 'Native module missing.');
      }),
    );

    const ref = React.createRef<NuxViewRef>();
    const outcomes: NuxOutcome[] = [];
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <NuxView
          ref={ref}
          source={NuxSource.appBundle('broken.nux')}
          onOutcome={outcome => outcomes.push(outcome)}
        />,
      );
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });

    expect(outcomes).toEqual([
      { kind: 'failed', code: 'nativeError', message: 'Native module missing.' },
    ]);
    expect(tree.root.findAllByType('NuxViewNative' as never)).toHaveLength(0);
    await expect(ref.current?.dismiss('late')).rejects.toThrow(/Native module missing/);
    await act(async () => tree.unmount());
  });

  test('fences imperative commands across inline source changes during layout phase', async () => {
    let seq = 0;
    const updates: Array<{ sessionId: string; key: string }> = [];
    spies.push(
      spyOn(Nux, '_registerInlineSession').mockImplementation(async () => {
        seq += 1;
        const sessionId = `sess-${seq}`;
        return { sessionId, startPayloadJson: JSON.stringify({ sessionId }) };
      }),
      spyOn(Nux, '_updateInlineCallbacks').mockImplementation(() => {}),
      spyOn(Nux, '_updateInlineResources').mockImplementation(async (sessionId, resources) => {
        for (const k of Object.keys(resources)) {
          updates.push({ sessionId, key: k });
        }
      }),
      spyOn(Nux, '_disposeInlineSession').mockImplementation(async () => {}),
    );

    function SwitchingHost({ name }: { name: string }) {
      const ref = useRef<NuxViewRef>(null);
      useLayoutEffect(() => {
        if (name === 'second.nux') {
          void ref.current?.setResource('forSecond', NuxValue.bool(true));
        }
      }, [name]);
      return <NuxView ref={ref} source={NuxSource.appBundle(name)} />;
    }

    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(<SwitchingHost name="first.nux" />);
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    await act(async () => {
      tree.update(<SwitchingHost name="second.nux" />);
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });

    expect(updates).toEqual([{ sessionId: 'sess-2', key: 'forSecond' }]);
    await act(async () => tree.unmount());
  });

  test('reports inline source validation failures via onOutcome instead of throwing out of render', async () => {
    const outcomes: NuxOutcome[] = [];
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <NuxView
          source={NuxSource.remote('not-a-valid-url', NuxTrustPolicy.signed([], 'com.example.bad'))}
          onOutcome={outcome => outcomes.push(outcome)}
        />,
      );
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.kind).toBe('failed');
    expect(tree.root.findAllByType('NuxViewNative' as never)).toHaveLength(0);
    await act(async () => tree.unmount());
  });

  test('forwards onIntrinsicSizeChange callback through inline session registration and updates', async () => {
    let registeredCallback: ((size: { width: number; height: number }) => void) | undefined;
    spies.push(
      spyOn(Nux, '_registerInlineSession').mockImplementation(async (_source, config) => {
        registeredCallback = config.onIntrinsicSizeChange;
        return { sessionId: 'sess-size', startPayloadJson: JSON.stringify({ sessionId: 'sess-size' }) };
      }),
      spyOn(Nux, '_updateInlineCallbacks').mockImplementation((_sid, config) => {
        registeredCallback = config.onIntrinsicSizeChange;
      }),
      spyOn(Nux, '_disposeInlineSession').mockImplementation(async () => {}),
    );

    const observed: Array<{ width: number; height: number }> = [];
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <NuxView
          source={NuxSource.appBundle('card.nux')}
          onIntrinsicSizeChange={size => observed.push(size)}
        />,
      );
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });

    registeredCallback?.({ width: 390, height: 420 });
    expect(observed).toEqual([{ width: 390, height: 420 }]);
    await act(async () => tree.unmount());
  });
});
