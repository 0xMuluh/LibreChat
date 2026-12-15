/**
 * The reason an add-on gave for refusing a request: run admission answers 402 and the write
 * guard 423, both with `{ error: <reason> }` (the core's add-on registry). No other route of the
 * core answers either status, so the reason is shown to the user as it is.
 */
export function addonRefusalText(status: number | undefined, body: unknown): string | undefined {
  if (status !== 402 && status !== 423) {
    return undefined;
  }
  const error = (body as { error?: unknown } | null | undefined)?.error;
  return typeof error === 'string' && error.trim() !== '' ? error : undefined;
}

/** The refusal reason of a failed axios request, if an add-on refused it. */
export function addonRefusalOf(error: unknown): string | undefined {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  return addonRefusalText(response?.status, response?.data);
}
