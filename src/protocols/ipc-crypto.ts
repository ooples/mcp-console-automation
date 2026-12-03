import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  type CipherGCM,
  type DecipherGCM,
} from 'crypto';

/**
 * IPC frame encryption.
 *
 * This replaces crypto.createCipher/createDecipher. Node 22 removed both, so on Node 22
 * an encrypted IPC session threw at its first message. They also derived the key with
 * one MD5 round and used a fixed IV.
 *
 * Each frame now gets a fresh random IV, and the frame layout is
 * `iv | authTag (AEAD only) | ciphertext`. A key of exactly 32 bytes is used as is. Any
 * other key (a passphrase) is hashed to 32 bytes with SHA-256, the key length of every
 * supported algorithm. A configured `iv` is ignored: reusing one IV across frames
 * breaks GCM and ChaCha20-Poly1305.
 */
export type IpcCipher = 'aes-256-gcm' | 'aes-256-cbc' | 'chacha20-poly1305';

export interface IpcEncryption {
  algorithm?: IpcCipher;
  key?: string | Buffer;
}

const IV_BYTES: Record<IpcCipher, number> = {
  'aes-256-gcm': 12,
  'chacha20-poly1305': 12,
  'aes-256-cbc': 16,
};
const TAG_BYTES = 16;

function settings(encryption: IpcEncryption): {
  algorithm: IpcCipher;
  key: Buffer;
  aead: boolean;
} {
  const algorithm = encryption.algorithm ?? 'aes-256-gcm';
  if (!(algorithm in IV_BYTES))
    throw new Error(`Unsupported IPC encryption algorithm: ${algorithm}`);
  if (encryption.key === undefined || encryption.key.length === 0)
    throw new Error('IPC encryption needs a key');
  const raw = Buffer.isBuffer(encryption.key)
    ? encryption.key
    : Buffer.from(encryption.key, 'utf8');
  const key =
    raw.length === 32 ? raw : createHash('sha256').update(raw).digest();
  return { algorithm, key, aead: algorithm !== 'aes-256-cbc' };
}

export function encryptFrame(data: Buffer, encryption: IpcEncryption): Buffer {
  const { algorithm, key, aead } = settings(encryption);
  const iv = randomBytes(IV_BYTES[algorithm]);
  const cipher = aead
    ? (createCipheriv(algorithm, key, iv, {
        authTagLength: TAG_BYTES,
      } as never) as unknown as CipherGCM)
    : createCipheriv(algorithm, key, iv);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = aead ? (cipher as CipherGCM).getAuthTag() : Buffer.alloc(0);
  return Buffer.concat([iv, tag, body]);
}

export function decryptFrame(frame: Buffer, encryption: IpcEncryption): Buffer {
  const { algorithm, key, aead } = settings(encryption);
  const ivBytes = IV_BYTES[algorithm];
  const tagBytes = aead ? TAG_BYTES : 0;
  if (frame.length < ivBytes + tagBytes)
    throw new Error('IPC frame is shorter than its encryption header');
  const iv = frame.subarray(0, ivBytes);
  const tag = frame.subarray(ivBytes, ivBytes + tagBytes);
  const body = frame.subarray(ivBytes + tagBytes);
  const decipher = aead
    ? (createDecipheriv(algorithm, key, iv, {
        authTagLength: TAG_BYTES,
      } as never) as unknown as DecipherGCM)
    : createDecipheriv(algorithm, key, iv);
  if (aead) (decipher as DecipherGCM).setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/** A socket 'data' chunk is a Buffer unless an encoding was set; frames are handled as bytes. */
export function asBuffer(chunk: string | Buffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  return typeof chunk === 'string'
    ? Buffer.from(chunk, 'utf8')
    : Buffer.from(chunk);
}
