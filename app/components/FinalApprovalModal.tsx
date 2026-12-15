'use client';

import React, { useState } from 'react';
import { ShieldCheck, CheckCircle2, X, Download, FileText, Lock, ExternalLink } from 'lucide-react';
import { TaxPayerProfile, RegimeComparison, IncomeDetails } from '../types';

const PORTAL_STEPS = [
  'Sign in at eportal.incometax.gov.in with your own PAN and password.',
  'Go to e-File > Income Tax Returns > File Income Tax Return and pick this assessment year.',
  'Check the pre-filled data against this summary, correct anything that differs, and submit.',
  'e-Verify within 30 days (Aadhaar OTP, net banking or EVC), or post the signed ITR-V to CPC Bengaluru.',
];

interface FinalApprovalModalProps {
  isOpen: boolean;
  onClose: () => void;
  profile: TaxPayerProfile;
  regime: RegimeComparison;
  income: IncomeDetails;
}

export default function FinalApprovalModal({
  isOpen,
  onClose,
  profile,
  regime,
  income,
}: FinalApprovalModalProps) {
  const [agreed, setAgreed] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [prepared, setPrepared] = useState<{
    fileName: string;
    preparedAt: string;
    sha256: string;
    ay: string;
    section: string;
  } | null>(null);

  if (!isOpen) return null;

  const isNew = regime.recommended === 'NEW';
  const selectedRegimeData = isNew ? regime.newRegime : regime.oldRegime;
  const isITRU = profile.filingSection === '139(8A)';
  const panOk = /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(profile.pan);

  // Nothing here files a return. ZeroTax prepares a computation summary on
  // this device; the taxpayer files it themselves on the ITD e-Filing portal.
  const handlePrepare = async () => {
    if (!agreed || preparing || !panOk) return;
    setPreparing(true);
    try {
      const summary = {
        kind: 'ZEROTAX_COMPUTATION_SUMMARY',
        note: 'Not an ITR filing and not the ITD schema JSON. Use these figures to file on https://eportal.incometax.gov.in.',
        assessmentYear: profile.assessmentYear,
        financialYear: profile.financialYear,
        filingSection: profile.filingSection,
        pan: profile.pan,
        name: profile.name,
        recommendedRegime: regime.recommended,
        grossSalary: income.grossSalary,
        taxableIncome: selectedRegimeData.taxableIncome,
        totalTaxPayable: selectedRegimeData.totalTaxPayable,
        itrUAdditionalTax: isITRU ? regime.itrUAdditionalTax ?? 0 : undefined,
        refundAccount: { bank: profile.bankName, accountMasked: profile.bankAccountMasked },
        portalSteps: PORTAL_STEPS,
        preparedAt: new Date().toISOString(),
      };
      const json = JSON.stringify(summary, null, 2);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
      const sha256 = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
      const fileName = `ZeroTax_Computation_AY${profile.assessmentYear}_${profile.pan}.json`;

      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      link.click();
      URL.revokeObjectURL(url);

      setPrepared({
        fileName,
        preparedAt: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
        sha256,
        ay: profile.assessmentYear,
        section: profile.filingSection,
      });
    } finally {
      setPreparing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-md">
      <div className="w-full max-w-lg bg-slate-900 border border-slate-700/80 rounded-3xl shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200">
        
        {/* Header */}
        <div className="px-5 py-4 bg-gradient-to-r from-slate-900 via-slate-850 to-slate-900 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white tracking-tight">
                Review &amp; Download Your Return Figures
              </h3>
              <p className="text-xs text-slate-400">
                Assessment Year {profile.assessmentYear} (FY {profile.financialYear}) • u/s {profile.filingSection}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white rounded-xl hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-5 sm:p-6 space-y-4">
          {!prepared ? (
            <>
              {/* Security Banner */}
              <div className="bg-amber-950/30 border border-amber-800/40 rounded-2xl p-3.5 flex items-start space-x-3">
                <Lock className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                <p className="text-xs text-amber-200/90 leading-relaxed">
                  <strong className="text-amber-100">Not filed yet:</strong> ZeroTax does not send your return to the Income Tax Department. You file it yourself on the e-Filing portal under <strong>Section {profile.filingSection}</strong> and e-verify it there.
                </p>
              </div>

              {/* Final Summary Card */}
              <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 space-y-2.5 text-xs">
                <div className="flex justify-between py-1 border-b border-slate-800/80">
                  <span className="text-slate-400">Taxpayer Legal Name</span>
                  <span className="font-bold text-white">{profile.name}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-800/80">
                  <span className="text-slate-400">Permanent Account Number (PAN)</span>
                  <span className="font-mono font-bold text-white tracking-wider">{profile.pan}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-800/80">
                  <span className="text-slate-400">Assessment Year &amp; Section</span>
                  <span className="font-bold text-emerald-400">AY {profile.assessmentYear} (Sec {profile.filingSection})</span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-800/80">
                  <span className="text-slate-400">Optimal Filing Regime</span>
                  <span className="font-bold text-white">{regime.recommended} Tax Regime</span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-800/80">
                  <span className="text-slate-400">Gross Total Income</span>
                  <span className="font-mono text-slate-200">₹{income.grossSalary.toLocaleString('en-IN')}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-slate-800/80">
                  <span className="text-slate-400">Net Taxable Income</span>
                  <span className="font-mono text-slate-200">₹{selectedRegimeData.taxableIncome.toLocaleString('en-IN')}</span>
                </div>
                <div className="flex justify-between py-1.5 font-bold text-sm">
                  <span className="text-white">Net Tax Payable</span>
                  <span className="font-mono text-emerald-400 font-black">
                    ₹{selectedRegimeData.totalTaxPayable.toLocaleString('en-IN')}
                  </span>
                </div>
                {isITRU && regime.itrUAdditionalTax && regime.itrUAdditionalTax > 0 ? (
                  <div className="flex justify-between py-1 text-amber-300 font-mono">
                    <span>Sec 140B Additional Tax</span>
                    <span>₹{regime.itrUAdditionalTax.toLocaleString('en-IN')}</span>
                  </div>
                ) : null}
                <div className="flex justify-between pt-1 text-[11px] text-slate-400 border-t border-slate-800/80">
                  <span>Refund Direct-Credit Account</span>
                  <span className="font-mono text-slate-300">{profile.bankName} ({profile.bankAccountMasked})</span>
                </div>
              </div>

              {/* User Consent Checkbox */}
              <label className="flex items-start space-x-3 p-3.5 bg-slate-950/60 border border-slate-800 rounded-2xl cursor-pointer hover:bg-slate-950/90 transition-colors">
                <input
                  type="checkbox"
                  checked={agreed}
                  onChange={(e) => setAgreed(e.target.checked)}
                  className="w-4 h-4 mt-0.5 rounded border-slate-700 text-emerald-500 focus:ring-emerald-500 bg-slate-900"
                />
                <span className="text-xs text-slate-300 leading-relaxed">
                  I have checked these figures for <strong>AY {profile.assessmentYear}</strong>. I understand ZeroTax only prepares a summary on this device, and that I file and e-verify the return myself on the Income Tax e-Filing portal.
                </span>
              </label>

              {!panOk && (
                <p className="text-xs text-amber-300 px-1">Add your PAN in the Identity step first. The summary file is named with it.</p>
              )}

              {/* Action Buttons */}
              <div className="flex items-center justify-end space-x-3 pt-2">
                <button
                  onClick={onClose}
                  className="px-5 py-2.5 text-xs text-slate-400 hover:text-white rounded-xl transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handlePrepare}
                  disabled={!agreed || preparing || !panOk}
                  className="px-6 py-3 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-40 text-white text-xs sm:text-sm font-bold rounded-xl shadow-xl shadow-emerald-600/25 transition-all flex items-center space-x-2"
                >
                  {preparing ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      <span>Preparing file...</span>
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      <span>Download Summary (AY {profile.assessmentYear})</span>
                    </>
                  )}
                </button>
              </div>
            </>
          ) : (
            /* Prepared (not filed) screen */
            <div className="py-4 text-center space-y-4">
              <div className="w-16 h-16 rounded-2xl bg-sky-500/20 border-2 border-sky-500/50 flex items-center justify-center text-sky-400 mx-auto shadow-xl shadow-sky-500/20">
                <FileText className="w-9 h-9" />
              </div>
              <div>
                <h4 className="text-lg font-black text-white">
                  AY {prepared.ay} summary downloaded
                </h4>
                <p className="text-xs text-slate-400 mt-1">
                  Your return is not filed yet. Finish these steps on the e-Filing portal under Section {prepared.section}.
                </p>
              </div>

              <ol className="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 text-xs text-left space-y-2 list-decimal list-inside text-slate-300">
                {PORTAL_STEPS.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>

              <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 text-xs text-left space-y-2.5">
                <div className="flex justify-between">
                  <span className="text-slate-400">File:</span>
                  <span className="font-mono text-slate-200 break-all">{prepared.fileName}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Prepared:</span>
                  <span className="font-mono text-slate-200">{prepared.preparedAt}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Status:</span>
                  <span className="text-amber-300 font-bold">Not filed. Not e-verified.</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">SHA-256:</span>
                  <span className="font-mono text-[10px] text-slate-400 break-all">{prepared.sha256}</span>
                </div>
              </div>

              <div className="pt-2 flex items-center justify-center space-x-3">
                <a
                  href="https://eportal.incometax.gov.in"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-5 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-xl flex items-center space-x-2 transition-colors border border-slate-700"
                >
                  <ExternalLink className="w-4 h-4" />
                  <span>Open e-Filing Portal</span>
                </a>
                <button
                  onClick={onClose}
                  className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold rounded-xl transition-colors"
                >
                  Done
                </button>
              </div>
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
