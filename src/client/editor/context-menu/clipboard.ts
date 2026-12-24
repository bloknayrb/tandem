const RETRY_MS = 100;
/** Long enough for the closing prompt to give the focus back, too short to paste by surprise. */
const RETRY_FOR_MS = 2000;

/**
 * Read the clipboard, asking the user if the webview has to. A click on Allow
 * is not enough on Windows: the prompt still holds the focus when the read
 * resumes, and a page without focus is refused. So a refusal that comes with
 * the permission granted is tried again. A closed or blocked prompt is not,
 * which would only ask again.
 */
export async function readWithPermission<T>(read: () => Promise<T>): Promise<T> {
  const giveUpAt = Date.now() + RETRY_FOR_MS;
  let retrying = false;
  for (;;) {
    try {
      return await read();
    } catch (err) {
      if (!retrying && !(await isGranted())) throw err;
      retrying = true;
      if (Date.now() >= giveUpAt) throw err;
      await new Promise((done) => setTimeout(done, RETRY_MS));
    }
  }
}

async function isGranted(): Promise<boolean> {
  try {
    // Not in TypeScript's list of names; engines without it throw.
    const name = "clipboard-read" as PermissionName;
    return (await navigator.permissions.query({ name })).state === "granted";
  } catch {
    return false;
  }
}
