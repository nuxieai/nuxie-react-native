#import "NuxViewComponentView.h"
#import "NuxieReactNative-Swift.h"

#import <react/renderer/components/NuxieSpec/ComponentDescriptors.h>
#import <react/renderer/components/NuxieSpec/Props.h>
#import <react/renderer/components/NuxieSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface NuxViewComponentView () <RCTNuxViewViewProtocol>
@end

@implementation NuxViewComponentView {
  UIView *_containerView;
  NSString *_activeSessionId;
  std::string _lastPayload;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<NuxViewComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if ((self = [super initWithFrame:frame])) {
    static const auto defaultProps = std::make_shared<const NuxViewProps>();
    _props = defaultProps;
    _containerView = [[UIView alloc] initWithFrame:self.bounds];
    _containerView.backgroundColor = UIColor.clearColor;
    _containerView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.contentView = _containerView;
  }
  return self;
}

- (void)updateProps:(const Props::Shared &)props oldProps:(const Props::Shared &)oldProps {
  const auto &newViewProps = *std::static_pointer_cast<const NuxViewProps>(props);
  if (newViewProps.startPayloadJson != _lastPayload) {
    [self unmountCurrentSession];
    _lastPayload = newViewProps.startPayloadJson;
    if (!_lastPayload.empty()) {
      NSString *payload = [NSString stringWithUTF8String:_lastPayload.c_str()];
      if (payload != nil) {
        _activeSessionId = [[NuxStandaloneBridge shared] mountInlineViewWithPayloadJson:payload inContainer:_containerView];
      }
    }
  }
  [super updateProps:props oldProps:oldProps];
}

- (void)prepareForRecycle {
  [self unmountCurrentSession];
  _lastPayload.clear();
  [super prepareForRecycle];
}

- (void)dealloc {
  [self unmountCurrentSession];
}

- (void)unmountCurrentSession {
  if (_activeSessionId != nil) {
    NSString *sessionId = _activeSessionId;
    _activeSessionId = nil;
    [[NuxStandaloneBridge shared] unmountInlineViewWithSessionId:sessionId];
  }
}

@end

Class<RCTComponentViewProtocol> NuxViewCls(void) {
  return NuxViewComponentView.class;
}
