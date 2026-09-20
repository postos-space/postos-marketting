import crypto from 'node:crypto';

/**
 * Encrypts plaintext using AES-256-GCM.
 * Output format: v<version>.<iv>.<authTag>.<ciphertext> (base64url parts, random 12-byte IV).
 */
export function encryptToken(plain: string, key: Buffer, version: number): string {
  if (key.length !== 32) {
    throw new Error(`Encryption key must be 32 bytes, got ${key.length}`);
  }
  if (!Number.isInteger(version) || version <= 0) {
    throw new Error(`Version must be a positive integer, got ${version}`);
  }

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `v${version}.${iv.toString('base64url')}.${authTag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

/**
 * Decrypts an AES-256-GCM encrypted payload with format:
 * v<version>.<iv>.<authTag>.<ciphertext>
 * Throws on unknown version, invalid format, or failed authentication tag.
 */
export function decryptToken(
  payload: string,
  keys: Map<number, Buffer> | Record<number, Buffer>,
): string {
  if (typeof payload !== 'string' || !payload) {
    throw new Error('Encrypted payload must be a non-empty string');
  }

  const parts = payload.split('.');
  if (parts.length !== 4) {
    throw new Error(`Invalid encrypted token format: expected 4 dot-separated parts, got ${parts.length}`);
  }

  const [versionPart, ivPart, tagPart, cipherPart] = parts;
  const versionMatch = versionPart.match(/^v(\d+)$/);
  if (!versionMatch) {
    throw new Error(`Invalid version format in encrypted token: "${versionPart}"`);
  }

  const version = Number.parseInt(versionMatch[1], 10);
  const key = keys instanceof Map ? keys.get(version) : keys[version];
  if (!key) {
    throw new Error(`Unknown encryption key version: ${version}`);
  }

  if (key.length !== 32) {
    throw new Error(`Encryption key for version ${version} must be 32 bytes, got ${key.length}`);
  }

  try {
    const iv = Buffer.from(ivPart, 'base64url');
    if (iv.length !== 12) {
      throw new Error(`Invalid IV length: expected 12 bytes, got ${iv.length}`);
    }

    const authTag = Buffer.from(tagPart, 'base64url');
    if (authTag.length !== 16) {
      throw new Error(`Invalid auth tag length: expected 16 bytes, got ${authTag.length}`);
    }

    const ciphertext = Buffer.from(cipherPart, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err: unknown) {
    if (err instanceof Error && (err.message.startsWith('Invalid') || err.message.startsWith('Unknown') || err.message.startsWith('Encryption'))) {
      throw err;
    }
    throw new Error('Decryption failed: authentication tag verification failed (tampered data or wrong key)');
  }
}
