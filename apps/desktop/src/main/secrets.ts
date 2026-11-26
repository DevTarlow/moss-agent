/**
 * The Electron half of secret storage: the cipher.
 *
 * `@marimo/runtime`'s `FileSecretStore` owns the file format and the
 * three-valued read. All this file supplies is the encryption itself, which only
 * Electron has. There are two kinds of secret: a connector's credential and a
 * hosted model provider's API key. Both are files under `secrets/`, and both
 * are readable by the headless runner only when the person let that one be
 * stored plainly.
 */
import {safeStorage} from 'electron';

import {MODEL_PROVIDERS} from '@marimo/protocol';
import type {ModelProviderId} from '@marimo/protocol';
import {FileSecretStore, modelSecretFile} from '@marimo/runtime';
import type {AppPaths, SecretCipher} from '@marimo/runtime';

export const safeStorageCipher: SecretCipher = {
  available(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      // A keychain that throws is a keychain that is not there — on Linux, a
      // session with no D-Bus or no secret service.
      return false;
    }
  },
  encrypt: (value) => safeStorage.encryptString(value),
  decrypt: (payload) => safeStorage.decryptString(payload),
};

/** The store for one secret file, with the OS keychain behind it. */
export function secretStore(file: string, label: string): FileSecretStore {
  return new FileSecretStore(file, label, safeStorageCipher);
}

/**
 * The store for one hosted provider's API key.
 *
 * The path comes from the resolved paths rather than being composed here, so the
 * file this writes is the file the headless runner reads — invariant 16 rests on
 * both processes naming the same one. The label names the provider, because it
 * is what a refusal quotes back at the person: "the OpenAI API key could not be
 * decrypted" says which key to re-enter, and a bare "the API key" does not.
 */
export function modelSecretStore(
  paths: AppPaths,
  provider: ModelProviderId,
): FileSecretStore {
  return secretStore(
    modelSecretFile(paths, provider),
    `${MODEL_PROVIDERS[provider].label} API key`,
  );
}
