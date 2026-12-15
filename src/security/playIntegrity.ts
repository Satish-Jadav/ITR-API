import { GoogleAuth } from 'google-auth-library';
import { env } from '../config/env.js';

export interface PlayIntegrityVerdict {
  isValid: boolean;
  verdictLevel: 'STRONG' | 'DEVICE' | 'BASIC' | 'DEV_BYPASS';
  packageName?: string;
  error?: string;
}

export async function verifyPlayIntegrityToken(
  token: string,
  expectedNonce: string,
  maxAgeMs: number = 120_000
): Promise<PlayIntegrityVerdict> {
  const isDevModeAllowed = env.NODE_ENV !== 'production' && env.ALLOW_PLAY_INTEGRITY_DEV_BYPASS;

  // 1. Check for Development / Emulator bypass mode (Strictly forbidden in production - VAPT Break #4)
  if (env.NODE_ENV === 'production' && token.startsWith('dev_bypass_')) {
    return { isValid: false, verdictLevel: 'BASIC', error: 'PLAY_INTEGRITY_DEV_BYPASS_FORBIDDEN_IN_PRODUCTION' };
  }
  if (isDevModeAllowed && token.startsWith('dev_bypass_')) {
    return {
      isValid: true,
      verdictLevel: 'DEV_BYPASS',
      packageName: env.GOOGLE_PLAY_PACKAGE_NAME,
    };
  }

  // 2. Production Play Integrity Verification with Google API
  try {
    if (!env.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON) {
      if (isDevModeAllowed) {
        return { isValid: true, verdictLevel: 'BASIC', packageName: env.GOOGLE_PLAY_PACKAGE_NAME };
      }
      return { isValid: false, verdictLevel: 'BASIC', error: 'PLAY_INTEGRITY_CREDS_MISSING' };
    }

    const saCredentials = JSON.parse(env.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON);
    const auth = new GoogleAuth({
      credentials: {
        client_email: saCredentials.client_email,
        private_key: saCredentials.private_key,
      },
      scopes: ['https://www.googleapis.com/auth/playintegrity'],
    });

    const client = await auth.getClient();
    const res = await client.request<{
      tokenPayloadExternal?: {
        requestDetails?: { nonce?: string; requestPackageName?: string; timestampMillis?: string };
        appIntegrity?: { appRecognitionVerdict?: string; certificateSha256Digest?: string[] };
        deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
      };
    }>({
      url: `https://playintegrity.googleapis.com/v1/${env.GOOGLE_PLAY_PACKAGE_NAME}:decodeIntegrityToken`,
      method: 'POST',
      data: { integrityToken: token },
    });

    return checkIntegrityPayload(res.data.tokenPayloadExternal, expectedNonce, maxAgeMs);
  } catch (err: any) {
    return {
      isValid: false,
      verdictLevel: 'BASIC',
      error: err.message || 'PLAY_INTEGRITY_DECODE_FAILED',
    };
  }
}

export interface IntegrityTokenPayload {
  requestDetails?: { nonce?: string; requestPackageName?: string; timestampMillis?: string };
  appIntegrity?: { appRecognitionVerdict?: string; certificateSha256Digest?: string[] };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
}

/** Checks a decoded Play Integrity payload. Exported for tests. */
export function checkIntegrityPayload(
  payload: IntegrityTokenPayload | undefined,
  expectedNonce: string,
  maxAgeMs: number = 120_000,
  now: number = Date.now()
): PlayIntegrityVerdict {
  if (!payload) {
    return { isValid: false, verdictLevel: 'BASIC', error: 'EMPTY_INTEGRITY_PAYLOAD' };
  }

  if (payload.requestDetails?.nonce !== expectedNonce) {
    return { isValid: false, verdictLevel: 'BASIC', error: 'PLAY_INTEGRITY_NONCE_MISMATCH' };
  }

  // The token time is required: a token without one can't be checked for age.
  const tokenTime = Number.parseInt(payload.requestDetails?.timestampMillis ?? '', 10);
  if (!Number.isFinite(tokenTime) || now - tokenTime > maxAgeMs || tokenTime - now > 60_000) {
    return { isValid: false, verdictLevel: 'BASIC', error: 'PLAY_INTEGRITY_TOKEN_EXPIRED_OR_REPLAYED' };
  }

  if (payload.requestDetails?.requestPackageName !== env.GOOGLE_PLAY_PACKAGE_NAME) {
    return { isValid: false, verdictLevel: 'BASIC', error: 'PLAY_INTEGRITY_PACKAGE_MISMATCH' };
  }

  // The app itself must be the build Google Play knows, not a repackaged copy.
  if (payload.appIntegrity?.appRecognitionVerdict !== 'PLAY_RECOGNIZED') {
    return { isValid: false, verdictLevel: 'BASIC', error: 'PLAY_INTEGRITY_APP_NOT_RECOGNIZED' };
  }
  const expectedCert = env.GOOGLE_PLAY_RELEASE_CERT_SHA256?.replace(/[:\s]/g, '').toLowerCase();
  if (expectedCert) {
    const digests = (payload.appIntegrity?.certificateSha256Digest || []).map((d) =>
      // Google returns base64url; accept hex too so either form can be configured.
      /^[0-9a-f]{64}$/i.test(d) ? d.toLowerCase() : Buffer.from(d, 'base64url').toString('hex')
    );
    if (!digests.includes(expectedCert)) {
      return { isValid: false, verdictLevel: 'BASIC', error: 'PLAY_INTEGRITY_SIGNING_CERT_MISMATCH' };
    }
  }

  const verdicts = payload.deviceIntegrity?.deviceRecognitionVerdict || [];
  let level: 'STRONG' | 'DEVICE' | 'BASIC';
  if (verdicts.includes('MEETS_STRONG_INTEGRITY')) {
    level = 'STRONG';
  } else if (verdicts.includes('MEETS_DEVICE_INTEGRITY')) {
    level = 'DEVICE';
  } else if (verdicts.includes('MEETS_BASIC_INTEGRITY')) {
    level = 'BASIC';
  } else {
    return { isValid: false, verdictLevel: 'BASIC', error: 'FAILED_DEVICE_INTEGRITY' };
  }

  return { isValid: true, verdictLevel: level, packageName: payload.requestDetails?.requestPackageName };
}
