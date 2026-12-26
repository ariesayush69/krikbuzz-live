import type { BallDTO, Scorecard } from '../shared/types.js';
import { ALL_PLAYERS } from './cricket.js';
import { config } from './config.js';
import type { LlmProvider } from './llm.js';

const NUMBER_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, single: 1, couple: 2,
};

/** Numbers the commentary is allowed to mention: only facts from this ball + score. */
export function allowedNumbers(ball: BallDTO, card: Scorecard): Set<number> {
  const inn = card.innings[ball.innings - 1];
  const nums = new Set<number>([
    ball.batterRuns, ball.extras, ball.runs, ball.over, ball.ball,
    inn?.runs ?? 0, inn?.wickets ?? 0, inn?.legalBalls ?? 0,
  ]);
  if (card.target !== null) nums.add(card.target);
  return nums;
}

/** Grounded validation: one short line; every digit, number word and player
 *  name must come from the input ball. Anything else is discarded. */
export function validateCommentary(text: string, ball: BallDTO, card: Scorecard): boolean {
  const line = text.trim();
  if (!line || line.length > 180 || line.includes('\n')) return false;
  const allowed = allowedNumbers(ball, card);
  for (const m of line.matchAll(/\d+(?:\.\d+)?/g)) {
    const n = Number(m[0]);
    // allow overs notation like 4.3 when it matches the innings overs
    const inn = card.innings[ball.innings - 1];
    if (inn && m[0] === inn.overs) continue;
    if (!Number.isInteger(n) || !allowed.has(n)) return false;
  }
  const lower = ` ${line.toLowerCase()} `;
  for (const [word, value] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(lower) && !allowed.has(value)) return false;
  }
  const allowedNames = new Set([ball.striker, ball.nonStriker, ball.bowler, ball.dismissed].filter(Boolean) as string[]);
  for (const player of ALL_PLAYERS) {
    if (line.includes(player) && !allowedNames.has(player)) return false;
    // also catch first-name-only mentions of players not involved
    const first = player.split(' ')[0];
    if (new RegExp(`\\b${first}\\b`).test(line) && ![...allowedNames].some((n) => n.startsWith(first))) return false;
  }
  return true;
}

function pick<T>(arr: T[], seed: number): T { return arr[Math.abs(seed) % arr.length]; }

/** Varied template line built from the same ball data. Always available. */
export function templateCommentary(ball: BallDTO, card: Scorecard): string {
  const s = ball.seq;
  const inn = card.innings[ball.innings - 1];
  const score = inn ? `${inn.runs}/${inn.wickets}` : '';
  if (ball.wicket) return pick([
    `WICKET! ${ball.bowler} gets ${ball.dismissed ?? ball.striker} (${ball.wicketType}). ${score} now.`,
    `Gone! ${ball.dismissed ?? ball.striker} falls to ${ball.bowler}, ${ball.wicketType}. Score ${score}.`,
    `Breakthrough for ${ball.bowler} — ${ball.dismissed ?? ball.striker} is out ${ball.wicketType}. ${score}.`,
  ], s);
  if (ball.extraType === 'wide') return pick([
    `Wide from ${ball.bowler}, extra run added. ${score}.`,
    `${ball.bowler} strays down leg, called wide. ${score}.`,
  ], s);
  if (ball.extraType === 'noball') return pick([
    `No-ball from ${ball.bowler}! Free run${ball.batterRuns ? ` and ${ball.striker} adds ${ball.batterRuns}` : ''}. ${score}.`,
    `${ball.bowler} oversteps — no-ball. ${score}.`,
  ], s);
  if (ball.extraType === 'bye' || ball.extraType === 'legbye') return pick([
    `${ball.extras} ${ball.extraType === 'bye' ? 'bye' : 'leg bye'}${ball.extras > 1 ? 's' : ''}, they scamper through. ${score}.`,
    `Beats everyone, ${ball.extras} extra${ball.extras > 1 ? 's' : ''} to the total. ${score}.`,
  ], s);
  switch (ball.batterRuns) {
    case 0: return pick([
      `Dot ball. ${ball.bowler} keeps ${ball.striker} quiet. ${score}.`,
      `No run, solid defence from ${ball.striker}. ${score}.`,
      `Beaten! ${ball.bowler} zips one past ${ball.striker}. ${score}.`,
    ], s);
    case 1: return pick([
      `${ball.striker} nudges ${ball.bowler} away for a single. ${score}.`,
      `Worked into the gap, one run to ${ball.striker}. ${score}.`,
    ], s);
    case 2: return pick([
      `Placed nicely by ${ball.striker}, they come back for two. ${score}.`,
      `Two runs, good running between ${ball.striker} and ${ball.nonStriker}. ${score}.`,
    ], s);
    case 3: return pick([
      `Chased down near the rope, three runs for ${ball.striker}. ${score}.`,
    ], s);
    case 4: return pick([
      `FOUR! ${ball.striker} creams ${ball.bowler} to the boundary. ${score}.`,
      `Cracked away by ${ball.striker}, four runs. ${score}.`,
      `Sweet timing from ${ball.striker} — boundary! ${score}.`,
    ], s);
    case 6: return pick([
      `SIX! ${ball.striker} launches ${ball.bowler} into the stands. ${score}.`,
      `Huge hit from ${ball.striker}, maximum! ${score}.`,
      `Clears the rope with ease, six to ${ball.striker}. ${score}.`,
    ], s);
    default: return `${ball.runs} run(s) off ${ball.bowler}. ${score}.`;
  }
}

