import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import { decryptToken, encryptToken } from './crypto.pure.js';

@Injectable()
export class CryptoService {
  private readonly keys = new Map<number, Buffer>();
  private readonly activeVersion: number;

  constructor(configService: ConfigService) {
    const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
    this.activeVersion = config.crypto.tokenEncryptionKeyVersion;
    const base64Key = config.crypto.tokenEncryptionKey;
    const keyBuf = Buffer.from(base64Key, 'base64');
    if (keyBuf.length !== 32) {
      throw new Error(`TOKEN_ENCRYPTION_KEY must decode to 32 bytes, got ${keyBuf.length}`);
    }
    this.keys.set(this.activeVersion, keyBuf);
  }

  /**
   * Registers an additional key for rotation/migration support.
   */
  registerKey(version: number, key: Buffer): void {
    if (key.length !== 32) {
      throw new Error(`Encryption key for version ${version} must be 32 bytes, got ${key.length}`);
    }
    this.keys.set(version, key);
  }

  /**
   * Encrypts plaintext token using the active key version.
   * Returns formatted string: v<version>.<iv>.<authTag>.<ciphertext>
   */
  encrypt(plain: string): string {
    const key = this.keys.get(this.activeVersion);
    if (!key) {
      throw new Error(`Active encryption key version ${this.activeVersion} is not configured`);
    }
    return encryptToken(plain, key, this.activeVersion);
  }

  /**
   * Decrypts an encrypted token payload.
   * Automatically resolves key version from payload prefix.
   */
  decrypt(payload: string): string {
    return decryptToken(payload, this.keys);
  }
}
