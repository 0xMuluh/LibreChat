import { useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { readString } from '../../core/errors';

/** A run or write an add-on refused; its reason is written for the user and shown as it is. */
export default function AddonRefusalError({ json }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  return readString(json, 'message') ?? localize('com_error_addon_refusal');
}
