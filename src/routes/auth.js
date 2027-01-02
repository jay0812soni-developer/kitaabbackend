import { Router } from 'express';
import { v2 as cloudinary } from 'cloudinary';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import { logAudit } from '../audit.js';
import { reportAdminIncident } from '../adminAlerts.js';
import {
  hashPasscode,
  requireJeweller,
  signJewellerToken,
  verifyPasscode,
} from '../auth.js';
import { config } from '../config.js';
import { query, queryResult } from '../db.js';
import { signupQueue } from '../queue.js';
import { cacheDel, cacheGet, cacheSet } from '../redis.js';

export const authRouter = Router();

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

function normalizeEntity(rawType, rawTrackMetals) {
  const t = String(rawType || 'jeweller').trim().toLowerCase();
  const entityType = ['jeweller', 'individual', 'other'].includes(t) ? t : 'jeweller';
  let trackMetals = true;
  if (entityType === 'jeweller') trackMetals = true;
  else if (entityType === 'individual') trackMetals = false;
  else trackMetals = rawTrackMetals === true || String(rawTrackMetals).toLowerCase() === 'true';
  return { entityType, trackMetals };
}

const uploadAvatar = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

async function getPhonePopupConfig() {
  const cacheKey = 'kitaab:phone_popup';
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;
  const rows = await query(
    `SELECT require_phone_popup, phone_popup_mandatory, phone_popup_title, phone_popup_message
     FROM kitaab.app_config WHERE id = 1 LIMIT 1`
  );
  const r = rows[0] || {};
  const cfg = {
    enabled: r.require_phone_popup !== false,
    mandatory: r.phone_popup_mandatory !== false,
    title: r.phone_popup_title || 'Add Your Mobile Number',
    message:
      r.phone_popup_message ||
      'Please enter your 10-digit mobile number to secure your shop ledger and receive important updates.',
  };
  await cacheSet(cacheKey, cfg, 60);
  return cfg;
}

function signResetToken(jewellerId) {
  return jwt.sign(
    { sub: jewellerId, role: 'reset' },
    config.jwt.secret,
    { expiresIn: '15m' }
  );
}

function verifyResetToken(token) {
  const payload = jwt.verify(token, config.jwt.secret);
  if (payload.role !== 'reset' || !payload.sub) {
    throw new Error('Invalid reset token');
  }
  return Number(payload.sub);
}

authRouter.get('/check-name', async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    if (name.length < 2) {
      return res.json({ status: 'success', available: false, reason: 'Too short' });
    }
    const cacheKey = `kitaab:name:${name.toLowerCase()}`;
    const cached = await cacheGet(cacheKey);
    if (cached !== null) {
      return res.json({ status: 'success', available: cached });
    }
    const existing = await query(
      'SELECT id FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) LIMIT 1',
      [name]
    );
    const available = existing.length === 0;
    await cacheSet(cacheKey, available, 30);
    return res.json({ status: 'success', available });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Check failed' });
  }
});

authRouter.post('/signup', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const passcode = String(req.body.passcode || '');
    const phone = normalizePhone(req.body.phone);
    const { entityType, trackMetals } = normalizeEntity(req.body.entity_type, req.body.track_metals);
    if (!name || !passcode) {
      return res.status(400).json({ status: 'error', message: 'Name and passcode required' });
    }
    if (!phone) {
      return res.status(400).json({ status: 'error', message: 'Valid 10-digit mobile number is required' });
    }
    if (!/^\d{6}$/.test(passcode)) {
      return res.status(400).json({ status: 'error', message: 'PIN must be exactly 6 digits' });
    }
    const created = await signupQueue.run(async () => {
      const existing = await query(
        'SELECT id FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) LIMIT 1',
        [name]
      );
      if (existing.length) {
        const err = new Error('Name already registered');
        err.status = 409;
        throw err;
      }
      const hash = await hashPasscode(passcode);
      const result = await queryResult(
        `INSERT INTO kitaab.jewellers
         (name, phone, passcode_hash, entity_type, track_metals, entity_confirmed)
         VALUES (?, ?, ?, ?, ?, TRUE)
         RETURNING id, name, phone, entity_type, track_metals, profile_photo_url, entity_confirmed`,
        [name, phone, hash, entityType, trackMetals]
      );
      return result.rows[0];
    });
    await cacheDel(`kitaab:name:${name.toLowerCase()}`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: created.id,
      actorName: created.name,
      action: 'SIGNUP',
      entityType: 'jeweller',
      entityId: created.id,
      details: { phone, entity_type: entityType, track_metals: trackMetals },
    });
    const token = signJewellerToken(created);
    return res.status(201).json({
      status: 'success',
      jeweller_id: created.id,
      jeweller_name: created.name,
      phone: created.phone,
      entity_type: created.entity_type,
      track_metals: Boolean(created.track_metals),
      profile_photo_url: created.profile_photo_url || '',
      entity_confirmed: Boolean(created.entity_confirmed),
      token,
      needs_security: true,
    });
  } catch (e) {
    if (e.status === 409) {
      return res.status(409).json({ status: 'error', message: e.message });
    }
    if (e.status === 503) {
      return res.status(503).json({ status: 'error', message: e.message });
    }
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Signup failed' });
  }
});

