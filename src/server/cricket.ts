import type { BallDTO, BowlerLine, BatterLine, InningsCard, PredictionWindow, Scorecard } from '../shared/types.js';

// Invented teams and players (no real branding).
export const TEAM_A = 'Neem City Strikers';
export const TEAM_B = 'Riverbend Royals';
export const PLAYERS_A = ['Arjun Vale','Kabir Sen','Rohan Iyer','Dev Malhotra','Nikhil Rao','Sameer Khan','Vikram Sethi','Aditya Nair','Rahul Verma','Kunal Bose','Ishan Kapoor'];
export const PLAYERS_B = ['Zaid Mirza','Tejas Patil','Manav Gill','Sahil Qureshi','Varun Menon','Harsh Vardhan','Yash Thakur','Pranav Joshi','Aman Sheikh','Ritesh Pal','Dhruv Anand'];
export const ALL_PLAYERS = [...PLAYERS_A, ...PLAYERS_B];
export const MAX_OVERS = 20;
export const MAX_WICKETS = 10;

export function playersFor(team: string): string[] { return team === TEAM_A ? PLAYERS_A : PLAYERS_B; }
export function battingTeamFor(innings: number): string { return innings === 1 ? TEAM_A : TEAM_B; }
export function bowlingTeamFor(innings: number): string { return innings === 1 ? TEAM_B : TEAM_A; }
export function oversText(legalBalls: number): string { return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`; }
export function runRate(runs: number, legalBalls: number): number {
  if (legalBalls === 0) return 0;
  return Math.round((runs / (legalBalls / 6)) * 100) / 100;
}

/** Runs the batters physically cross for (drives strike rotation). */
export function crossingRuns(b: Pick<BallDTO, 'batterRuns' | 'extras' | 'extraType'>): number {
  if (b.extraType === 'wide') return Math.max(0, b.extras - 1);
  if (b.extraType === 'bye' || b.extraType === 'legbye') return b.extras;
  return b.batterRuns;
}

export interface Outcome {
  batterRuns: number; extras: number; extraType: string | null;
  wicket: boolean; wicketType: string | null; legal: boolean;
}

/** Realistic T20 delivery distribution. rng injectable for tests. */
export function randomOutcome(rng: () => number = Math.random): Outcome {
  const r = rng();
  const base = { batterRuns: 0, extras: 0, extraType: null as string | null, wicket: false, wicketType: null as string | null, legal: true };
  if (r < 0.30) return { ...base };                                    // dot
  if (r < 0.62) return { ...base, batterRuns: 1 };
  if (r < 0.71) return { ...base, batterRuns: 2 };
  if (r < 0.725) return { ...base, batterRuns: 3 };
  if (r < 0.835) return { ...base, batterRuns: 4 };
  if (r < 0.895) return { ...base, batterRuns: 6 };
  if (r < 0.945) {                                                      // wicket
    const types = ['bowled', 'caught', 'lbw', 'caught', 'bowled', 'stumped'];
    return { ...base, wicket: true, wicketType: types[Math.floor(rng() * types.length)] };
  }
  if (r < 0.965) return { ...base, extras: 1, extraType: 'wide', legal: false };
  if (r < 0.978) {                                                      // no-ball, sometimes hit
    const hit = rng();
    return { ...base, extras: 1, extraType: 'noball', legal: false, batterRuns: hit < 0.5 ? 0 : hit < 0.8 ? 1 : 4 };
  }
  if (r < 0.989) return { ...base, extras: rng() < 0.8 ? 1 : 2, extraType: 'bye' };
  return { ...base, extras: 1, extraType: 'legbye' };
}

export type Bucket = '0-5' | '6-10' | '11+';
export function bucketForRuns(runs: number): Bucket { return runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+'; }
const BUCKET_ORDER: Bucket[] = ['0-5', '6-10', '11+'];
export function bucketPoints(predicted: Bucket, actualRuns: number): number {
  const diff = Math.abs(BUCKET_ORDER.indexOf(predicted) - BUCKET_ORDER.indexOf(bucketForRuns(actualRuns)));
  return diff === 0 ? 10 : diff === 1 ? 3 : 0;
}

interface ReplayState {
  striker: string; nonStriker: string; nextBatterIdx: number;
  bowlerOvers: Map<string, number>; lastBowler: string | null; currentBowler: string | null;
}

/** Pick next bowler: from bowling XI's 5 bowlers (idx 6-10), max 4 overs, never consecutive. */
export function pickBowler(bowlingTeam: string, bowlerOvers: Map<string, number>, lastBowler: string | null): string {
  const bowlers = playersFor(bowlingTeam).slice(6);
  const eligible = bowlers.filter((b) => (bowlerOvers.get(b) ?? 0) < 4 && b !== lastBowler);
  const pool = eligible.length ? eligible : bowlers.filter((b) => (bowlerOvers.get(b) ?? 0) < 4);
  pool.sort((a, b) => (bowlerOvers.get(a) ?? 0) - (bowlerOvers.get(b) ?? 0));
  return pool[0];
}

function replayInnings(balls: BallDTO[], innings: number): { card: InningsCard; state: ReplayState } {
  const battingTeam = battingTeamFor(innings);
  const bowlingTeam = bowlingTeamFor(innings);
  const battingXI = playersFor(battingTeam);
  const state: ReplayState = {
    striker: battingXI[0], nonStriker: battingXI[1], nextBatterIdx: 2,
    bowlerOvers: new Map(), lastBowler: null, currentBowler: null,
  };
  const batterMap = new Map<string, BatterLine>();
  const bowlerMap = new Map<string, BowlerLine & { overRuns: Map<number, number> }>();
  const ensureBatter = (name: string) => {
    if (!batterMap.has(name)) batterMap.set(name, { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: null });
    return batterMap.get(name)!;
  };
  ensureBatter(state.striker); ensureBatter(state.nonStriker);
  let runs = 0, wickets = 0, legalBalls = 0, extras = 0, fours = 0, sixes = 0;
  const breakdown = { wides: 0, noballs: 0, byes: 0, legbyes: 0 };

  for (const b of balls) {
    runs += b.runs; extras += b.extras;
    if (b.extraType === 'wide') breakdown.wides += b.extras;
    if (b.extraType === 'noball') breakdown.noballs += b.extras;
    if (b.extraType === 'bye') breakdown.byes += b.extras;
    if (b.extraType === 'legbye') breakdown.legbyes += b.extras;
    if (b.legal) legalBalls += 1;

    const bat = ensureBatter(b.striker);
    if (b.extraType !== 'wide') bat.balls += 1; // wides are not faced; no-balls are
    bat.runs += b.batterRuns;
    if (b.batterRuns === 4) { bat.fours += 1; fours += 1; }
    if (b.batterRuns === 6) { bat.sixes += 1; sixes += 1; }

    if (!bowlerMap.has(b.bowler)) bowlerMap.set(b.bowler, { name: b.bowler, overs: '0.0', legalBalls: 0, maidens: 0, runs: 0, wickets: 0, economy: 0, overRuns: new Map() });
    const bowl = bowlerMap.get(b.bowler)!;
    if (b.legal) bowl.legalBalls += 1;
    const conceded = b.batterRuns + (b.extraType === 'wide' || b.extraType === 'noball' ? b.extras : 0);
    bowl.runs += conceded;
    bowl.overRuns.set(b.over, (bowl.overRuns.get(b.over) ?? 0) + conceded);
    if (b.wicket && b.wicketType !== 'run out') bowl.wickets += 1;
    state.currentBowler = b.bowler;

    // Strike rotation + wicket replacement, derived purely from the ball.
    state.striker = b.striker; state.nonStriker = b.nonStriker;
    if (crossingRuns(b) % 2 === 1) [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
    if (b.wicket) {
      wickets += 1;
      const outName = b.dismissed ?? b.striker;
      const outLine = ensureBatter(outName);
      outLine.out = true;
      outLine.dismissal = b.wicketType === 'bowled' ? `b ${b.bowler}`
        : b.wicketType === 'lbw' ? `lbw b ${b.bowler}`
        : b.wicketType === 'run out' ? 'run out'
        : `c & b ${b.bowler}`;
      if (wickets < MAX_WICKETS && state.nextBatterIdx < battingXI.length) {
        const incoming = battingXI[state.nextBatterIdx++];
        ensureBatter(incoming);
        if (state.striker === outName) state.striker = incoming; else state.nonStriker = incoming;
      }
    }
    if (b.legal && legalBalls % 6 === 0) {
      // over complete
      state.bowlerOvers.set(b.bowler, (state.bowlerOvers.get(b.bowler) ?? 0) + 1);
      state.lastBowler = b.bowler;
      [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
    }
  }

  const bowlers: BowlerLine[] = [...bowlerMap.values()].map((b) => {
    let maidens = 0;
    // a maiden = a completed over (6 legal balls by this bowler) with 0 conceded
    const legalByOver = new Map<number, number>();
    for (const ball of balls) if (ball.bowler === b.name && ball.legal) legalByOver.set(ball.over, (legalByOver.get(ball.over) ?? 0) + 1);
    for (const [over, count] of legalByOver) if (count === 6 && (b.overRuns.get(over) ?? 0) === 0) maidens += 1;
    return { name: b.name, overs: oversText(b.legalBalls), legalBalls: b.legalBalls, maidens, runs: b.runs, wickets: b.wickets, economy: runRate(b.runs, b.legalBalls) };
  });

  const complete = wickets >= MAX_WICKETS || legalBalls >= MAX_OVERS * 6;
  return {
    card: {
      innings, battingTeam, bowlingTeam, runs, wickets, legalBalls,
      overs: oversText(legalBalls), runRate: runRate(runs, legalBalls),
      extras, extrasBreakdown: breakdown, fours, sixes,
      batters: [...batterMap.values()], bowlers, complete,
    },
    state,
  };
}

/**
 * The one pure scorecard function used everywhere (API, WS snapshot, ask,
 * prediction windows). Input: all balls of the current cycle, ascending seq.
 */
export function deriveScorecard(matchId: string, cycle: number, cycleBalls: BallDTO[], lastSeq: number): Scorecard {
  const inn1Balls = cycleBalls.filter((b) => b.innings === 1);
  const inn2Balls = cycleBalls.filter((b) => b.innings === 2);
  const r1 = replayInnings(inn1Balls, 1);
  const target = r1.card.complete || inn2Balls.length > 0 ? r1.card.runs + 1 : null;
  const r2 = inn2Balls.length > 0 || r1.card.complete ? replayInnings(inn2Balls, 2) : null;

  const innings: InningsCard[] = [r1.card];
  if (r2) innings.push(r2.card);
  const currentInnings = r2 ? 2 : 1;
  const current = r2 ? r2 : r1;

  let matchComplete = false;
  let result: string | null = null;
  if (r2 && target !== null) {
    if (r2.card.runs >= target) {
      matchComplete = true;
      result = `${TEAM_B} won by ${MAX_WICKETS - r2.card.wickets} wickets`;
      r2.card.complete = true;
    } else if (r2.card.complete) {
      matchComplete = true;
      result = r2.card.runs === target - 1 ? 'Match tied' : `${TEAM_A} won by ${target - 1 - r2.card.runs} runs`;
    }
  }

  const ballsRemaining = currentInnings === 2 && target !== null && !matchComplete ? MAX_OVERS * 6 - current.card.legalBalls : null;
  const requiredRunRate = ballsRemaining !== null && ballsRemaining > 0 && target !== null
    ? Math.round(((target - current.card.runs) / (ballsRemaining / 6)) * 100) / 100 : null;

  const predictionWindow = computePredictionWindow(cycle, cycleBalls, matchComplete, r1.card.complete);

  // Next bowler preview when between overs.
  let bowler: string | null = current.state.currentBowler;
  const legalInOver = current.card.legalBalls % 6;
  if (!matchComplete && current.card.legalBalls > 0 && legalInOver === 0 && !current.card.complete) {
    bowler = pickBowler(current.card.bowlingTeam, current.state.bowlerOvers, current.state.lastBowler);
  }
  if (current.card.legalBalls === 0) bowler = pickBowler(current.card.bowlingTeam, current.state.bowlerOvers, null);

  return {
    matchId, cycle, teamA: TEAM_A, teamB: TEAM_B, innings, currentInnings,
    target, requiredRunRate, ballsRemaining, result, matchComplete,
    striker: matchComplete ? null : current.state.striker,
    nonStriker: matchComplete ? null : current.state.nonStriker,
    bowler: matchComplete ? null : bowler,
    lastSeq, predictionWindow,
  };
}

/**
 * Fans predict the NEXT over (1-based). The window locks the moment the first
 * delivery of that over is bowled, at which point the window moves on.
 */
export function computePredictionWindow(cycle: number, cycleBalls: BallDTO[], matchComplete: boolean, inn1Complete: boolean): PredictionWindow {
  if (matchComplete) return { cycle: cycle + 1, innings: 1, over: 1, locked: false };
  const inn2 = cycleBalls.filter((b) => b.innings === 2);
  const inn1 = cycleBalls.filter((b) => b.innings === 1);
  if (inn1Complete || inn2.length > 0) {
    if (inn2.length === 0) return { cycle, innings: 2, over: 1, locked: false };
    const lastOver = Math.max(...inn2.map((b) => b.over));
    if (lastOver >= MAX_OVERS) return { cycle: cycle + 1, innings: 1, over: 1, locked: false };
    return { cycle, innings: 2, over: lastOver + 1, locked: false };
  }
  if (inn1.length === 0) return { cycle, innings: 1, over: 1, locked: false };
  const lastOver = Math.max(...inn1.map((b) => b.over));
  if (lastOver >= MAX_OVERS) return { cycle, innings: 2, over: 1, locked: false };
  return { cycle, innings: 1, over: lastOver + 1, locked: false };
}

export interface NextBallContext {
  cycle: number; innings: number; over: number; ballInOverLegalAfter: number;
  striker: string; nonStriker: string; bowler: string;
}

/** Work out who faces/bowls the next delivery, purely from stored balls. */
export function nextBallContext(cycle: number, cycleBalls: BallDTO[]): NextBallContext {
  const card = deriveScorecard('demo', cycle, cycleBalls, 0);
  if (card.matchComplete) {
    return { cycle: cycle + 1, innings: 1, over: 1, ballInOverLegalAfter: 0, striker: PLAYERS_A[0], nonStriker: PLAYERS_A[1], bowler: pickBowler(TEAM_B, new Map(), null) };
  }
  const inn = card.currentInnings;
  const balls = cycleBalls.filter((b) => b.innings === inn);
  const { state, card: innCard } = replayInnings(balls, inn);
  if (innCard.complete && inn === 1) {
    return { cycle, innings: 2, over: 1, ballInOverLegalAfter: 0, striker: PLAYERS_B[0], nonStriker: PLAYERS_B[1], bowler: pickBowler(TEAM_A, new Map(), null) };
  }
  const over = Math.floor(innCard.legalBalls / 6) + 1;
  const inOver = balls.filter((b) => b.over === over);
  const bowler = inOver.length > 0 ? inOver[0].bowler : pickBowler(innCard.bowlingTeam, state.bowlerOvers, state.lastBowler);
  return { cycle, innings: inn, over, ballInOverLegalAfter: innCard.legalBalls % 6, striker: state.striker, nonStriker: state.nonStriker, bowler };
}