export interface CommentaryStats { llm: number; template: number; }
export interface CommentaryDiag {
  batches: number; linesReceived: number; linesValidated: number;
  linesRejected: number; linesMissing: number; parseFailures: number;
  llmNullBatches: number; ballsInBatches: number;
}

interface PendingBall { ball: BallDTO; card: Scorecard; }

/**
 * Template commentary rides with every ball immediately (no placeholder);
 * batched AI lines replace the template for the same ballSeq when they land.
 * - Zero WS clients on the match => template lines only, zero LLM spend.
 * - Otherwise balls batch (up to COMMENTARY_BATCH_SIZE, flush on batch full /
 *   over end / innings end / max wait). One batch request = 1 LLM request.
 * - Each line is generated from that ball's labelled facts only and validated
 *   against that ball; invalid/missing lines fall back to templates.
 * - Every ball ends with exactly one stored line; source logged per line.
 */
export class CommentaryService {
  stats: CommentaryStats = { llm: 0, template: 0 };
  diag: CommentaryDiag = { batches: 0, linesReceived: 0, linesValidated: 0, linesRejected: 0, linesMissing: 0, parseFailures: 0, llmNullBatches: 0, ballsInBatches: 0 };
  private pending: PendingBall[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;
  /** Final source per ball this session, so a template->AI upgrade moves
   *  the count instead of double-counting. */
  private sourceBySeq = new Map<number, 'llm' | 'template'>();
  hasWatchers: () => boolean = () => false;

  constructor(
    private llm: LlmProvider | null,
    private save: (ballSeq: number, text: string, source: string) => Promise<void>,
    private broadcast: (msg: unknown) => void,
  ) {}

  /** Template line is emitted IMMEDIATELY (returned so it rides with the
   *  ball broadcast — the UI never shows a placeholder). If a watcher is
   *  connected, the ball also joins the AI batch; a validated AI line later
   *  replaces the template for the same ballSeq. */
  enqueue(ball: BallDTO, card: Scorecard): string {
    const template = templateCommentary(ball, card);
    this.emit(ball, template, 'template');
    if (this.llm && this.hasWatchers()) {
      this.pending.push({ ball, card });
      const inn = card.innings[ball.innings - 1];
      // Flush only a FULL batch (or innings/match end): flushing small
      // partial batches at every over end + timer ate the 3-batches/min
      // cap and starved acceptance (live: 6 calls, +7 budget skips, +3 AI
      // lines in 120s). A full 6-ball batch every ~15s = 4/min demand vs
      // 3/min cap, so ~18 AI lines/min max is the designed ceiling.
      if (this.pending.length >= config.commentaryBatchSize || inn.complete || card.matchComplete) {
        void this.flush();
      } else if (!this.timer) {
        this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, config.commentaryBatchMaxWaitMs);
        this.timer.unref?.();
      }
    }
    return template;
  }

