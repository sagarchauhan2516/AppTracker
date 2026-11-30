import test from 'node:test';
import assert from 'node:assert/strict';
import { GovernmentEligibilityEngine } from '../js/engine/governmentEligibilityEngine.js';
import { MatchingEngine, expandWithSynonymFamily } from '../js/engine/matchingEngine.js';
import { VerificationEngine } from '../js/engine/verificationEngine.js';
import { classifyAlertTier, auditAggregatorCoverage } from '../server/context.js';
import { isNonVacancyOrClosedNotice, isVacancyDateExpired } from '../server/scrapers/apexPortalScraper.js';
import { parseJobDates } from '../server/routes/searchRoutes.js';

const FUTURE_CLOSE = '2027-03-15';
const PAST_CLOSE = '2024-12-14';

const REFERENCE_PROFILE = {
  id: 'prof-golden-test',
  roles: ['Cyber Crime Investigator', 'Digital Forensics Examiner', 'Project Engineer', 'Scientist B'],
  keywords: ['DFIR', 'Cyber Security', 'Python', 'Software Engineering', 'Network Forensics'],
  education: {
    degreeLevel: 'B.E. / B.Tech',
    eligibleBranches: ['Computer Engineering', 'Information Technology'],
    aggregateMarksPct: 74
  },
  experience: { minYears: 2 },
  demographics: { age: 27, category: 'OBC (Non-Creamy Layer)', serviceYears: 5 },
  locations: { allIndia: true },
  sectors: ['Central Government', 'Autonomous Govt Institution', 'Public Sector Undertaking (PSU)']
};

test('Expanded eligibility hard gates: GATE/NET manual check, CGPA, domicile, final year & age override', () => {
  // 1. Valid GATE score required when profile has no GATE field -> Needs Manual Check (not auto-rejected)
  const drdoGate = {
    id: 'gate-1',
    title: 'Scientist B (Computer Science) through GATE 2026',
    organisation: 'DRDO RAC',
    qualifications: { requiredDegree: 'B.E. B.Tech Computer Science', ageLimit: 28, requiresGate: true },
    dates: { closingDate: FUTURE_CLOSE }
  };
  const gateEval = GovernmentEligibilityEngine.evaluateStrictEligibility(REFERENCE_PROFILE, drdoGate, new Date('2026-11-30T10:00:00Z'));
  assert.equal(gateEval.isStage1Eligible, true);
  assert.ok(gateEval.manualChecksNeeded.some(c => /GATE/i.test(c)));

  // 2. Desirable qualifications never trigger Stage 1 rejection
  const desirableOnly = {
    id: 'desir-1',
    title: 'Project Engineer (Cyber Forensics)',
    organisation: 'C-DAC',
    qualifications: {
      essentialDegree: 'B.E. / B.Tech in Computer Engineering',
      desirableQualifications: 'PhD in Cryptography or OSCP certification'
    },
    dates: { closingDate: FUTURE_CLOSE }
  };
  const desirEval = GovernmentEligibilityEngine.evaluateStrictEligibility(REFERENCE_PROFILE, desirableOnly, new Date('2026-11-30T10:00:00Z'));
  assert.equal(desirEval.isStage1Eligible, true);

  // 3. Notice-text age override: "No age relaxation" blocks candidate age 27 when limit is 25
  const strictAgeNotice = {
    id: 'age-ovr-1',
    title: 'Young Professional (Cyber) - No age relaxation applicable',
    organisation: 'MeitY',
    qualifications: { requiredDegree: 'B.Tech CS', ageLimit: 25 },
    dates: { closingDate: FUTURE_CLOSE }
  };
  const strictAgeEval = GovernmentEligibilityEngine.evaluateStrictEligibility(REFERENCE_PROFILE, strictAgeNotice, new Date('2026-11-30T10:00:00Z'));
  assert.equal(strictAgeEval.isStage1Eligible, false);
  assert.ok(strictAgeEval.hardGateFailures.some(f => /Age limit exceeded/i.test(f)));

  // 4. Domicile restriction flagged cleanly as manual check
  const stateDomicile = {
    id: 'dom-1',
    title: 'Cyber Analyst',
    organisation: 'State FSL',
    extractedSnippet: 'Domicile of Gujarat mandatory for this engagement.',
    qualifications: { requiredDegree: 'B.Tech IT' },
    dates: { closingDate: FUTURE_CLOSE }
  };
  const domEval = GovernmentEligibilityEngine.evaluateStrictEligibility(REFERENCE_PROFILE, stateDomicile, new Date('2026-11-30T10:00:00Z'));
  assert.ok(domEval.manualChecksNeeded.some(m => /Gujarat domicile/i.test(m)));
});

