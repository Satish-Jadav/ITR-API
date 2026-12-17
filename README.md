# ZeroTax API: Production Node.js + Vercel Serverless & Supabase Backend

Zero-Knowledge, CERT-In / RBI / DPDP Act 2023 hardened backend API for the **ZeroTax-Local** Android application.

## Key Capabilities

- **OAuth 2.1 PKCE + RFC 9449 DPoP + Google Play Integrity:** Device-hardware-bound access tokens preventing token replay, emulator bot abuse, and repackaged APK execution.
- **Supabase PostgreSQL & Supabase Storage Co-Location:** Relational metadata, RLS, and opaque `.ztvault` client-encrypted backups stored in Supabase in region `ap-south-1` (Mumbai).
- **Zero-Knowledge Architecture:** Zero plaintext PAN, Aadhaar, salary, or bank details are stored or logged.
- **Live data from the Income Tax portal only:** No paid data API is used. Pre-fill, AIS and 26AS come from the user's own session in the app's portal window. Account Aggregator bank linking is switched off (`/api/v1/aa/*` answers `410 AA_NOT_AVAILABLE`), and the PAN check is a format check only; it does not look up ITD records.
- **Ed25519 Statutory OTA Updates:** AY 2026-27 rules (CII 376, Section 87A rebate, standard deduction ₹75,000), SBI TTBR rates (Rule 115), and grandfathered Jan 31 2018 FMVs.
- **Return preparation, not e-filing:** The API ingests pre-fill and 26AS/AIS data the user brings from the ITD portal, checks the ITR JSON, and returns it as a package for the user to upload on eportal.incometax.gov.in. No ERI gateway is connected, so nothing is filed or e-verified by this service.
- **VAPT Hardened:** OWASP API Top 10 + CERT-In compliance with strict Zod validation, parameterization, and anti-replay timestamp skew windows.

## Project Structure

One Next.js 15 app serves both the web UI and the Hono API.

```
.
├── app/
│   ├── api/[[...route]]/route.ts  # Mounts the Hono API at /api/* (Vercel function)
│   ├── health/                    # /health route
│   ├── page.tsx, components/      # Web tax calculator and return preparation UI
│   └── utils/taxCalculator.ts     # New vs old regime calculator (AY 2024-25 to 2026-27)
├── src/
│   ├── app.ts                     # Hono app with global routes & error handler
│   ├── config/                    # env.ts (Zod env), supabase.ts (Postgres), logger.ts
│   ├── security/                  # vaptGuards, dpopVerifier, playIntegrity, verhoeffScrubber
│   ├── middleware/                # edgeFirewall (anti-replay, CORS), authGuard (DPoP + JWT)
│   ├── routes/                    # auth, statutory, vault, aa, ai, chat, compliance, portal, cron
│   └── services/                  # portalDriverService (return package), vault, statutory, audit
├── scripts/
│   ├── test-api.ts                # API route tests (run without a database)
│   ├── test-tax-calculator.ts     # Calculator checks against hand-worked figures
│   ├── check-hidden-code.py       # CI guard against hidden build hooks and obfuscated code
│   ├── db-push.js                 # Drizzle schema provisioner
│   └── generate-keys.js           # Ed25519 key and pepper generator
├── supabase/                      # migrations/ and seed/ (AY 2026-27 statutory data)
└── DEPLOYMENT.md                  # Production deployment guide
```

## Quick Start (Development & Verification)

### Prerequisites
- Node.js 22 LTS or later
- npm 10+

### Setup Commands
```bash
# 1. Install dependencies
npm ci

# 2. Generate Ed25519 signing keys and the blind-index pepper (prints env lines)
npm run generate-keys

# 3. Run the tests (no database or network needed)
npm test            # API routes and security checks
npm run test:calc   # tax calculator figures

# 4. Type-check, scan for hidden code, and build
npm run lint
npm run check:hidden-code
npm run build

# 5. Launch local development server (web UI and API on http://localhost:3000)
npm run dev
```

CI (`.github/workflows/zerotax-web-api-ci.yml`) runs the hidden-code check, the calculator tests and `next build` on every push.

## Core API Endpoints

| Head | Endpoint | Method | Description |
|---|---|---|---|
| **Portal** | `/api/v1/portal/driver-status` | `GET` | What the service can do (prepares returns; does not file) |
| **Portal** | `/api/v1/portal/ingest-live-prefill` | `POST` | Stores pre-fill/AIS records the user captured from the ITD portal |
| **Portal** | `/api/v1/portal/sync` | `POST` | Concurrent pre-fill, 26AS TDS & AIS hydration |
| **Portal** | `/api/v1/portal/submit` | `POST` | Checks the ITR JSON and returns it for upload (`READY_FOR_UPLOAD`, not filed) |
| **Portal** | `/api/v1/portal/everify` | `POST` | Answers `409 EVERIFY_ON_PORTAL_ONLY`: e-verify on the ITD portal |
| **Auth** | `/api/v1/auth/exchange` | `POST` | Hardware-bound DPoP & Play Integrity token exchange |
| **Statutory**| `/api/v1/statutory/manifest` | `GET` | AY 2026-27 rules (CII 376, Section 87A, 80C..80U) |
| **Statutory**| `/api/v1/statutory/timeline` | `GET` | Live statutory deadlines & advance tax milestones |
| **Vault** | `/api/v1/vault/sync` | `PUT` / `GET` | Zero-knowledge encrypted `.ztvault` state storage |
| **AI** | `/api/v1/ai/copilot-intent` | `POST` | Gemini AI tax guidance (sanitized input) |
| **AI** | `/api/v1/ai/form16-extract`, `/ais-scan` | `POST` | Extract figures from Form 16 / AIS documents |

For production deployment to Vercel and Supabase, see [DEPLOYMENT.md](DEPLOYMENT.md).
