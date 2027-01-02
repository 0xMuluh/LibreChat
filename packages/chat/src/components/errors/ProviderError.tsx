import { useLocalize } from '@librechat/client';
import { ErrorTypes, stripLangChainTroubleshootingUrl } from 'librechat-data-provider';
import type { ReactElement, ReactNode } from 'react';
import type { ErrorRendererProps, UnclassifiedErrorProps } from './parts';
import type { ErrorPayload } from '../../core/errors';
import { readNumber, readObject, readString, classifyModelFailure } from '../../core/errors';
import { useErrorEndpoint, useAgentBuilderAccess } from '../../react/errors';
import { ErrorBody, ErrorDetails, ErrorWithDetail } from './parts';
import { extractJson } from '../../core/json';
import ModelFailure from './ModelFailure';

function withHeadline(
  headline: string,
  detail?: { label: string; value: string },
): ReactElement | string {
  if (detail == null) {
    return headline;
  }

  return (
    <ErrorBody>
      <div className="min-w-0 wrap-anywhere">{headline}</div>
      <ErrorDetails label={detail.label}>{detail.value}</ErrorDetails>
    </ErrorBody>
  );
}

/**
 * A refusal's explanation. Anthropic reports one under `stop_details`, which the server persists
 * inside `info` with the rest of the stop metadata; a Bedrock content filter reports none. A plain
 * string `info` is read as the explanation too.
 */
function readRefusalExplanation(json: ErrorPayload): string | undefined {
  return (
    readString(json, 'info') ??
    readString(readObject(readObject(json, 'info'), 'stop_details'), 'explanation')
  );
}

/** A provider's own message, flat or nested under `error` the way OpenAI-style bodies carry it. */
function readProviderError(json: ErrorPayload | undefined): string | undefined {
  return readString(json, 'error') ?? readString(readObject(json, 'error'), 'message');
}

/** Renders provider-produced failures with identity-aware copy and readable provider details. */
export default function ProviderError({ json, message }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const { provider, model, agentName, runtime } = useErrorEndpoint(message);
  const errorKey = readString(json, 'code') ?? readString(json, 'type');

  if (errorKey === ErrorTypes.REFUSAL) {
    const subject = model ?? (runtime != null ? agentName : undefined);
    const headline =
      subject != null
        ? localize('com_error_refusal', { 0: subject })
        : localize('com_error_refusal_unknown');
    const explanation = readRefusalExplanation(json);
    return explanation == null
      ? headline
      : withHeadline(headline, {
          label: localize('com_error_refusal_reason'),
          value: explanation,
        });
  }

  /**
   * Failures a provider reports about the model itself (a rate or spending limit, a model it does
   * not serve, a request it rejected): one sentence about the model and what to do next, with the
   * provider's words kept for administrators.
   */
  if (errorKey === ErrorTypes.GOOGLE_ERROR || errorKey === ErrorTypes.INVALID_REQUEST) {
    const detail =
      [readProviderError(json), readString(json, 'message'), readString(json, 'info')]
        .filter((value): value is string => value != null)
        .join('\n\n') || undefined;
    return (
      <ModelFailure
        cause={classifyModelFailure({ text: detail })}
        message={message}
        detail={detail}
      />
    );
  }

  if (errorKey === ErrorTypes.MODEL_NOT_FOUND || errorKey === ErrorTypes.MODEL_RATE_LIMIT) {
    const detail = readString(json, 'info');
    return (
      <ModelFailure
        cause={classifyModelFailure({ code: errorKey, text: detail })}
        message={message}
        detail={detail}
      />
    );
  }

  if (errorKey === ErrorTypes.NO_SYSTEM_MESSAGES) {
    return provider != null
      ? localize('com_error_no_system_messages', { 0: provider })
      : localize('com_error_no_system_messages_unknown');
  }

  return <UnclassifiedError json={json} text="" message={message} />;
}

/** Fallback for provider prose and payloads whose error code has no localized renderer. */
export function UnclassifiedError({ json, text, message }: UnclassifiedErrorProps): ReactNode {
  const localize = useLocalize();
  const { provider, agentName, runtime } = useErrorEndpoint(message);
  const { isAdmin } = useAgentBuilderAccess();
  const jsonString = extractJson(text);
  const payloadProse =
    readProviderError(json) ?? readString(json, 'message') ?? readString(json, 'info');
  /**
   * The payload is swapped for its own message rather than dropped: a failed run persists a
   * provider error as `<base message>: <status> <body>`, and the body is where the reason is.
   */
  const withoutPayload =
    jsonString !== '' ? text.replace(jsonString, () => payloadProse ?? '') : text;
  const prose = stripLangChainTroubleshootingUrl(withoutPayload).trim() || payloadProse;
  if (
    prose != null &&
    (/^This turn exceeds the configured (attachment count|total attachment size|extracted document text) limit \(/.test(
      prose,
    ) ||
      /^The attached file ".*" is over the [\d.]+ MB limit for a file sent to this model\./.test(
        prose,
      ))
  ) {
    return (
      <ErrorWithDetail
        headline={localize('com_error_attachment_limit')}
        detail={prose}
        label={localize('com_error_details_attachment')}
      />
    );
  }
  /** A content filter's own sentence, which older servers kept as the error of a run it stopped. */
  if (prose != null && /^Submitted content (?:contains|was blocked|could not be) /.test(prose)) {
    return prose;
  }
  /**
   * A remote agent does not run on its stored provider and model, so the sentence names the agent.
   * What it reported is for administrators, as with a model.
   */
  if (provider == null && (agentName != null ? runtime != null : runtime === 'a2a')) {
    const headline =
      agentName != null
        ? localize('com_error_provider_failed', { 0: agentName })
        : localize('com_error_a2a_task_failed');
    return withHeadline(
      headline,
      isAdmin && prose != null && prose !== ''
        ? { label: localize('com_error_details_admin'), value: prose }
        : undefined,
    );
  }
  const code = readString(json, 'code') ?? readString(json, 'type');
  return (
    <ModelFailure
      cause={classifyModelFailure({ code, status: readNumber(json, 'status'), text: prose })}
      message={message}
      detail={prose}
    />
  );
}
