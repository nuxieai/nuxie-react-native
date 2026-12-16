import type { NuxieClient } from '@nuxie/react-native';
export interface CheckSettings { customerId: string; featureId: string; operation: string }
/** Attended local validation. This intentionally spends one unit from featureId. */
export async function runChecks(client: NuxieClient, settings: CheckSettings, record: (name: string, value?: unknown) => void) {
  function verify(condition: boolean, message: string) { if (!condition) throw new Error(message); record(`PASS ${message}`); }
  await client.reset();
  await client.identify(settings.customerId);
  verify(await client.getDistinctId() === settings.customerId && await client.getIsIdentified(), 'customer identity');
  await waitForReady(client);
  verify(client.getFeatures().state === 'ready', 'live Feature snapshot ready after identify');
  const cached = await client.hasFeature(settings.featureId);
  const fresh = await client.hasFeature(settings.featureId, { refresh: true });
  verify(cached.allowed === fresh.allowed && cached.balance === fresh.balance && cached.unlimited === fresh.unlimited, 'cached and refreshed access match');
  verify(fresh.allowed && (fresh.unlimited || (fresh.balance !== null && fresh.balance >= 1)), 'feature has a real grant');
  const command = { amount: 1, operation: settings.operation };
  const first = await client.spendFeature(settings.featureId, command);
  verify(first.spent, 'spend committed');
  const replay = await client.spendFeature(settings.featureId, command);
  verify(replay.spent && replay.balance === first.balance, 'same-operation retry does not spend twice');
  const after = await client.hasFeature(settings.featureId, { refresh: true });
  if (!fresh.unlimited && fresh.balance !== null) {
    verify(after.balance === first.balance, 'refreshed balance matches spend receipt');
  }
  await client.reset();
  const anonymousId = await client.getAnonymousId();
  verify(anonymousId.length > 0 && !await client.getIsIdentified() && await client.getDistinctId() === anonymousId && anonymousId !== settings.customerId, 'reset rotates to anonymous identity');
  await client.identify(settings.customerId);
  await waitForReady(client);
  verify(client.getFeatures().state === 'ready', 'live Feature snapshot ready after reset and reidentify');
  record('API CHECKS PASSED', { operation: settings.operation, result: first });
}

function waitForReady(client: NuxieClient): Promise<void> {
  if (client.getFeatures().state === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const timeout = setTimeout(() => {
      unsubscribe();
      reject(new Error('Native Feature snapshot did not become ready within 15 seconds'));
    }, 15_000);
    const check = () => {
      if (client.getFeatures().state !== 'ready') return;
      clearTimeout(timeout); unsubscribe(); resolve();
    };
    unsubscribe = client.subscribeFeatures(check);
    check();
  });
}
