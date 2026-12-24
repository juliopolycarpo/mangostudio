import { describe, expect, it } from 'bun:test';

import { CLOSE_CODES } from '../src/close';
import { CodecError } from '../src/errors';
import type { PortClosure } from '../src/port';
import { CLOSE_REASON_MAX_LENGTH } from '../src/schemas/common';
import type { Frame } from '../src/schemas/frames';
import { type ByteSink, createNdjsonPort } from '../src/transports/ndjson-port';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Collects everything a port writes, and can break the way a closed pipe does. */
class FakeByteSink implements ByteSink {
  readonly chunks: string[] = [];
  ended = false;
  failWith: Error | undefined;

  write(bytes: Uint8Array): void {
    if (this.failWith !== undefined) throw this.failWith;
    this.chunks.push(decoder.decode(bytes));
  }

  end(): void {
    this.ended = true;
  }

  /** Every complete line the port wrote, terminators removed. */
  get lines(): string[] {
    return this.chunks
      .join('')
      .split('\n')
      .filter((line) => line.length > 0);
  }
}

describe('NDJSON port', () => {
  it('round-trips frames through the sink and the decoder', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink });
    const received: Frame[] = [];
    handle.port.onFrame((frame) => received.push(frame));

    handle.port.send({ type: 'req', id: 'r-1', method: 'test.echo', params: { text: 'hé' } });
    expect(sink.chunks.join('')).toBe(
      '{"type":"req","id":"r-1","method":"test.echo","params":{"text":"hé"}}\n'
    );

    handle.feed(encoder.encode('{"type":"ping"}\n{"type":'));
    handle.feed(encoder.encode('"pong"}\n'));
    expect(received).toEqual([{ type: 'ping' }, { type: 'pong' }]);
  });

  it('keeps the close code when the reason will not fit the frame limit', () => {
    // The reason is capped by characters, but JSON escapes one NUL into six
    // bytes, so a schema-valid reason can still outgrow a lowered limit. The
    // code is what the peer needs: dropping the whole record for the sake of
    // its reason would leave a refused peer reading a plain release.
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink, maxFrameBytes: 4096 });

    handle.port.close(CLOSE_CODES.PROTOCOL_ERROR, '\0'.repeat(CLOSE_REASON_MAX_LENGTH));

    expect(sink.lines).toEqual(['{"type":"close","code":4400}']);
    expect(sink.ended).toBe(true);
  });

  it('exposes the frame limit it decodes under', () => {
    expect(createNdjsonPort({ sink: new FakeByteSink() }).port.maxFrameBytes).toBe(
      16 * 1024 * 1024
    );
    expect(
      createNdjsonPort({ sink: new FakeByteSink(), maxFrameBytes: 4096 }).port.maxFrameBytes
    ).toBe(4096);
  });

  it('refuses an oversized line with close 4400 and a protocol-error closure', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink, maxFrameBytes: 4096 });
    const closures: PortClosure[] = [];
    handle.port.onClosed((closure) => closures.push(closure));

    handle.feed(
      encoder.encode(`{"type":"req","id":"r","method":"a.b","params":"${'x'.repeat(5000)}`)
    );

    expect(closures).toHaveLength(1);
    const closure = closures[0];
    expect(closure?.kind).toBe('protocol-error');
    expect(closure?.code).toBe(CLOSE_CODES.PROTOCOL_ERROR);
    expect(closure?.kind === 'protocol-error' && closure.error).toBeInstanceOf(CodecError);
    expect(closure?.kind === 'protocol-error' && closure.error.kind).toBe('too-large');
    expect(sink.lines).toHaveLength(1);
    const written: unknown = JSON.parse(sink.lines[0] ?? 'null');
    expect(written).toMatchObject({ type: 'close', code: CLOSE_CODES.PROTOCOL_ERROR });
    expect(sink.ended).toBe(true);
  });

  it('refuses a hello nobody can read with close 4426', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink });
    const closures: PortClosure[] = [];
    handle.port.onClosed((closure) => closures.push(closure));

    handle.feed(encoder.encode('{"type":"hello","protocolVersion":"1.0.1"}\n'));

    expect(closures[0]?.code).toBe(CLOSE_CODES.PROTOCOL_MISMATCH);
    expect(JSON.parse(sink.lines[0] ?? 'null')).toMatchObject({
      type: 'close',
      code: CLOSE_CODES.PROTOCOL_MISMATCH,
    });
  });

  it('delivers nothing after a refusal', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink });
    const received: Frame[] = [];
    handle.port.onFrame((frame) => received.push(frame));

    handle.feed(encoder.encode('{"type":"ping"}\nnot json\n{"type":"pong"}\n'));
    handle.feed(encoder.encode('{"type":"ping"}\n'));

    expect(received).toEqual([{ type: 'ping' }]);
  });

  it('delivers a peer close frame as a frame and leaves close semantics to the session', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink });
    const received: Frame[] = [];
    const closures: PortClosure[] = [];
    handle.port.onFrame((frame) => received.push(frame));
    handle.port.onClosed((closure) => closures.push(closure));

    handle.feed(encoder.encode('{"type":"close","code":4409,"reason":"superseded"}\n'));

    expect(received).toEqual([{ type: 'close', code: 4409, reason: 'superseded' }]);
    expect(closures).toEqual([]);
    expect(sink.ended).toBe(false);
  });

  it('reports end of file once, and ignores a second one', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink });
    const closures: PortClosure[] = [];
    handle.port.onClosed((closure) => closures.push(closure));

    handle.eof();
    handle.eof();
    handle.failed(new Error('too late'));

    expect(closures).toEqual([{ kind: 'closed' }]);
    expect(sink.ended).toBe(true);
  });

  it('reports a broken sink as closed rather than crashing the caller', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink });
    const closures: PortClosure[] = [];
    handle.port.onClosed((closure) => closures.push(closure));
    sink.failWith = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

    expect(() => handle.port.send({ type: 'ping' })).toThrow(/state "failed" \(write EPIPE\)/);
    // The message is what tells a broken pipe apart from a peer that left.
    expect(closures).toEqual([{ kind: 'closed', reason: 'write EPIPE' }]);
  });

  it('fails a broken sink behind queued input when the transport supplies afterQueuedInput', () => {
    const sink = new FakeByteSink();
    const queued: Array<() => void> = [];
    const handle = createNdjsonPort({ sink, afterQueuedInput: (event) => queued.push(event) });
    const closures: PortClosure[] = [];
    handle.port.onClosed((closure) => closures.push(closure));
    sink.failWith = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

    // The refusal names the failure even though the port has not reported it.
    expect(() => handle.port.send({ type: 'ping' })).toThrow(
      /cannot write \(write EPIPE\).*closes once frames already received are delivered/
    );
    expect(closures).toEqual([]);
    expect(queued).toHaveLength(1);
    // A second refused send does not queue a second failure.
    expect(() => handle.port.send({ type: 'ping' })).toThrow(/cannot write/);
    expect(queued).toHaveLength(1);

    queued[0]?.();
    expect(closures).toEqual([{ kind: 'closed', reason: 'write EPIPE' }]);
    expect(sink.ended).toBe(true);
  });

  it('writes a close frame, ends the sink, and never reports its own close', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink });
    const closures: PortClosure[] = [];
    handle.port.onClosed((closure) => closures.push(closure));

    handle.port.close(CLOSE_CODES.SUPERSEDED, 'superseded');
    handle.port.close(CLOSE_CODES.RELEASED);

    expect(sink.lines).toEqual(['{"type":"close","code":4409,"reason":"superseded"}']);
    expect(sink.ended).toBe(true);
    expect(closures).toEqual([]);
  });

  it('truncates a close reason to the length the wire accepts', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink });

    handle.port.close(CLOSE_CODES.INTERNAL, 'x'.repeat(2000));

    const frame = JSON.parse(sink.lines[0] ?? 'null') as { reason: string };
    expect(frame.reason).toHaveLength(1024);
    expect(sink.ended).toBe(true);
  });

  it('throws on send after close, naming the state it is in', () => {
    const handle = createNdjsonPort({ sink: new FakeByteSink() });
    handle.port.close(CLOSE_CODES.RELEASED, 'done');

    expect(() => handle.port.send({ type: 'ping' })).toThrow(
      /state "closed" \(closed by this side with 4000\); expected state "open"/
    );
  });

  it('throws on send after end of file, naming the state it is in', () => {
    const handle = createNdjsonPort({ sink: new FakeByteSink() });
    handle.eof();

    expect(() => handle.port.send({ type: 'ping' })).toThrow(/state "ended"/);
  });

  it('refuses to send a frame past its own limit', () => {
    const handle = createNdjsonPort({ sink: new FakeByteSink(), maxFrameBytes: 4096 });

    expect(() =>
      handle.port.send({ type: 'req', id: 'r', method: 'a.b', params: 'x'.repeat(5000) })
    ).toThrow(CodecError);
  });
});

