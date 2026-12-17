import type { HostComponent, ViewProps } from 'react-native';
import { codegenNativeComponent } from 'react-native';

export interface NativeProps extends ViewProps {
  /** Serialized standalone NuxSessionStartPayload JSON for this inline view. */
  startPayloadJson?: string;
}

export default codegenNativeComponent<NativeProps>('NuxView') as HostComponent<NativeProps>;
