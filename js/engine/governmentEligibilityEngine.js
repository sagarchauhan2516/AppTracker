/**
 * Vacancy Radar India - Government Eligibility & Reservation Engine
 * 
 * Rules Enforced:
 * 1. Crucial Cut-off Date: Age is calculated as on the official notification's cut-off date (or closing date).
 * 2. Category Relaxations (DoPT & Indian Govt Norms):
 *    - UR / General: 0 yrs
 *    - EWS: 0 yrs
 *    - OBC (Non-Creamy Layer): +3 yrs
 *    - SC / ST: +5 yrs
 *    - PwD (General/EWS): +10 yrs
 *    - PwD (OBC): +13 yrs
 *    - PwD (SC/ST): +15 yrs
 *    - Ex-Servicemen: +5 yrs
 * 3. Two-Stage Gate: Hard criteria must pass before scoring role fit.
 */

import { QualificationTaxonomyEngine } from '../data/qualificationTaxonomy.js';

export const ReservationCategory = {
  GENERAL_UR: 'General / Unreserved',
  OBC_NCL: 'OBC (Non-Creamy Layer)',
  SC_ST: 'SC / ST',
  EWS: 'EWS',
  PWD_GENERAL: 'PwD (General / EWS)',
  PWD_OBC: 'PwD (OBC)',
  PWD_SC_ST: 'PwD (SC / ST)',
  EX_SERVICEMEN: 'Ex-Servicemen'
};

export class GovernmentEligibilityEngine {
  /**
   * Resolves the relaxation bonus years based on demographic category.
   */
  static getCategoryAgeRelaxation(categoryStr) {
    if (!categoryStr) return 0;
    const cat = String(categoryStr).toLowerCase();

    if (cat.includes('pwd') && (cat.includes('sc') || cat.includes('st'))) return 15;
    if (cat.includes('pwd') && cat.includes('obc')) return 13;
    if (cat.includes('pwd')) return 10;
    if (cat.includes('sc') || cat.includes('st')) return 5;
    if (cat.includes('obc')) return 3;
    if (cat.includes('ex-servicemen') || cat.includes('esm')) return 5;

    return 0; // General / EWS
  }

  /**
   * Determines the crucial cut-off date for age from vacancy announcements.
   */
  static resolveCutOffDate(vacancy, referenceDate = new Date()) {
    if (!vacancy) return referenceDate;

    const cutOffStr = vacancy.qualifications?.ageCutOffDate ||
                      vacancy.dates?.ageCutOffDate ||
                      vacancy.dates?.closingDate ||
                      vacancy.closingDate || '';

    if (cutOffStr) {
      const d = new Date(cutOffStr);
      if (!isNaN(d.getTime())) return d;
    }
    return referenceDate;
  }

  /**
   * Calculates candidate age as on the crucial cut-off date.
   */
  static computeAgeOnCutOff(candidateDemographics, cutOffDate) {
    const cutOff = cutOffDate instanceof Date ? cutOffDate : new Date(cutOffDate);

    // If exact date of birth is provided
    if (candidateDemographics.dob) {
      const dob = new Date(candidateDemographics.dob);
      if (!isNaN(dob.getTime())) {
        let age = cutOff.getFullYear() - dob.getFullYear();
        const m = cutOff.getMonth() - dob.getMonth();
        if (m < 0 || (m === 0 && cutOff.getDate() < dob.getDate())) {
          age--;
        }
        return Math.max(0, age);
      }
    }

    // If recorded static age
    const baseAge = parseInt(candidateDemographics.age, 10) || 25;
    return baseAge;
  }

  /**
   * Resolves organization or notice-specific age relaxation overrides before falling back to DoPT defaults.
   */
  static parseNoticeAgeOverride(vacancy, categoryStr, candidateDemographics = {}) {
    const defaultRel = this.getCategoryAgeRelaxation(categoryStr);
    const catLower = String(categoryStr || '').toLowerCase();
    const blob = `${vacancy?.title || ''} ${vacancy?.description || ''} ${vacancy?.extractedSnippet || ''} ${vacancy?.qualifications?.ageNotes || ''}`.toLowerCase();

    if (/\bno\s+age\s+relaxation\b/i.test(blob)) {
      return { relaxationYears: 0, note: 'Notice explicitly specifies no age relaxation' };
    }
    if ((catLower.includes('sc') || catLower.includes('st')) && /\b(?:sc\/st|sc|st)\b[^\n.;]{0,30}?\b(\d{1,2})\s*years?\s*relax/i.test(blob)) {
      const m = blob.match(/\b(?:sc\/st|sc|st)\b[^\n.;]{0,30}?\b(\d{1,2})\s*years?\s*relax/i);
      return { relaxationYears: parseInt(m[1], 10), note: `Notice override for SC/ST (+${m[1]} yrs)` };
    }
    if (catLower.includes('obc') && /\bno\s+relaxation\s+for\s+obc\b/i.test(blob)) {
      return { relaxationYears: 0, note: 'Notice specifies no OBC age relaxation' };
    }
    if ((catLower.includes('ex-servicemen') || catLower.includes('esm')) && candidateDemographics.serviceYears && /service\s+rendered\s*\+\s*3/i.test(blob)) {
      const yrs = Number(candidateDemographics.serviceYears) + 3;
      return { relaxationYears: yrs, note: `Notice ESM formula: service rendered + 3 (+${yrs} yrs)` };
    }
    return { relaxationYears: defaultRel, note: '' };
  }

