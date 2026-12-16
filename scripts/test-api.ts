(process.env as any).NODE_ENV = 'test';
import { app } from '../src/app.js';
import { scrubVerhoeffAndPan } from '../src/security/verhoeffScrubber.js';
import { VaultSyncPutSchema } from '../src/security/vaptGuards.js';
import crypto from 'node:crypto';
import * as jose from 'jose';
import { signDpopBoundAccessToken } from '../src/security/dpopVerifier.js';
import { checkIntegrityPayload } from '../src/security/playIntegrity.js';
import { isLocalhostOrigin } from '../src/middleware/edgeFirewall.js';
import { env } from '../src/config/env.js';
import { queryDb } from '../src/config/supabase.js';
import { Hono } from 'hono';
import { rateLimit, MemoryRateLimitStore } from '../src/middleware/rateLimit.js';

console.log('🧪 Running ZeroTax VAPT Security & Route Verification Tests...\n');

let passed = 0;
let failed = 0;

function assert(condition: boolean, testName: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${testName}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${testName}`);
    failed++;
  }
}

// Test-only signed-in device: an ES256 device key, an access token bound to it,
// and a fresh DPoP proof for each request (RFC 9449).
async function makeTestDevice(userId: string) {
  const { privateKey, publicKey } = await jose.generateKeyPair('ES256');
  const jwk = await jose.exportJWK(publicKey);
  const jkt = await jose.calculateJwkThumbprint(jwk, 'sha256');
  const { accessToken } = await signDpopBoundAccessToken(userId, jkt);
  return async (method: string, path: string): Promise<Record<string, string>> => {
    const proof = await new jose.SignJWT({
      htm: method,
      htu: `http://localhost${path}`,
      ath: crypto.createHash('sha256').update(accessToken).digest('base64url'),
      jti: crypto.randomUUID(),
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk })
      .setIssuedAt()
      .sign(privateKey);
    return { authorization: `DPoP ${accessToken}`, dpop: proof };
  };
}

