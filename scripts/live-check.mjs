import WebSocket from 'ws';
const U = process.env.LIVE_URL || 'https://krikbuzz-live-9t8k.onrender.com';
const out = [];
const check = (name, cond, extra = '') => { out.push(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); };
const j = async (p, o = {}) => {
  let r;
  for (let a = 0; ; a++) {
    try {
      r = await fetch(U + p, { headers: { 'content-type': 'application/json', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) }, method: o.method || 'GET', body: o.body ? JSON.stringify(o.body) : undefined });
      break;
    } catch (e) { if (a >= 2) throw e; console.log('retry', p, e.cause?.code); await new Promise(r => setTimeout(r, 1500)); }
  }
  let b = null; try { b = await r.json(); } catch {}
  return { s: r.status, b };
};
let r = await j('/api/health'); check('health', r.s === 200 && r.b.status === 'ok', r.s);
r = await j('/api/matches'); const m = r.b.matches?.[0];
check('matches', r.s === 200 && m?.id === 'demo', `seq=${m?.lastSeq} cycle=${m?.cycle}`);
console.log('commentaryStats', JSON.stringify(m?.commentaryStats || 'none'));
const since = Math.max(0, (m.lastSeq || 10) - 5);
r = await j(`/api/matches/demo/balls?since=${since}`);
check('balls since', r.s === 200 && Array.isArray(r.b.balls) && r.b.balls.every((b, i, a) => b.seq > since && (i === 0 || b.seq > a[i - 1].seq)), `${r.b.balls?.length} balls`);
r = await j('/api/matches/nope/balls'); check('unknown match 404', r.s === 404, r.s);
const email = `livecheck-${Date.now()}@example.com`;
r = await j('/api/auth/signup', { method: 'POST', body: { email, password: 'testpass123', name: 'Live Check', role: 'admin' } });
check('signup fan only', r.s < 300 && !!r.b.token && r.b.user?.role === 'fan', `${r.s} role=${r.b.user?.role}`);
const token = r.b.token;
r = await j('/api/auth/signup', { method: 'POST', body: { email, password: 'testpass123', name: 'Dup' } }); check('duplicate email 409', r.s === 409, r.s);
r = await j('/api/auth/login', { method: 'POST', body: { email, password: 'wrong' } }); check('login wrong 401', r.s === 401, r.s);
r = await j('/api/auth/login', { method: 'POST', body: { email, password: 'testpass123' } }); check('login ok', r.s === 200 && !!r.b.token, r.s);
r = await j('/api/matches'); const sc = r.b.matches[0].scorecard; const inn = sc.innings[sc.innings.length - 1];
const curOver = Math.floor(inn.legalBalls / 6) + 1; const nextOver = curOver + 1;
console.log('state innings', inn.innings, 'legalBalls', inn.legalBalls, 'curOver', curOver);
r = await j('/api/matches/demo/predictions', { method: 'POST', token, body: { innings: inn.innings, over: nextOver, bucket: '6-10' } });
check('prediction create', r.s < 300, `${r.s} ${JSON.stringify(r.b).slice(0, 120)}`);
r = await j('/api/matches/demo/predictions', { method: 'POST', token, body: { innings: inn.innings, over: nextOver, bucket: '0-5' } });
check('duplicate prediction 409', r.s === 409, r.s);
r = await j('/api/matches/demo/predictions', { method: 'POST', token, body: { innings: inn.innings, over: nextOver, bucket: '6–10' } });
check('en-dash bucket 400', r.s === 400, r.s);
r = await j('/api/matches/demo/predictions', { method: 'POST', body: { innings: 1, over: nextOver, bucket: '6-10' } });
check('prediction no auth 401', r.s === 401, r.s);
r = await j('/api/matches/demo/leaderboard'); check('leaderboard', r.s === 200, `${r.s} ${JSON.stringify(r.b).slice(0, 160)}`);
r = await j('/api/matches/demo/chat', { method: 'POST', token, body: { text: 'Great match, come on Strikers!' } });
check('chat post', r.s < 300, r.s);
r = await j('/api/matches/demo/chat', { method: 'POST', token, body: { text: 'you are a chutiya' } });
check('abusive chat 422', r.s === 422, r.s);
r = await j('/api/matches/demo/ask', { method: 'POST', token, body: { question: 'What is the current score?' } });
check('ask score', r.s === 200 && typeof r.b.answer === 'string', `${r.s} ${r.b.answer}`);
r = await j('/api/matches/demo/ask', { method: 'POST', token, body: { question: 'Who will win and what is the weather tomorrow?' } });
check('ask refusal', r.s === 200, `${r.s} ${r.b.answer}`);
r = await j('/api/matches/demo/simulate', { method: 'POST', body: {} });
check('simulate no auth 401', r.s === 401, r.s);
r = await j('/api/matches/demo/simulate', { method: 'POST', token, body: {} });
check('simulate fan 403', r.s === 403, r.s);
const wsResult = await new Promise((resolve) => {
  const msgs = []; const ws = new WebSocket(`${U.replace('https', 'wss')}/ws?matchId=demo&since=${since}`);
  const to = setTimeout(() => { ws.close(); resolve(msgs); }, 30000);
  ws.on('message', d => { try { const x = JSON.parse(d); msgs.push(x); if (msgs.filter(m => m.type === 'ball').length >= 10) { clearTimeout(to); ws.close(); resolve(msgs); } } catch {} });
  ws.on('error', e => { clearTimeout(to); resolve([...msgs, { type: 'error', e: String(e) }]); });
});
const balls = wsResult.filter(x => x.type === 'ball');
check('ws replay+live balls', balls.length >= 6 && balls.every((b, i, a) => i === 0 || b.seq > a[i - 1].seq), `seqs=${balls.map(b => b.seq).join(',')}`);
console.log('ws types', [...new Set(wsResult.map(x => x.type))].join(','));
const comm = wsResult.filter(x => x.type === 'commentary');
console.log('commentary msgs', comm.length, JSON.stringify(comm.slice(0, 3)).slice(0, 500));
await new Promise(r => setTimeout(r, 3000));
r = await j('/api/matches'); console.log('final commentaryStats', JSON.stringify(r.b.matches[0].commentaryStats || 'none'), 'lastSeq', r.b.matches[0].lastSeq);
console.log(out.join('\n'));