  /**
   * Comprehensive two-stage eligibility check against official government criteria.
   * Stage 1: Hard Gates (Degree Equivalence, Cut-off Age with Org Override, Experience, GATE/NET, Marks/CGPA, Restrictions)
   * Stage 2: Audit Trail Generation ("Why Matched" & "Needs Manual Check")
   */
  static evaluateStrictEligibility(profile, vacancy, referenceDate = new Date()) {
    const hardGateFailures = [];
    const hardGatePasses = [];
    const manualChecksNeeded = [];

    const profEdu = profile.education || {};
    const profExp = profile.experience || {};
    const profDemo = profile.demographics || {};
    const vacQuals = vacancy.qualifications || {};
    const textBlob = `${vacancy.title || ''} ${vacancy.description || ''} ${vacancy.extractedSnippet || ''}`;

    // 1. Closing Date Gate (YYYY-MM-DD stays open until 23:59:59+05:30 IST)
    const closingDateStr = String(vacancy.dates?.closingDate || vacancy.closingDate || '').trim();
    if (closingDateStr) {
      const closeTime = /^\d{4}-\d{2}-\d{2}$/.test(closingDateStr)
        ? new Date(`${closingDateStr}T23:59:59+05:30`).getTime()
        : new Date(closingDateStr).getTime();
      const refTime = referenceDate.getTime();
      if (!isNaN(closeTime) && closeTime < refTime) {
        hardGateFailures.push(`Application deadline elapsed (${closingDateStr}).`);
      } else {
        hardGatePasses.push(`Active deadline (${closingDateStr})`);
      }
    }

    // 2. Essential vs Desirable Qualification Equivalence Gate
    const candDegreeTokens = [profEdu.degreeLevel || profEdu.degree, ...(profEdu.eligibleBranches || []), profEdu.branch].filter(Boolean);
    const candDegree = candDegreeTokens.length > 0 ? candDegreeTokens.join(' ') : 'B.E. Computer Engineering';
    const reqDegree = vacQuals.essentialDegree || vacQuals.requiredDegree || '';
    const qualEval = QualificationTaxonomyEngine.evaluateEquivalence(candDegree, reqDegree);

    if (reqDegree && !qualEval.isEligible) {
      hardGateFailures.push(qualEval.reason);
    } else {
      hardGatePasses.push(qualEval.reason);
    }

    // 3. Cut-off Date & Category Age Relaxation Gate (with Notice Override)
    let ageResult = { isEligible: true, details: '' };
    if (vacQuals.ageLimit) {
      const cutOffDate = this.resolveCutOffDate(vacancy, referenceDate);
      const cutOffDateFormatted = cutOffDate.toISOString().slice(0, 10);
      const candAge = this.computeAgeOnCutOff(profDemo, cutOffDate);
      const category = profDemo.category || 'General / Unreserved';
      const ageOverride = this.parseNoticeAgeOverride(vacancy, category, profDemo);
      const relaxationYears = ageOverride.relaxationYears;
      const maxAllowedAge = vacQuals.ageLimit + relaxationYears;

      if (candAge > maxAllowedAge) {
        const failMsg = `Age limit exceeded: Candidate age (${candAge} yrs) exceeds maximum allowed age of ${maxAllowedAge} yrs (${vacQuals.ageLimit} general + ${relaxationYears} yrs for ${category}) as on cut-off ${cutOffDateFormatted}.`;
        hardGateFailures.push(failMsg);
        ageResult = { isEligible: false, details: failMsg };
      } else {
        const passMsg = `Age eligible: ${candAge} yrs ≤ ${maxAllowedAge} yrs limit (${vacQuals.ageLimit} general + ${relaxationYears} yrs for ${category}${ageOverride.note ? ' — ' + ageOverride.note : ''}) as on ${cutOffDateFormatted}.`;
        hardGatePasses.push(passMsg);
        ageResult = { isEligible: true, details: passMsg };
      }
    }

    // 4. Experience Threshold Gate
    const minExp = vacQuals.minExperienceYears || 0;
    const candExp = profExp.minYears || 0;
    if (minExp > 0 && candExp < minExp) {
      const expDeficit = minExp - candExp;
      if (expDeficit > 1) {
        hardGateFailures.push(`Experience deficit: Advertised role specifies minimum ${minExp} years, candidate profile records ${candExp} years.`);
      } else {
        hardGatePasses.push(`Experience borderline: Candidate ${candExp} yrs close to ${minExp} yrs requirement.`);
      }
    } else if (minExp > 0) {
      hardGatePasses.push(`Experience satisfied (${candExp} yrs ≥ ${minExp} yrs min)`);
    }

    // 5. GATE / NET Requirement Gate
    const requiresGate = Boolean(vacQuals.requiresGate || /\b(?:valid\s+gate\s+score|through\s+gate\s*20\d{2}|gate[\s\-]*qualified)\b/i.test(textBlob));
    if (requiresGate) {
      if (profEdu.gateQualified === false) {
        hardGateFailures.push('Valid GATE score required by circular (profile marks GATE as not qualified).');
      } else if (profEdu.gateQualified || profEdu.gateScore) {
        hardGatePasses.push('GATE qualification criterion met');
      } else {
        manualChecksNeeded.push('Needs Manual Check: Valid GATE score required');
      }
    }

    const requiresNet = Boolean(vacQuals.requiresNet || /\b(?:ugc[\s\-]*net|csir[\s\-]*net|gate\s*\/\s*net)\b/i.test(textBlob));
    if (requiresNet && !requiresGate) {
      if (profEdu.netQualified === false) {
        hardGateFailures.push('UGC/CSIR-NET qualification required.');
      } else if (profEdu.netQualified) {
        hardGatePasses.push('NET qualification criterion met');
      } else {
        manualChecksNeeded.push('Needs Manual Check: UGC/CSIR-NET qualification required');
      }
    }

    // 6. Minimum Percentage / CGPA Gate
    const reqPct = vacQuals.minMarksPercentage || (vacQuals.minCgpa ? Math.round(vacQuals.minCgpa * 9.5) : 0);
    if (reqPct > 0) {
      if (profEdu.aggregateMarksPct) {
        if (profEdu.aggregateMarksPct < reqPct) {
          hardGateFailures.push(`Minimum marks deficit: Requires ${reqPct}% (profile has ${profEdu.aggregateMarksPct}%).`);
        } else {
          hardGatePasses.push(`Aggregate marks satisfied (${profEdu.aggregateMarksPct}% ≥ ${reqPct}%)`);
        }
      } else {
        manualChecksNeeded.push(`Needs Manual Check: Minimum ${vacQuals.minCgpa ? `${vacQuals.minCgpa} CGPA` : `${reqPct}%`} requirement`);
      }
    }

    // 7. Domicile / Final-Year / Gender / Nationality Gates
    const domicileMatch = textBlob.match(/(?:domicile|permanent\s+resident)\s+of\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:is\s+)?(?:mandatory|required|only)/i);
    if (domicileMatch) {
      const reqState = domicileMatch[1].trim();
      if (profDemo.domicileState && !profDemo.domicileState.toLowerCase().includes(reqState.toLowerCase())) {
        hardGateFailures.push(`Domicile restriction: Requires ${reqState} domicile.`);
      } else if (!profDemo.domicileState) {
        manualChecksNeeded.push(`Needs Manual Check: ${reqState} domicile required`);
      }
    }

