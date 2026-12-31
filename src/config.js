import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

function env(name, fallback = '') {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return v;
}

const isProd = (process.env.NODE_ENV || 'development') === 'production';

export const config = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  publicApiUrl: env('PUBLIC_API_URL', 'http://localhost:3000'),
  googleClientId: env(
    'GOOGLE_CLIENT_ID',
    '74351059675-tgqmtgnu8oe24j9pd0fef4a161p78jbo.apps.googleusercontent.com'
  ),
  redisUrl: env('REDIS_URL'),
  signupConcurrency: Math.max(1, Number(process.env.SIGNUP_CONCURRENCY || 4)),
  webConcurrency: Math.max(1, Number(process.env.WEB_CONCURRENCY || 1)),
  db: {
    host: env('DB_HOST'),
    port: Number(process.env.DB_PORT || 5432),
    user: env('DB_USER', 'root'),
    password: env('DB_PASSWORD'),
    database: env('DB_NAME', 'postgres'),
    ssl: String(process.env.DB_SSL || 'true').toLowerCase() === 'true',
    poolMax: Math.max(2, Number(process.env.DB_POOL_MAX || 20)),
    quotaLimitMb: Math.max(100, Number(process.env.DB_QUOTA_LIMIT_MB || 5120)),
  },
  fallbackDb: {
    host: env('DB_FALLBACK_HOST'),
    port: Number(process.env.DB_FALLBACK_PORT || 5432),
    user: env('DB_FALLBACK_USER'),
    password: env('DB_FALLBACK_PASSWORD'),
    database: env('DB_FALLBACK_NAME', 'postgres'),
    ssl: String(process.env.DB_FALLBACK_SSL || 'true').toLowerCase() === 'true',
    poolMax: Math.max(2, Number(process.env.DB_FALLBACK_POOL_MAX || 10)),
    quotaLimitMb: Math.max(100, Number(process.env.DB_FALLBACK_QUOTA_LIMIT_MB || 5120)),
  },
  cloudinary: {
    cloudName: env('CLOUDINARY_CLOUD_NAME'),
    apiKey: env('CLOUDINARY_API_KEY'),
    apiSecret: env('CLOUDINARY_API_SECRET'),
    folder: env('CLOUDINARY_FOLDER', 'kitaab'),
  },
  admin: {
    username: env('ADMIN_USERNAME', 'admin'),
    // No hardcoded default — must set ADMIN_PASSWORD in env
    password: env('ADMIN_PASSWORD'),
  },
  jwt: {
    // No weak default in production
    secret: env('JWT_SECRET'),
    expiresIn: env('JWT_EXPIRES_IN', '30d'),
  },
  corsOrigins: env(
    'CORS_ORIGINS',
    isProd ? '' : '*',
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};

export function missingCriticalEnv() {
  const needed = [
    ['DB_HOST', config.db.host],
    ['DB_USER', config.db.user],
    ['DB_PASSWORD', config.db.password],
    ['JWT_SECRET', config.jwt.secret],
    ['ADMIN_PASSWORD', config.admin.password],
  ];
  return needed.filter(([, v]) => !v).map(([k]) => k);
}
