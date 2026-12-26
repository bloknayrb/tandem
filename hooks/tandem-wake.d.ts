/** What `tandem-wake.js` keeps in the session. Claude Code requires the declaration. */
export type TandemWake = {
  sessionId?: string;
  armed: boolean;
  newsAt: number;
  heldUntil: number;
  unanswered: "" | "once" | "twice";
  sent: number[];
  wroteAt: number;
  lastEventId: string;
};
declare module "claude-code" {
  interface PluginState {
    tandem: { wake: TandemWake };
  }
}