authRouter.post('/login', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const passcode = String(req.body.passcode || '');
    if (!name || !passcode) {
      return res.status(400).json({ status: 'error', message: 'Name and passcode required' });
    }
    const rows = await query(
      `SELECT id, name, phone, passcode_hash, security_question, security_answer, birth_month,
              entity_type, track_metals, profile_photo_url, entity_confirmed
       FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) LIMIT 1`,
      [name]
    );
    const failKey = `kitaab:login_fail:${name.toLowerCase()}`;
    const failCount = Number((await cacheGet(failKey)) || 0);
    if (failCount >= 5) {
      return res.status(429).json({
        status: 'error',
        message: 'Too many failed PIN attempts. Account locked for 15 minutes.',
      });
    }
    if (!rows.length || !(await verifyPasscode(passcode, rows[0].passcode_hash))) {
      await cacheSet(failKey, failCount + 1, 15 * 60);
      if (rows.length) {
        if (failCount + 1 >= 5) {
          reportAdminIncident({
            severity: 'warning',
            category: `login_locked_${rows[0].id}`,
            title: 'User Account Locked (5 Failed PINs)',
            message: `Shop "${rows[0].name}" locked for 15 minutes after 5 failed PIN attempts.`,
            cooldownSec: 900,
          }).catch(() => {});
        }
        await logAudit(req, {
          actorType: 'jeweller',
          actorId: rows[0].id,
          actorName: rows[0].name,
          action: failCount + 1 >= 5 ? 'LOGIN_LOCKED' : 'LOGIN_FAILED',
          entityType: 'jeweller',
          entityId: rows[0].id,
        }).catch(() => {});
      }
      return res.status(401).json({ status: 'error', message: 'Invalid name or passcode' });
    }
    if (failCount > 0) {
      await cacheDel(failKey);
    }
    // Auto-upgrade any legacy non-bcrypt passcode to bcrypt on successful login
    if (rows[0].passcode_hash && !rows[0].passcode_hash.startsWith('$2')) {
      const upgradedHash = await hashPasscode(passcode);
      await query('UPDATE kitaab.jewellers SET passcode_hash = ? WHERE id = ?', [
        upgradedHash,
        rows[0].id,
      ]).catch(() => {});
    }
    const token = signJewellerToken(rows[0]);
    const needsSecurity = !rows[0].security_answer;
    const needsPhone = !String(rows[0].phone || '').trim();
    const phonePopup = needsPhone ? await getPhonePopupConfig() : null;
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: rows[0].id,
      actorName: rows[0].name,
      action: 'LOGIN',
      entityType: 'jeweller',
      entityId: rows[0].id,
    });
    return res.json({
      status: 'success',
      jeweller_id: rows[0].id,
      jeweller_name: rows[0].name,
      phone: rows[0].phone || '',
      entity_type: rows[0].entity_type || 'jeweller',
      track_metals: rows[0].track_metals !== false,
      profile_photo_url: rows[0].profile_photo_url || '',
      entity_confirmed: Boolean(rows[0].entity_confirmed),
      token,
      needs_security: needsSecurity,
      needs_phone: needsPhone,
      phone_popup: phonePopup,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Login failed' });
  }
});

