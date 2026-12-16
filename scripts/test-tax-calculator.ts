import { calculateTaxes, taxOnSlabs } from '../app/utils/taxCalculator';

// Checks the web calculator against hand-worked figures for each assessment year.
// Run with: npm run test:calc
const base = { grossSalary: 0, savingsInterest: 0, fdInterest: 0, otherIncome: 0, standardDeductionOld: 50000, professionalTax: 0, homeLoanInterestSelfOccupied: 0 } as any;
const ded = { sec80C: 0, sec80D_Self: 0, sec80D_Parents: 0, sec80CCD_1B: 0, sec80CCD_2: 0, sec80TTA: 0, sec80G: 0 } as any;
let fails = 0;
const eq = (name: string, got: number, want: number) => { const ok = Math.abs(got - want) < 0.5; if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: got ${got}, want ${want}`); };
const nt = (gross: number, ay: any = '2026-27') => calculateTaxes({ ...base, grossSalary: gross }, ded, ay).newRegime;
// AY 2026-27: salary 12.75 L -> taxable 12 L -> slab tax 60,000, fully rebated
eq('AY26-27 taxable 12L basic tax', nt(1275000).basicTax, 60000);
eq('AY26-27 taxable 12L total tax', nt(1275000).totalTaxPayable, 0);
// taxable 12.1 L: slab tax 61,500; marginal relief caps at 10,000 + 4% cess = 10,400
eq('AY26-27 taxable 12.1L total tax (marginal relief)', nt(1285000).totalTaxPayable, 10400);
// taxable 25 L: 20k+40k+60k+80k+1L+30% of 1L = 3,30,000 ; +4% = 3,43,200
eq('AY26-27 taxable 25L basic tax', nt(2575000).basicTax, 330000);
eq('AY26-27 taxable 25L total tax', nt(2575000).totalTaxPayable, 343200);
// AY 2025-26: taxable 10 L: 20k + 30k = 50,000 ; +4% = 52,000
eq('AY25-26 taxable 10L total tax', nt(1075000, '2025-26').totalTaxPayable, 52000);
// AY 2025-26: taxable 7 L fully rebated
eq('AY25-26 taxable 7L total tax', nt(775000, '2025-26').totalTaxPayable, 0);
// AY 2024-25 (std ded 50k): taxable 9 L: 15k + 30k = 45,000
eq('AY24-25 taxable 9L basic tax', nt(950000, '2024-25').basicTax, 45000);
eq('taxOnSlabs zero', taxOnSlabs(0, [{ upTo: Infinity, rate: 0.3 }]), 0);
console.log(fails ? `${fails} failed` : "All tax calculator checks passed.");
if (fails) process.exit(1);
