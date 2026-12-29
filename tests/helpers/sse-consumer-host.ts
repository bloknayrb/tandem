/**
 * The smallest host of the shared SSE consumer (`src/shared/sse-consumer.ts`),
 * for specs of the consumer itself: it records what the consumer delivers and
 * adds no filter of its own, so an assertion on `deliveries` is an assertion on
 * the consumer. The channel shim's own host is `src/channel/event-bridge.ts`.
 */
import type { TandemEvent } from "../../src/shared/events/types.js";
import {
  _resetSseConsumerStateForTests,
  connectAndStreamOnce,
  type EventConsumerOptions,
  runEventConsumer,
  getCachedMode as sharedGetCachedMode,
} from "../../src/shared/sse-consumer.js";
import { CHANNEL_CONNECT_FAILED, type TandemMode } from "../../src/shared/types.js";

export { getModeSync } from "../../src/shared/sse-consumer.js";

const URL_UNDER_TEST = "http://127.0.0.1:3479";
const LOG_PREFIX = "[Test]";

/** Every event handed to `onEvent`, in order. */
export const deliveries: TandemEvent[] = [];
/** Every licence-refusal message handed over. */
export const refusals: string[] = [];
/** How many `ownership-changed` frames were handed over. */
export const ownershipNudges = { count: 0 };

let nextDeliveryError: Error | null = null;

/** Make the next `onEvent` call throw, as a broken transport would. */
export function failNextDelivery(err: Error): void {
  nextDeliveryError = err;
}

export function deliveredTypes(): string[] {
  return deliveries.map((e) => e.type);
}

function options(tandemUrl = URL_UNDER_TEST): EventConsumerOptions {
  return {
    tandemUrl,
    logPrefix: LOG_PREFIX,
    errorCode: CHANNEL_CONNECT_FAILED,
    onEvent: (event) => {
      if (nextDeliveryError) {
        const err = nextDeliveryError;
        nextDeliveryError = null;
        throw err;
      }
      deliveries.push(event);
    },
    onLicenseRefused: (message) => {
      refusals.push(message);
    },
    onOwnershipChanged: () => {
      ownershipNudges.count++;
    },
  };
}

/** One connection attempt, with no retry loop around it. */
export function connectAndStream(
  lastEventId: string | undefined,
  onEventId: (id: string) => void,
  onStable: () => void = () => {},
  tandemUrl?: string,
): Promise<void> {
  return connectAndStreamOnce(options(tandemUrl), lastEventId, { onEventId, onStable });
}

/** The full retry loop. It never settles: do not await it. */
export function startConsumer(): Promise<void> {
  return runEventConsumer(options());
}

export function getCachedMode(): Promise<TandemMode> {
  return sharedGetCachedMode(URL_UNDER_TEST, LOG_PREFIX);
}

/** Clear the consumer's module state and what this host recorded. */
export function resetConsumerHost(): void {
  _resetSseConsumerStateForTests();
  deliveries.length = 0;
  refusals.length = 0;
  ownershipNudges.count = 0;
  nextDeliveryError = null;
}
