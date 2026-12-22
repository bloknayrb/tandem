/** Whether another managed agent (ADR-060) is selected, so Claude must not start. */
export interface AcpPeriod {
  held: () => boolean;
  subscribe: (cb: (held: boolean) => void) => () => void;
}

export function acpPeriodHeld(opts: { acpPeriod?: AcpPeriod }): boolean {
  try {
    return opts.acpPeriod?.held() === true;
  } catch {
    return false;
  }
}

export function subscribeAcpPeriod(
  opts: { acpPeriod?: AcpPeriod },
  cb: (held: boolean) => void,
): void {
  opts.acpPeriod?.subscribe(cb);
}
