export class NoteError extends Error {
  constructor(
    message: string,
    public status: number,
    /** A stable code the client may act on; the note routes send it with the error. */
    public code?: string,
  ) {
    super(message);
  }
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}
