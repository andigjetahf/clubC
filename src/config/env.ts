import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(4003),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  CORS_ORIGIN: z.string().default('https://klubet.harryfultz.local'),
  ENABLE_SWAGGER: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  AUTH_REDIS_URL: z.string().optional(),
  WORKER_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),

  AUTH_JWKS_URL: z.string().url().default('http://192.168.200.42:4001/.well-known/jwks.json'),
  JWT_ISSUER: z.string().default('https://klubet.harryfultz.local/auth'),
  JWT_AUDIENCE: z.string().default('school-clubs-platform'),

  S3_INTERNAL_ENDPOINT: z.string().url().default('http://192.168.200.46:9000'),
  S3_PUBLIC_ENDPOINT: z.string().url().default('https://storage.klubet.harryfultz.local'),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_BUCKET_MATERIALS: z.string().default('club-materials'),
  S3_BUCKET_PROJECTS: z.string().default('student-projects'),
  MAX_UPLOAD_SIZE_MB: z.coerce.number().int().positive().default(100),
  PRESIGNED_PUT_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  PRESIGNED_GET_TTL_SECONDS: z.coerce.number().int().positive().default(300),

  ROUTEC_INTERNAL_URL: z.string().url().default('http://192.168.200.43:4002'),
  BACKENDC_INTERNAL_URL: z.string().url().default('http://192.168.200.41:4000'),
  AUTHC_INTERNAL_URL: z.string().url().default('http://192.168.200.42:4001'),
  INTERNAL_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(4000),
  INTERNAL_SERVICE_TOKEN: z.string().min(16),
});

export type Env = z.infer<typeof envSchema>;
export const env: Env = envSchema.parse(process.env);
