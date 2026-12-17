import { Hono } from 'hono';

/**
 * Account Aggregator (bank data) is switched off.
 *
 * Fetching bank statements through an RBI Account Aggregator needs a paid,
 * licensed FIU gateway (consent screens, FI fetch, Sahamati webhooks). ZeroTax
 * does not use any paid data API: live tax data comes only from the Income Tax
 * portal, through the in-app portal window where the user signs in themselves.
 *
 * Bank interest is in the user's AIS on the portal, and a bank statement can be
 * imported from a file on the phone. Every AA route answers 410 and says so,
 * instead of pretending a consent or a data fetch happened.
 */
export const AA_SWITCHED_OFF = {
  success: false,
  errorCode: 'AA_NOT_AVAILABLE',
  message:
    'Bank account linking through an Account Aggregator is not available. ' +
    'Sign in to the Income Tax portal in the app to bring in your AIS, which lists bank interest, ' +
    'or import a bank statement file.',
  alternatives: ['ITD_PORTAL_AIS', 'BANK_STATEMENT_FILE'],
} as const;

export const aaRoutes = new Hono();

aaRoutes.all('*', (c) => c.json(AA_SWITCHED_OFF, 410));
