import { IncomeDetails, DeductionsDetails, RegimeComparison, AssessmentYear, FilingSection } from '../types';

/**
 * CBDT Tax Calculator supporting:
 * - AY 2026-27 (FY 2025-26): Current Year (₹75,000 New Regime Std Deduction, 4-8-12-16-20-24 Slabs, 87A up to ₹12 L)
 * - AY 2025-26 (FY 2024-25): Previous Year (₹75,000 New Regime Std Deduction, 3-7-10-12-15 Slabs, Belated/Revised/ITR-U)
 * - AY 2024-25 (FY 2023-24): Previous Year (₹50,000 New Regime Std Deduction, 3-6-9-12-15 Slabs, ITR-U u/s 139(8A))
 */
type Slab = { upTo: number; rate: number };

const NEW_REGIME_RULES: Record<string, { slabs: Slab[]; rebateLimit: number; maxRebate: number }> = {
  '2024-25': {
    slabs: [
      { upTo: 300000, rate: 0 }, { upTo: 600000, rate: 0.05 }, { upTo: 900000, rate: 0.10 },
      { upTo: 1200000, rate: 0.15 }, { upTo: 1500000, rate: 0.20 }, { upTo: Infinity, rate: 0.30 },
    ],
    rebateLimit: 700000,
    maxRebate: 25000,
  },
  '2025-26': {
    slabs: [
      { upTo: 300000, rate: 0 }, { upTo: 700000, rate: 0.05 }, { upTo: 1000000, rate: 0.10 },
      { upTo: 1200000, rate: 0.15 }, { upTo: 1500000, rate: 0.20 }, { upTo: Infinity, rate: 0.30 },
    ],
    rebateLimit: 700000,
    maxRebate: 25000,
  },
  '2026-27': {
    slabs: [
      { upTo: 400000, rate: 0 }, { upTo: 800000, rate: 0.05 }, { upTo: 1200000, rate: 0.10 },
      { upTo: 1600000, rate: 0.15 }, { upTo: 2000000, rate: 0.20 }, { upTo: 2400000, rate: 0.25 },
      { upTo: Infinity, rate: 0.30 },
    ],
    rebateLimit: 1200000,
    maxRebate: 60000,
  },
};

export function taxOnSlabs(income: number, slabs: Slab[]): number {
  let tax = 0;
  let lower = 0;
  for (const { upTo, rate } of slabs) {
    if (income <= lower) break;
    tax += (Math.min(income, upTo) - lower) * rate;
    lower = upTo;
  }
  return tax;
}

