/** Injection tokens. With emitDecoratorMetadata off, every dependency is injected by an explicit token. */
export const ENV = Symbol('ENV');
export const PRISMA = Symbol('PRISMA');
export const REDIS = Symbol('REDIS');
export const LOGGER = Symbol('LOGGER');
export const CLOCK = Symbol('CLOCK');
export const RATE_LIMITER = Symbol('RATE_LIMITER');
export const RATE_LIMITS = Symbol('RATE_LIMITS');
export const EMAIL_PROVIDER = Symbol('EMAIL_PROVIDER');
export const STORAGE_PROVIDER = Symbol('STORAGE_PROVIDER');
