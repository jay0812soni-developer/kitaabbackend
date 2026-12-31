import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { config, missingCriticalEnv } from './config.js';
import { ensureAdminSeeded } from './auth.js';
import { ensureSchemaExtras } from './schemaExtras.js';
import { startOnboardingDripScheduler } from './onboardingDrip.js';
import { startBehavioralTriggerScheduler } from './behavioralTriggers.js';
import { reportAdminIncident, startHealthMonitor } from './adminAlerts.js';
import { startDbMirrorScheduler } from './dbMirror.js';
import { pool } from './db.js';
import { cacheGet, cacheSet, redisPing } from './redis.js';
import { signupQueue } from './queue.js';
import { authRouter } from './routes/auth.js';
import { adminRouter } from './routes/admin.js';
import { analyticsRouter } from './routes/analytics.js';
import { customersRouter } from './routes/customers.js';
import { notificationsRouter } from './routes/notifications.js';
import { shareRouter } from './routes/share.js';
import { transactionsRouter } from './routes/transactions.js';
import { apiLimiter, authLimiter, adminLimiter, adminLoginLimiter, trackLimiter, securityHeaders } from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(securityHeaders);
app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      if (config.corsOrigins.includes('*') || config.corsOrigins.length === 0) {
        return cb(null, true);
      }
      if (config.corsOrigins.includes(origin)) return cb(null, true);
      return cb(new Error('Not allowed by CORS'));
    },
  })
);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/api/', apiLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/signup', authLimiter);
app.use('/api/auth/forgot', authLimiter);
app.use('/api/auth/forgot/birth-month', authLimiter);
app.use('/api/auth/reset-passcode', authLimiter);
app.use('/api/auth/change-passcode', authLimiter);
app.use('/api/auth/security-question', authLimiter);
app.use('/api/admin/login', adminLoginLimiter);
app.use('/api/track', trackLimiter);
app.use('/api/leads/google', trackLimiter);

app.get('/health', async (_req, res) => {
  const started = Date.now();
  try {
    await pool.query('SELECT 1');
    const redis = await redisPing();
    res.json({
      ok: true,
      app: 'kitaab',
      version: '1.0.1',
      db: 'connected',
      db_latency_ms: Date.now() - started,
      redis: redis.configured ? (redis.connected ? 'connected' : 'fallback') : 'memory',
      signup_queue: signupQueue.stats(),
      uptime_sec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({
      ok: false,
      app: 'kitaab',
      version: '1.0.1',
      db: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Force trailing slash so relative/base assets resolve under /admin/.
// Compare originalUrl (not route match) to avoid /admin ↔ /admin/ redirect loops.
const adminDir = path.join(__dirname, '..', 'public', 'admin');
app.use((req, res, next) => {
  const pathOnly = (req.originalUrl || '').split('?')[0];
  if (pathOnly === '/admin') {
    return res.redirect(302, '/admin/');
  }
  next();
});
app.use('/admin', express.static(adminDir, { index: 'index.html', redirect: false }));
app.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));

app.get('/api/app/version', async (req, res) => {
  try {
    let cfg = await cacheGet('kitaab:app_version');
    if (!cfg) {
      const r = await pool.query(
        `SELECT latest_version_code, latest_version_name, min_supported_version_code,
                force_update, release_notes, play_store_url, updated_at
         FROM kitaab.app_config WHERE id = 1 LIMIT 1`
      );
      cfg = r.rows[0] || {
        latest_version_code: 10006,
        latest_version_name: '1.1.3',
        min_supported_version_code: 10004,
        force_update: false,
        release_notes: '',
        play_store_url: 'https://play.google.com/store/apps/details?id=com.jeweller.ledger',
      };
      await cacheSet('kitaab:app_version', cfg, 60);
    }
    const clientCode = Number(req.query.version_code || 0);
    const updateAvailable = clientCode > 0 ? clientCode < Number(cfg.latest_version_code) : false;
    const mustUpdate =
      clientCode > 0 &&
      (Boolean(cfg.force_update && updateAvailable) ||
        clientCode < Number(cfg.min_supported_version_code));
    return res.json({
      status: 'success',
      ...cfg,
      update_available: updateAvailable,
      must_update: mustUpdate,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to check app version' });
  }
});

app.use('/api/auth', authRouter);
app.use('/api', analyticsRouter);
app.use('/api', shareRouter);
app.use('/api/admin', adminLimiter, adminRouter);
app.use('/api/customers', customersRouter);
app.use('/api/transactions', transactionsRouter);
app.use('/api/notifications', notificationsRouter);

app.use((err, _req, res, _next) => {
  console.error(err.message || err);
  if (String(err.message || '').includes('CORS')) {
    return res.status(403).json({ status: 'error', message: 'Forbidden' });
  }
  if (err.name === 'MulterError') {
    const msg =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Uploaded file is too large (max 20 MB).'
        : err.message || 'Invalid file upload.';
    return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ status: 'error', message: msg });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ status: 'error', message: 'Request payload is too large.' });
  }
  reportAdminIncident({
    severity: 'critical',
    category: 'api_500_error',
    title: 'API 500 Internal Error',
    message: `${_req.method} ${_req.originalUrl}: ${err?.message || 'Server error'}`,
    cooldownSec: 180,
  }).catch(() => {});
  res.status(500).json({ status: 'error', message: 'Server error' });
});

async function boot() {
  const missing = missingCriticalEnv();
  if (missing.length) {
    console.error('Missing env:', missing.join(', '));
  }
  try {
    await ensureSchemaExtras();
  } catch (e) {
    console.warn('Schema extras skipped:', e.message);
  }
  try {
    await ensureAdminSeeded();
  } catch (e) {
    console.warn('Admin seed skipped:', e.message);
  }
  app.listen(config.port, () => {
    console.log(`Kitaab API 1.0.1 on :${config.port}`);
  });
  startOnboardingDripScheduler();
  startBehavioralTriggerScheduler();
  startHealthMonitor();
  startDbMirrorScheduler();
}

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error('UnhandledRejection:', msg);
  reportAdminIncident({
    severity: 'critical',
    category: 'unhandled_rejection',
    title: 'Unhandled Server Promise Rejection',
    message: msg,
    cooldownSec: 300,
  }).catch(() => {});
});

boot();
