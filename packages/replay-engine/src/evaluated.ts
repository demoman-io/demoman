/** A by-value `Runtime.evaluate` reply's value; throws what the page threw,
 *  which CDP answers with rather than rejecting. */
export function evaluatedValue(reply: Record<string, unknown>): unknown {
  const thrown = reply.exceptionDetails as
    | { text?: string; exception?: { description?: string } }
    | undefined;
  if (thrown !== undefined) {
    throw new Error(
      thrown.exception?.description ?? thrown.text ?? "the page threw",
    );
  }
  return (reply.result as { value?: unknown } | undefined)?.value;
}