export function calculateTaxes(
  income: IncomeDetails,
  deductions: DeductionsDetails,
  assessmentYear: AssessmentYear = '2026-27',
  filingSection: FilingSection = '139(1)'
): RegimeComparison {
  const isAY2024 = assessmentYear === '2024-25';
  
  // Standard Deduction in New Regime:
  // AY 2024-25: ₹50,000
  // AY 2025-26 & AY 2026-27: ₹75,000
  const stdDeductionNew = isAY2024 ? 50000 : 75000;

  // ----------------------------------------------------
  // 1. NEW REGIME (Section 115BAC)
  // ----------------------------------------------------
  const grossSalary = income.grossSalary;
  const netSalaryNew = Math.max(0, grossSalary - stdDeductionNew);
  const otherIncomeTotal = income.savingsInterest + income.fdInterest + income.otherIncome;
  
  const grossTotalIncomeNew = netSalaryNew + otherIncomeTotal;
  const totalDeductionsNew = deductions.sec80CCD_2; // Only employer NPS allowed in New Regime
  const taxableIncomeNew = Math.max(0, grossTotalIncomeNew - totalDeductionsNew);

  // New regime slabs and Section 87A rebate by assessment year:
  // - AY 2024-25 (Finance Act 2023): 3-6-9-12-15 L; rebate up to ₹25,000 when income ≤ ₹7 L
  // - AY 2025-26 (Finance (No. 2) Act 2024): 3-7-10-12-15 L; rebate up to ₹25,000 when income ≤ ₹7 L
  // - AY 2026-27 (Finance Act 2025): 4-8-12-16-20-24 L; rebate up to ₹60,000 when income ≤ ₹12 L
  // Marginal relief above the rebate limit: tax cannot exceed the income above that limit.
  const newRegimeRules = NEW_REGIME_RULES[assessmentYear] ?? NEW_REGIME_RULES['2026-27'];
  const basicTaxNew = taxOnSlabs(taxableIncomeNew, newRegimeRules.slabs);

  let rebate87ANew = 0;
  if (taxableIncomeNew <= newRegimeRules.rebateLimit) {
    rebate87ANew = Math.min(basicTaxNew, newRegimeRules.maxRebate);
  } else {
    const excessOverLimit = taxableIncomeNew - newRegimeRules.rebateLimit;
    if (basicTaxNew > excessOverLimit) {
      rebate87ANew = basicTaxNew - excessOverLimit; // marginal relief
    }
  }

  const taxAfterRebateNew = Math.max(0, basicTaxNew - rebate87ANew);
  const cessNew = Math.round(taxAfterRebateNew * 0.04);
  let totalTaxPayableNew = taxAfterRebateNew + cessNew;

  // ----------------------------------------------------
  // 2. OLD REGIME
  // Standard Deduction: ₹50,000 + Prof Tax
  // ----------------------------------------------------
  const salaryDeductionsOld = income.standardDeductionOld + income.professionalTax;
  const netSalaryOld = Math.max(0, grossSalary - salaryDeductionsOld);
  
  // House property loss (max 2,00,000)
  const homeLoanLoss = Math.min(200000, income.homeLoanInterestSelfOccupied);
  const housePropertyIncome = -homeLoanLoss;

  const grossTotalIncomeOld = Math.max(0, netSalaryOld + housePropertyIncome + otherIncomeTotal);

  // Chapter VI-A Deductions
  const ded80C = Math.min(150000, deductions.sec80C);
  const ded80D = Math.min(25000, deductions.sec80D_Self) + Math.min(50000, deductions.sec80D_Parents);
  const ded80CCD1B = Math.min(50000, deductions.sec80CCD_1B);
  const ded80TTA = Math.min(10000, Math.min(income.savingsInterest, deductions.sec80TTA));
  const ded80CCD2 = deductions.sec80CCD_2;
  const ded80G = deductions.sec80G;

  const totalDeductionsOld = ded80C + ded80D + ded80CCD1B + ded80TTA + ded80CCD2 + ded80G;
  const taxableIncomeOld = Math.max(0, grossTotalIncomeOld - totalDeductionsOld);

  // Old Regime Slabs (General Individual):
  // 0 to 2,50,000: Nil
  // 2,50,001 to 5,00,000: 5%
  // 5,00,001 to 10,00,000: 20%
  // Above 10,00,000: 30%
  let basicTaxOld = 0;
  if (taxableIncomeOld > 1000000) {
    basicTaxOld += (taxableIncomeOld - 1000000) * 0.30;
    basicTaxOld += 500000 * 0.20;
    basicTaxOld += 250000 * 0.05;
  } else if (taxableIncomeOld > 500000) {
    basicTaxOld += (taxableIncomeOld - 500000) * 0.20;
    basicTaxOld += 250000 * 0.05;
  } else if (taxableIncomeOld > 250000) {
    basicTaxOld += (taxableIncomeOld - 250000) * 0.05;
  }

  // 87A rebate in Old Regime up to ₹5,00,000 (max ₹12,500)
  let rebate87AOld = 0;
  if (taxableIncomeOld <= 500000) {
    rebate87AOld = Math.min(12500, basicTaxOld);
  }

  const taxAfterRebateOld = Math.max(0, basicTaxOld - rebate87AOld);
  const cessOld = Math.round(taxAfterRebateOld * 0.04);
  let totalTaxPayableOld = taxAfterRebateOld + cessOld;

  // ITR-U Additional Tax under Section 140B (25% if filed within 12 months, 50% if filed between 12-24 months)
  let itrUAdditionalTax = 0;
  if (filingSection === '139(8A)') {
    const chosenTax = Math.min(totalTaxPayableNew, totalTaxPayableOld);
    const rate = assessmentYear === '2024-25' ? 0.50 : 0.25; // 50% for 12-24 months past, 25% for 0-12 months past
    itrUAdditionalTax = Math.round(chosenTax * rate);
  }

  const savingsAmount = Math.abs(totalTaxPayableOld - totalTaxPayableNew);
  const recommended = totalTaxPayableNew <= totalTaxPayableOld ? 'NEW' : 'OLD';

  return {
    newRegime: {
      grossTotalIncome: grossTotalIncomeNew,
      totalDeductions: totalDeductionsNew,
      taxableIncome: taxableIncomeNew,
      basicTax: basicTaxNew,
      rebate87A: rebate87ANew,
      taxAfterRebate: taxAfterRebateNew,
      cess: cessNew,
      totalTaxPayable: totalTaxPayableNew,
    },
    oldRegime: {
      grossTotalIncome: grossTotalIncomeOld,
      totalDeductions: totalDeductionsOld,
      taxableIncome: taxableIncomeOld,
      basicTax: basicTaxOld,
      rebate87A: rebate87AOld,
      taxAfterRebate: taxAfterRebateOld,
      cess: cessOld,
      totalTaxPayable: totalTaxPayableOld,
    },
    recommended,
    savingsAmount,
    assessmentYear,
    filingSection,
    itrUAdditionalTax,
  };
}
