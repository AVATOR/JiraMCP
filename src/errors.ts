/**
 * The message of anything that was thrown. `catch` variables are `unknown`, and code or libraries
 * occasionally throw strings or plain objects, so reading `.message` through a cast can yield `undefined`.
 *
 * @param error Caught value.
 * @returns The error's message, or the value as text when it is not an Error.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
