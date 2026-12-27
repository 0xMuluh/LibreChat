import type { LocalizeFunction } from '~/common';
import { getApiErrorMessage, getResponseStatus } from '~/utils/errors';

/** The answers with which the server refuses a change and says why. */
const REFUSED = [400, 403, 423];

/** Why a comment was not saved: the server's reason, or that it may work another time. */
export function failureText(error: unknown, localize: LocalizeFunction): string {
  const general = localize('com_ui_note_review_save_failed');
  return REFUSED.includes(getResponseStatus(error) ?? 0)
    ? getApiErrorMessage(error, general)
    : general;
}
