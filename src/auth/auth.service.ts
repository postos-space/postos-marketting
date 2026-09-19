import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { SafeUser, UsersService, stripPassword } from '../users/users.service.js';

export interface JwtPayload {
  sub: string;
  email: string;
}

export interface AuthenticatedUser {
  userId: string;
  email: string;
}

export interface AuthTokens {
  accessToken: string;
  expiresIn: string;
  user: SafeUser;
}

@Injectable()
export class AuthService {
  private readonly config: AppConfig;

  constructor(
    private readonly users: UsersService,
    private readonly jwt: JwtService,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
  }

  async register(input: {
    email: string;
    password: string;
    name?: string;
  }): Promise<AuthTokens> {
    const user = await this.users.create(input);
    return this.issue(user);
  }

  /**
   * Login. Wrong email and wrong password return the identical error so the
   * endpoint cannot be used to enumerate registered accounts.
   */
  async login(input: { email: string; password: string }): Promise<AuthTokens> {
    const user = await this.users.findByEmail(input.email);
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await this.users.verifyPassword(user, input.password);
    if (!valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.issue(stripPassword(user));
  }

  private async issue(user: SafeUser): Promise<AuthTokens> {
    const payload: JwtPayload = { sub: user.id, email: user.email };
    return {
      accessToken: await this.jwt.signAsync(payload),
      expiresIn: this.config.auth.jwtExpiresIn,
      user,
    };
  }
}
