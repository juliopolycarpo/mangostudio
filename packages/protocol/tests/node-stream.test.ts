import { describe, expect, it } from 'bun:test';
import { PassThrough } from 'node:stream';

import type { PortClosure } from '../src/port';
import { createStreamPort } from '../src/transports/node-stream';

const PING = '{"type":"ping"}\n';
const PONG = '{"type":"pong"}\n';

/** A port over two pipes, recording what it delivers. */
function openPort() {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const handle = createStreamPort(readable, writable);
  const closures: PortClosure[] = [];
  const order: string[] = [];
  handle.port.onFrame((frame) => order.push(frame.type));
  handle.port.onClosed((closure) => {
    closures.push(closure);
    order.push(`closure:${closure.kind}`);
  });
  return {
    handle,
    closures,
    order,
    /** Emits one chunk the way a pipe does: synchronously, from its own callback. */
    emitData(text: string): void {
      readable.emit('data', Buffer.from(text));
    },
    emitEnd(): void {
      readable.emit('end');
    },
    emitWriteError(message: string): void {
      writable.emit('error', new Error(message));
    },
    /** The child's stdin is gone: the stream reports itself no longer writable. */
    destroyWritable(): void {
      writable.destroy();
    },
  };
}

describe('createStreamPort read delivery', () => {
  it('reports a send on a dead stdin behind the frames that arrived first', () => {
    const port = openPort();

    port.emitData(PING);
    port.destroyWritable();

    expect(() => port.handle.port.send({ type: 'pong' })).toThrow(/state "failed"/);
    expect(port.order).toEqual(['ping', 'closure:closed']);
    expect(port.closures).toEqual([
      { kind: 'closed', reason: expect.stringContaining('the stream is not writable') },
    ]);
  });

  it('keeps chunks and the end of the stream in arrival order', () => {
    const port = openPort();

    port.emitData(PING);
    port.emitData(PONG);
    port.emitEnd();

    expect(port.order).toEqual(['ping', 'pong', 'closure:closed']);
  });

  it('delivers frames that arrived before a write error ahead of the closure', () => {
    const port = openPort();

    port.emitData(PING);
    port.emitWriteError('write EPIPE');

    expect(port.order).toEqual(['ping', 'closure:closed']);
    expect(port.closures).toEqual([{ kind: 'closed', reason: 'write EPIPE' }]);
  });

  it('delivers frames that arrived before a failure the transport reports ahead of the closure', () => {
    const port = openPort();

    port.emitData(PING);
    port.handle.failed(new Error('kill EPERM'));

    expect(port.order).toEqual(['ping', 'closure:closed']);
    expect(port.closures).toEqual([{ kind: 'closed', reason: 'kill EPERM' }]);
  });
});
