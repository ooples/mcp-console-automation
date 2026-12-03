import { createCipheriv } from 'crypto';
import {
  asBuffer,
  decryptFrame,
  encryptFrame,
} from '../../src/protocols/ipc-crypto.js';

/**
 * IPC frame encryption. It used crypto.createCipher, which Node 22 removed, so an
 * encrypted IPC session threw at its first message on Node 22.
 */
describe('IPC frame encryption', () => {
  const message = Buffer.from('{"type":"ping","payload":"hello"}', 'utf8');

  test.each(['aes-256-gcm', 'aes-256-cbc', 'chacha20-poly1305'] as const)(
    '%s round-trips with a passphrase or a 32-byte key',
    (algorithm) => {
      for (const key of ['correct horse battery staple', Buffer.alloc(32, 7)]) {
        const frame = encryptFrame(message, { algorithm, key });
        expect(frame.includes(message)).toBe(false);
        expect(decryptFrame(frame, { algorithm, key })).toEqual(message);
      }
    }
  );

  test('every frame gets a fresh IV', () => {
    const encryption = { key: 'k' };
    expect(encryptFrame(message, encryption)).not.toEqual(
      encryptFrame(message, encryption)
    );
  });

  test('a tampered or wrongly keyed AEAD frame is rejected', () => {
    const frame = encryptFrame(message, { key: 'right' });
    const tampered = Buffer.from(frame);
    tampered[tampered.length - 1] ^= 1;
    expect(() => decryptFrame(tampered, { key: 'right' })).toThrow();
    expect(() => decryptFrame(frame, { key: 'wrong' })).toThrow();
    expect(() => decryptFrame(Buffer.alloc(4), { key: 'right' })).toThrow(
      /shorter than its encryption header/
    );
  });

  test('the frame layout is iv | tag | ciphertext', () => {
    const key = Buffer.alloc(32, 1);
    const frame = encryptFrame(message, { algorithm: 'aes-256-gcm', key });
    const iv = frame.subarray(0, 12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(message), cipher.final()]);
    expect(frame.subarray(12, 28)).toEqual(cipher.getAuthTag());
    expect(frame.subarray(28)).toEqual(body);
  });

  test('a missing key or unknown algorithm fails loudly', () => {
    expect(() => encryptFrame(message, {})).toThrow(/needs a key/);
    expect(() =>
      encryptFrame(message, { algorithm: 'des' as never, key: 'k' })
    ).toThrow(/Unsupported/);
  });

  test('socket chunks become bytes', () => {
    expect(asBuffer('héllo')).toEqual(Buffer.from('héllo', 'utf8'));
    expect(asBuffer(new Uint8Array([1, 2]))).toEqual(Buffer.from([1, 2]));
    const buffer = Buffer.from([3]);
    expect(asBuffer(buffer)).toBe(buffer);
  });
});
