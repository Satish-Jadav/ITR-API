(process.env as any).NODE_ENV = 'test';
import { app } from '../src/app.js';
import { scrubVerhoeffAndPan } from '../src/security/verhoeffScrubber.js';
import { VaultSyncPutSchema } from '../src/security/vaptGuards.js';
import crypto from 'node:crypto';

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

  // Test 13: Live Prefill Ingestion
  const prefillRes = await app.request('/api/v1/portal/ingest-live-prefill', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zerotax-request-id': 'req-test-prefill-ingest',
      'x-zerotax-timestamp': String(nowSec),
    },
    body: JSON.stringify({
      pan: 'ABCDE1234F',
      assessmentYear: '2026-27',
      sourceOrigin: 'WEBVIEW_TEST_HARNESS',
      transactions: [
        { grossAmount: 1200000, tdsWithheld: 85000, category: 'SALARY' },
        { grossAmount: 18000, tdsWithheld: 0, category: 'SAVINGS_INTEREST' }
      ]
    }),
  });
  assert(prefillRes.status === 200, 'POST /api/v1/portal/ingest-live-prefill returns 200');
  const prefillJson = (await prefillRes.json()) as any;
  assert(prefillJson.success === true, 'Live prefill ingestion reports success');
  assert(prefillJson.recordCount === 2, 'Live prefill ingests 2 transactions');
  assert(prefillJson.aggregateGrossAmount === 1218000, 'Aggregate gross correctly summed');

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

  // Test 19: Account Aggregator is switched off (no paid bank-data gateway)
  for (const [method, path] of [
    ['POST', '/api/v1/aa/consent/create'],
    ['GET', '/api/v1/aa/fi/fetch/' + crypto.randomUUID()],
    ['POST', '/api/v1/aa/webhook/fi-ready'],
  ] as const) {
    const aaRes = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-zerotax-timestamp': String(Math.floor(Date.now() / 1000)) },
      ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
    });
    const aaJson = (await aaRes.json()) as any;
    assert(aaRes.status === 410 && aaJson.errorCode === 'AA_NOT_AVAILABLE', `${method} ${path.replace(/[0-9a-f-]{36}$/, ':id')} answers 410 AA_NOT_AVAILABLE`);
  }

  // Test 20: PAN check is a format check only and never makes up a name
  {
    const panRes = await app.request('/api/v1/portal/pan/ABCPE1234F/verify', {
      headers: { 'x-zerotax-timestamp': String(Math.floor(Date.now() / 1000)) },
    });
    const panJson = (await panRes.json()) as any;
    assert(panRes.status === 200 && panJson.checkType === 'FORMAT_ONLY' && panJson.isLive === false, 'PAN check says it is format only');
    assert(!('fullName' in panJson), 'PAN check returns no taxpayer name');
    const badEntity = await app.request('/api/v1/portal/pan/ABCXE1234F/verify', {
      headers: { 'x-zerotax-timestamp': String(Math.floor(Date.now() / 1000)) },
    });
    assert(badEntity.status === 400, 'PAN with an unknown holder-type letter is refused');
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
