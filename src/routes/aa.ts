import * as jose from 'jose';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import crypto from 'node:crypto';
import { AaConsentCreateSchema, AaFiRequestSchema } from '../security/vaptGuards.js';
import { authGuard, getCurrentUser } from '../middleware/authGuard.js';
import { queryDb } from '../config/supabase.js';
import { logger } from '../config/logger.js';
import { env } from '../config/env.js';

export const aaRoutes = new Hono();

const sahamatiJwksUrl = process.env.AA_SAHAMATI_JWKS_URL;
const remoteSahamatiJwks = sahamatiJwksUrl
  ? jose.createRemoteJWKSet(new URL(sahamatiJwksUrl))
  : null;

/**
 * 0. POST /api/v1/aa/webhook/fi-ready (Public Webhook called by RBI Account Aggregators)
 * Validates incoming AA JWS signature and marks the consent session FI_READY.
 */
aaRoutes.post('/webhook/fi-ready', async (c) => {
  const rawBody = await c.req.text();
  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return c.json({ errorCode: 'INVALID_JSON_PAYLOAD' }, 400);
  }

  const jwsSignature = c.req.header('x-jws-signature');
  if (process.env.NODE_ENV === 'production' || jwsSignature) {
    // Without the Sahamati key set nothing can be verified, so production refuses
    // every call instead of trusting any well-formed header.
    if (!remoteSahamatiJwks) {
      logger.error('[AA WEBHOOK] AA_SAHAMATI_JWKS_URL is not set; refusing unverifiable webhook');
      return c.json({ errorCode: 'WEBHOOK_VERIFICATION_NOT_CONFIGURED' }, 503);
    }
    if (!jwsSignature) {
      logger.warn('[AA WEBHOOK] Missing x-jws-signature header');
      return c.json(
        { errorCode: 'UNAUTHORIZED_WEBHOOK_SIGNATURE', message: 'Missing x-jws-signature header' },
        401
      );
    }
    const parts = jwsSignature.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[2]) {
      logger.warn('[AA WEBHOOK] Malformed or spoofed x-jws-signature header');
      return c.json(
        { errorCode: 'INVALID_JWS_SIGNATURE_FORMAT', message: 'x-jws-signature must be a valid JWS' },
        401
      );
    }
    try {
      const validAlgs = ['RS256', 'ES256', 'EdDSA', 'PS256'];
      // The signature must cover this exact request body. A detached JWS
      // (empty middle part) is checked over the raw body; an attached one must
      // carry the same body as its payload.
      const compact = parts[1]
        ? jwsSignature
        : `${parts[0]}.${Buffer.from(rawBody, 'utf8').toString('base64url')}.${parts[2]}`;
      const { payload } = await jose.compactVerify(compact, remoteSahamatiJwks, { algorithms: validAlgs });
      if (Buffer.from(payload).toString('utf8') !== rawBody) {
        throw new Error('JWS payload does not match request body');
      }
    } catch {
      return c.json(
        { errorCode: 'INVALID_JWS_SIGNATURE', message: 'Failed to verify JWS signature' },
        401
      );
    }
  }

  const consentId = body?.consentId || body?.ConsentId;
  const sessionId = body?.sessionId || body?.SessionId;

  if (!consentId) {
    return c.json({ errorCode: 'MISSING_CONSENT_ID' }, 400);
  }

  logger.info(`[AA WEBHOOK] FI_READY received for consent ${consentId}`);

  try {
    await queryDb(
      `UPDATE aa_fiu_consent_sessions 
       SET consent_status = 'FI_READY' 
       WHERE consent_id = $1::uuid OR consent_handle = $1::uuid`,
      [consentId]
    );
  } catch (err: any) {
    logger.warn('Failed to update AA session on webhook:', err.message);
  }

  return c.json({
    status: 'RECEIVED_AND_ACKNOWLEDGED',
    timestamp: new Date().toISOString(),
    consentId,
    sessionId,
  });
});

// Authenticated AA routes
aaRoutes.use('*', authGuard);

/**
 * 1. POST /api/v1/aa/consent/create
 * Supports both ONETIME and PERIODIC monthly continuous tracking.
 */
aaRoutes.post('/consent/create', zValidator('json', AaConsentCreateSchema), async (c) => {
  const user = getCurrentUser(c);
  const body = c.req.valid('json');

  const consentHandle = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 86400 * 1000); // 24 hours
  const isPeriodic = body.fiTypes.length > 2;

  const rows = await queryDb(
    `INSERT INTO aa_fiu_consent_sessions (
      user_id, consent_handle, aa_provider_id, apk_ephemeral_x25519_pub_key_base64,
      apk_fiu_nonce_base64, purpose_code, fetch_type, consent_status, expires_at
    )
    VALUES ($1::uuid, $2::uuid, $3, $4, $5, '101', $6, 'PENDING', $7)
    RETURNING aa_session_id, consent_handle`,
    [
      user.userId,
      consentHandle,
      body.aaHandle.split('@')[1] || 'sahamati@aa',
      body.apkEphemeralX25519PublicKeyBase64,
      body.apkFiuNonceBase64,
      isPeriodic ? 'PERIODIC' : 'ONETIME',
      expiresAt,
    ],
    user.userId
  );

  return c.json(
    {
      aaSessionId: rows[0].aa_session_id,
      consentHandle: rows[0].consent_handle,
      aaRedirectWebUrl: `https://webview.finvu.in/consent?handle=${consentHandle}&app=in.zerotax`,
      enforcedPolicy: {
        purposeCode: '101',
        fetchType: isPeriodic ? 'PERIODIC' : 'ONETIME',
        dataLifeUnit: 'MONTH',
        dataLifeValue: isPeriodic ? 12 : 0,
      },
    },
    201
  );
});