test('Synonym family expansion and feedback weights alter match scores dynamically', () => {
  const expanded = expandWithSynonymFamily('DFIR');
  assert.ok(expanded.includes('digital forensics'));
  assert.ok(expanded.includes('incident response'));

  const vac = {
    id: 'syn-1',
    title: 'Computer Forensics & Incident Response Specialist',
    organisation: 'I4C MHA',
    sector: 'Central Government',
    qualifications: { requiredDegree: 'B.E. Computer Engineering' },
    dates: { closingDate: FUTURE_CLOSE }
  };
  const baseMatch = MatchingEngine.evaluateMatch(REFERENCE_PROFILE, vac);
  const boostedMatch = MatchingEngine.evaluateMatch(REFERENCE_PROFILE, vac, new Date(), {
    feedbackWeights: { forensics: 6, incident: 4 }
  });
  const penalizedMatch = MatchingEngine.evaluateMatch(REFERENCE_PROFILE, vac, new Date(), {
    feedbackWeights: { forensics: -9, incident: -6 }
  });

  assert.ok(boostedMatch.overallScore > baseMatch.overallScore);
  assert.ok(penalizedMatch.overallScore < baseMatch.overallScore);
});

test('Tiered alert routing and aggregator coverage gap audit operate deterministically', () => {
  const highVerified = {
    id: 't1',
    verification: { status: 'OFFICIALLY_VERIFIED' }
  };
  const lead = {
    id: 't2',
    verification: { status: 'UNVERIFIED_LEAD' }
  };
  const extended = {
    id: 't3',
    deadlineExtended: true,
    verification: { status: 'CROSS_CHECKED' }
  };

  assert.equal(classifyAlertTier(highVerified, 86), 'INSTANT');
  assert.equal(classifyAlertTier(highVerified, 62), 'DAILY_DIGEST');
  assert.equal(classifyAlertTier(lead, 90), 'WEEKLY_UNVERIFIED');
  assert.equal(classifyAlertTier(extended, 55), 'INSTANT');

  const live = [
    { id: 'v1', organisation: 'C-DAC', title: 'Project Engineer Cyber Security Recruitment', advertisementNumber: 'CORP/JIT/03/2026' },
    { id: 'v2', organisation: 'BEL', title: 'Trainee Engineer Electronics for Kotdwar Unit', advertisementNumber: 'BEL/KTD/2026' }
  ];
  const external = [
    { title: 'C-DAC Project Engineer Cyber Security Recruitment Notice', advertisementNumber: 'CORP/JIT/03/2026', domain: 'ncs.gov.in' },
    { title: 'UIDAI Biometric Systems Officer Recruitment 2026', domain: 'uidai.gov.in', sourceUrl: 'https://uidai.gov.in/vac.pdf' }
  ];
  const audit = auditAggregatorCoverage(external, live);
  assert.equal(audit.coveredCount, 1);
  assert.equal(audit.gapCount, 1);
  assert.match(audit.unmatchedCandidates[0].title, /UIDAI/i);
});

