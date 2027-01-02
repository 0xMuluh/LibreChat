/**
 * The reason an add-on gave for refusing a request: run admission answers 402 and the write
 * guard 423, both with `{ error: <reason> }` (the core's add-on registry), which a refused upload
 * repeats as `message`. No other route of the core answers either status, so the reason is shown
 * to the user as it is.
 */
export function addonRefusalText(status: number | undefined, body: unknown): string | undefined {
  if (status !== 402 && status !== 423) {
    return undefined;
  }
  const { error, message } = (body ?? {}) as { error?: unknown; message?: unknown };
  const reason = error ?? message;
  return typeof reason === 'string' && reason.trim() !== '' ? reason : undefined;
}

type FailedRequest = { code?: unknown; response?: { status?: number; data?: unknown } };

/**
 * The refusal reason of a failed request, if an add-on refused it. An upload over an event stream
 * fails with the status as its `code`, and keeps only the `message` of the answer.
 */
export function addonRefusalOf(error: unknown): string | undefined {
  const { code, response } = (error ?? {}) as FailedRequest;
  const status = response?.status ?? (typeof code === 'number' ? code : undefined);
  return addonRefusalText(status, response?.data);
}
