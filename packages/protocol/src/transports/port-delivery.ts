/**
 * What a port has for its owner: decoded frames, then at most one closure.
 *
 * A transport is live before anybody listens to it, and the peer sends its
 * `hello` as soon as the link opens. So a frame that arrives with no frame
 * listener waits here, and a closure waits behind the frames that preceded it.
 * Every port in the SDK delivers through this class, so a session created some
 * turns after its port sees the same stream whichever transport carries it.
 */

import { Listeners } from '../listeners';
import type { PortClosure } from '../port';
import type { Frame } from '../schemas/frames';

interface HeldFrame {
  readonly frame: Frame;
  readonly size: number;
}

/**
 * The listeners of one port and the queue in front of them. With a listener
 * attached and nothing held, `deliver` and `end` call it before they return.
 * Held items go out on a microtask, never inside `onFrame` or `onClosed`: a
 * subscriber may still be constructing.
 *
 * @example
 * const delivery = new PortDelivery(maxFrameBytes);
 * if (!delivery.deliver(frame)) refuse(delivery.overflowReason);
 * delivery.end({ kind: 'closed' });
 */
export class PortDelivery {
  readonly #frames = new Listeners<Frame>();
  readonly #closed = new Listeners<PortClosure>();
  readonly #maxHeldSize: number;
  #held: HeldFrame[] = [];
  #heldSize = 0;
  #closure: PortClosure | undefined;
  #ended = false;
  #flushScheduled = false;

  /**
   * `maxHeldSize` bounds what waits for a listener that may never come, in
   * characters of JSON. One frame may always wait, whatever its size: the
   * decoder has already bounded it.
   */
  constructor(maxHeldSize: number) {
    this.#maxHeldSize = maxHeldSize;
  }

  /** Why a port whose `deliver` returned false has to close. */
  get overflowReason(): string {
    return `nobody listens for frames and more than ${this.#maxHeldSize} characters of them are waiting; expected a frame listener`;
  }

  onFrame(listener: (frame: Frame) => void): () => void {
    const detach = this.#frames.add(listener);
    this.#scheduleFlush();
    return detach;
  }

  onClosed(listener: (closure: PortClosure) => void): () => void {
    const detach = this.#closed.add(listener);
    this.#scheduleFlush();
    return detach;
  }

  /**
   * Emits one frame, or holds it until someone listens. Once a frame is
   * waiting every later one queues behind it. False means the frame was
   * refused because too much is already waiting, and the port must close.
   */
  deliver(frame: Frame): boolean {
    if (this.#ended) return true;
    if (this.#frames.size > 0 && this.#held.length === 0) {
      this.#frames.emit(frame);
      return true;
    }
    const size = JSON.stringify(frame).length;
    const isOverflow = this.#held.length > 0 && this.#heldSize + size > this.#maxHeldSize;
    if (isOverflow && this.#frames.size === 0) return false;
    this.#held.push({ frame, size });
    this.#heldSize += size;
    this.#scheduleFlush();
    return true;
  }

  /** The port ended without its owner asking. Only the first closure counts. */
  end(closure: PortClosure): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#closure = closure;
    this.#reportClosure();
  }

  /** The owner closed an open port: nothing reaches it from here on. */
  dispose(): void {
    this.#ended = true;
    this.discardFrames();
    this.#frames.clear();
    this.#closed.clear();
  }

  /**
   * Drops the frames still waiting, for an owner that closes a port the peer
   * had already ended. The closure is not the owner's doing and still reports.
   */
  discardFrames(): void {
    this.#held = [];
    this.#heldSize = 0;
  }

  #scheduleFlush(): void {
    const canDeliver = this.#held.length > 0 && this.#frames.size > 0;
    const canReport = this.#closure !== undefined && this.#closed.size > 0;
    if (this.#flushScheduled || !(canDeliver || canReport)) return;
    this.#flushScheduled = true;
    queueMicrotask(() => {
      this.#flushScheduled = false;
      try {
        while (this.#frames.size > 0) {
          const next = this.#held.shift();
          if (next === undefined) break;
          this.#heldSize -= next.size;
          this.#frames.emit(next.frame);
        }
        this.#reportClosure();
      } finally {
        // A listener that throws must not strand what waits behind its frame.
        this.#scheduleFlush();
      }
    });
  }

  /**
   * Reports the closure unless frames are on their way to a listener first.
   * An owner that listens only for the closure is told without waiting for a
   * frame listener it may never add, so the held frames are dropped then.
   */
  #reportClosure(): void {
    const closure = this.#closure;
    if (closure === undefined || this.#closed.size === 0) return;
    if (this.#held.length > 0 && this.#frames.size > 0) return;
    this.#closure = undefined;
    this.discardFrames();
    this.#frames.clear();
    try {
      this.#closed.emitAll(closure);
    } finally {
      this.#closed.clear();
    }
  }
}