  private emit(ball: BallDTO, text: string, source: 'llm' | 'template') {
    const prev = this.sourceBySeq.get(ball.seq);
    if (prev === source) return;
    if (prev === 'template' && source === 'llm') { this.stats.template -= 1; this.stats.llm += 1; }
    else if (!prev) { if (source === 'llm') this.stats.llm += 1; else this.stats.template += 1; }
    this.sourceBySeq.set(ball.seq, source);
    if (this.sourceBySeq.size > 4000) {
      for (const seq of this.sourceBySeq.keys()) { if (seq < ball.seq - 2000) this.sourceBySeq.delete(seq); }
    }
    console.log(JSON.stringify({ event: 'commentary', ballSeq: ball.seq, source, llmTotal: this.stats.llm, templateTotal: this.stats.template }));
    void this.save(ball.seq, text, source);
    this.broadcast({ type: 'commentary', matchId: ball.matchId, ballSeq: ball.seq, text, source, stats: { ...this.stats } });
  }

  async flush() {
    if (this.flushing || !this.pending.length) return;
    this.flushing = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const batch = this.pending.splice(0, config.commentaryBatchSize);
    try {
      let lines = new Map<number, string>();
      if (this.llm && this.hasWatchers()) {
        const facts = batch.map(({ ball, card }) => {
          const inn = card.innings[ball.innings - 1];
          return {
            ballSeq: ball.seq, striker: ball.striker, nonStriker: ball.nonStriker, bowler: ball.bowler,
            batterRuns: ball.batterRuns, extras: ball.extras, extraType: ball.extraType,
            wicket: ball.wicket, wicketType: ball.wicketType, dismissed: ball.dismissed,
            over: ball.over, innings: ball.innings, teamScore: inn?.runs, wicketsDown: inn?.wickets,
          };
        });
        this.diag.batches += 1;
        this.diag.ballsInBatches += batch.length;
        const out = await this.llm.complete(
          'Write ONE cricket commentary line per ball, MAX 20 words, using ONLY that ball\'s labelled facts. ' +
          'STRICT RULES (lines breaking them are discarded): ' +
          '(1) NEVER use number words: no one/two/three/four/five/six/seven/eight/nine/ten/eleven/twelve/single/couple. ' +
          'Say "boundary" not "four", "maximum" not "six", "dot ball" not "no run" wording with numbers. ' +
          '(2) Digits ONLY if exactly equal to that ball\'s batterRuns, teamScore or wicketsDown facts; safest is no digits at all. ' +
          '(3) Name ONLY the striker or bowler from that ball\'s facts; never the nonStriker or anyone else. ' +
          '(4) No invented events, shots, fielders, crowd or weather. ' +
          'Acceptable shape examples (placeholders, copy the shape not the words): ' +
          '"<striker> drives <bowler> to the boundary." / "<bowler> beats <striker> outside off, dot ball." / ' +
          '"<striker> works <bowler> into the gap and crosses." ' +
          'Reply ONLY a JSON array, one object per ball: [{"ballSeq":1,"line":"..."}].',
          JSON.stringify({ balls: facts }),
          8000, 'commentary', 700,
        );
        if (!out) {
          this.diag.llmNullBatches += 1; // budget skip / 429 cooldown / timeout
        } else {
          try {
            const cleaned = out.replace(/```json|```/g, '').trim();
            const start = cleaned.indexOf('['); const end = cleaned.lastIndexOf(']');
            const parsed = JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned);
            if (!Array.isArray(parsed)) throw new Error('not array');
            for (const item of parsed) {
              if (typeof item?.ballSeq === 'number' && typeof item?.line === 'string') lines.set(item.ballSeq, item.line);
            }
            this.diag.linesReceived += lines.size;
          } catch { this.diag.parseFailures += 1; lines = new Map(); }
        }
      }
      // Only validated AI lines replace the template already shown;
      // invalid/missing lines leave the template in place (no re-emit).
      let validated = 0, rejected = 0, missing = 0;
      for (const { ball, card } of batch) {
        const line = lines.get(ball.seq);
        if (!line) { missing += 1; continue; }
        if (validateCommentary(line, ball, card)) {
          validated += 1;
          this.emit(ball, line.trim(), 'llm');
        } else rejected += 1;
      }
      this.diag.linesValidated += validated;
      this.diag.linesRejected += rejected;
      this.diag.linesMissing += missing;
      console.log(JSON.stringify({ event: 'commentary_batch', balls: batch.length, linesReceived: lines.size, validated, rejected, missing, diag: { ...this.diag } }));
    } finally {
      this.flushing = false;
      if (this.pending.length >= config.commentaryBatchSize) void this.flush();
    }
  }
}
