import crypto from 'node:crypto';
import { logger } from '../config/logger.js';

export type PortalDriverType = 'IN_APP_LIVE_DRIVER';

export interface OtpSession {
  txnId: string;
  pan: string;
  hashedOtp: string;
  salt: string;
  purpose: string;
  attempts: number;
  verified: boolean;
  verificationToken: string | null;
  cpcVerificationRef: string | null;
  driverOrigin: PortalDriverType;
  createdAt: number;
  expiresAt: number;
  lastRequestedAt: number;
  rawOtp?: string;
}

export interface DriverStatusResponse {
  success: boolean;
  activeDriver: PortalDriverType;
  priorityOrder: PortalDriverType[];
  inAppDriverActive: boolean;
  capabilities: {
    prefillOtp: boolean;
    prefillDirectFetch: boolean;
    directFiling: boolean;
    everify: boolean;
    inAppSessionCapture: boolean;
    offlineUtilityJsonUpload: boolean;
  };
  description: string;
}

// In-memory session tracking
export const devInMemorySessions = new Map<string, OtpSession>();
export const devPanToTxnMap = new Map<string, string>();
export const ipOtpRequests = new Map<string, { count: number; resetAt: number }>();

export class PortalDriverService {
  public static getActiveDriver(): PortalDriverType {
    return 'IN_APP_LIVE_DRIVER';
  }

  public static getDriverStatus(): DriverStatusResponse {
    return {
      success: true,
      activeDriver: 'IN_APP_LIVE_DRIVER',
      priorityOrder: ['IN_APP_LIVE_DRIVER'],
      inAppDriverActive: true,
      capabilities: {
        prefillOtp: false,
        prefillDirectFetch: false,
        // This service never transmits a return to the ITD portal and cannot
        // e-verify one. It prepares the return JSON for the user to upload.
        directFiling: false,
        everify: false,
        inAppSessionCapture: true,
        offlineUtilityJsonUpload: true,
      },
      description: 'Prepares the ITR JSON for you to upload yourself on eportal.incometax.gov.in (e-File > Income Tax Returns > File Income Tax Return > Upload JSON), then e-verify there. Nothing is filed by this service.',
    };
  }

  /**
   * Checks the PAN's format and entity letter. This is not a lookup against
   * Income Tax Department records: that needs a paid PAN verification API,
   * which ZeroTax does not use. The taxpayer's name and details come from the
   * ITD portal after the user signs in there, so no name is returned here.
   */
  public static async verifyPanLive(pan: string): Promise<{
    success: boolean;
    pan: string;
    status?: string;
    category?: string;
    checkType: 'FORMAT_ONLY';
    isLive: boolean;
    message: string;
  }> {
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) {
      return {
        success: false,
        pan,
        checkType: 'FORMAT_ONLY',
        isLive: false,
        message: 'Invalid PAN format. Must be 10 alphanumeric characters (e.g. ABCDE1234F).',
      };
    }

    const entityChar = pan[3];
    const categoryMap: Record<string, string> = {
      P: 'individual',
      C: 'company',
      H: 'huf',
      F: 'firm',
      A: 'aop',
      T: 'trust',
      B: 'boi',
      L: 'local_authority',
      J: 'artificial_juridical_person',
      G: 'government',
    };
    const category = categoryMap[entityChar];
    if (!category) {
      return {
        success: false,
        pan,
        checkType: 'FORMAT_ONLY',
        isLive: false,
        message: `The 4th character of a PAN shows the holder type; '${entityChar}' is not one of them.`,
      };
    }

