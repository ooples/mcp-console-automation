import { IPCProtocol } from '../../src/protocols/IPCProtocol.js';

/**
 * Fixed-length framing with encryption, through the protocol's own pipeline:
 * serialize (encrypt) -> frame -> receive buffer -> extract -> deserialize
 * (decrypt). Frames used to be zero-padded or silently truncated, which an
 * encrypted payload cannot survive.
 */
type Pipeline = {
  serializeMessage(message: object): Promise<Buffer>;
  frameMessage(data: Buffer): Promise<Buffer>;
  extractMessages(): Promise<Buffer[]>;
  deserializeMessage(data: Buffer): Promise<{ payload: unknown }>;
  messageBuffer: Buffer;
};

const FRAME = 1024;

function protocol(algorithm: 'aes-256-gcm' | 'aes-256-cbc'): Pipeline {
  return new IPCProtocol({
    path: '/tmp/unused.sock',
    messageFraming: {
      protocol: 'fixed_length',
      maxMessageSize: FRAME,
      encryption: { algorithm, key: 'shared secret' },
    },
  } as never) as unknown as Pipeline;
}

const message = (payload: string) => ({
  id: 'm1',
  type: 'command',
  timestamp: new Date(0),
  payload,
});

describe('fixed-length IPC frames with encryption', () => {
  test.each(['aes-256-gcm', 'aes-256-cbc'] as const)(
    '%s: the largest message that fits round-trips, and one byte more is rejected, not truncated',
    async (algorithm) => {
      const sender = protocol(algorithm);
      const receiver = protocol(algorithm);
      // Grow the payload to the largest encrypted size that still fits the frame.
      let payload = '';
      let fits = '';
      for (let size = 0; size < FRAME; size += 1) {
        payload = 'x'.repeat(size);
        const sealed = await sender.serializeMessage(message(payload));
        if (sealed.length > FRAME - 4) break;
        fits = payload;
      }
      const frame = await sender.frameMessage(
        await sender.serializeMessage(message(fits))
      );
      expect(frame.length).toBe(FRAME);
      receiver.messageBuffer = Buffer.concat([frame, frame]);
      const received = await receiver.extractMessages();
      expect(received).toHaveLength(2);
      for (const data of received) {
        expect((await receiver.deserializeMessage(data)).payload).toBe(fits);
      }
      expect(receiver.messageBuffer.length).toBe(0);
      await expect(
        sender.frameMessage(await sender.serializeMessage(message(payload)))
      ).rejects.toThrow(/exceeds the fixed frame payload/);
    }
  );

  test('a frame whose length field is corrupt is dropped, and the next frame still reads', async () => {
    const sender = protocol('aes-256-gcm');
    const receiver = protocol('aes-256-gcm');
    const good = await sender.frameMessage(
      await sender.serializeMessage(message('hello'))
    );
    const bad = Buffer.from(good);
    bad.writeUInt32BE(FRAME * 2, 0);
    receiver.messageBuffer = Buffer.concat([bad, good]);
    const received = await receiver.extractMessages();
    expect(received).toHaveLength(1);
    expect((await receiver.deserializeMessage(received[0])).payload).toBe(
      'hello'
    );
  });
});
