import { useCallback, useEffect, useRef, useState } from 'react';
import type { BallDTO, Scorecard } from '../shared/types';

interface User { id: string; email: string; name: string; role: string; }
interface ChatMsg { id: string; name: string; text: string; createdAt: string; }
interface Leader { rank: number; userId: string; name: string; points: number; }

const api = async (path: string, opts: RequestInit = {}, token?: string | null) => {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
};

function ballBadge(b: BallDTO): string {
  if (b.wicket) return 'W';
  if (b.extraType === 'wide') return 'wd';
  if (b.extraType === 'noball') return 'nb';
  if (b.extraType === 'bye') return `${b.extras}b`;
  if (b.extraType === 'legbye') return `${b.extras}lb`;
  return String(b.batterRuns);
}
function badgeClass(b: BallDTO): string {
  if (b.wicket) return 'bg-ballred text-white';
  if (b.batterRuns === 6) return 'bg-flood text-pitch';
  if (b.batterRuns === 4) return 'bg-emerald-400 text-pitch';
  if (b.extraType) return 'bg-white/20 text-cream';
  return 'bg-white/10 text-cream';
}

export default function App() {
  const [card, setCard] = useState<Scorecard | null>(null);
  const [balls, setBalls] = useState<BallDTO[]>([]);
  const [commentary, setCommentary] = useState<Record<number, { text: string; source: string }>>({});
  const [stats, setStats] = useState<{ llm: number; template: number } | null>(null);
  const [leaderboard, setLeaderboard] = useState<Leader[]>([]);
  const [chat, setChat] = useState<ChatMsg[]>([]);
  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [offlineAt, setOfflineAt] = useState<string | null>(null); // PWA: cached scorecard timestamp
  const [user, setUser] = useState<User | null>(() => { try { return JSON.parse(localStorage.getItem('kb_user') || 'null'); } catch { return null; } });
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('kb_token'));
  const lastSeq = useRef(0);

  // Initial data (service worker serves the last snapshot offline, marked
  // with x-kb-cached-at so we can label it honestly).
  useEffect(() => {
    fetch('/api/matches').then(async (res) => {
      const cachedAt = res.headers.get('x-kb-cached-at');
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || `Request failed (${res.status})`);
      const m = d.matches[0];
      setCard(m.scorecard); setStats(m.commentaryStats);
      lastSeq.current = m.lastSeq;
      if (cachedAt && !navigator.onLine) setOfflineAt(cachedAt);
    }).catch((e) => setLoadError(e.message));
    const onOffline = () => setOfflineAt((prev) => prev ?? new Date().toISOString());
    const onOnline = () => setOfflineAt(null);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    if (!navigator.onLine) onOffline();
    api('/api/matches/demo/leaderboard').then((d) => setLeaderboard(d.leaderboard)).catch(() => undefined);
    api('/api/matches/demo/chat').then((d) => setChat(d.messages)).catch(() => undefined);
    return () => { window.removeEventListener('offline', onOffline); window.removeEventListener('online', onOnline); };
  }, []);

  // WebSocket with exponential backoff + jitter, last-seq resume, dedupe.
  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout>;
    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const since = lastSeq.current > 0 ? `&since=${lastSeq.current}` : '';
      ws = new WebSocket(`${proto}://${location.host}/ws?matchId=demo${since}`);
      ws.onopen = () => { setConnected(true); setReconnecting(false); attempt = 0; };
      ws.onmessage = (ev) => {
        let msg: any;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'ball') {
          if (msg.seq <= lastSeq.current) return; // duplicate
          lastSeq.current = msg.seq;
          setBalls((prev) => [...prev.slice(-79), msg]);
          if (msg.scorecard) setCard(msg.scorecard);
          if (msg.commentary) setCommentary((p) => ({ ...p, [msg.seq]: { text: msg.commentary, source: msg.commentarySource ?? 'template' } }));
        } else if (msg.type === 'snapshot') {
          setCard(msg.scorecard);
          setStats(msg.commentaryStats);
          if (msg.leaderboard) setLeaderboard(msg.leaderboard);
          const recent: BallDTO[] = msg.recentBalls ?? [];
          setBalls((prev) => {
            const bySeq = new Map(prev.map((b) => [b.seq, b]));
            for (const b of recent) bySeq.set(b.seq, b);
            return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-80);
          });
          for (const b of recent) if (b.commentary) setCommentary((p) => ({ ...p, [b.seq]: { text: b.commentary!, source: b.commentarySource ?? 'template' } }));
          if (msg.scorecard?.lastSeq > lastSeq.current) lastSeq.current = msg.scorecard.lastSeq;
        } else if (msg.type === 'commentary') {
          setCommentary((p) => ({ ...p, [msg.ballSeq]: { text: msg.text, source: msg.source } }));
          if (msg.stats) setStats(msg.stats);
        } else if (msg.type === 'chat') {
          setChat((prev) => [...prev.slice(-99), { id: msg.id, name: msg.name, text: msg.text, createdAt: msg.createdAt }]);
        } else if (msg.type === 'leaderboard') {
          setLeaderboard(msg.leaderboard);
        } else if (msg.type === 'prediction_window') {
          setCard((c) => (c ? { ...c, predictionWindow: msg.window } : c));
        }
      };
      ws.onclose = () => {
        setConnected(false);
        if (closed) return;
        setReconnecting(true);
        const delay = Math.min(15000, 500 * 2 ** attempt) + Math.random() * 500;
        attempt += 1;
        timer = setTimeout(connect, delay);
      };
      ws.onerror = () => ws?.close();
    };
    connect();
    return () => { closed = true; clearTimeout(timer); ws?.close(); };
  }, []);

  const onAuth = (t: string, u: User) => {
    setToken(t); setUser(u);
    localStorage.setItem('kb_token', t); localStorage.setItem('kb_user', JSON.stringify(u));
  };
  const logout = () => { setToken(null); setUser(null); localStorage.removeItem('kb_token'); localStorage.removeItem('kb_user'); };

  const cur = card?.innings[card.currentInnings - 1];
  const scoreLine = card && cur ? `${cur.battingTeam} ${cur.runs}/${cur.wickets} (${cur.overs} ov)` : 'Loading match…';

  return (
    <div className="min-h-screen pitch-stripes">
      <a href="#feed" className="sr-only focus:not-sr-only focus:absolute focus:bg-flood focus:text-pitch focus:px-3 focus:py-2">Skip to ball-by-ball feed</a>
      <header className="border-b border-white/10 bg-pitch/90">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3">
          <div>
            <h1 className="font-display text-2xl font-bold tracking-tight text-cream">Krikbuzz <span className="text-flood">Live</span></h1>
            <p className="text-xs uppercase tracking-widest text-cream/60">Neem City Strikers v Riverbend Royals · T20</p>
          </div>
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-2 text-sm" role="status">
              <span aria-hidden className={`inline-block h-2.5 w-2.5 rounded-full ${connected ? 'bg-emerald-400 live-dot' : 'bg-ballred'}`} />
              {connected ? 'LIVE' : 'Offline'}
            </span>
            {user ? (
              <span className="flex items-center gap-2 text-sm">
                <span className="hidden sm:inline">{user.name}{user.role === 'admin' ? ' (admin)' : ''}</span>
                <button onClick={logout} className="rounded bg-white/10 px-3 py-1.5 hover:bg-white/20">Log out</button>
              </span>
            ) : null}
          </div>
        </div>
      </header>

      {reconnecting && (
        <div role="alert" className="bg-flood px-4 py-2 text-center text-sm font-semibold text-pitch">
          Reconnecting… your place in the match is saved, missed balls will replay.
        </div>
      )}
      {loadError && <div role="alert" className="bg-ballred px-4 py-2 text-center text-sm text-white">{loadError}</div>}
      {offlineAt && (
        <div role="status" className="bg-white/15 px-4 py-2 text-center text-sm font-semibold text-cream">
          Offline — showing last scorecard, last updated {new Date(offlineAt).toLocaleTimeString()}. Live updates resume when you reconnect.
        </div>
      )}

      {/* Sticky scoreboard */}
      <section aria-label="Scoreboard" className="sticky top-0 z-20 border-b border-flood/30 bg-pitch2/95 backdrop-blur">
        <div className="mx-auto max-w-6xl px-4 py-3">
          <div aria-live="polite" className="sr-only">{scoreLine}</div>
          {!card || !cur ? (
            <p className="py-2 text-cream/70">Loading live score…</p>
          ) : (
            <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
              <div>
                <p className="text-xs uppercase tracking-widest text-flood">Innings {card.currentInnings} · Cycle {card.cycle}</p>
                <p className="tnum font-display text-4xl font-bold leading-none">
                  {cur.runs}<span className="text-cream/50">/{cur.wickets}</span>
                  <span className="ml-2 text-xl text-cream/70">({cur.overs} ov)</span>
                </p>
                <p className="mt-1 text-sm text-cream/80">{cur.battingTeam}</p>
              </div>
              <dl className="tnum flex gap-5 text-sm">
                <div><dt className="text-cream/50">Run rate</dt><dd className="text-lg font-semibold">{cur.runRate}</dd></div>
                {card.target !== null && card.currentInnings === 2 && !card.matchComplete && (
                  <>
                    <div><dt className="text-cream/50">Target</dt><dd className="text-lg font-semibold">{card.target}</dd></div>
                    <div><dt className="text-cream/50">Need</dt><dd className="text-lg font-semibold">{card.target - cur.runs} off {card.ballsRemaining}</dd></div>
                    <div><dt className="text-cream/50">Req. rate</dt><dd className="text-lg font-semibold">{card.requiredRunRate}</dd></div>
                  </>
                )}
              </dl>
              <div className="text-sm text-cream/85">
                {card.matchComplete ? (
                  <p className="font-semibold text-flood">{card.result} — next match starting…</p>
                ) : (
                  <>
                    <p><span className="font-semibold">{card.striker}*</span> &amp; {card.nonStriker}</p>
                    <p className="text-cream/60">Bowling: {card.bowler}</p>
                  </>
                )}
                {card.innings[0] && card.currentInnings === 2 && (
                  <p className="text-cream/50">{card.innings[0].battingTeam} {card.innings[0].runs}/{card.innings[0].wickets} ({card.innings[0].overs})</p>
                )}
              </div>
              {stats && (
                <p className="ml-auto text-xs text-cream/60" title="Commentary lines generated by AI vs templates">
                  Commentary: <span className="tnum font-semibold text-flood">{stats.llm} AI</span> · <span className="tnum">{stats.template} template</span>
                </p>
              )}
            </div>
          )}
        </div>
      </section>

      <main className="mx-auto grid max-w-6xl gap-4 px-4 py-4 lg:grid-cols-[1.5fr_1fr]">
        <div className="space-y-4">
          <section id="feed" aria-label="Ball by ball" className="rounded-xl border border-white/10 bg-white/5 p-4">
            <h2 className="font-display text-xl font-bold">Ball by ball</h2>
            {balls.length === 0 ? (
              <p className="py-6 text-cream/60">Waiting for the next delivery…</p>
            ) : (
              <ol className="mt-3 space-y-2">
                {[...balls].reverse().map((b) => (
                  <li key={b.seq} className="ballpop flex gap-3 rounded-lg bg-black/25 p-3">
                    <span aria-hidden className={`tnum flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-bold ${badgeClass(b)}`}>{ballBadge(b)}</span>
                    <div className="min-w-0">
                      <p className="tnum text-xs text-cream/50">Inn {b.innings} · Over {b.over}.{b.ball} · {b.bowler} to {b.striker}</p>
                      <p className="text-sm">{commentary[b.seq]?.text ?? b.commentary ?? ''}</p>
                      {commentary[b.seq] && <p className="text-[11px] uppercase tracking-wide text-cream/40">{commentary[b.seq].source === 'llm' ? 'AI commentary' : 'Template commentary'}</p>}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
          {card && <ScorecardTables card={card} />}
        </div>

        <div className="space-y-4">
          {!user && <AuthBox onAuth={onAuth} />}
          <PredictBox card={card} token={token} user={user} />
          <LeaderboardBox leaderboard={leaderboard} />
          <AskBox />
          <ChatBox chat={chat} token={token} user={user} />
          {user?.role === 'admin' && <AdminBox token={token} />}
        </div>
      </main>
      <footer className="mx-auto max-w-6xl px-4 pb-8 text-xs text-cream/40">
        Invented teams and players. Demo match loops forever; predictions are for the next over (1-based overs) and lock on its first delivery.
      </footer>
    </div>
  );
}

function ScorecardTables({ card }: { card: Scorecard }) {
  return (
    <section aria-label="Scorecard" className="rounded-xl border border-white/10 bg-white/5 p-4">
      <h2 className="font-display text-xl font-bold">Scorecard</h2>
      {card.innings.map((inn) => (
        <div key={inn.innings} className="mt-4">
          <h3 className="font-semibold text-flood">{inn.battingTeam} — <span className="tnum">{inn.runs}/{inn.wickets} ({inn.overs} ov)</span></h3>
          <div className="overflow-x-auto">
            <table className="tnum mt-2 w-full text-left text-sm">
              <thead><tr className="text-cream/50"><th className="py-1 pr-2">Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th></tr></thead>
              <tbody>
                {inn.batters.map((b) => (
                  <tr key={b.name} className="border-t border-white/5">
                    <td className="py-1 pr-2">{b.name}{b.out ? <span className="text-cream/40"> · {b.dismissal}</span> : <span className="text-emerald-300"> *</span>}</td>
                    <td>{b.runs}</td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <table className="tnum mt-3 w-full text-left text-sm">
              <thead><tr className="text-cream/50"><th className="py-1 pr-2">Bowler</th><th>O</th><th>M</th><th>R</th><th>W</th><th>Econ</th></tr></thead>
              <tbody>
                {inn.bowlers.map((b) => (
                  <tr key={b.name} className="border-t border-white/5">
                    <td className="py-1 pr-2">{b.name}</td><td>{b.overs}</td><td>{b.maidens}</td><td>{b.runs}</td><td>{b.wickets}</td><td>{b.economy}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="tnum mt-1 text-xs text-cream/50">Extras {inn.extras} (wd {inn.extrasBreakdown.wides}, nb {inn.extrasBreakdown.noballs}, b {inn.extrasBreakdown.byes}, lb {inn.extrasBreakdown.legbyes})</p>
        </div>
      ))}
    </section>
  );
}

function AuthBox({ onAuth }: { onAuth: (t: string, u: User) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [name, setName] = useState(''); const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const d = await api(`/api/auth/${mode}`, { method: 'POST', body: JSON.stringify(mode === 'signup' ? { name, email, password } : { email, password }) });
      onAuth(d.token, d.user);
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <section aria-label="Login or sign up" className="rounded-xl border border-white/10 bg-white/5 p-4">
      <h2 className="font-display text-xl font-bold">{mode === 'signup' ? 'Join as a fan' : 'Welcome back'}</h2>
      <p className="text-sm text-cream/60">Login to predict and chat. Watching is free for everyone.</p>
      <form onSubmit={submit} className="mt-3 space-y-2">
        {mode === 'signup' && (
          <div><label htmlFor="auth-name" className="text-sm">Name</label>
          <input id="auth-name" value={name} onChange={(e) => setName(e.target.value)} required className="mt-1 w-full rounded bg-black/40 px-3 py-2" autoComplete="name" /></div>
        )}
        <div><label htmlFor="auth-email" className="text-sm">Email</label>
        <input id="auth-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required className="mt-1 w-full rounded bg-black/40 px-3 py-2" autoComplete="email" /></div>
        <div><label htmlFor="auth-password" className="text-sm">Password</label>
        <input id="auth-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={6} className="mt-1 w-full rounded bg-black/40 px-3 py-2" autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} /></div>
        {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
        <button disabled={busy} className="w-full rounded bg-flood px-4 py-2 font-semibold text-pitch disabled:opacity-50">{busy ? 'Please wait…' : mode === 'signup' ? 'Sign up' : 'Log in'}</button>
      </form>
      <button onClick={() => setMode(mode === 'signup' ? 'login' : 'signup')} className="mt-2 text-sm text-flood underline">
        {mode === 'signup' ? 'Already have an account? Log in' : 'New here? Sign up'}
      </button>
    </section>
  );
}

function PredictBox({ card, token, user }: { card: Scorecard | null; token: string | null; user: User | null }) {
  const [msg, setMsg] = useState(''); const [error, setError] = useState(''); const [picked, setPicked] = useState<string | null>(null);
  const win = card?.predictionWindow;
  const windowKey = win ? `${win.cycle}-${win.innings}-${win.over}` : '';
  useEffect(() => { setPicked(null); setMsg(''); setError(''); }, [windowKey]);
  const predict = async (bucket: string) => {
    if (!win) return;
    setError(''); setMsg('');
    try {
      await api('/api/matches/demo/predictions', { method: 'POST', body: JSON.stringify({ innings: win.innings, over: win.over, bucket }) }, token);
      setPicked(bucket); setMsg(`Locked in: ${bucket} runs in over ${win.over}. 10 pts exact bucket, 3 adjacent.`);
    } catch (err: any) { setError(err.message); }
  };
  return (
    <section aria-label="Predict the next over" className="rounded-xl border border-flood/40 bg-flood/10 p-4">
      <h2 className="font-display text-xl font-bold">Predict the next over</h2>
      {!win ? <p className="text-cream/60">Loading prediction window…</p> : (
        <>
          <p className="text-sm text-cream/80">Total runs (with extras) in <strong>innings {win.innings}, over {win.over}</strong>? Locks on the first delivery of that over.</p>
          <div className="mt-3 grid grid-cols-3 gap-2" role="group" aria-label="Run bucket">
            {['0-5', '6-10', '11+'].map((b) => (
              <button key={b} disabled={!user || picked !== null} onClick={() => predict(b)}
                aria-pressed={picked === b}
                className={`tnum rounded-lg px-3 py-3 text-lg font-bold disabled:opacity-50 ${picked === b ? 'bg-flood text-pitch' : 'bg-white/10 hover:bg-white/20'}`}>
                {b}
              </button>
            ))}
          </div>
          {!user && <p className="mt-2 text-sm text-cream/60">Log in to predict.</p>}
          {msg && <p role="status" className="mt-2 text-sm text-emerald-300">{msg}</p>}
          {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
        </>
      )}
    </section>
  );
}

function LeaderboardBox({ leaderboard }: { leaderboard: Leader[] }) {
  return (
    <section aria-label="Leaderboard" className="rounded-xl border border-white/10 bg-white/5 p-4">
      <h2 className="font-display text-xl font-bold">Leaderboard</h2>
      {leaderboard.length === 0 ? (
        <p className="py-3 text-sm text-cream/60">No points yet — predict an over to get on the board.</p>
      ) : (
        <ol className="tnum mt-2 space-y-1 text-sm">
          {leaderboard.slice(0, 10).map((e) => (
            <li key={e.userId} className="flex justify-between rounded bg-black/25 px-3 py-2">
              <span><span className="text-flood">#{e.rank}</span> {e.name}</span>
              <span className="font-bold">{e.points} pts</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function AskBox() {
  const [q, setQ] = useState(''); const [answer, setAnswer] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const ask = useCallback(async (question: string) => {
    setBusy(true); setError('');
    try {
      const d = await api('/api/matches/demo/ask', { method: 'POST', body: JSON.stringify({ question }) });
      setAnswer(d.answer);
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  }, []);
  return (
    <section aria-label="Ask the match" className="rounded-xl border border-white/10 bg-white/5 p-4">
      <h2 className="font-display text-xl font-bold">Ask the match</h2>
      <p className="text-sm text-cream/60">Answers come only from live match data — no made-up stats.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {['What is the score?', 'Who is top scorer?', 'Best bowler?', 'How many extras?'].map((s) => (
          <button key={s} onClick={() => { setQ(s); void ask(s); }} className="rounded-full bg-white/10 px-3 py-1 text-sm hover:bg-white/20">{s}</button>
        ))}
      </div>
      <form onSubmit={(e) => { e.preventDefault(); if (q.trim()) void ask(q.trim()); }} className="mt-3 flex gap-2">
        <label htmlFor="ask-q" className="sr-only">Your question</label>
        <input id="ask-q" value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. required run rate?" className="min-w-0 flex-1 rounded bg-black/40 px-3 py-2" />
        <button disabled={busy} className="rounded bg-flood px-4 py-2 font-semibold text-pitch disabled:opacity-50">{busy ? '…' : 'Ask'}</button>
      </form>
      {answer && <p role="status" className="mt-3 rounded bg-black/30 p-3 text-sm">{answer}</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
    </section>
  );
}

function ChatBox({ chat, token, user }: { chat: ChatMsg[]; token: string | null; user: User | null }) {
  const [text, setText] = useState(''); const [error, setError] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight }); }, [chat.length]);
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setError('');
    try {
      await api('/api/matches/demo/chat', { method: 'POST', body: JSON.stringify({ text: text.trim() }) }, token);
      setText('');
    } catch (err: any) { setError(err.message); }
  };
  return (
    <section aria-label="Fan chat" className="rounded-xl border border-white/10 bg-white/5 p-4">
      <h2 className="font-display text-xl font-bold">Fan chat</h2>
      <div ref={listRef} className="mt-2 max-h-64 space-y-2 overflow-y-auto pr-1" aria-live="off">
        {chat.length === 0 ? <p className="text-sm text-cream/60">No messages yet. Say hello!</p> :
          chat.map((m) => (
            <p key={m.id} className="rounded bg-black/25 px-3 py-2 text-sm">
              <span className="font-semibold text-flood">{m.name}: </span>{m.text}
            </p>
          ))}
      </div>
      {user ? (
        <form onSubmit={send} className="mt-3 flex gap-2">
          <label htmlFor="chat-text" className="sr-only">Chat message</label>
          <input id="chat-text" value={text} onChange={(e) => setText(e.target.value)} maxLength={500} placeholder="Cheer your team…" className="min-w-0 flex-1 rounded bg-black/40 px-3 py-2" />
          <button className="rounded bg-flood px-4 py-2 font-semibold text-pitch">Send</button>
        </form>
      ) : <p className="mt-2 text-sm text-cream/60">Log in to chat.</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
    </section>
  );
}

function AdminBox({ token }: { token: string | null }) {
  const [msg, setMsg] = useState('');
  const simulate = async (count: number) => {
    try {
      const d = await api('/api/matches/demo/simulate', { method: 'POST', body: JSON.stringify({ count }) }, token);
      setMsg(`Advanced ${d.balls.length} ball(s), seq now ${d.balls[d.balls.length - 1]?.seq}.`);
    } catch (err: any) { setMsg(err.message); }
  };
  return (
    <section aria-label="Admin" className="rounded-xl border border-ballred/50 bg-ballred/10 p-4">
      <h2 className="font-display text-xl font-bold">Admin</h2>
      <div className="mt-2 flex gap-2">
        <button onClick={() => simulate(1)} className="rounded bg-white/10 px-4 py-2 hover:bg-white/20">Simulate 1 ball</button>
        <button onClick={() => simulate(6)} className="rounded bg-white/10 px-4 py-2 hover:bg-white/20">Simulate over</button>
      </div>
      {msg && <p role="status" className="mt-2 text-sm">{msg}</p>}
    </section>
  );
}