    return {
      success: true,
      pan,
      status: 'FORMAT_VALID',
      category,
      checkType: 'FORMAT_ONLY',
      isLive: false,
      message:
        'PAN format is valid. This is not a check against Income Tax Department records; ' +
        'your name and details come from the e-Filing portal when you sign in there.',
    };
  }

  public static async requestPrefillOtp(
    pan: string,
    _purpose: string,
    _clientIp: string = '127.0.0.1'
  ): Promise<{
    success: boolean;
    driver: PortalDriverType;
    txnId?: string;
    maskedMobile?: string;
    cooldownSeconds?: number;
    expiresAtIso?: string;
    errorCode?: string;
    message: string;
  }> {
    // 100% Zero-Mock Rule: When direct ERI gateway is not active,
    // do not synthesize a fake masked phone number or fake OTP dispatch.
    // Instead, guide the assessee to In-App Official ITD Web Login where ITD dispatches authentic OTPs.
    return {
      success: false,
      driver: 'IN_APP_LIVE_DRIVER',
      errorCode: 'ERI_GATEWAY_NOT_CONFIGURED',
      message: 'Aadhaar OTP is dispatched directly by UIDAI & ITD during official portal login. Please authenticate via In-App ITD Web Portal login.',
    };
  }

  public static async verifyPrefillOtp(
    pan: string,
    txnId: string,
    _otp: string
  ): Promise<{
    success: boolean;
    driver: PortalDriverType;
    txnId: string;
    verificationToken?: string;
    cpcVerificationRef?: string;
    verifiedAtIso?: string;
    message: string;
  }> {
    const mem = devInMemorySessions.get(txnId);
    if (mem && mem.pan === pan && mem.verified && mem.verificationToken) {
      return {
        success: true,
        driver: 'IN_APP_LIVE_DRIVER',
        txnId,
        verificationToken: mem.verificationToken,
        // Only pass on a reference that was really issued; never invent one.
        cpcVerificationRef: mem.cpcVerificationRef || undefined,
        verifiedAtIso: new Date().toISOString(),
        message: 'Session verified successfully.',
      };
    }
    const error: any = new Error('No active verified OTP session found. Please authenticate via In-App ITD Web Portal login.');
    error.statusCode = 400;
    error.errorCode = 'SESSION_NOT_FOUND';
    throw error;
  }

  /**
   * Builds the return package for the user to upload on the ITD e-Filing portal.
   *
   * This does NOT file anything. There is no ERI gateway behind this service,
   * so it never returns an acknowledgement number. The ITD issues the real
   * acknowledgement only after the user uploads the JSON and submits it on
   * eportal.incometax.gov.in.
   */
  public static async submitReturn(
    pan: string,
    ay: string,
    parsedCbdtPayload: any,
    _bankAccount?: any
  ): Promise<ReturnPackageResponse> {
    const itrForm = detectItrForm(parsedCbdtPayload);
    const json = JSON.stringify(parsedCbdtPayload);
    const sha256 = crypto.createHash('sha256').update(json).digest('hex');
    logger.info(`[RETURN PACKAGE] Prepared ${itrForm} JSON for AY ${ay} (not filed; user uploads it on the portal)`);
    return {
      success: true,
      driver: 'IN_APP_LIVE_DRIVER',
      status: 'READY_FOR_UPLOAD',
      filingMode: 'USER_UPLOAD',
      filed: false,
      pan,
      assessmentYear: ay,
      itrForm,
      fileName: `${itrForm}_AY${ay}_${pan}.json`,
      sha256,
      preparedAtIso: new Date().toISOString(),
      cbdtJsonPayload: parsedCbdtPayload,
      uploadSteps: PORTAL_UPLOAD_STEPS,
      message: `Your ${itrForm} JSON for AY ${ay} is ready. It has not been filed. Upload it on the Income Tax e-Filing portal, submit it there, then e-verify within 30 days.`,
    };
  }

  /**
   * e-Verification can only happen on the ITD portal (or by sending a signed
   * ITR-V to CPC). This service cannot do it, so it says so instead of
   * returning a made-up "verified" status.
   */
  public static async eVerifyReturn(
    _pan: string,
    _ackNo: string,
    _otp: string,
    _evcType: string = 'AADHAAR_OTP'
  ): Promise<never> {
    const error: any = new Error(
      'e-Verification is done on eportal.incometax.gov.in (e-File > e-Verify ITR) after you upload and submit your return. This service cannot e-verify a return.'
    );
    error.statusCode = 409;
    error.errorCode = 'EVERIFY_ON_PORTAL_ONLY';
    throw error;
  }
}

export interface ReturnPackageResponse {
  success: boolean;
  driver: PortalDriverType;
  status: 'READY_FOR_UPLOAD';
  filingMode: 'USER_UPLOAD';
  filed: false;
  pan: string;
  assessmentYear: string;
  itrForm: string;
  fileName: string;
  sha256: string;
  preparedAtIso: string;
  cbdtJsonPayload: any;
  uploadSteps: string[];
  message: string;
}

export const PORTAL_UPLOAD_STEPS: string[] = [
  'Sign in at https://eportal.incometax.gov.in with your own PAN and password.',
  'Go to e-File > Income Tax Returns > File Income Tax Return.',
  'Choose the assessment year, the Online/Offline mode "Offline", and the same ITR form.',
  'Upload the downloaded JSON file, review the figures the portal shows, and submit.',
  'e-Verify within 30 days (Aadhaar OTP, net banking, or EVC), or post the signed ITR-V to CPC Bengaluru.',
];

export function detectItrForm(payload: any): string {
  for (const key of ['ITR1', 'ITR2', 'ITR3', 'ITR4']) {
    if (payload && typeof payload === 'object' && key in payload) return key;
  }
  if (payload?.ITR && typeof payload.ITR === 'object') {
    for (const key of ['ITR1', 'ITR2', 'ITR3', 'ITR4']) {
      if (key in payload.ITR) return key;
    }
  }
  return 'ITR';
}
