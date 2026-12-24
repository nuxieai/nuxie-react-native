export interface NuxieLinkingSubscription {
  remove(): void;
}

export interface NuxieLinkingAdapter {
  getInitialURL(): Promise<string | null | undefined>;
  addEventListener(type: 'url', listener: (event: { url: string }) => void): NuxieLinkingSubscription;
}

// Metro selects linking.native.ts for iOS and Android. Keep server, web, and
// test imports independent of React Native's Linking runtime.
export function getDefaultLinking(): NuxieLinkingAdapter | null {
  return null;
}
