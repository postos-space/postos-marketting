import crypto from 'node:crypto';
import { decryptToken, encryptToken } from '../../src/common/crypto/crypto.pure.js';

describe('Crypto Pure Functions', () => {
  const key32 = crypto.randomBytes(32);
  const version = 1;
  const keys = new Map<number, Buffer>([[version, key32]]);

  it('encrypts and decrypts text round-trip using AES-256-GCM', () => {
    const plain = 'AQED_my_super_secret_linkedin_token_12345!@#';
    const encrypted = encryptToken(plain, key32, version);

    expect(encrypted).toMatch(/^v1\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/);

    const decrypted = decryptToken(encrypted, keys);
    expect(decrypted).toBe(plain);
  });

  it('produces unique ciphertexts for identical plaintexts (random IV)', () => {
    const plain = 'same_token';
    const enc1 = encryptToken(plain, key32, version);
    const enc2 = encryptToken(plain, key32, version);

    expect(enc1).not.toBe(enc2);
    expect(decryptToken(enc1, keys)).toBe(plain);
    expect(decryptToken(enc2, keys)).toBe(plain);
  });

  it('fails decryption on tampered ciphertext or auth tag', () => {
    const plain = 'secret_payload';
    const encrypted = encryptToken(plain, key32, version);
    const parts = encrypted.split('.');
    parts[3] = parts[3].slice(0, -2) + 'AA'; // tamper ciphertext
    const tampered = parts.join('.');

    expect(() => decryptToken(tampered, keys)).toThrow(/authentication tag verification failed/i);
  });

  it('fails decryption when version is unknown', () => {
    const plain = 'secret';
    const encrypted = encryptToken(plain, key32, 2); // version 2

    expect(() => decryptToken(encrypted, keys)).toThrow(/Unknown encryption key version: 2/i);
  });
});
