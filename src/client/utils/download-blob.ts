/** Trigger an anchor-based download for the given text, where there is no native save dialog. */
export function downloadBlob(content: string | Blob, fileName: string, mime: string): void {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  // Some browsers require the anchor to be in the DOM before .click() fires.
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Release the object URL after a tick to let the download stream attach.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
