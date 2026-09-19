import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'postos:isPublic';

/** Marks a route as reachable without a JWT (login, register, health). */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