authRouter.get('/me', requireJeweller, async (req, res) => {
  try {
    const rows = await query(
      `SELECT id, name, phone, security_question, security_answer, birth_month,
              entity_type, track_metals, profile_photo_url, entity_confirmed, created_at
       FROM kitaab.jewellers WHERE id = ? LIMIT 1`,
      [req.jeweller.sub]
    );
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Not found' });
    }
    const j = rows[0];
    const needsPhone = !String(j.phone || '').trim();
    const phonePopup = needsPhone ? await getPhonePopupConfig() : null;
    return res.json({
      status: 'success',
      jeweller: {
        id: j.id,
        name: j.name,
        phone: j.phone || '',
        entity_type: j.entity_type || 'jeweller',
        track_metals: j.track_metals !== false,
        profile_photo_url: j.profile_photo_url || '',
        entity_confirmed: Boolean(j.entity_confirmed),
        security_question: j.security_question || null,
        has_security: !!j.security_answer,
        has_birth_month: !!j.birth_month,
        needs_phone: needsPhone,
        phone_popup: phonePopup,
        created_at: j.created_at,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load profile' });
  }
});

authRouter.put('/profile', requireJeweller, async (req, res) => {
  try {
    const jid = req.jeweller.sub;
    const rows = await query(
      `SELECT id, name, phone, entity_type, track_metals, profile_photo_url, entity_confirmed
       FROM kitaab.jewellers WHERE id = ? LIMIT 1`,
      [jid]
    );
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Account not found' });
    }
    const current = rows[0];
    const nextName = req.body?.name !== undefined ? String(req.body.name || '').trim() : current.name;
    if (!nextName || nextName.length < 2) {
      return res.status(400).json({ status: 'error', message: 'Name must be at least 2 characters' });
    }
    if (nextName.toLowerCase() !== current.name.toLowerCase()) {
      const dup = await query(
        'SELECT id FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) AND id <> ? LIMIT 1',
        [nextName, jid]
      );
      if (dup.length) {
        return res.status(409).json({ status: 'error', message: 'This name is already registered' });
      }
    }

    let nextPhone = current.phone || '';
    if (req.body?.phone !== undefined) {
      const cleaned = normalizePhone(req.body.phone);
      if (String(req.body.phone || '').trim() && !cleaned) {
        return res.status(400).json({ status: 'error', message: 'Enter a valid 10-digit mobile number' });
      }
      nextPhone = cleaned;
    }

    const hasEntityUpdate = req.body?.entity_type !== undefined || req.body?.track_metals !== undefined;
    const { entityType, trackMetals } = hasEntityUpdate
      ? normalizeEntity(
          req.body?.entity_type ?? current.entity_type,
          req.body?.track_metals ?? current.track_metals
        )
      : { entityType: current.entity_type || 'jeweller', trackMetals: current.track_metals !== false };

    const entityConfirmed = req.body?.entity_confirmed !== undefined
      ? Boolean(req.body.entity_confirmed)
      : hasEntityUpdate
        ? true
        : Boolean(current.entity_confirmed);

    const upd = await queryResult(
      `UPDATE kitaab.jewellers
       SET name = ?, phone = ?, entity_type = ?, track_metals = ?, entity_confirmed = ?
       WHERE id = ?
       RETURNING id, name, phone, entity_type, track_metals, profile_photo_url, entity_confirmed`,
      [nextName, nextPhone, entityType, trackMetals, entityConfirmed, jid]
    );
    const updated = upd.rows[0];
    await cacheDel(`kitaab:name:${current.name.toLowerCase()}`);
    await cacheDel(`kitaab:name:${nextName.toLowerCase()}`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: jid,
      actorName: updated.name,
      action: 'PROFILE_UPDATE',
      entityType: 'jeweller',
      entityId: jid,
      details: { entity_type: entityType, track_metals: trackMetals },
    });
    return res.json({
      status: 'success',
      jeweller: {
        id: updated.id,
        name: updated.name,
        phone: updated.phone || '',
        entity_type: updated.entity_type,
        track_metals: Boolean(updated.track_metals),
        profile_photo_url: updated.profile_photo_url || '',
        entity_confirmed: Boolean(updated.entity_confirmed),
      },
      token: signJewellerToken(updated),
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to update profile' });
  }
});

authRouter.post('/profile/photo', requireJeweller, uploadAvatar.single('photo'), async (req, res) => {
  try {
    const file = req.file;
    if (!file || !file.buffer?.length) {
      return res.status(400).json({ status: 'error', message: 'Photo file required' });
    }
    if (!String(file.mimetype || '').startsWith('image/')) {
      return res.status(400).json({ status: 'error', message: 'Only image files are allowed' });
    }

    let photoUrl = '';
    if (config.cloudinary.cloudName && config.cloudinary.apiKey && config.cloudinary.apiSecret) {
      cloudinary.config({
        cloud_name: config.cloudinary.cloudName,
        api_key: config.cloudinary.apiKey,
        api_secret: config.cloudinary.apiSecret,
      });
      const dataUri = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
      const uploaded = await cloudinary.uploader.upload(dataUri, {
        folder: `${config.cloudinary.folder || 'kitaab'}/profiles`,
        public_id: `jeweller_${req.jeweller.sub}`,
        overwrite: true,
        transformation: [{ width: 400, height: 400, crop: 'fill', gravity: 'face', quality: 'auto' }],
      });
      photoUrl = uploaded.secure_url;
    } else {
      if (file.buffer.length > 350 * 1024) {
        return res.status(400).json({
          status: 'error',
          message: 'Image too large without Cloudinary configured (max 350 KB).',
        });
      }
      photoUrl = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
    }

    await query('UPDATE kitaab.jewellers SET profile_photo_url = ? WHERE id = ?', [
      photoUrl,
      req.jeweller.sub,
    ]);
    return res.json({ status: 'success', profile_photo_url: photoUrl });
  } catch (e) {
    console.error('Profile photo upload error:', e);
    return res.status(500).json({ status: 'error', message: 'Failed to upload profile photo' });
  }
});

authRouter.post('/phone', requireJeweller, async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);
    if (!phone) {
      return res.status(400).json({ status: 'error', message: 'Valid 10-digit mobile number is required' });
    }
    await query('UPDATE kitaab.jewellers SET phone = ? WHERE id = ?', [phone, req.jeweller.sub]);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: req.jeweller.sub,
      actorName: req.jeweller.name,
      action: 'JEWELLER_PHONE_UPDATED',
      entityType: 'jeweller',
      entityId: req.jeweller.sub,
      details: { phone },
    });
    return res.json({ status: 'success', phone });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to save mobile number' });
  }
});

