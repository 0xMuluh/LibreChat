import { ErrorTypes } from 'librechat-data-provider';
import { classifyModelFailure } from '../modelFailure';

describe('classifyModelFailure', () => {
  it.each([
    [
      'an empty Anthropic balance',
      {
        status: 400,
        text: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
      },
    ],
    ['an OpenRouter account without credits', { status: 402, text: 'Insufficient credits' }],
    [
      'an OpenAI quota reported as a 429',
      {
        status: 429,
        text: 'You exceeded your current quota, please check your plan and billing details.',
      },
    ],
    ['an OpenAI quota code', { code: 'insufficient_quota' }],
    [
      'a used-up free allowance',
      {
        status: 403,
        text: 'The free quota has been exhausted. To continue accessing the model on a paid basis, please complete your payment information',
      },
    ],
  ])('reads %s as no credit', (_case, failure) => {
    expect(classifyModelFailure(failure)).toBe('no_credit');
  });

  it.each([
    ['a 401', { status: 401, text: 'Missing Authentication header' }],
    ['an invalid key code', { code: 'invalid_api_key' }],
    ['an incorrect key message', { text: 'Incorrect API key provided: sk-****.' }],
  ])('reads %s as a rejected key', (_case, failure) => {
    expect(classifyModelFailure(failure)).toBe('key_rejected');
  });

  it.each([
    ['a classified rate limit', { code: ErrorTypes.MODEL_RATE_LIMIT }],
    ['a 429 without billing words', { status: 429, text: 'Too many requests' }],
    ['an overloaded model', { status: 529, text: 'Overloaded' }],
    ['a temporarily overloaded upstream', { text: 'Service temporarily overloaded' }],
  ])('reads %s as busy', (_case, failure) => {
    expect(classifyModelFailure(failure)).toBe('busy');
  });

  it('reads a model the provider does not serve as unavailable', () => {
    expect(classifyModelFailure({ code: ErrorTypes.MODEL_NOT_FOUND })).toBe('unavailable');
  });

  it.each([
    ['a gateway timeout', { status: 504, text: 'error code: 504' }],
    ['an empty response', { text: 'The model provider returned an empty response.' }],
    ['nothing at all', {}],
  ])('reads %s as a failure to retry', (_case, failure) => {
    expect(classifyModelFailure(failure)).toBe('failed');
  });
});