async function runTests() {
  const nowSec = Math.floor(Date.now() / 1000);

  // Test 1: Health check
  const healthRes = await app.request('/health');
  assert(healthRes.status === 200, 'GET /health returns 200 OK');
  const healthJson = (await healthRes.json()) as any;
  assert(healthJson.status === 'ONLINE', 'Health JSON reports ONLINE');

  // Test 2: VAPT-12 - Reject Browser Origin
  const corsRes = await app.request('/api/v1/statutory/manifest', {
    headers: {
      origin: 'https://malicious-website.com',
    },
  });
  assert(corsRes.status === 403, 'VAPT-12: Reject Browser Origin with 403');
  const corsJson = (await corsRes.json()) as any;
  assert(corsJson.errorCode === 'VAPT_12_BROWSER_ORIGIN_FORBIDDEN', 'Error code is VAPT_12_BROWSER_ORIGIN_FORBIDDEN');

  // Test 2b: a look-alike or *.vercel.app origin is not trusted
  for (const badOrigin of ['https://evil-zerotax.vercel.app', 'https://localhost.evil.com', 'https://app.zerotax.in.evil.com']) {
    const r = await app.request('/api/v1/statutory/manifest', { headers: { origin: badOrigin } });
    assert(r.status === 403 && !r.headers.get('access-control-allow-origin'), `VAPT-12: rejects untrusted origin ${badOrigin}`);
  }
  const goodCors = await app.request('/api/v1/statutory/manifest?ay=2026-27', {
    headers: { origin: 'https://app.zerotax.in', 'x-zerotax-timestamp': String(nowSec) },
  });
  assert(goodCors.headers.get('access-control-allow-origin') === 'https://app.zerotax.in', 'VAPT-12: official web origin still allowed');

  // Test 3: VAPT-04 - Timestamp clock skew rejection
  const skewRes = await app.request('/api/v1/auth/oauth/challenge', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-vapt04-skew',
      'x-zerotax-timestamp': String(nowSec - 120), // 2 minutes in the past
    },
    body: JSON.stringify({
      codeChallenge: 'E9Melhoa2OwvFrGMTJguCHaoeK1t8URWbuGJSstw-cM',
      codeChallengeMethod: 'S256',
      deviceInstallationId: '550e8400-e29b-41d4-a716-446655440000',
      dpopPublicKeyJwk: {
        kty: 'EC',
        crv: 'P-256',
        x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
        y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
      },
    }),
  });
  assert(skewRes.status === 401, 'VAPT-04: Rejects timestamp skew > 30s with 401');
  const skewJson = (await skewRes.json()) as any;
  assert(skewJson.errorCode === 'VAPT_04_TIMESTAMP_SKEW_OR_REPLAY', 'Error code matches VAPT_04_TIMESTAMP_SKEW_OR_REPLAY');

  // Test 4: VAPT-08 - Payload Too Large (> 512KB for non-vault)
  const largePayload = JSON.stringify({ query: 'x'.repeat(600 * 1024) });
  const largeRes = await app.request('/api/v1/ai/copilot-intent', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(largePayload)),
      'x-zerotax-timestamp': String(nowSec),
      'x-zerotax-request-id': 'req-test-vapt08-payload-large',
    },
    body: largePayload,
  });
  assert(largeRes.status === 413, 'VAPT-08: Rejects payload exceeding size limit with 413');

  // Test 4b: Require DPoP auth on AI copilot intent
  const unauthRes = await app.request('/api/v1/ai/copilot-intent', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-timestamp': String(nowSec),
      'x-zerotax-request-id': 'req-test-ai-unauth',
    },
    body: JSON.stringify({ query: 'What is Section 80C limit?' }),
  });
  assert(unauthRes.status === 401, 'POST /api/v1/ai/copilot-intent without DPoP auth returns 401');

  // Test 5: Statutory Manifest with valid timestamp
  const manifestRes = await app.request('/api/v1/statutory/manifest?ay=2026-27', {
    headers: {
      'x-zerotax-timestamp': String(nowSec),
    },
  });
  assert(manifestRes.status === 200, 'GET /api/v1/statutory/manifest with valid timestamp returns 200');
  const manifestJson = (await manifestRes.json()) as any;
  assert(manifestJson.assessmentYear === '2026-27', 'Manifest contains AY 2026-27');
  assert(manifestJson.cii2025_26 === 376, 'Manifest contains CII 376');

  // Test 6: Auth Challenge Request
  const challengeRes = await app.request('/api/v1/auth/oauth/challenge', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-auth-challenge',
      'x-zerotax-timestamp': String(nowSec),
    },
    body: JSON.stringify({
      codeChallenge: 'E9Melhoa2OwvFrGMTJguCHaoeK1t8URWbuGJSstw-cM',
      codeChallengeMethod: 'S256',
      deviceInstallationId: '550e8400-e29b-41d4-a716-446655440000',
      dpopPublicKeyJwk: {
        kty: 'EC',
        crv: 'P-256',
        x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
        y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
      },
    }),
  });
  assert(challengeRes.status === 200, 'POST /api/v1/auth/oauth/challenge returns 200 OK');
  const challengeJson = (await challengeRes.json()) as any;
  assert(!!challengeJson.authSessionId, 'Challenge returns authSessionId');
  assert(!!challengeJson.playIntegrityNonce, 'Challenge returns playIntegrityNonce');

  // Test 7: Compliance Portal Health
  const portalRes = await app.request('/api/v1/compliance/portal-health');
  assert(portalRes.status === 200, 'GET /api/v1/compliance/portal-health returns 200 OK');
  const portalJson = (await portalRes.json()) as any;
  assert(['HEALTHY', 'DOWN', 'DEGRADED'].includes(portalJson.eportalStatus), 'Portal status is one of HEALTHY, DOWN, DEGRADED');

  // Test 8: Database Diagnostic Health Check
  const dbHealthRes = await app.request('/health/db');
  const dbHealthJson = (await dbHealthRes.json()) as any;
  assert(dbHealthJson.status === 'HEALTHY' || dbHealthJson.status === 'UNHEALTHY', 'GET /health/db returns structured diagnostic health payload');
  assert(!!dbHealthJson.host && !!dbHealthJson.port, 'GET /health/db includes target host and port');
  if (dbHealthJson.status === 'UNHEALTHY') {
    assert(!!dbHealthJson.error, 'Unhealthy DB status includes error root-cause details');
  }


  // Test 9: Portal OTP Request
  const otpReqRes = await app.request('/api/v1/portal/otp/request', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-portal-otp-req',
      'x-zerotax-timestamp': String(nowSec),
    },
    body: JSON.stringify({
      pan: 'ABCDE1234F',
      purpose: 'LOGIN_PORTAL',
    }),
  });
  assert(otpReqRes.status === 200 || otpReqRes.status === 400, 'POST /api/v1/portal/otp/request responds predictably');
  const otpReqJson = (await otpReqRes.json()) as any;
  if (otpReqRes.status === 200) {
    assert(otpReqJson.success === true, 'Portal OTP request successful');
    assert(!!otpReqJson.txnId, 'Portal OTP returns txnId');
    assert(otpReqJson.cooldownSeconds === 60, 'Portal OTP enforces 60s cooldown');
  } else {
    assert(otpReqJson.success === false, 'Portal OTP enforces zero-mock requirement when ERI credentials unset');
    assert(otpReqJson.errorCode === 'OTP_REQUEST_FAILED' || otpReqJson.errorCode === 'ERI_GATEWAY_NOT_CONFIGURED', 'Error code indicates missing ERI gateway');
    assert(typeof otpReqJson.message === 'string', 'Message guides user to official ITD web login');
  }

  // Test 10: Portal OTP Verify
  const badVerifyRes = await app.request('/api/v1/portal/otp/verify', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-portal-otp-bad',
      'x-zerotax-timestamp': String(nowSec),
    },
    body: JSON.stringify({
      pan: 'ABCDE1234F',
      txnId: '550e8400-e29b-41d4-a716-446655440000',
      otp: '000000',
    }),
  });
  assert(badVerifyRes.status === 200 || badVerifyRes.status === 400, 'POST /api/v1/portal/otp/verify responds cleanly');
  const badVerifyJson = (await badVerifyRes.json()) as any;
  assert(badVerifyJson.success === true || badVerifyJson.success === false, 'OTP verify returns valid schema');
  // Test 11: PII Scrubber case-insensitivity & boundary resilience
  const pii1 = scrubVerhoeffAndPan('My PAN is abcde1234f and Aadhaar is 1234 5678 9012');
  assert(pii1.scrubbedText.includes('[PAN_REDACTED]'), 'Scrubber catches lowercase PAN');
  assert(pii1.scrubbedText.includes('[AADHAAR_REDACTED]'), 'Scrubber catches 12-digit spaced Aadhaar');

  const pii2 = scrubVerhoeffAndPan('PAN: ABCDE1234F, Aadhaar: 9999-8888-7777');
  assert(pii2.scrubbedText.includes('[PAN_REDACTED]'), 'Scrubber catches uppercase PAN with punctuation');
  assert(pii2.scrubbedText.includes('[AADHAAR_REDACTED]'), 'Scrubber catches hyphenated Aadhaar');


  // Test 12: IFSC Bank Resolver with fallback.
  // The test has no database or network, so the public IFSC feed is answered
  // from a fixture here; the real fetch is restored straight after.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (url === 'https://ifsc.razorpay.com/HDFC0000001') {
      return new Response(
        JSON.stringify({ IFSC: 'HDFC0000001', BANK: 'HDFC Bank', BRANCH: 'TEST FIXTURE BRANCH', MICR: null, NEFT: true, RTGS: true, UPI: true }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;
  const ifscRes = await app.request('/api/v1/statutory/ifsc/HDFC0000001', {
    method: 'GET',
    headers: { 'x-zerotax-timestamp': String(nowSec) },
  });
  assert(ifscRes.status === 200, 'GET /api/v1/statutory/ifsc/HDFC0000001 returns 200');
  const ifscJson = (await ifscRes.json()) as any;
  assert(ifscJson.ifscCode === 'HDFC0000001', 'IFSC code matches requested code');
  assert(typeof ifscJson.bankName === 'string', 'IFSC resolver returns bank name');
  globalThis.fetch = realFetch;

  // Test 13: Live Prefill Ingestion needs a signed-in device and valid input
  const prefillBody = {
    pan: 'ABCDE1234F',
    assessmentYear: '2026-27',
    sourceOrigin: 'WEBVIEW_TEST_HARNESS',
    transactions: [
      { grossAmount: 1200000, tdsWithheld: 85000, category: 'SALARY' },
      { grossAmount: 18000, tdsWithheld: 0, category: 'SAVINGS_INTEREST' }
    ]
  };
  const prefillUnauthRes = await app.request('/api/v1/portal/ingest-live-prefill', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-prefill-unauth',
      'x-zerotax-timestamp': String(nowSec),
    },
    body: JSON.stringify(prefillBody),
  });
  assert(prefillUnauthRes.status === 401, 'POST /api/v1/portal/ingest-live-prefill without DPoP auth returns 401');

  const deviceHeaders = await makeTestDevice('11111111-1111-4111-8111-111111111111');
  const prefillRes = await app.request('/api/v1/portal/ingest-live-prefill', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-prefill-ingest',
      'x-zerotax-timestamp': String(nowSec),
      ...(await deviceHeaders('POST', '/api/v1/portal/ingest-live-prefill')),
    },
    body: JSON.stringify(prefillBody),
  });
  assert(prefillRes.status === 200, 'POST /api/v1/portal/ingest-live-prefill with DPoP auth returns 200');
  const prefillJson = (await prefillRes.json()) as any;
  assert(prefillJson.success === true, 'Live prefill ingestion reports success');
  assert(prefillJson.recordCount === 2, 'Live prefill ingests 2 transactions');
  assert(prefillJson.aggregateGrossAmount === 1218000, 'Aggregate gross correctly summed');

  const prefillBadRes = await app.request('/api/v1/portal/ingest-live-prefill', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-prefill-bad',
      'x-zerotax-timestamp': String(nowSec),
      ...(await deviceHeaders('POST', '/api/v1/portal/ingest-live-prefill')),
    },
    body: JSON.stringify({ ...prefillBody, assessmentYear: "2026-27'; DROP TABLE users;--", isAdmin: true }),
  });
  assert(prefillBadRes.status === 400, 'Live prefill rejects a malformed assessment year and unknown fields');

  // Test 14: Return package for user upload (nothing is filed)
  const submitRes = await app.request('/api/v1/portal/submit', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-cbdt-submit',
      'x-zerotax-timestamp': String(nowSec),
    },
    body: JSON.stringify({
      pan: 'ABCDE1234F',
      assessmentYear: '2026-27',
      cbdtJsonPayload: {
        ITR1: {
          CreationInfo: { SWVersionNo: '1.0' },
          PersonalInfo: { PAN: 'ABCDE1234F' }
        }
      }
    }),
  });
  assert(submitRes.status === 200, 'POST /api/v1/portal/submit returns 200');
  const submitJson = (await submitRes.json()) as any;
  assert(submitJson.success === true, 'Return package is prepared');
  assert(submitJson.status === 'READY_FOR_UPLOAD' && submitJson.filed === false, 'Package says it is ready for upload and not filed');
  assert(submitJson.ackNumber === undefined, 'No acknowledgement number is invented');
  assert(submitJson.itrForm === 'ITR1' && submitJson.fileName === 'ITR1_AY2026-27_ABCDE1234F.json', 'Package names the ITR form and file');
  assert(/^[0-9a-f]{64}$/.test(submitJson.sha256), 'Package includes a SHA-256 of the JSON');
  assert(Array.isArray(submitJson.uploadSteps) && submitJson.uploadSteps.length >= 4, 'Package includes portal upload steps');

  // Test 15: Portal Driver Status & Priority Routing
  const driverStatusRes = await app.request('/api/v1/portal/driver-status', {
    method: 'GET',
    headers: { 'x-zerotax-timestamp': String(nowSec) },
  });
  assert(driverStatusRes.status === 200, 'GET /api/v1/portal/driver-status returns 200');
  const driverStatusJson = (await driverStatusRes.json()) as any;
  assert(driverStatusJson.success === true, 'Driver status reports success');
  assert(['QUICKO_ERI', 'CBDT_DIRECT_ERI', 'IN_APP_LIVE_DRIVER'].includes(driverStatusJson.activeDriver), 'Active driver is one of QUICKO_ERI, CBDT_DIRECT_ERI, IN_APP_LIVE_DRIVER');
  assert(driverStatusJson.inAppDriverActive === true, 'In-App Live Driver is active as resilient fallback');
  assert(driverStatusJson.capabilities.directFiling === false && driverStatusJson.capabilities.everify === false, 'Driver status does not claim direct filing or e-verify');
  assert(Array.isArray(driverStatusJson.priorityOrder) && driverStatusJson.priorityOrder.length > 0, 'Priority order contains active drivers');

  // Test 16: Portal e-Verification Router
  const everifyRes = await app.request('/api/v1/portal/everify', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-cbdt-everify',
      'x-zerotax-timestamp': String(nowSec),
    },
    body: JSON.stringify({
      pan: 'ABCDE1234F',
      acknowledgmentNumber: '880010100000011',
      otp: '123456',
      evcType: 'AADHAAR_OTP',
    }),
  });
  assert(everifyRes.status === 409, 'POST /api/v1/portal/everify returns 409');
  const everifyJson = (await everifyRes.json()) as any;
  assert(everifyJson.success === false && everifyJson.errorCode === 'EVERIFY_ON_PORTAL_ONLY', 'e-Verification points to the portal instead of faking success');
  assert(everifyJson.cpcVerificationRef === undefined, 'No CPC verification reference is invented');

  // Test 17: Vault sync schema accepts the exact fields the Android app sends
  {
    const cipher = Buffer.from('test-fixture-ciphertext-0123456789abcdef', 'utf8');
    const appShapedBody = {
      panBlindIndexHmac: 'a'.repeat(64),
      assessmentYear: '2026-27',
      relationshipTag: 'SELF',
      expectedPreviousVersion: 0,
      pbkdf2SaltHex: 'b'.repeat(64),
      aesGcmIvHex: 'c'.repeat(24),
      aesGcmAuthTagHex: 'd'.repeat(32),
      ciphertextPayloadBase64: cipher.toString('base64'),
      ciphertextSha256Hex: crypto.createHash('sha256').update(cipher).digest('hex'),
      devicePublicKeyB64: 'BHRlc3QtZGV2aWNlLWtleQ==',
      panE2EE: { ephemeralPublicKey: 'ZXBo', iv: 'aXY=', ciphertext: 'Y3Q=', scheme: 'ECIES-P256-AES256GCM' },
    };
    assert(VaultSyncPutSchema.safeParse(appShapedBody).success, 'Vault sync schema accepts the Android app payload');
    assert(!VaultSyncPutSchema.safeParse({ ...appShapedBody, unexpected: 'x' }).success, 'Vault sync schema still rejects unknown fields');
  }

  // Test 18: a client-made "live portal session" token can't read or write a PAN's snapshot
  {
    const forgedRes = await app.request('/api/v1/portal/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-zerotax-timestamp': String(Math.floor(Date.now() / 1000)) },
      body: JSON.stringify({
        pan: 'ABCDE1234F',
        txnId: crypto.randomUUID(),
        verificationToken: 'LIVE_OFFICIAL_WEB_PORTAL_SESSION_' + Date.now(),
        assessmentYear: '2026-27',
      }),
    });
    assert(forgedRes.status === 401, 'POST /portal/sync rejects a client-made session token with 401');
  }

  // Test 19: Play Integrity payload checks
  {
    const now = Date.now();
    const good = {
      requestDetails: { nonce: 'n-1', requestPackageName: env.GOOGLE_PLAY_PACKAGE_NAME, timestampMillis: String(now - 1000) },
      appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
      deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
    };
    assert(checkIntegrityPayload(good, 'n-1', 120_000, now).isValid, 'Play Integrity accepts a fresh, recognized app token');
    assert(
      checkIntegrityPayload({ ...good, appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' } }, 'n-1', 120_000, now).error === 'PLAY_INTEGRITY_APP_NOT_RECOGNIZED',
      'Play Integrity rejects a repackaged app'
    );
    assert(
      checkIntegrityPayload({ ...good, requestDetails: { ...good.requestDetails, timestampMillis: undefined } }, 'n-1', 120_000, now).isValid === false,
      'Play Integrity rejects a token with no time'
    );
    assert(checkIntegrityPayload(good, 'other-nonce', 120_000, now).isValid === false, 'Play Integrity rejects a wrong nonce');
  }

  // Test 20: AA webhook can't be faked with any well-formed signature header
  {
    const fakeJws = 'eyJhbGciOiJSUzI1NiJ9..ZmFrZS1zaWduYXR1cmU';
    const r = await app.request('/api/v1/aa/webhook/fi-ready', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-jws-signature': fakeJws, 'x-zerotax-timestamp': String(nowSec) },
      body: JSON.stringify({ consentId: crypto.randomUUID() }),
    });
    assert(r.status === 503 || r.status === 401, 'AA webhook refuses an unverifiable signature');
  }

  // Test 21: AA fetch only takes a UUID session id
  {
    const device = await makeTestDevice('33333333-3333-4333-8333-333333333333');
    const path = '/api/v1/aa/fi/fetch/..%2F..%2Fadmin';
    const r = await app.request(path, {
      headers: { 'x-zerotax-timestamp': String(nowSec), ...(await device('GET', path)) },
    });
    assert(r.status === 400 || r.status === 404, 'AA fetch rejects a session id that is not a UUID');
  }

  // Test 22: localhost check reads the host, not a substring
  assert(isLocalhostOrigin('http://localhost:3000') && !isLocalhostOrigin('https://localhost.evil.com'), 'Localhost origin check is exact');

  // Test 23: rate limiter blocks past the limit, per key
  {
    const mini = new Hono();
    mini.post('/x', rateLimit({ bucket: 'unit', limit: 3, windowMs: 60_000, store: new MemoryRateLimitStore(), key: (c) => c.req.header('k') || null }), (c) => c.text('ok'));
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await mini.request('/x', { method: 'POST', headers: { k: 'a' } })).status);
    assert(codes.join(',') === '200,200,200,429', 'Rate limiter allows 3 then returns 429');
    const blocked = await mini.request('/x', { method: 'POST', headers: { k: 'a' } });
    assert(Number(blocked.headers.get('retry-after')) > 0, 'Rate limited response has Retry-After');
    assert((await mini.request('/x', { method: 'POST', headers: { k: 'b' } })).status === 200, 'Another key has its own count');
    assert((await mini.request('/x', { method: 'POST' })).status === 200, 'Requests with no key skip the limiter');
  }

  // Test 24: sign-in endpoints are rate limited per client IP
  {
    const ipHeaders = { 'content-type': 'application/json', 'x-zerotax-timestamp': String(nowSec), 'x-vercel-forwarded-for': '203.0.113.24' };
    let last = 0;
    for (let i = 0; i < 21; i++) {
      last = (await app.request('/api/v1/auth/oauth/challenge', { method: 'POST', headers: ipHeaders, body: '{}' })).status;
    }
    assert(last === 429, 'POST /auth/oauth/challenge returns 429 after 20 requests a minute from one IP');
    const otherIp = await app.request('/api/v1/auth/oauth/challenge', {
      method: 'POST', headers: { ...ipHeaders, 'x-vercel-forwarded-for': '203.0.113.25' }, body: '{}',
    });
    assert(otherIp.status !== 429, 'Another IP is not blocked');
    let refreshLast = 0;
    for (let i = 0; i < 31; i++) {
      refreshLast = (await app.request('/api/v1/auth/token/refresh', { method: 'POST', headers: { ...ipHeaders, 'x-vercel-forwarded-for': '203.0.113.26' }, body: '{}' })).status;
    }
    assert(refreshLast === 429, 'POST /auth/token/refresh returns 429 after 30 requests a minute');
  }

  // Test 25: OTP requests are limited per PAN even from many IPs (fake test PAN)
  {
    let last = 0;
    for (let i = 0; i < 6; i++) {
      last = (await app.request('/api/v1/portal/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-zerotax-timestamp': String(nowSec), 'x-vercel-forwarded-for': `198.51.100.${i + 1}` },
        body: JSON.stringify({ pan: 'ZZZZZ9999Z', txnId: 'x', otp: 'abc' }),
      })).status;
    }
    assert(last !== 429, 'OTP verify allows a few attempts per PAN');
    for (let i = 6; i < 11; i++) {
      last = (await app.request('/api/v1/portal/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-zerotax-timestamp': String(nowSec), 'x-vercel-forwarded-for': `198.51.100.${i + 1}` },
        body: JSON.stringify({ pan: 'zzzzz9999z', txnId: 'x', otp: 'abc' }),
      })).status;
    }
    assert(last === 429, 'OTP verify returns 429 after 10 attempts for one PAN, whatever the IP or letter case');
  }

  // Test 26: production never signs tokens with a key made up per server instance
  {
    const savedNodeEnv = env.NODE_ENV;
    const savedPriv = env.ZEROTAX_ED25519_PRIVATE_KEY_PEM;
    const savedPub = env.ZEROTAX_ED25519_PUBLIC_KEY_PEM;
    let refused = false;
    try {
      (env as any).NODE_ENV = 'production';
      (env as any).ZEROTAX_ED25519_PRIVATE_KEY_PEM = undefined;
      (env as any).ZEROTAX_ED25519_PUBLIC_KEY_PEM = undefined;
      await signDpopBoundAccessToken('00000000-0000-4000-8000-000000000000', 'test-jkt');
    } catch {
      refused = true;
    } finally {
      (env as any).NODE_ENV = savedNodeEnv;
      (env as any).ZEROTAX_ED25519_PRIVATE_KEY_PEM = savedPriv;
      (env as any).ZEROTAX_ED25519_PUBLIC_KEY_PEM = savedPub;
    }
    assert(refused, 'Production refuses to sign access tokens without the configured Ed25519 key pair');
    const { accessToken } = await signDpopBoundAccessToken('00000000-0000-4000-8000-000000000000', 'test-jkt');
    assert(accessToken.split('.').length === 3, 'Outside production a local key still signs tokens for tests');
  }

  // Tests 27-28 need Postgres with the migrations applied; they are skipped without it.
  const dbReady = await queryDb('SELECT 1 FROM fcm_device_registrations LIMIT 1').then(() => true).catch(() => false);
  if (!dbReady) {
    console.log('  ⏭️  SKIP: device and AA ownership tests (no database)');
  } else {
    // Two fake test users.
    const makeUser = async () => {
      const rows = await queryDb(
        `INSERT INTO users (email_hmac_sha256, email_encrypted_bytea) VALUES ($1, $2) RETURNING user_id`,
        [crypto.randomBytes(32).toString('hex'), Buffer.from('test-fixture')]
      );
      return rows[0].user_id as string;
    };
    const userA = await makeUser();
    const userB = await makeUser();
    const deviceA = await makeTestDevice(userA);
    const deviceB = await makeTestDevice(userB);
    const call = async (dev: typeof deviceA, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-zerotax-timestamp': String(Math.floor(Date.now() / 1000)),
          'x-zerotax-request-id': crypto.randomUUID(),
          ...(await dev(method, path)),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    // Test 27: one account can't take over another account's push registration
    const phoneId = crypto.randomUUID();
    const reg = (token: string) => ({ deviceId: phoneId, fcmToken: token, preferredLocale: 'en-IN', advanceTaxAlertsEnabled: true });
    const firstReg = await call(deviceA, 'POST', '/api/v1/compliance/register-fcm', reg('token-of-user-a-0000000000'));
    assert(firstReg.status === 200, 'FCM: first registration of a device succeeds');
    const again = await call(deviceA, 'POST', '/api/v1/compliance/register-fcm', reg('token-of-user-a-1111111111'));
    assert(again.status === 200, 'FCM: the same account can refresh its own device token');
    const takeover = await call(deviceB, 'POST', '/api/v1/compliance/register-fcm', reg('token-of-user-b-2222222222'));
    assert(takeover.status === 409, 'FCM: another account registering the same device id gets 409');
    const rowAfter = await queryDb(
      `SELECT user_id, convert_from(fcm_token_encrypted, 'UTF8') AS token FROM fcm_device_registrations WHERE device_id = $1`,
      [phoneId]
    );
    assert(rowAfter[0]?.user_id === userA && rowAfter[0]?.token === 'token-of-user-a-1111111111', 'FCM: the device row still belongs to the first account with its token');
    const logoutA = await call(deviceA, 'POST', '/api/v1/auth/logout');
    assert(logoutA.status === 200, 'Logout succeeds');
    const freed = await call(deviceB, 'POST', '/api/v1/compliance/register-fcm', reg('token-of-user-b-3333333333'));
    assert(freed.status === 200, 'FCM: after the first account logs out, the next account can register that phone');

    // Test 28: AA data fetch only for the caller's own consent session
    const consentHandle = crypto.randomUUID();
    const consentRows = await queryDb(
      `INSERT INTO aa_fiu_consent_sessions (user_id, consent_handle, aa_provider_id, apk_ephemeral_x25519_pub_key_base64, apk_fiu_nonce_base64, expires_at)
       VALUES ($1, $2, 'test-aa', 'dGVzdC1maXh0dXJlLWtleS0wMDAwMDAwMA==', 'dGVzdC1ub25jZS0wMDAw', NOW() + INTERVAL '1 hour')
       RETURNING aa_session_id`,
      [userA, consentHandle]
    );
    const sessionOfA = consentRows[0].aa_session_id as string;
    const fiBody = { consentId: consentHandle, apkEphemeralX25519PublicKeyBase64: 'dGVzdC1maXh0dXJlLWtleS0wMDAwMDAwMA==', apkFiuNonceBase64: 'dGVzdC1ub25jZS0wMDAw' };
    const notReady = await call(deviceA, 'GET', `/api/v1/aa/fi/fetch/${sessionOfA}`);
    assert(notReady.status === 409, 'AA: fetch before the data request is refused as not ready');
    const bRequest = await call(deviceB, 'POST', '/api/v1/aa/fi/request', fiBody);
    assert(bRequest.status === 404, "AA: another account can't start a data request on someone else's consent");
    const aRequest = await call(deviceA, 'POST', '/api/v1/aa/fi/request', fiBody);
    const aRequestJson = (await aRequest.json()) as any;
    assert(aRequest.status === 200 && aRequestJson.sessionId === sessionOfA, "AA: the owner's data request returns their own session id");
    const aFetch = await call(deviceA, 'GET', `/api/v1/aa/fi/fetch/${sessionOfA}`);
    assert(aFetch.status === 200, 'AA: the owner can fetch their session');
    const bFetch = await call(deviceB, 'GET', `/api/v1/aa/fi/fetch/${sessionOfA}`);
    const unknownFetch = await call(deviceB, 'GET', `/api/v1/aa/fi/fetch/${crypto.randomUUID()}`);
    assert(bFetch.status === 404 && unknownFetch.status === 404, "AA: someone else's session id gets the same 404 as an unknown one");

    await queryDb('DELETE FROM users WHERE user_id = ANY($1::uuid[])', [[userA, userB]]);
  }

  console.log(`\n================================================================`);
  console.log(`Test Results: ${passed} Passed, ${failed} Failed`);
  console.log(`================================================================`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
