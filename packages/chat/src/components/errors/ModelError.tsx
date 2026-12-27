import { useLocalize } from '@librechat/client';
import {
  ErrorTypes,
  ViolationTypes,
  isCodeWorkspaceSelectionErrorReason,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import {
  readNumber,
  readString,
  getProviderName,
  classifyModelFailure,
  codeWorkspaceErrorKeys,
} from '../../core/errors';
import { useErrorEndpoint } from '../../react/errors';
import ModelFailure from './ModelFailure';

/**
 * Failures naming a provider, a model or a workspace selection. Each payload carries the identity
 * it is about (`info`, `reason`, `status`), so the only resolution done here is turning an
 * endpoint id into the name a reader recognizes.
 */
export default function ModelError({ json, message }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const { provider: conversationProvider } = useErrorEndpoint(message);
  const errorKey = readString(json, 'code') ?? readString(json, 'type');
  const info = readString(json, 'info');
  /** `info` is an endpoint id on these payloads; the conversation's own provider is the fallback. */
  const provider = info != null ? getProviderName(info, localize) : conversationProvider;

  if (errorKey === ErrorTypes.MISSING_MODEL) {
    return provider != null
      ? localize('com_error_missing_model', { 0: provider })
      : localize('com_error_models_not_loaded');
  }

  if (errorKey === ErrorTypes.ENDPOINT_MODELS_NOT_LOADED) {
    return provider != null
      ? localize('com_error_endpoint_models_not_loaded', { 0: provider })
      : localize('com_error_models_not_loaded');
  }

  if (errorKey === ViolationTypes.ILLEGAL_MODEL_REQUEST) {
    const model = info?.split('|')[1];
    return (
      <ModelFailure
        cause="unavailable"
        message={message}
        model={model != null && model !== '' ? model : undefined}
      />
    );
  }

  if (errorKey === ErrorTypes.CODE_WORKSPACE_UNAVAILABLE) {
    const reason = readString(json, 'reason');
    return isCodeWorkspaceSelectionErrorReason(reason)
      ? localize(codeWorkspaceErrorKeys[reason])
      : localize('com_error_code_workspace_unavailable');
  }

  /** A provider's failure: what the reader can do, with the provider's words for administrators. */
  const detail = readString(json, 'message');
  return (
    <ModelFailure
      cause={classifyModelFailure({ status: readNumber(json, 'status'), text: detail })}
      message={message}
      detail={detail}
    />
  );
}
