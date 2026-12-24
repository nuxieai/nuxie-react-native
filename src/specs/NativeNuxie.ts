import type { TurboModule, CodegenTypes } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

/** Private wire protocol. Recursive application JSON is explicitly serialized. */
export interface Spec extends TurboModule {
  configure(configuration: string): Promise<string>;
  shutdown(session: string): Promise<void>;
  identify(session: string, customerId: string, properties: string): Promise<void>;
  reset(session: string): Promise<void>;
  getIdentity(session: string): Promise<string>;
  trigger(session: string, event: string, properties: string): Promise<void>;
  dismiss(session: string): Promise<void>;
  navigate(session: string, url: string): Promise<boolean>;
  canHandleWebClaimUrl(url: string, options: string): Promise<boolean>;
  canHandlePreviewUrl(url: string): Promise<boolean>;
  handleDeepLink(session: string, url: string, options: string): Promise<string>;
  handleIntent(session: string, options: string): Promise<string>;
  startPreviewSession(session: string, token: string, options: string): Promise<string>;
  resetPreviewSession(session: string, options: string): Promise<string>;
  exitPreviewSession(session: string): Promise<void>;
  redeemWebClaimUrl(session: string, url: string, options: string): Promise<string>;
  redeemWebClaimToken(session: string, token: string): Promise<string>;
  prepareWebSession(session: string, request: string): Promise<string>;
  openPreparedWebSession(session: string, webSession: string): Promise<void>;
  openWebSession(session: string, request: string): Promise<string>;
  getWebSessionStatus(session: string, sessionId: string): Promise<string>;
  reconcilePendingWebSession(session: string): Promise<void>;
  hasFeature(session: string, featureId: string, options: string): Promise<string>;
  spendFeature(session: string, featureId: string, options: string): Promise<string>;
  refreshFeatures(session: string): Promise<string>;
  restorePurchases(session: string): Promise<string>;
  completePurchase(session: string, requestId: string, result: string): Promise<void>;
  completeRestore(session: string, requestId: string, result: string): Promise<void>;
  // Standalone zero-cloud Nux APIs (never require configure()).
  nuxPreload(sourceJson: string): Promise<void>;
  nuxPresent(startPayloadJson: string): Promise<void>;
  nuxRegisterInlineSession(sessionId: string): Promise<void>;
  nuxUpdateResources(sessionId: string, resourcesJson: string): Promise<void>;
  nuxSetColorScheme(sessionId: string, colorScheme: string): Promise<void>;
  nuxUpdateHandlers(sessionId: string, handlersJson: string): Promise<void>;
  nuxDismiss(sessionId: string, reason: string | null): Promise<void>;
  nuxDisposeView(sessionId: string): Promise<void>;
  nuxHandleBackPress(sessionId: string): boolean;
  completeNuxExternCall(requestId: string, resultJson: string): Promise<void>;
  completeNuxStoreProduct(requestId: string, responseJson: string): Promise<void>;
  completeNuxStoreHas(requestId: string, responseJson: string): Promise<void>;
  completeNuxStoreStatus(requestId: string, status: string): Promise<void>;
  readonly onEvent: CodegenTypes.EventEmitter<string>;
}

export default TurboModuleRegistry.get<Spec>('Nuxie');
