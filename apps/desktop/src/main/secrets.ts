/**
 * Secret storage for optional endpoint API keys and channel bot tokens.
 *
 * Raw secrets are never written to `settings.json`, logs, or prompts. A secret
 * reference is either:
 * - `env:VAR_NAME`: reads `process.env[VAR_NAME]` at request time.
 * - `keychain:<key>`: encrypted using Electron's OS-backed `safeStorage` and stored
 *   as base64 ciphertext in `<userData>/secrets.enc.json` (mode 0600).
 *
 * If OS keychain encryption is unavailable on this machine, saving a keychain
 * secret is refused cleanly with a message telling the person to use `env:VAR_NAME`.
 */
import {chmod, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

import {safeStorage} from 'electron';

export class SecretVault {
  private readonly filePath: string;
  private readonly root: string;

  constructor(userDataDir: string) {
    this.root = userDataDir;
    this.filePath = join(userDataDir, 'secrets.enc.json');
  }

  /** Resolves an `env:...` or `keychain:...` reference, or returns `undefined`. */
  async resolve(ref: string | undefined): Promise<string | undefined> {
    if (ref === undefined || ref.trim().length === 0) {
      return undefined;
    }
    const trimmed = ref.trim();
    if (trimmed.startsWith('env:')) {
      const name = trimmed.slice('env:'.length).trim();
      if (name.length === 0) {
        return undefined;
      }
      const value = process.env[name];
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    }
    if (trimmed.startsWith('keychain:')) {
      const key = trimmed.slice('keychain:'.length).trim();
      if (key.length === 0 || !safeStorage.isEncryptionAvailable()) {
        return undefined;
      }
      const map = await this.readMap();
      const encoded = map[key];
      if (typeof encoded !== 'string' || encoded.length === 0) {
        return undefined;
      }
      try {
        return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /** Encrypts and stores a secret under `keychain:<key>`, returning its ref string. */
  async set(key: string, plaintext: string): Promise<string> {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error(
        'OS keychain encryption is not available on this machine. Reference an environment variable as env:MY_API_KEY instead.',
      );
    }
    const map = await this.readMap();
    map[key] = safeStorage.encryptString(plaintext).toString('base64');
    await mkdir(this.root, {recursive: true});
    await writeFile(this.filePath, `${JSON.stringify(map, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(this.filePath, 0o600).catch(() => undefined);
    return `keychain:${key}`;
  }

  async delete(key: string): Promise<void> {
    const map = await this.readMap();
    if (!(key in map)) {
      return;
    }
    delete map[key];
    await mkdir(this.root, {recursive: true});
    await writeFile(this.filePath, `${JSON.stringify(map, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  private async readMap(): Promise<Record<string, string>> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, string>;
      }
      return {};
    } catch {
      return {};
    }
  }
}