authRouter.post('/set-security', requireJeweller, async (req, res) => {
  try {
    const question = String(req.body.security_question || '').trim();
    const answer = String(req.body.security_answer || '').trim();
    const birthMonth = String(req.body.birth_month || '').trim();
    if (!question || !answer) {
      return res.status(400).json({ status: 'error', message: 'Security question and answer required' });
    }
    const answerHash = await hashPasscode(answer.toLowerCase());
    const monthNorm = birthMonth ? birthMonth.trim().toLowerCase() : '';
    const monthHash = monthNorm ? await hashPasscode(monthNorm) : '';
    await query(
      `UPDATE kitaab.jewellers
       SET security_question = ?, security_answer = ?, birth_month = COALESCE(NULLIF(?, ''), birth_month)
       WHERE id = ?`,
      [question, answerHash, monthHash, req.jeweller.sub]
    );
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: req.jeweller.sub,
      actorName: req.jeweller.name,
      action: 'SECURITY_UPDATE',
      entityType: 'jeweller',
      entityId: req.jeweller.sub,
      details: { has_birth_month: Boolean(monthHash) },
    });
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to save security' });
  }
});

authRouter.get('/security-question', async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    if (!name) {
      return res.status(400).json({ status: 'error', message: 'Name required' });
    }
    const rows = await query(
      `SELECT security_question, security_answer, birth_month
       FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) LIMIT 1`,
      [name]
    );
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Account not found' });
    }
    return res.json({
      status: 'success',
      security_question: rows[0].security_question || null,
      has_security: !!rows[0].security_answer,
      has_birth_month: !!rows[0].birth_month,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Lookup failed' });
  }
});

async function assertNotLocked(row) {
  if (row.lockout_time && new Date(row.lockout_time) > new Date()) {
    const mins = Math.max(1, Math.ceil((new Date(row.lockout_time) - new Date()) / 60000));
    return `Too many failed attempts. Try again in ${mins} minute(s).`;
  }
  return null;
}

async function registerRecoveryFailure(jewellerId, fails) {
  const next = Number(fails || 0) + 1;
  if (next >= 3) {
    await query(
      `UPDATE kitaab.jewellers
       SET recovery_fails = 0, lockout_time = NOW() + INTERVAL '10 minutes'
       WHERE id = ?`,
      [jewellerId]
    );
    return {
      status: 429,
      message: 'Too many wrong attempts. Locked for 10 minutes.',
    };
  }
  await query(`UPDATE kitaab.jewellers SET recovery_fails = ? WHERE id = ?`, [next, jewellerId]);
  return {
    status: 401,
    message: `Incorrect. You have ${3 - next} attempt(s) left.`,
  };
}

async function clearRecoveryFails(jewellerId) {
  await query(
    `UPDATE kitaab.jewellers SET recovery_fails = 0, lockout_time = NULL WHERE id = ?`,
    [jewellerId]
  );
}

