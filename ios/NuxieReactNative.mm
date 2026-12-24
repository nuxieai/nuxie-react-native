#import "NuxieReactNative.h"
#import "NuxieReactNative-Swift.h"

@implementation NuxieReactNative {
  NuxieBridge *_nuxieBridge;
}
RCT_EXPORT_MODULE(Nuxie)
+ (BOOL)requiresMainQueueSetup { return NO; }
- (instancetype)init {
  if ((self = [super init])) {
    _nuxieBridge = [NuxieBridge new];
    __weak NuxieReactNative *weakSelf = self;
    _nuxieBridge.emit = ^(NSString *payload) { [weakSelf emitOnEvent:payload]; };
  }
  return self;
}
- (void)invalidate { [_nuxieBridge invalidate]; _nuxieBridge = nil; }
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:(const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::NativeNuxieSpecJSI>(params);
}
- (void)configure:(NSString *)configuration resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"configure" arguments:@{@"configuration": configuration ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)shutdown:(NSString *)session resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"shutdown" arguments:@{@"session": session ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)identify:(NSString *)session customerId:(NSString *)customerId properties:(NSString *)properties resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"identify" arguments:@{@"session": session ?: [NSNull null], @"customerId": customerId ?: [NSNull null], @"properties": properties ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)reset:(NSString *)session resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"reset" arguments:@{@"session": session ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)getIdentity:(NSString *)session resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"getIdentity" arguments:@{@"session": session ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)trigger:(NSString *)session event:(NSString *)event properties:(NSString *)properties resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"trigger" arguments:@{@"session": session ?: [NSNull null], @"event": event ?: [NSNull null], @"properties": properties ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)dismiss:(NSString *)session resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"dismiss" arguments:@{@"session": session ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)navigate:(NSString *)session url:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"navigate" arguments:@{@"session": session ?: [NSNull null], @"url": url ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)canHandleWebClaimUrl:(NSString *)url options:(NSString *)options resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"canHandleWebClaimUrl" arguments:@{@"url": url ?: [NSNull null], @"options": options ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)canHandlePreviewUrl:(NSString *)url resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"canHandlePreviewUrl" arguments:@{@"url": url ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)handleDeepLink:(NSString *)session url:(NSString *)url options:(NSString *)options resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"handleDeepLink" arguments:@{@"session": session ?: [NSNull null], @"url": url ?: [NSNull null], @"options": options ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)handleIntent:(NSString *)session options:(NSString *)options resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"handleIntent" arguments:@{@"session": session ?: [NSNull null], @"options": options ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)startPreviewSession:(NSString *)session token:(NSString *)token options:(NSString *)options resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"startPreviewSession" arguments:@{@"session": session ?: [NSNull null], @"token": token ?: [NSNull null], @"options": options ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)resetPreviewSession:(NSString *)session options:(NSString *)options resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"resetPreviewSession" arguments:@{@"session": session ?: [NSNull null], @"options": options ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)exitPreviewSession:(NSString *)session resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"exitPreviewSession" arguments:@{@"session": session ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)redeemWebClaimUrl:(NSString *)session url:(NSString *)url options:(NSString *)options resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"redeemWebClaimUrl" arguments:@{@"session": session ?: [NSNull null], @"url": url ?: [NSNull null], @"options": options ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)redeemWebClaimToken:(NSString *)session token:(NSString *)token resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"redeemWebClaimToken" arguments:@{@"session": session ?: [NSNull null], @"token": token ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)prepareWebSession:(NSString *)session request:(NSString *)request resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"prepareWebSession" arguments:@{@"session": session ?: [NSNull null], @"request": request ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)openPreparedWebSession:(NSString *)session webSession:(NSString *)webSession resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"openPreparedWebSession" arguments:@{@"session": session ?: [NSNull null], @"webSession": webSession ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)openWebSession:(NSString *)session request:(NSString *)request resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"openWebSession" arguments:@{@"session": session ?: [NSNull null], @"request": request ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)getWebSessionStatus:(NSString *)session sessionId:(NSString *)sessionId resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"getWebSessionStatus" arguments:@{@"session": session ?: [NSNull null], @"sessionId": sessionId ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)reconcilePendingWebSession:(NSString *)session resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"reconcilePendingWebSession" arguments:@{@"session": session ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)hasFeature:(NSString *)session featureId:(NSString *)featureId options:(NSString *)options resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"hasFeature" arguments:@{@"session": session ?: [NSNull null], @"featureId": featureId ?: [NSNull null], @"options": options ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)spendFeature:(NSString *)session featureId:(NSString *)featureId options:(NSString *)options resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"spendFeature" arguments:@{@"session": session ?: [NSNull null], @"featureId": featureId ?: [NSNull null], @"options": options ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)refreshFeatures:(NSString *)session resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"refreshFeatures" arguments:@{@"session": session ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)restorePurchases:(NSString *)session resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"restorePurchases" arguments:@{@"session": session ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)completePurchase:(NSString *)session requestId:(NSString *)requestId result:(NSString *)result resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"completePurchase" arguments:@{@"session": session ?: [NSNull null], @"requestId": requestId ?: [NSNull null], @"result": result ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)completeRestore:(NSString *)session requestId:(NSString *)requestId result:(NSString *)result resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"completeRestore" arguments:@{@"session": session ?: [NSNull null], @"requestId": requestId ?: [NSNull null], @"result": result ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)nuxPreload:(NSString *)sourceJson resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"nuxPreload" arguments:@{@"sourceJson": sourceJson ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)nuxPresent:(NSString *)startPayloadJson resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"nuxPresent" arguments:@{@"startPayloadJson": startPayloadJson ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)nuxRegisterInlineSession:(NSString *)sessionId resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"nuxRegisterInlineSession" arguments:@{@"sessionId": sessionId ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)nuxUpdateResources:(NSString *)sessionId resourcesJson:(NSString *)resourcesJson resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"nuxUpdateResources" arguments:@{@"sessionId": sessionId ?: [NSNull null], @"resourcesJson": resourcesJson ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)nuxSetColorScheme:(NSString *)sessionId colorScheme:(NSString *)colorScheme resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"nuxSetColorScheme" arguments:@{@"sessionId": sessionId ?: [NSNull null], @"colorScheme": colorScheme ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)nuxUpdateHandlers:(NSString *)sessionId handlersJson:(NSString *)handlersJson resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"nuxUpdateHandlers" arguments:@{@"sessionId": sessionId ?: [NSNull null], @"handlersJson": handlersJson ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)nuxDismiss:(NSString *)sessionId reason:(NSString *)reason resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"nuxDismiss" arguments:@{@"sessionId": sessionId ?: [NSNull null], @"reason": reason ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)nuxDisposeView:(NSString *)sessionId resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"nuxDisposeView" arguments:@{@"sessionId": sessionId ?: [NSNull null]} resolve:resolve reject:reject];
}
- (NSNumber *)nuxHandleBackPress:(NSString *)sessionId {
  return @NO;
}
- (void)completeNuxExternCall:(NSString *)requestId resultJson:(NSString *)resultJson resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"completeNuxExternCall" arguments:@{@"requestId": requestId ?: [NSNull null], @"resultJson": resultJson ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)completeNuxStoreProduct:(NSString *)requestId responseJson:(NSString *)responseJson resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"completeNuxStoreProduct" arguments:@{@"requestId": requestId ?: [NSNull null], @"responseJson": responseJson ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)completeNuxStoreHas:(NSString *)requestId responseJson:(NSString *)responseJson resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"completeNuxStoreHas" arguments:@{@"requestId": requestId ?: [NSNull null], @"responseJson": responseJson ?: [NSNull null]} resolve:resolve reject:reject];
}
- (void)completeNuxStoreStatus:(NSString *)requestId status:(NSString *)status resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_nuxieBridge invoke:@"completeNuxStoreStatus" arguments:@{@"requestId": requestId ?: [NSNull null], @"status": status ?: [NSNull null]} resolve:resolve reject:reject];
}
@end
