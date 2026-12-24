import { describe, expect, it } from 'bun:test';

import type { PortClosure } from '../src/port';
import type { Frame } from '../src/schemas/frames';
import { PortDelivery } from '../src/transports/port-delivery';

const PING: Frame = { type: 'ping' };
const PONG: Frame = { type: 'pong' };
const ENDED: PortClosure = { kind: 'closed' };

/** A delivery and the order in which its listeners were called. */
class RecordedDelivery {
  readonly delivery = new PortDelivery(4096);
  readonly order: string[] = [];

  listenForFrames(): () => void {
    return this.delivery.onFrame((frame) => this.order.push(frame.type));
  }

  listenForClosure(): () => void {
    return this.delivery.onClosed((closure) => this.order.push(`closure:${closure.kind}`));
  }
}

describe('PortDelivery', () => {
  it('calls listeners that are already attached before deliver and end return', () => {
    const recorded = new RecordedDelivery();
    recorded.listenForFrames();
    recorded.listenForClosure();

    recorded.delivery.deliver(PING);
    expect(recorded.order).toEqual(['ping']);
    recorded.delivery.end(ENDED);
    recorded.delivery.end(ENDED);
    expect(recorded.order).toEqual(['ping', 'closure:closed']);
  });

  it('holds frames and the closure, then delivers them in order outside onFrame', async () => {
    const recorded = new RecordedDelivery();
    recorded.delivery.deliver(PING);
    recorded.delivery.deliver(PONG);
    recorded.delivery.end(ENDED);

    // Closure first on purpose: the order of the subscriptions must not matter.
    recorded.listenForClosure();
    recorded.listenForFrames();
    expect(recorded.order).toEqual([]);
    await Promise.resolve();

    expect(recorded.order).toEqual(['ping', 'pong', 'closure:closed']);
  });

  it('queues a frame and a closure that arrive while held frames wait for their turn', async () => {
    const recorded = new RecordedDelivery();
    recorded.delivery.deliver(PING);
    recorded.listenForFrames();
    recorded.listenForClosure();
    recorded.delivery.deliver(PONG);
    recorded.delivery.end(ENDED);
    expect(recorded.order).toEqual([]);
    await Promise.resolve();

    expect(recorded.order).toEqual(['ping', 'pong', 'closure:closed']);
  });

  it('tells an owner that listens only for the closure at once, and drops what is held', async () => {
    const recorded = new RecordedDelivery();
    recorded.listenForClosure();
    recorded.delivery.deliver(PING);
    recorded.delivery.end(ENDED);
    expect(recorded.order).toEqual(['closure:closed']);

    recorded.listenForFrames();
    await Promise.resolve();
    expect(recorded.order).toEqual(['closure:closed']);
  });

  it('keeps the closure for a listener that comes after the held frames went out', async () => {
    const recorded = new RecordedDelivery();
    recorded.delivery.deliver(PING);
    recorded.delivery.end(ENDED);
    recorded.listenForFrames();
    await Promise.resolve();
    expect(recorded.order).toEqual(['ping']);

    recorded.listenForClosure();
    await Promise.resolve();
    expect(recorded.order).toEqual(['ping', 'closure:closed']);
  });

  it('delivers nothing once disposed', async () => {
    const recorded = new RecordedDelivery();
    recorded.delivery.deliver(PING);
    recorded.listenForFrames();
    recorded.listenForClosure();
    recorded.delivery.dispose();
    recorded.delivery.deliver(PONG);
    recorded.delivery.end(ENDED);
    await Promise.resolve();

    expect(recorded.order).toEqual([]);
  });

  it('stops the held frames, not the closure, when a listener discards them', async () => {
    const recorded = new RecordedDelivery();
    recorded.delivery.deliver(PING);
    recorded.delivery.deliver(PONG);
    recorded.delivery.end(ENDED);
    recorded.listenForFrames();
    recorded.delivery.onFrame(() => recorded.delivery.discardFrames());
    recorded.listenForClosure();
    await Promise.resolve();

    expect(recorded.order).toEqual(['ping', 'closure:closed']);
  });

  it('refuses a frame past the hold, but always holds one of any size', () => {
    const large: Frame = { type: 'req', id: 'r', method: 'a.b', params: 'x'.repeat(5000) };
    const delivery = new PortDelivery(4096);

    expect(delivery.deliver(large)).toBe(true);
    expect(delivery.deliver(PING)).toBe(false);
    expect(delivery.overflowReason).toMatch(/more than 4096 characters.*expected a frame listener/);
  });
});