authRouter.post('/forgot/verify', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const answer = String(req.body.security_answer || '').trim();
    const rows = await query(
      `SELECT id, security_question, security_answer, lockout_time, recovery_fails
       FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) LIMIT 1`,
      [name]
    );
    if (!rows.length || !rows[0].security_answer) {
      return res.status(404).json({ status: 'error', message: 'Account or security not set' });
    }
    const locked = await assertNotLocked(rows[0]);
    if (locked) {
      return res.status(429).json({ status: 'error', message: locked });
    }
    const ok = await verifyPasscode(answer.toLowerCase(), rows[0].security_answer);
    if (!ok) {
      const fail = await registerRecoveryFailure(rows[0].id, rows[0].recovery_fails);
      return res.status(fail.status).json({ status: 'error', message: fail.message });
    }
    await clearRecoveryFails(rows[0].id);
    return res.json({
      status: 'success',
      jeweller_id: rows[0].id,
      reset_token: signResetToken(rows[0].id),
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Verify failed' });
  }
});

authRouter.post('/forgot/birth-month', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const birthMonth = String(req.body.birth_month || '').trim();
    if (!name || !birthMonth) {
      return res.status(400).json({ status: 'error', message: 'Name and birth month required' });
    }
    const rows = await query(
      `SELECT id, birth_month, lockout_time, recovery_fails
       FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) LIMIT 1`,
      [name]
    );
    if (!rows.length || !rows[0].birth_month) {
      return res.status(404).json({ status: 'error', message: 'Account or birth month not set' });
    }
    const locked = await assertNotLocked(rows[0]);
    if (locked) {
      return res.status(429).json({ status: 'error', message: locked });
    }
    const stored = String(rows[0].birth_month || '');
    const candidate = birthMonth.trim().toLowerCase();
    let ok = false;
    if (stored.startsWith('$2')) {
      ok = await verifyPasscode(candidate, stored);
    } else {
      // Legacy plaintext month — accept once, then upgrade to hash
      ok = stored.toLowerCase() === candidate;
      if (ok) {
        const upgraded = await hashPasscode(candidate);
        await query(`UPDATE kitaab.jewellers SET birth_month = ? WHERE id = ?`, [
          upgraded,
          rows[0].id,
        ]);
      }
    }
    if (!ok) {
      const fail = await registerRecoveryFailure(rows[0].id, rows[0].recovery_fails);
      return res.status(fail.status).json({ status: 'error', message: fail.message });
    }
    await clearRecoveryFails(rows[0].id);
    return res.json({
      status: 'success',
      jeweller_id: rows[0].id,
      reset_token: signResetToken(rows[0].id),
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Verify failed' });
  }
});

authRouter.post('/reset-passcode', async (req, res) => {
  try {
    const resetToken = String(req.body.reset_token || '');
    const newPasscode = String(req.body.new_passcode || '');
    if (!resetToken || !/^\d{6}$/.test(newPasscode)) {
      return res.status(400).json({ status: 'error', message: 'Valid reset token and a 6-digit PIN are required' });
    }
    let jewellerId;
    try {
      jewellerId = verifyResetToken(resetToken);
    } catch {
      return res.status(401).json({ status: 'error', message: 'Reset link expired or invalid' });
    }
    const hash = await hashPasscode(newPasscode);
    await query(
      `UPDATE kitaab.jewellers
       SET passcode_hash = ?, lockout_time = NULL, recovery_fails = 0
       WHERE id = ?`,
      [hash, jewellerId]
    );
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Reset failed' });
  }
});

authRouter.post('/change-passcode', requireJeweller, async (req, res) => {
  try {
    const currentPasscode = String(req.body.current_passcode || '');
    const newPasscode = String(req.body.new_passcode || '');
    if (!currentPasscode || !/^\d{6}$/.test(newPasscode)) {
      return res.status(400).json({
        status: 'error',
        message: 'Current PIN and a new 6-digit PIN are required',
      });
    }
    const rows = await query(
      'SELECT id, passcode_hash FROM kitaab.jewellers WHERE id = ? LIMIT 1',
      [req.jeweller.sub]
    );
    if (!rows.length || !(await verifyPasscode(currentPasscode, rows[0].passcode_hash))) {
      return res.status(401).json({ status: 'error', message: 'Current passcode is incorrect' });
    }
    const hash = await hashPasscode(newPasscode);
    await query('UPDATE kitaab.jewellers SET passcode_hash = ? WHERE id = ?', [hash, req.jeweller.sub]);
    return res.json({ status: 'success', message: 'Passcode updated' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Could not change passcode' });
  }
});
