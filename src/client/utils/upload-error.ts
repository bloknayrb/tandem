/** What to tell the user when opening a picked file by upload threw. */
export function uploadErrorText(err: unknown): string {
  if (err instanceof SyntaxError) return "Server returned an unexpected response";
  // Reading the file rejects with a DOMException, a failed fetch with a TypeError.
  if (err instanceof DOMException) return "The browser couldn't read the file.";
  return "Cannot reach server. Is it running?";
}
