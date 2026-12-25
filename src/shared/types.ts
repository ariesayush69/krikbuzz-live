export interface BallDTO {
  type: 'ball';
  matchId: string;
  seq: number;
  cycle: number;
  innings: number;
  over: number; // 1-based over number
  ball: number; // legal balls bowled in this over after this delivery (0-6)
  legal: boolean;
  striker: string;
  nonStriker: string;
  bowler: string;
  batterRuns: number;
  extras: number;
  extraType: string | null; // wide | noball | bye | legbye
  runs: number; // total runs from this delivery
  wicket: boolean;
  wicketType: string | null;
  dismissed: string | null;
  commentary: string | null;
  commentarySource?: string | null;
  timestamp: string;
  scorecard?: Scorecard;
}

export interface BatterLine { name: string; runs: number; balls: number; fours: number; sixes: number; out: boolean; dismissal: string | null; }
export interface BowlerLine { name: string; overs: string; legalBalls: number; maidens: number; runs: number; wickets: number; economy: number; }

export interface InningsCard {
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string; // e.g. "4.3"
  runRate: number;
  extras: number;
  extrasBreakdown: { wides: number; noballs: number; byes: number; legbyes: number };
  fours: number;
  sixes: number;
  batters: BatterLine[];
  bowlers: BowlerLine[];
  complete: boolean;
}

export interface PredictionWindow { cycle: number; innings: number; over: number; locked: boolean; }

export interface Scorecard {
  matchId: string;
  cycle: number;
  teamA: string;
  teamB: string;
  innings: InningsCard[];
  currentInnings: number;
  target: number | null;
  requiredRunRate: number | null;
  ballsRemaining: number | null;
  result: string | null;
  matchComplete: boolean;
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  lastSeq: number;
  predictionWindow: PredictionWindow;
}