/**
 * 2. GET /api/v1/aa/consent/:handle/status
 */
aaRoutes.get('/consent/:handle/status', async (c) => {
  const user = getCurrentUser(c);
  const handle = c.req.param('handle');

  const rows = await queryDb(
    `SELECT aa_session_id, consent_id, consent_status, expires_at 
     FROM aa_fiu_consent_sessions 
     WHERE user_id = $1::uuid AND consent_handle = $2::uuid`,
    [user.userId, handle],
    user.userId
  );

  if (rows.length === 0) {
    return c.json({ errorCode: 'CONSENT_SESSION_NOT_FOUND', handle }, 404);
  }

  const s = rows[0];
  return c.json({
    consentHandle: handle,
    consentId: s.consent_id || crypto.randomUUID(),
    status: s.consent_status,
    expiresAtIso: s.expires_at,
  });
});

/**
 * 3. POST /api/v1/aa/fi/request
 */
aaRoutes.post('/fi/request', zValidator('json', AaFiRequestSchema), async (c) => {
  const user = getCurrentUser(c);
  const body = c.req.valid('json');

  // The session id handed back is the caller's own consent session, so the fetch
  // below can check who owns it. Before, a random id was returned and never stored.
  const rows = await queryDb(
    `UPDATE aa_fiu_consent_sessions 
     SET consent_status = 'FI_READY' 
     WHERE user_id = $1::uuid AND (consent_id = $2::uuid OR consent_handle = $2::uuid)
       AND consent_status NOT IN ('REVOKED', 'EXPIRED') AND expires_at > NOW()
     RETURNING aa_session_id`,
    [user.userId, body.consentId],
    user.userId
  );
  if (rows.length === 0) {
    return c.json({ errorCode: 'CONSENT_SESSION_NOT_FOUND' }, 404);
  }
  const sessionId = rows[0].aa_session_id;

  return c.json({
    sessionId,
    status: 'FI_REQUEST_DISPATCHED',
    retryAfterSeconds: 3,
  });
});

/**
 * 4. GET /api/v1/aa/fi/fetch/:sessionId
 * CRITICAL ZERO-KNOWLEDGE RULE: Vercel server returns FIP ciphertext untouched.
 */
aaRoutes.get('/fi/fetch/:sessionId', async (c) => {
  const user = getCurrentUser(c);
  const sessionId = c.req.param('sessionId');
  // Only a UUID may go into the gateway URL path (no "../" or extra segments).
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    return c.json({ errorCode: 'INVALID_SESSION_ID' }, 400);
  }

  // Only the user who owns the consent session may fetch its data. Someone else's
  // session id gets the same 404 as one that doesn't exist.
  const owned = await queryDb(
    `SELECT consent_status FROM aa_fiu_consent_sessions
     WHERE aa_session_id = $1::uuid AND user_id = $2::uuid`,
    [sessionId, user.userId],
    user.userId
  );
  if (owned.length === 0) {
    return c.json({ errorCode: 'AA_SESSION_NOT_FOUND' }, 404);
  }
  if (!['FI_READY', 'DELIVERED_TO_APK'].includes(owned[0].consent_status)) {
    return c.json({ errorCode: 'AA_SESSION_NOT_READY', status: owned[0].consent_status }, 409);
  }

  if (env.AA_FIU_BASE_URL) {
    try {
      const fiuRes = await fetch(`${env.AA_FIU_BASE_URL}/FI/fetch/${encodeURIComponent(sessionId)}`, {
        headers: {
          'x-fiu-id': 'ZEROTAX_FIU',
          Authorization: `Bearer ${user.userId}`,
        },
      });
      if (fiuRes.ok) {
        const liveData = await fiuRes.json();
        return c.json(liveData);
      }
    } catch (err: any) {
      logger.warn('[AA FIU FETCH] Gateway fetch failed:', err.message);
    }
  }

  return c.json(
    {
      aaSessionId: sessionId,
      status: 'AA_FIU_GATEWAY_NOT_CONFIGURED_USE_PDF_IMPORT',
      encryptedFiObjects: [],
    },
    200
  );
});

/**
 * 5. POST /api/v1/aa/consent/revoke
 */
aaRoutes.post('/consent/revoke', async (c) => {
  const user = getCurrentUser(c);
  let consentId = c.req.query('consentId');

  if (!consentId) {
    try {
      const body = await c.req.json();
      consentId = body?.consentId;
    } catch {}
  }

  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!consentId || !UUID_REGEX.test(consentId)) {
    return c.json(
      { errorCode: 'INVALID_OR_MISSING_CONSENT_ID', message: 'Valid UUID consentId is required to revoke.' },
      400
    );
  }

  const result = await queryDb(
    `UPDATE aa_fiu_consent_sessions 
     SET consent_status = 'REVOKED' 
     WHERE user_id = $1::uuid AND (consent_id = $2::uuid OR consent_handle = $2::uuid) 
     RETURNING aa_session_id`,
    [user.userId, consentId],
    user.userId
  );

  if (result.length === 0) {
    return c.json({ errorCode: 'CONSENT_NOT_FOUND_OR_ALREADY_REVOKED', consentId }, 404);
  }

  return c.json({ status: 'CONSENT_REVOKED_SUCCESSFULLY', consentId });
});