describe('NDJSON port before anyone listens', () => {
  const HELLO =
    '{"type":"hello","protocol":{"major":1,"minor":0},"peer":{"name":"early","version":"0","role":"tool"},"capabilities":{}}\n';

  it('holds an early hello, the frames behind it and the closure, in order', async () => {
    const handle = createNdjsonPort({ sink: new FakeByteSink() });
    handle.feed(encoder.encode(`${HELLO}{"type":"ping"}\n`));
    handle.eof();
    await Promise.resolve();

    const order: string[] = [];
    handle.port.onClosed((closure) => order.push(`closure:${closure.kind}`));
    handle.port.onFrame((frame) => order.push(frame.type));
    await Promise.resolve();

    expect(order).toEqual(['hello', 'ping', 'closure:closed']);
  });

  it('keeps the frames that came before a refused line', async () => {
    const handle = createNdjsonPort({ sink: new FakeByteSink() });
    handle.feed(encoder.encode('{"type":"ping"}\nnot json\n'));

    const order: string[] = [];
    handle.port.onFrame((frame) => order.push(frame.type));
    handle.port.onClosed((closure) => order.push(`${closure.kind}:${closure.code}`));
    await Promise.resolve();

    expect(order).toEqual(['ping', 'protocol-error:4400']);
  });

  it('does not count the transport observers as the owner listening', async () => {
    const handle = createNdjsonPort({ sink: new FakeByteSink() });
    const observed: string[] = [];
    handle.observeFrames((frame) => observed.push(frame.type));
    handle.observeClosure((closure) => observed.push(`closure:${closure.kind}`));
    handle.feed(encoder.encode('{"type":"ping"}\n'));
    handle.eof();
    expect(observed).toEqual(['ping', 'closure:closed']);

    const owned: string[] = [];
    handle.port.onFrame((frame) => owned.push(frame.type));
    handle.port.onClosed((closure) => owned.push(`closure:${closure.kind}`));
    await Promise.resolve();
    expect(owned).toEqual(['ping', 'closure:closed']);
  });

  it('closes with 4400 when more than one frame limit waits for a listener', () => {
    const sink = new FakeByteSink();
    const handle = createNdjsonPort({ sink, maxFrameBytes: 4096 });
    const closures: PortClosure[] = [];
    handle.observeClosure((closure) => closures.push(closure));

    handle.feed(encoder.encode('{"type":"ping"}\n'.repeat(300)));

    expect(closures).toHaveLength(1);
    expect(closures[0]).toMatchObject({ kind: 'closed', code: CLOSE_CODES.PROTOCOL_ERROR });
    expect(sink.lines).toHaveLength(1);
    expect(sink.ended).toBe(true);
  });
});

it('transport termination notifies its owner once and keeps the farewell code', () => {
  const sink = new FakeByteSink();
  const handle = createNdjsonPort({ sink });
  const closures: PortClosure[] = [];
  handle.port.onClosed((closure) => closures.push(closure));
  handle.terminate(CLOSE_CODES.PROTOCOL_ERROR, 'hello deadline');
  handle.eof();
  handle.failed(new Error('late socket close'));
  handle.terminate(CLOSE_CODES.PROTOCOL_ERROR, 'again');
  expect(closures).toEqual([{ kind: 'closed', code: 4400, reason: 'hello deadline' }]);
  expect(sink.lines).toEqual(['{"type":"close","code":4400,"reason":"hello deadline"}']);
  expect(sink.ended).toBe(true);
});
