#!/usr/bin/env node
// stop-judge-report.mjs — weekly stop-judge report: computes the week's numbers, keeps them in JudgeReports for week-over-week
// comparison, and writes a follow-up prompt that asks an agent to explain them.
//   node bin/stop-judge-report.mjs [--week YYYY-Www] [--post] [--dry-run] [--with-gold]
// Without --post it only prints.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir, turnLogPath } from '../lib/store.mjs';

// Real deps import the judge stack lazily so the pure computation stays light.
const store = async (script, args, opts) => (await import('../lib/stop-judge-core.mjs')).callStore(script, args, opts);

const DAY_MS = 86_400_000;
const FETCH_SCRIPT = 'report_input';
const RECORD_REPORT_SCRIPT = 'record_report';
const STOP_SOURCES = new Set(['interactive-ask', 'idle']);
const STOP_MODES = new Set(['shadow', 'live']);
const GRADED = new Set(['agree', 'partial', 'disagree']);
// Absolute flag thresholds, independent of week-over-week deltas.
const MIN_COVERAGE_RATE = 0.02;
const MIN_APPROVED_PATTERNS = 3;
const MIN_CROSSCHECK_RATE = 0.3;
const MIN_CROSSCHECK_N = 10;
const MAX_RECORD_FAILED = 10;

