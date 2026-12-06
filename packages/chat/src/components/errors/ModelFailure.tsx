import { useLocalize } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorSource, ModelFailureCause } from '../../core/errors';
import { useErrorEndpoint, useAgentBuilderAccess } from '../../react/errors';
import { ErrorBody, ErrorDetails, useWindowLabel } from './parts';
import { useMessagePartsHost } from '../../react/host';

const useNoLabel = (): string | undefined => undefined;

/**
 * A model's reply that failed, told the way a reader can act on it: wait, choose another model,
 * or fix their own key. Provider names, status codes and the provider's own words are for
 * administrators: they open under the sentence only for `ADMIN`. The one exception is a reader's
 * own key, where the provider account is theirs and naming it is what lets them fix it.
 */
export default function ModelFailure({
  cause,
  message,
  detail,
  model: payloadModel,
  retryAfterSeconds,
}: {
  cause: ModelFailureCause;
  message?: ErrorSource;
  /** The provider's own words, shown to administrators only. */
  detail?: string;
  /** A model the payload names, which outranks the row's. */
  model?: string;
  retryAfterSeconds?: number;
}): ReactNode {
  const localize = useLocalize();
  const host = useMessagePartsHost();
  const { model: rowModel, provider, userProvidesCredentials } = useErrorEndpoint(message);
  const model = payloadModel ?? rowModel;
  const useLabel = host.useModelLabel ?? useNoLabel;
  const label = useLabel(model) ?? model;
  const { isAdmin } = useAgentBuilderAccess();
  const waitMinutes =
    retryAfterSeconds != null && retryAfterSeconds > 60
      ? Math.ceil(retryAfterSeconds / 60)
      : undefined;
  const waitLabel = useWindowLabel(waitMinutes);

  const named = label ?? localize('com_error_model_this');
  let headline: string;
  if (userProvidesCredentials === true && provider != null && cause === 'no_credit') {
    headline = localize('com_error_model_own_no_credit', { 0: provider });
  } else if (userProvidesCredentials === true && provider != null && cause === 'key_rejected') {
    headline = localize('com_error_model_own_key_rejected', { 0: provider });
  } else if (cause === 'busy') {
    headline =
      waitLabel != null
        ? localize('com_error_model_busy_wait', { 0: named, 1: waitLabel })
        : localize('com_error_model_busy', { 0: named });
  } else if (cause === 'failed') {
    headline = localize('com_error_model_failed', {
      0: label ?? localize('com_error_model_this_lower'),
    });
  } else {
    headline = localize('com_error_model_unavailable', { 0: named });
  }

  if (!isAdmin || detail == null || detail === '') {
    return headline;
  }
  return (
    <ErrorBody>
      <div>{headline}</div>
      <ErrorDetails label={localize('com_error_details_admin')}>{detail}</ErrorDetails>
    </ErrorBody>
  );
}