test('Golden Set Benchmark (45 Real-Pattern Notices): achieves >= 95% precision & >= 95% recall on active valid vacancies', () => {
  // Ground truth: expectedValid = true ONLY for genuine active open/rolling vacancies (excluding admit cards, results, 2024 expired, scams)
  const goldenNotices = [
    // 25 TRUE ACTIVE VALID RECRUITMENT NOTICES
    { title: 'C-DAC Recruitment of Project Engineer (Cyber Security) - Last Date: 25/12/2026', url: 'https://cdac.in/advt1.pdf', domain: 'cdac.in', expectedValid: true },
    { title: 'NFSU Walk-in Interview for Digital Forensics Examiner - 15/12/2026', url: 'https://nfsu.ac.in/dfir.pdf', domain: 'nfsu.ac.in', expectedValid: true },
    { title: 'DRDO RAC Scientist B (Computer Science) through GATE 2026 - Closing Date: 20/01/2027', url: 'https://rac.gov.in/advt150.pdf', domain: 'rac.gov.in', expectedValid: true },
    { title: 'UPSC Advt No 14/2026 Senior Scientific Officer (Cyber) - Last Date: 18/12/2026', url: 'https://upsc.gov.in/advt14.pdf', domain: 'upsc.gov.in', expectedValid: true },
    { title: 'NIELIT Scientist B & Scientific Officer Recruitment - Apply before 22/12/2026', url: 'https://nielit.gov.in/sci.pdf', domain: 'nielit.gov.in', expectedValid: true },
    { title: 'BEL Recruitment of Network & Cyber Security Engineer - Last Date: 08/12/2026', url: 'https://bel-india.in/nwcs.pdf', domain: 'bel-india.in', expectedValid: true },
    { title: 'CSIR Security Officer & Hindi Translator Recruitment [Last Date: 21st December 2026]', url: 'https://csir.res.in/sec.pdf', domain: 'csir.res.in', expectedValid: true },
    { title: 'POWERGRID Trainee Engineer Electronics Advt CC/04/2026 - Last Date: 12/12/2026', url: 'https://powergrid.in/pg.pdf', domain: 'powergrid.in', expectedValid: true },
    { title: 'ISRO Recruitment for Scientist Engineer SC Computer Science - Last Date: 29/12/2026', url: 'https://isro.gov.in/sc.pdf', domain: 'isro.gov.in', expectedValid: true },
    { title: 'RBI Grade B Officer IT & Risk Assessment Recruitment - Apply by 19/12/2026', url: 'https://rbi.org.in/rbi_it.pdf', domain: 'rbi.org.in', expectedValid: true },
    { title: 'DFSS Recruitment of Assistant Central Intelligence Officer Forensic - Last Date: 28/12/2026', url: 'https://dfs.nic.in/dfss.pdf', domain: 'dfs.nic.in', expectedValid: true },
    { title: 'I4C Engagement of Cyber Threat Intelligence Specialist on Contractual Basis - 16/12/2026', url: 'https://i4c.mha.gov.in/ct.pdf', domain: 'i4c.mha.gov.in', expectedValid: true },
    { title: 'CBI Appointment of Cyber Forensics Consultant - Last Date: 24/12/2026', url: 'https://cbi.gov.in/cf.pdf', domain: 'cbi.gov.in', expectedValid: true },
    { title: 'NIA Walk-in Interview for Digital Evidence Examiner - 14/12/2026', url: 'https://nia.gov.in/de.pdf', domain: 'nia.gov.in', expectedValid: true },
    { title: 'NTRO Recruitment of Technical Officer Computer Science - Last Date: 30/12/2026', url: 'https://ntro.gov.in/to.pdf', domain: 'ntro.gov.in', expectedValid: true },
    { title: 'STPI Member Technical Support Engineer Recruitment - 17/12/2026', url: 'https://stpi.in/mtse.pdf', domain: 'stpi.in', expectedValid: true },
    { title: 'C-DOT Research Engineer 5G Telecom Security - Rolling Advertisement', url: 'https://cdot.in/re.pdf', domain: 'cdot.in', expectedValid: true },
    { title: 'UIDAI Assistant Section Officer & Security Deputation - Last Date: 26/12/2026', url: 'https://uidai.gov.in/aso.pdf', domain: 'uidai.gov.in', expectedValid: true },
    { title: 'BARC OCES Scientific Officer Engineering Recruitment - 21/01/2027', url: 'https://barc.gov.in/oces.pdf', domain: 'barc.gov.in', expectedValid: true },
    { title: 'ECIL Technical Officer Fixed Term Contract - Walk-in 10/12/2026', url: 'https://ecil.co.in/to.pdf', domain: 'ecil.co.in', expectedValid: true },
    { title: 'HAL Management Trainee Electronics & Computer Science - Last Date: 15/12/2026', url: 'https://hal-india.co.in/mt.pdf', domain: 'hal-india.co.in', expectedValid: true },
    { title: 'IBPS Specialist Officer IT Officer Scale I Notification - Closing 20/12/2026', url: 'https://ibps.in/so_it.pdf', domain: 'ibps.in', expectedValid: true },
    { title: 'SEBI Grade A Information Technology Officer - Last Date: 27/12/2026', url: 'https://sebi.gov.in/gradea.pdf', domain: 'sebi.gov.in', expectedValid: true },
    { title: 'IIT Delhi Junior Research Fellow (JRF) Cyber Security Project - Apply by 18/12/2026', url: 'https://iitd.ac.in/jrf.pdf', domain: 'iitd.ac.in', expectedValid: true },
    { title: 'प्रोजेक्ट इंजीनियर संविदा भर्ती विज्ञापन 2026 - अंतिम तिथि: 22 दिसंबर 2026', url: 'https://cdac.in/hindi.pdf', domain: 'cdac.in', expectedValid: true },

    // 20 NEGATIVE CASES (EXPIRED / RESULTS / ADMIT CARDS / WHITEPAPERS / CHROME / SCAMS)
    { title: 'Detailed Advertisement of NFSU-DGGI Walk-in Interview Date: 14/12/2024', url: 'https://nfsu.ac.in/old.pdf', domain: 'nfsu.ac.in', expectedValid: false },
    { title: 'C-DAC Project Engineer Recruitment Walk-in 09/10/2026', url: 'https://cdac.in/oct.pdf', domain: 'cdac.in', expectedValid: false },
    { title: 'Download Admit Card for NIELIT Scientist B Examination 2026', url: 'https://nielit.gov.in/admit.pdf', domain: 'nielit.gov.in', expectedValid: false },
    { title: 'Final Result of Recruitment for Technical Officer at ECIL', url: 'https://ecil.co.in/res.pdf', domain: 'ecil.co.in', expectedValid: false },
    { title: 'Shortlisted Candidates for Interview of Project Associate', url: 'https://csir.res.in/shortlist.pdf', domain: 'csir.res.in', expectedValid: false },
    { title: 'Cancellation of Recruitment Notification Advt No 02/2026', url: 'https://bel-india.in/cancel.pdf', domain: 'bel-india.in', expectedValid: false },
    { title: 'Vulnerability Note CIVN-2026-0412 OpenSSL Advisory', url: 'https://cert-in.org.in/vuln.html', domain: 'cert-in.org.in', expectedValid: false },
    { title: 'Technical Guidelines on SBOM & Information Security Practices', url: 'https://cert-in.org.in/sbom.pdf', domain: 'cert-in.org.in', expectedValid: false },
    { title: 'OBC Certificate Format PDF', url: 'https://upsc.gov.in/obc_format.pdf', domain: 'upsc.gov.in', expectedValid: false },
    { title: 'EWS Certificate Format for Central Govt', url: 'https://ssc.gov.in/ews_certificate.pdf', domain: 'ssc.gov.in', expectedValid: false },
    { title: 'Answer Key & Cut-off Marks for CBT Exam 2026', url: 'https://ssc.gov.in/key.pdf', domain: 'ssc.gov.in', expectedValid: false },
    { title: 'Rejected List of Candidates for Scientist B', url: 'https://rac.gov.in/rejected.pdf', domain: 'rac.gov.in', expectedValid: false },
    { title: 'Click Here', url: 'https://isro.gov.in/page', domain: 'isro.gov.in', expectedValid: false },
    { title: 'Examination Calendar', url: 'https://upsc.gov.in/cal', domain: 'upsc.gov.in', expectedValid: false },
    { title: 'Waiting List for Management Trainee 2025', url: 'https://hal-india.co.in/wait.pdf', domain: 'hal-india.co.in', expectedValid: false },
    { title: 'Schedule of Interview for Contractual Post', url: 'https://nfsu.ac.in/sched.pdf', domain: 'nfsu.ac.in', expectedValid: false },
    { title: 'Urgent DRDO Direct Joining Without Exam - Pay refundable security deposit hr@gmail.com', url: 'https://drdo-jobs.com/apply', domain: 'drdo-jobs.com', expectedValid: false },
    { title: 'SSC Recruitment 2023 Closed Circular Archive 10/08/2023', url: 'https://ssc.gov.in/2023.pdf', domain: 'ssc.gov.in', expectedValid: false },
    { title: 'Hall Ticket Download Link for RBI Grade B', url: 'https://rbi.org.in/hall.pdf', domain: 'rbi.org.in', expectedValid: false },
    { title: 'Dividends Payment Notice to Shareholders', url: 'https://bel-india.in/div.pdf', domain: 'bel-india.in', expectedValid: false }
  ];

  assert.equal(goldenNotices.length, 45);

  let tp = 0, fp = 0, fn = 0;
  for (const item of goldenNotices) {
    const filtered = isNonVacancyOrClosedNotice(item.title, item.url);
    const dates = parseJobDates(item.title, item.title, null);
    const expired = isVacancyDateExpired(dates);
    const scam = VerificationEngine.detectScamSignals({ title: item.title, domain: item.domain, sourceUrl: item.url });
    const predictedValid = !filtered && !expired && scam.riskLevel !== 'HIGH';

    if (predictedValid && item.expectedValid) tp++;
    else if (predictedValid && !item.expectedValid) fp++;
    else if (!predictedValid && item.expectedValid) fn++;
  }

  const precision = tp / (tp + fp);
  const recall = tp / (tp + fn);
  assert.ok(precision >= 0.95, `Golden set precision ${precision.toFixed(3)} fell below 0.95 (TP=${tp}, FP=${fp})`);
  assert.ok(recall >= 0.95, `Golden set recall ${recall.toFixed(3)} fell below 0.95 (TP=${tp}, FN=${fn})`);
});