// ---------- week math (ISO weeks, UTC) ----------
export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow); // Thursday of this week decides the ISO year
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const wk = Math.ceil(((d - yearStart) / DAY_MS + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`;
}

function weekStart(week) {
  const m = /^(\d{4})-W(\d{2})$/.exec(week);
  if (!m) throw new Error(`bad --week: ${week} (want YYYY-Www)`);
  const jan4 = new Date(Date.UTC(Number(m[1]), 0, 4));
  const monday = Date.UTC(Number(m[1]), 0, 4 - ((jan4.getUTCDay() || 7) - 1));
  return new Date(monday + (Number(m[2]) - 1) * 7 * DAY_MS);
}

export function weekRange(week) {
  const from = weekStart(week);
  return { from: from.toISOString(), to: new Date(from.getTime() + 7 * DAY_MS).toISOString() };
}

export function previousWeek(week) {
  return isoWeek(new Date(weekStart(week).getTime() - DAY_MS));
}

// ---------- computation ----------
const tsMs = (ts) => {
  if (typeof ts === 'number') return ts < 1e12 ? ts * 1000 : ts;
  if (typeof ts === 'string' && /^\d+(\.\d+)?$/.test(ts.trim())) return tsMs(Number(ts));
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : NaN;
};
const ratio = (num, den) => (den > 0 ? num / den : null);
const liveStats = (stopsDec, suspensions, skipped = {}) => {
  const answers = stopsDec.filter((d) => d.fields.mode === 'live').length;
  const overridden = stopsDec.filter((d) => d.fields.grade === 'overridden').length;
  return { answers, suspensions, overridden, overrideRate: ratio(overridden, answers), skipped };
};
const round1 = (x) => Math.round(x * 10) / 10;
const pct = (r) => (r == null ? 'n/a' : `${Math.round(r * 100)}%`);
const num1 = (x) => (x == null ? 'n/a' : String(round1(x)));
const signed = (x) => (x > 0 ? `+${round1(x)}` : String(round1(x)));

function matchedCount(raw) {
  if (Array.isArray(raw)) return raw.length;
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.length : 0; } catch { return 0; }
}

function agreementRows(decisions) {
  const groups = new Map();
  for (const d of decisions) {
    const g = d.fields.grade;
    if (!GRADED.has(g)) continue;
    const key = `${d.fields.source}\u0000${d.fields.category}`;
    const e = groups.get(key) ?? { source: d.fields.source, category: d.fields.category, n: 0, agree: 0, partial: 0, disagree: 0 };
    e.n++; e[g]++;
    groups.set(key, e);
  }
  return [...groups.values()]
    .map((e) => ({ ...e, rate: ratio(e.agree + e.partial, e.n) }))
    .sort((a, b) => b.n - a.n || `${a.source}/${a.category}`.localeCompare(`${b.source}/${b.category}`));
}

const overallAgreement = (rows) => ratio(rows.reduce((s, a) => s + a.agree + a.partial, 0), rows.reduce((s, a) => s + a.n, 0));

function trendOf(week, cur, previous) {
  if (!previous) return null;
  const pair = (now, prev) => (prev == null ? null : { prev, delta: now == null ? null : now - prev });
  return {
    previousWeek: previous.week ?? previousWeek(week),
    per100Turns: pair(cur.per100Turns, previous.stops?.per100Turns ?? null),
    coverageRate: pair(cur.coverageRate, previous.coverage?.rate ?? null),
    agreementRate: pair(cur.agreementRate, overallAgreement(previous.agreement ?? [])),
    unansweredRate: pair(cur.unansweredRate, previous.unansweredRate ?? null),
  };
}

function summaryOf(p) {
  const delta = p.trend?.per100Turns?.delta;
  const stops = `${num1(p.stops.per100Turns)} owner stops per 100 turns${delta != null ? ` (${signed(delta)})` : ''}`;
  return `${p.week}: ${stops}, ${pct(p.coverage.rate)} covered by approved patterns, judge agrees ${pct(overallAgreement(p.agreement))}, ${pct(p.unansweredRate)} unanswered`;
}

// What looks wrong this week: the cues the follow-up session should dig into.
export function concerns(p) {
  const out = [];
  const g = p.gold, pg = p.trend?.previousGold;
  if (g && pg && g.total > 0 && pg.total > 0 && g.right / g.total < pg.right / pg.total) {
    out.push(`Gold set is below last week (${g.right} of ${g.total} right, was ${pg.right} of ${pg.total}): the judge may have regressed.`);
  }
  const c = p.trend?.coverageRate;
  if (c && c.delta != null && Math.abs(c.delta) < 0.02) out.push(`Coverage is flat (${pct(p.coverage.rate)}, ${signed(round1(c.delta * 100))} pts): approved patterns are not catching more stops.`);
  const a = p.trend?.agreementRate;
  if (a && a.delta != null && a.delta < -0.02) out.push(`Judge agreement fell ${Math.abs(round1(a.delta * 100))} pts vs ${p.trend.previousWeek}.`);
  const u = p.trend?.unansweredRate;
  if (u && u.delta != null && u.delta > 0.02) out.push(`Unanswered stops rose ${round1(u.delta * 100)} pts vs ${p.trend.previousWeek}.`);
  // Absolute-level flags: the delta checks above say nothing when a number is bad but unchanged.
  const cov = p.coverage, cross = p.crossCheck;
  if (cov.total > 0 && cov.rate < MIN_COVERAGE_RATE && p.patterns.approved >= MIN_APPROVED_PATTERNS) {
    out.push(`Approved-pattern coverage is ${round1(cov.rate * 100)}% (${cov.matched} of ${cov.total}), below the threshold ${MIN_COVERAGE_RATE * 100}% with ${p.patterns.approved} approved patterns.`);
  } else if (cov.total > 0 && cov.rate === 0 && p.patterns.approved > 0) {
    out.push(`Coverage is 0% (${cov.matched} of ${cov.total}) with ${p.patterns.approved} approved pattern(s): the judge is not citing them, or their scope does not match these stops.`);
  }
  if (cross.n >= MIN_CROSSCHECK_N && cross.rate < MIN_CROSSCHECK_RATE) {
    out.push(`Cross-check agreement is ${pct(cross.rate)} (n=${cross.n}), below the threshold ${MIN_CROSSCHECK_RATE * 100}%: the agreement numbers may be unreliable.`);
  } else if (cross.n >= 5 && cross.rate < 0.5) {
    out.push(`Cross-check agreement is ${pct(cross.rate)} (n=${cross.n}): the first grader and the Opus second grade disagree often, so the agreement numbers may be unreliable.`);
  }
  if (p.recordFailed >= MAX_RECORD_FAILED) {
    out.push(`Record-failed rows: ${p.recordFailed} this week, at or above the threshold ${MAX_RECORD_FAILED}: decisions or grades are not being saved.`);
  }
  if (p.live.overrideRate != null && p.live.overrideRate > 0.1) out.push(`Live override rate is ${Math.round(p.live.overrideRate * 100)}%: the owner is correcting the live judge often.`);
  return out;
}

export function followupPrompt(p) {
  const found = concerns(p);
  return [
    `Weekly stop-judge report for ${p.week}. Read it, then explain it to the owner in plain words and propose what to do next.`,
    '',
    renderReport(p),
    '',
    'What looks wrong:',
    ...(found.length ? found.map((c) => `- ${c}`) : ['- Nothing stands out against last week.']),
    '',
    'Do this:',
    '1. Say in a few sentences what the numbers mean: fewer owner stops per 100 turns is better; coverage is how many stops an approved pattern already answers; agreement is how often the judge matched the owner.',
    '2. Say whether the week got better or worse, and why you think so (look at the by-category lines above).',
    '3. Propose concrete next steps (patterns to approve or reject, categories to investigate, gold cases to add) and ask the owner which to start. Do not start any of them unasked.',
  ].join('\n');
}

export function computeReport({ week, turnLog, decisions, rules, previous, gold, judgeLog = [] }) {
  const { from, to } = weekRange(week);
  const [lo, hi] = [Date.parse(from), Date.parse(to)];
  const inWeek = (ts) => { const t = tsMs(ts); return t >= lo && t < hi; };

  const turns = turnLog.filter((r) => inWeek(r.ts));
  // Warm-waiting assist sessions are not owner stops: no owner can answer them (see the sweep's idleSkip 'warm-idle').
  const stopsDec = decisions.filter((d) => STOP_SOURCES.has(d.fields.source) && STOP_MODES.has(d.fields.mode) && inWeek(d.fields.ts) && !/^assist-warm-/.test(d.fields.session ?? ''));
  const total = stopsDec.length;
  const sessions = new Set(stopsDec.map((d) => d.fields.session)).size;
  const per100Turns = turns.length > 0 && total > 0 ? (total / turns.length) * 100 : turns.length > 0 ? 0 : null;
  const byClass = { hardLimit: 0, judgeable: 0, idle: 0 };
  for (const d of stopsDec) {
    if (d.fields.category === 'hard-limit') byClass.hardLimit++;
    else if (d.fields.source === 'idle') byClass.idle++;
    else byClass.judgeable++;
  }

  // One-shot judge pulls (scripts/slice-judge.mjs --source oneshot) are reported on their own line, never mixed into the owner-stop counts above.
  const oneshotDec = decisions.filter((d) => d.fields.source === 'oneshot-ask' && STOP_MODES.has(d.fields.mode) && inWeek(d.fields.ts));
  const oneshot = {
    calls: oneshotDec.length,
    shadow: oneshotDec.filter((d) => d.fields.mode === 'shadow').length,
    live: oneshotDec.filter((d) => d.fields.mode === 'live').length,
    hardLimit: oneshotDec.filter((d) => d.fields.category === 'hard-limit').length,
  };

  const agreement = agreementRows(stopsDec);
  const checked = stopsDec.filter((d) => d.fields.grade_check);
  // The sweep stores grade_check as "<grade>: <why>"; only the label before the colon is the grade.
  const crossAgree = checked.filter((d) => String(d.fields.grade_check).split(':')[0].trim() === d.fields.grade).length;
  const matched = stopsDec.filter((d) => matchedCount(d.fields.matched_rule_ids) > 0).length;
  const status = (s) => rules.filter((r) => r.fields.status === s).length;
  const unansweredRate = ratio(stopsDec.filter((d) => d.fields.grade === 'unanswered').length, total);
  const coverage = { matched, total, rate: ratio(matched, total) };

  // Proceeds the sweep did not deliver: one `skipped` line per drop in the judge log, with the gate's reason.
  const skipped = {};
  for (const r of judgeLog) if (r.outcome === 'skipped' && r.reason && inWeek(r.ts)) skipped[r.reason] = (skipped[r.reason] || 0) + 1;
  const recordFailed = judgeLog.filter((r) => r.outcome === 'record-failed' && inWeek(r.ts)).length;

  const payload = {
    week, from, to,
    stops: {
      total, sessions, perSession: ratio(total, sessions), turns: turns.length, per100Turns,
      askQuestion: turns.filter((r) => r.ask).length, byClass,
    },
    agreement,
    crossCheck: { n: checked.length, agree: crossAgree, rate: ratio(crossAgree, checked.length) },
    unansweredRate,
    coverage,
    live: liveStats(stopsDec, status('suspended'), skipped),
    recordFailed,
    patterns: { proposed: status('proposed'), approved: status('active'), rejected: status('rejected'), suspended: status('suspended') },
    oneshot,
    gold: gold ?? null,
    trend: trendOf(week, { per100Turns, coverageRate: coverage.rate, agreementRate: overallAgreement(agreement), unansweredRate }, previous),
  };
  if (payload.trend) payload.trend.previousGold = previous?.gold ?? null;
  payload.summary = summaryOf(payload);
  return payload;
}

export function renderReport(p) {
  const t = p.trend;
  const d = (x, f = (v) => signed(v)) => (x?.delta != null ? ` (${f(x.delta)} vs ${p.trend.previousWeek})` : '');
  const lines = [
    `Stop-judge report ${p.week} (${p.from.slice(0, 10)} to ${p.to.slice(0, 10)})`,
    `Owner stops: ${p.stops.total} in ${p.stops.sessions} session(s), ${num1(p.stops.perSession)} per session; ${p.stops.turns} turns; ${num1(p.stops.per100Turns)} per 100 turns${d(t?.per100Turns)}`,
    `  hard-limit ${p.stops.byClass.hardLimit}, judgeable ${p.stops.byClass.judgeable}, idle ${p.stops.byClass.idle}; ${p.stops.askQuestion} ask-question stop(s) in the turn log`,
    `Coverage (stops matched by an approved pattern): ${pct(p.coverage.rate)} (${p.coverage.matched} of ${p.coverage.total})${d(t?.coverageRate, (v) => `${signed(v * 100)} pts`)}`,
    `Judge agreement: ${pct(overallAgreement(p.agreement))}${d(t?.agreementRate, (v) => `${signed(v * 100)} pts`)}; cross-check ${pct(p.crossCheck.rate)} (n=${p.crossCheck.n})`,
    `Unanswered: ${pct(p.unansweredRate)}${d(t?.unansweredRate, (v) => `${signed(v * 100)} pts`)}`,
    `Live: ${p.live.answers} delivered, ${p.live.suspensions} suspension(s), ${p.live.overridden} overridden${p.live.overrideRate == null ? '' : ` (${Math.round(p.live.overrideRate * 100)}% override rate)`}`,
    ...(Object.keys(p.live.skipped ?? {}).length ? [`Live skipped: ${Object.values(p.live.skipped).reduce((a, b) => a + b, 0)} (${Object.entries(p.live.skipped).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')})`] : []),
    `Patterns: ${p.patterns.proposed} proposed, ${p.patterns.approved} approved, ${p.patterns.rejected} rejected, ${p.patterns.suspended} suspended (totals)`,
    ...(p.oneshot ? [`One-shot judge (oneshot-ask): ${p.oneshot.calls} call(s) (${p.oneshot.shadow} shadow, ${p.oneshot.live} live), ${p.oneshot.hardLimit} hard-limit`] : []),
    `Gold: ${p.gold ? `${p.gold.right} of ${p.gold.total} right` : 'not run'}`,
    'By category:',
    ...p.agreement.map((a) => `  ${a.source} / ${a.category}: ${pct(a.rate)} (n=${a.n})`),
  ];
  if (!p.agreement.length) lines.push('  (no graded stops)');
  return lines.join('\n');
}

// ---------- CLI ----------
export function parseArgs(argv) {
  const a = { week: null, post: false, dryRun: false, withGold: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--week') a.week = argv[++i];
    else if (k === '--post') a.post = true;
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--with-gold') a.withGold = true;
    else throw new Error(`unknown argument: ${k}`);
  }
  return a;
}

// The store returns flat rows ({id, ...fields}); computeReport reads nested rows ({id, fields}).
export function nestFields(input) {
  const nest = ({ id, ...fields }) => ({ id, fields });
  return { ...input, decisions: (input.decisions ?? []).map(nest), rules: (input.rules ?? []).map(nest) };
}

export function realDeps() {
  const logPath = turnLogPath();
  return {
    now: () => new Date(),
    print: (s) => console.log(s),
    readTurnLog: async () => {
      try {
        return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
          .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      } catch { return []; }
    },
    readJudgeLog: async () => {
      try {
        // Same default as the sweep log.
        const defaultLog = path.join(process.env.HOME || os.homedir(), '.claude', 'state', 'stop-judge', 'judge.log');
        return fs.readFileSync(process.env.STOP_JUDGE_LOG_PATH || defaultLog, 'utf8').split('\n').filter(Boolean)
          .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      } catch { return []; }
    },
    fetchInput: async ({ from, to, previousWeek: prev }) => nestFields(
      await store(FETCH_SCRIPT, { from_ts: from, to_ts: to, previous_week: prev }, { timeoutMs: 60000 }),
    ),
    recordReport: (week, payload) => store(RECORD_REPORT_SCRIPT, { week, payload }),
    followup: async ({ text, prompt, dedupKey }) => {
      const out = path.join(stateDir(), `followup-${dedupKey.replace('stop-judge-report-', '')}.md`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${text}\n\n${prompt}\n`);
      console.log(`Follow-up prompt: ${out}`);
    },
    runGold: async () => {
      const { runReplay } = await import('./stop-judge-replay.mjs');
      const r = await runReplay({ argv: ['--gold'] });
      return { right: r.right, total: r.total };
    },
  };
}

export async function main({ argv, deps: over = {} }) {
  const args = parseArgs(argv);
  const deps = { ...realDeps(), ...over };
  const week = args.week ?? isoWeek(deps.now());
  const { from, to } = weekRange(week);
  const [turnLog, judgeLog, input] = await Promise.all([
    deps.readTurnLog(),
    deps.readJudgeLog(),
    deps.fetchInput({ from, to, previousWeek: previousWeek(week) }),
  ]);
  const gold = args.withGold ? await deps.runGold() : null;
  const payload = computeReport({ week, turnLog, decisions: input.decisions ?? [], rules: input.rules ?? [], previous: input.previous ?? null, gold, judgeLog });
  deps.print(renderReport(payload));
  if (!args.post || args.dryRun) return 0;
  await deps.recordReport(week, payload);
  try { await deps.followup({ text: payload.summary, prompt: followupPrompt(payload), dedupKey: `stop-judge-report-${week}` }); } catch (err) { deps.print(`warning: report recorded but the follow-up failed: ${err.message}`); }
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main({ argv: process.argv.slice(2) })
    .then((code) => process.exit(code))
    .catch((err) => { console.error(`stop-judge-report: ${err.message}`); process.exit(1); });
}
