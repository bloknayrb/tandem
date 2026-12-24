/**
 * What Tandem accepts as an API key for a local model (#2778). The add-model
 * window, the route that saves a key and the code that reads one all call
 * this. Visible ASCII only: anything else cannot go in an HTTP header, and
 * the error a refused header raises quotes the key.
 */
export const LOCAL_API_KEY_MAX_LENGTH = 8192;

export function isSendableApiKey(key: string): boolean {
  return key.length <= LOCAL_API_KEY_MAX_LENGTH && /^[\x21-\x7e]+$/.test(key);
}
