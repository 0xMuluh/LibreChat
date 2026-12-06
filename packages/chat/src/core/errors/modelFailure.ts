import { ErrorTypes } from 'librechat-data-provider';
import { ProviderErrorCodes } from './payload';

/**
 * What happened to a model's reply, in the terms a reader can act on. Providers report the same
 * situation in different ways (an empty prepaid balance is a 400 at Anthropic, a 402 at
 * OpenRouter, a 429 `insufficient_quota` at OpenAI), so the cause is read from the code, the
 * status and the provider's own words together.
 */
export type ModelFailureCause = 'busy' | 'no_credit' | 'key_rejected' | 'unavailable' | 'failed';

const NO_CREDIT =
  /credit balance|insufficient[ _](?:quota|credits?|funds|balance)|quota (?:has been |is )?exhausted|exceeded your current quota|free (?:quota|tier)|billing|payment|more credits|out of credits?|spend(?:ing)? limit|budget (?:has been |is )?(?:exceeded|reached)/i;
const KEY_REJECTED =
  /invalid[ _-]?(?:x-)?api[ _-]?key|incorrect api key|api key (?:is )?(?:invalid|not valid|expired|revoked)|authentication|unauthori[sz]ed/i;
const BUSY =
  /rate[ _-]?limit|too many requests|overloaded|temporarily unavailable|resource has been exhausted|capacity/i;

export function classifyModelFailure({
  code,
  status,
  text,
}: {
  code?: string;
  status?: number;
  text?: string;
}): ModelFailureCause {
  const words = text ?? '';
  if (code === ProviderErrorCodes.INSUFFICIENT_QUOTA || status === 402 || NO_CREDIT.test(words)) {
    return 'no_credit';
  }
  if (code === ProviderErrorCodes.INVALID_API_KEY || status === 401 || KEY_REJECTED.test(words)) {
    return 'key_rejected';
  }
  if (code === ErrorTypes.MODEL_NOT_FOUND) {
    return 'unavailable';
  }
  if (
    code === ErrorTypes.MODEL_RATE_LIMIT ||
    status === 429 ||
    status === 503 ||
    status === 529 ||
    BUSY.test(words)
  ) {
    return 'busy';
  }
  return 'failed';
}
