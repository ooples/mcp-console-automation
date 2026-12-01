import { createHmac } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  openSync,
  unlinkSync,
  mkdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * How an SSH connection treats the server's host key, matching OpenSSH's StrictHostKeyChecking:
 * - `true`: the key must already be in known_hosts.
 * - `'accept-new'` (default): an unknown host is trusted and recorded on first use; a host whose
 *   recorded key differs is refused.
 * - `false`: any key is accepted. Only for throwaway hosts; this allows interception.
 */
export type HostKeyPolicy = boolean | 'accept-new';

export const DEFAULT_HOST_KEY_POLICY: HostKeyPolicy = 'accept-new';

export type HostKeyStatus = 'match' | 'mismatch' | 'unknown';

export function defaultKnownHostsFile(): string {
  return join(homedir(), '.ssh', 'known_hosts');
}

/**
 * The policy a caller sent, checked at run time. The MCP handlers pass client arguments through
 * untyped, so a string such as "true" would otherwise reach the ssh2 path as 'accept-new' (a
 * silent downgrade) and the native path as 'yes'. Anything but the three policies is refused.
 */
export function normalizeHostKeyPolicy(value: unknown): HostKeyPolicy {
  if (value === undefined) return DEFAULT_HOST_KEY_POLICY;
  if (value === true || value === false || value === 'accept-new') return value;
  throw new Error(
    `Invalid strictHostKeyChecking: ${JSON.stringify(value)} (expected true, false or 'accept-new')`
  );
}

/** A known_hosts path as OpenSSH reads it: a leading `~` is the home directory. */
export function expandKnownHostsPath(file: string): string {
  if (file === '~') return homedir();
  if (file.startsWith('~/') || file.startsWith('~\\'))
    return join(homedir(), file.slice(2));
  return file;
}

/** The name OpenSSH records a host under: `host` on port 22, `[host]:port` otherwise. */
export function knownHostsName(host: string, port = 22): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

/** The OpenSSH StrictHostKeyChecking value for a policy. */
export function openSshStrictHostKeyChecking(policy: unknown): string {
  const checked = normalizeHostKeyPolicy(policy);
  if (checked === 'accept-new') return 'accept-new';
  return checked ? 'yes' : 'no';
}

/** OpenSSH splits option values again even when supplied as one argv element. */
export function openSshKnownHostsFile(file: string): string {
  if (/[\r\n\0]/.test(file)) throw new Error('Invalid known_hosts file path');
  const path = process.platform === 'win32' ? file.replace(/\\/g, '/') : file;
  return `UserKnownHostsFile="${path.replace(/["\\]/g, '\\$&')}"`;
}

/** Reads the key type from an SSH wire-format public key blob (uint32 length + name). */
export function keyTypeOfBlob(blob: Buffer): string {
  if (blob.length < 4) return '';
  const length = blob.readUInt32BE(0);
  if (length > blob.length - 4) return '';
  return blob.subarray(4, 4 + length).toString('ascii');
}

function hostPatternMatches(pattern: string, name: string): boolean {
  // Hashed entry: |1|base64(salt)|base64(HMAC-SHA1(salt, name))
  if (pattern.startsWith('|1|')) {
    const [, , salt, hash] = pattern.split('|');
    if (!salt || !hash) return false;
    const digest = createHmac('sha1', Buffer.from(salt, 'base64'))
      .update(name.toLowerCase())
      .digest('base64');
    return digest === hash;
  }
  const escaped = Array.from(pattern.toLowerCase(), (ch) => {
    if (ch === '*') return '.*';
    if (ch === '?') return '.';
    return /[a-z0-9_-]/.test(ch) ? ch : '\\' + ch;
  }).join('');
  return new RegExp('^' + escaped + '$').test(name.toLowerCase());
}

/**
 * Compares a presented host key with known_hosts. A known host must present one of its recorded keys.
 * A key marked `@revoked` for the host is a mismatch.
 */
export function checkHostKey(
  contents: string,
  host: string,
  port: number,
  keyType: string,
  keyBase64: string
): HostKeyStatus {
  const name = knownHostsName(host, port);
  let knownHost = false;
  let matched = false;
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    let marker = '';
    if (fields[0].startsWith('@')) marker = fields.shift()!;
    if (fields.length < 3) continue;
    const [patterns, type, key] = fields;
    const negated = patterns
      .split(',')
      .some((p) => p.startsWith('!') && hostPatternMatches(p.slice(1), name));
    if (
      negated ||
      !patterns.split(',').some((p) => hostPatternMatches(p, name))
    )
      continue;
    if (marker === '@revoked') {
      if (type === keyType && key === keyBase64) return 'mismatch';
      continue;
    }
    knownHost = true;
    if (!marker && type === keyType && key === keyBase64) matched = true;
  }
  if (matched) return 'match';
  return knownHost ? 'mismatch' : 'unknown';
}

