import { Linking, Platform } from 'react-native';
import type { NuxieLinkingAdapter } from './linking';

export type { NuxieLinkingAdapter, NuxieLinkingSubscription } from './linking';

export function getDefaultLinking(): NuxieLinkingAdapter | null {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return null;
  return Linking;
}
