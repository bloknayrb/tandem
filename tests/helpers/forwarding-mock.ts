/**
 * A `vi.mock` factory's return value that keeps the real module's exports live.
 *
 * `{ ...actual, name: stub }` copies each export once, which is wrong for a module that exports a
 * `let`: the real module reassigns it later and every importer of the mock keeps the first
 * value. Here each export is read from the real module on every access, and only the names in
 * `overrides` are replaced.
 *
 * What an override reaches changed when ownership became a directory: a caller in ANOTHER file of
 * the directory imports the mocked file and gets the stub, while a caller in the SAME file calls
 * the real function directly. So override only a name whose callers you have looked up.
 *
 * Use it from inside the factory:
 *
 *     vi.mock("…/ownership/seams.js", async (load) => {
 *       const { forwardingMock } = await import("…/helpers/forwarding-mock.js");
 *       return forwardingMock(await load<object>(), { setRequestWakeSink: stub });
 *     });
 */
export function forwardingMock<T extends object>(actual: T, overrides: Record<string, unknown>): T {
  const real = actual as Record<string, unknown>;
  const mock = {};
  for (const key of new Set([...Object.keys(real), ...Object.keys(overrides)])) {
    Object.defineProperty(mock, key, {
      enumerable: true,
      get: () => (Object.hasOwn(overrides, key) ? overrides[key] : real[key]),
    });
  }
  return mock as T;
}
