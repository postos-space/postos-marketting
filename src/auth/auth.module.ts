import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { UsersModule } from '../users/users.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { BrandAccessGuard } from './guards/brand-access.guard.js';
import { JwtStrategy } from './jwt.strategy.js';

@Module({
  imports: [
    UsersModule,
    PassportModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
        return {
          secret: config.auth.jwtSecret,
          // jsonwebtoken types narrow this to a ms-style literal; the value is
          // validated as a string at boot.
          signOptions: { expiresIn: config.auth.jwtExpiresIn as `${number}${'d' | 'h' | 'm' | 's'}` },
        };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, JwtStrategy, BrandAccessGuard],
  exports: [AuthService, BrandAccessGuard],
})
export class AuthModule {}