    if (/\bfinal\s+year\s+(?:students?|candidates?)\s+(?:are\s+)?not\s+eligible\b/i.test(textBlob)) {
      if (profEdu.isFinalYear === true) {
        hardGateFailures.push('Final-year students excluded by official circular.');
      } else if (profEdu.isFinalYear === undefined) {
        manualChecksNeeded.push('Needs Manual Check: Degree must be completed by cut-off date');
      }
    }

    if (/\b(?:female|women)\s+candidates\s+only\b/i.test(textBlob)) {
      if (profDemo.gender && !/female|woman/i.test(profDemo.gender)) {
        hardGateFailures.push('Post restricted to female candidates only.');
      } else if (!profDemo.gender) {
        manualChecksNeeded.push('Needs Manual Check: Gender-specific eligibility (female only)');
      }
    }

    const isStage1Eligible = hardGateFailures.length === 0;

    // 8. Assemble "Why Matched" Concise Audit Snippet
    let whyMatchedSnippet = '';
    if (isStage1Eligible) {
      const degShort = (qualEval.candidateTaxonomy?.canonicalName || candDegree).split('(')[0].trim();
      const ageShort = profDemo.age ? `Age: ${profDemo.age} yrs` : 'Age OK';
      const expShort = `Exp: ${candExp} yrs`;
      whyMatchedSnippet = manualChecksNeeded.length > 0
        ? `⚠️ Conditional: ${degShort} | ${manualChecksNeeded[0]}`
        : `✅ Matched: ${degShort} | ${ageShort} | ${expShort}`;
      if (vacancy.organisation) {
        whyMatchedSnippet += ` | Org: ${vacancy.organisation}`;
      }
    } else {
      whyMatchedSnippet = `❌ Ineligible: ${hardGateFailures[0]}`;
    }

    return {
      isStage1Eligible,
      hardGateFailures,
      hardGatePasses,
      manualChecksNeeded,
      qualEval,
      ageResult,
      whyMatchedSnippet
    };
  }
}
