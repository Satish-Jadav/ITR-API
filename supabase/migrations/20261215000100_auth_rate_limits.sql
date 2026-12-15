-- Shared counters for login and OTP rate limits (src/middleware/rateLimit.ts).
-- Every serverless instance writes here, so a limit holds across instances.
-- Keys are SHA-256 hashes; no raw IP address or PAN is stored.

CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
  bucket       text        NOT NULL,
  key_hash     char(64)    NOT NULL,
  window_start timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  hits         integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, key_hash, window_start)
);

CREATE INDEX IF NOT EXISTS auth_rate_limits_expires_idx ON public.auth_rate_limits (expires_at);

-- Only the server's own database role uses this table.
ALTER TABLE public.auth_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.auth_rate_limits FROM anon, authenticated;
