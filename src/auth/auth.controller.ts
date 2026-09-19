import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { RateLimit } from '../common/rate-limit/rate-limit.decorator.js';
import { AuthService, AuthTokens, AuthenticatedUser } from './auth.service.js';
import { CurrentUser } from './decorators/current-user.decorator.js';
import { Public } from './decorators/public.decorator.js';
import { LoginDto, RegisterDto } from './dto/auth.dto.js';
import { SafeUser, UsersService } from '../users/users.service.js';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly users: UsersService,
  ) {}

  @Public()
  // Credential endpoints get a much tighter budget than the global limit.
  @RateLimit({ limit: 5, windowSeconds: 60 })
  @Post('register')
  register(@Body() dto: RegisterDto): Promise<AuthTokens> {
    return this.auth.register(dto);
  }

  @Public()
  @RateLimit({ limit: 10, windowSeconds: 60 })
  @HttpCode(HttpStatus.OK)
  @Post('login')
  login(@Body() dto: LoginDto): Promise<AuthTokens> {
    return this.auth.login(dto);
  }

  @Get('me')
  me(@CurrentUser() user: AuthenticatedUser): Promise<SafeUser> {
    return this.users.findById(user.userId);
  }
}