/**
 * The host key algorithms to offer first for a host, from the key types recorded for it, as
 * OpenSSH orders HostKeyAlgorithms. ssh2 otherwise negotiates its own first choice (ssh-ed25519),
 * and a host recorded only with another type would be refused as a changed key. A recorded
 * `ssh-rsa` key is offered as rsa-sha2-512, rsa-sha2-256 and ssh-rsa (the same key).
 */
export function recordedHostKeyAlgorithms(options: {
  host: string;
  port?: number;
  knownHostsFile?: string;
}): string[] {
  let contents: string;
  try {
    contents = readFileSync(
      expandKnownHostsPath(options.knownHostsFile ?? defaultKnownHostsFile()),
      'utf8'
    );
  } catch {
    return [];
  }
  const name = knownHostsName(options.host, options.port ?? 22);
  const types: string[] = [];
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields[0].startsWith('@')) continue;
    if (fields.length < 3) continue;
    const [patterns, type] = fields;
    const list = patterns.split(',');
    if (
      list.some(
        (p) => p.startsWith('!') && hostPatternMatches(p.slice(1), name)
      )
    )
      continue;
    if (!list.some((p) => hostPatternMatches(p, name))) continue;
    const offered =
      type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [type];
    for (const t of offered) if (!types.includes(t)) types.push(t);
  }
  return types;
}

const LOCK_WAIT_MS = 2000;
const STALE_LOCK_MS = 10000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Takes the first-use lock, waiting up to LOCK_WAIT_MS for another process to finish. A lock older
 * than STALE_LOCK_MS was left by a process that died mid-write and is removed.
 */
function acquireLock(lock: string): number {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return openSync(lock, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        continue; // Removed by its owner in the meantime.
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `the first-use lock ${lock} is held by another process; if none is running, delete it`
        );
      }
      sleepSync(50);
    }
  }
}

/**
 * Decides whether to accept a host key under a policy, recording it in known_hosts when the
 * policy is `'accept-new'` and the host is new. Returns the reason when the key is refused.
 */
export function verifyHostKey(options: {
  host: string;
  port?: number;
  keyBlob: Buffer;
  policy?: HostKeyPolicy;
  knownHostsFile?: string;
}): { accepted: boolean; status: HostKeyStatus; reason?: string } {
  let policy: HostKeyPolicy;
  try {
    policy = normalizeHostKeyPolicy(options.policy);
  } catch (error) {
    return {
      accepted: false,
      status: 'unknown',
      reason: (error as Error).message,
    };
  }
  const port = options.port ?? 22;
  const file = expandKnownHostsPath(
    options.knownHostsFile ?? defaultKnownHostsFile()
  );
  const keyType = keyTypeOfBlob(options.keyBlob);
  const keyBase64 = options.keyBlob.toString('base64');
  if (policy === false) return { accepted: true, status: 'unknown' };
  if (
    !/^[a-zA-Z0-9_.:%-]+$/.test(options.host) ||
    !/^[a-zA-Z0-9@._+-]+$/.test(keyType)
  ) {
    return {
      accepted: false,
      status: 'unknown',
      reason: 'Invalid host name or SSH public key type',
    };
  }
  const readContents = (): string => {
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  };
  try {
    const contents = readContents();
    const status = checkHostKey(
      contents,
      options.host,
      port,
      keyType,
      keyBase64
    );

    if (status === 'match') return { accepted: true, status };
    const name = knownHostsName(options.host, port);
    if (status === 'mismatch') {
      return {
        accepted: false,
        status,
        reason: `The ${keyType} host key for ${name} does not match the one recorded in ${file}. The server's key changed, or the connection is being intercepted. Verify the replacement fingerprint with the server administrator before updating the entry for ${name} in ${file}.`,
      };
    }
    if (policy === true) {
      return {
        accepted: false,
        status,
        reason: `${name} is not in ${file} and strictHostKeyChecking is true. Verify the host fingerprint with the server administrator and add the trusted public key to ${file}.`,
      };
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Serialize first-use decisions between server processes sharing this file.
    const lock = file + '.mcp-lock';
    const fd = acquireLock(lock);
    try {
      const latest = readContents();
      const current = checkHostKey(
        latest,
        options.host,
        port,
        keyType,
        keyBase64
      );
      if (current !== 'unknown')
        return {
          accepted: current === 'match',
          status: current,
          reason:
            current === 'mismatch'
              ? 'Host key changed while recording trust'
              : undefined,
        };
      const prefix = latest.length > 0 && !latest.endsWith('\n') ? '\n' : '';
      appendFileSync(file, `${prefix}${name} ${keyType} ${keyBase64}\n`, {
        mode: 0o600,
      });
      return { accepted: true, status };
    } finally {
      // A failed cleanup must not turn a recorded, accepted key into a refusal.
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      try {
        unlinkSync(lock);
      } catch {
        /* removed as stale by another process */
      }
    }
  } catch (error) {
    return {
      accepted: false,
      status: 'unknown',
      reason:
        'Cannot verify host key using ' +
        file +
        ': ' +
        (error as Error).message,
    };
  }
}
