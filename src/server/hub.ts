import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import { EVENTS_CHANNEL, type Bus } from './bus.js';
import { MATCH_ID, ballToDTO, type MatchService } from './service.js';

interface Client {
  ws: WebSocket;
  matchId: string;
  live: boolean;
  buffer: { msg: any; payload: string }[];
  lastSentSeq: number;
  alive: boolean;
}

/**
 * WebSocket hub with race-free reconnect replay:
 * subscribe + buffer live messages first, query balls seq > since, send them
 * in order, flush the buffer dropping seqs already sent, then go live.
 * Broadcast does no per-client DB work — messages come from memory/bus.
 */
export class Hub {
  private clients = new Set<Client>();
  private wss: WebSocketServer;
  private heartbeat: NodeJS.Timeout;

  constructor(server: Server, private prisma: PrismaClient, private bus: Bus, private service: MatchService) {
    this.wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '', 'http://localhost');
      if (url.pathname !== '/ws') { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => { void this.onConnect(ws, url); });
    });
    this.bus.subscribe(EVENTS_CHANNEL, (msg) => this.broadcast(msg));
    service.commentary.hasWatchers = () => this.clientCount() > 0;
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) {
        if (!c.alive) { c.ws.terminate(); this.clients.delete(c); this.service.setWsViewers(this.clients.size); continue; }
        c.alive = false;
        try { c.ws.ping(); } catch { /* dropped below */ }
      }
    }, 30000);
    this.heartbeat.unref?.();
  }

  clientCount() { return this.clients.size; }

  private async onConnect(ws: WebSocket, url: URL) {
    const matchId = url.searchParams.get('matchId') || MATCH_ID;
    const sinceRaw = url.searchParams.get('since');
    const client: Client = { ws, matchId, live: false, buffer: [], lastSentSeq: -1, alive: true };
    // 1. Subscribe first and buffer everything live from this moment.
    this.clients.add(client);
    // Viewer arrival wakes a paused simulator immediately (ball <3s);
    // the wake ball is buffered above and flushed after replay, deduped.
    this.service.setWsViewers(this.clients.size);
    const drop = () => { this.clients.delete(client); this.service.setWsViewers(this.clients.size); };
    ws.on('pong', () => { client.alive = true; });
    ws.on('close', drop);
    ws.on('error', drop);

    if (matchId !== MATCH_ID) {
      this.send(client, { type: 'error', error: 'unknown match' });
      ws.close(4404, 'unknown match');
      this.clients.delete(client);
      return;
    }

    if (sinceRaw === null || sinceRaw === '') {
      // No since: current snapshot from memory, then live.
      const snap = this.service.snapshot();
      client.lastSentSeq = this.service.lastSeq;
      this.send(client, snap);
    } else {
      const since = Number(sinceRaw);
      const from = Number.isFinite(since) && since >= 0 ? Math.floor(since) : 0;
      client.lastSentSeq = from;
      // 2. Replay missed balls: memory when covered, else indexed DB query.
      const fromMemory = this.service.ballsSince(from);
      let rows: any[] = fromMemory ?? [];
      if (!fromMemory) {
        try {
          rows = await this.prisma.ball.findMany({
            where: { matchId, seq: { gt: from } },
            orderBy: { seq: 'asc' },
            take: 2000,
          });
        } catch {
          rows = this.service.cycleBalls.filter((b) => b.seq > from);
        }
      }
      for (const row of rows) {
        const dto = row.type === 'ball' ? row : ballToDTO(row);
        if (dto.seq > client.lastSentSeq) {
          this.send(client, dto);
          client.lastSentSeq = dto.seq;
        }
      }
      // Snapshot after replay so the scoreboard is current.
      this.send(client, this.service.snapshot());
      // Do not advance lastSentSeq for the snapshot: buffered ball messages
      // after the replay point must still be delivered exactly once.
    }
    // 3. Flush buffered live messages, dropping seqs already sent. 4. Go live.
    const buffered = client.buffer;
    client.buffer = [];
    client.live = true;
    for (const { msg, payload } of buffered) this.deliver(client, msg, payload);
  }

  private send(client: Client, msg: unknown) {
    this.sendRaw(client, JSON.stringify(msg));
  }

  private sendRaw(client: Client, payload: string) {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    if (client.ws.bufferedAmount > 1_000_000) { client.ws.terminate(); this.clients.delete(client); this.service.setWsViewers(this.clients.size); return; }
    client.ws.send(payload);
  }

  private deliver(client: Client, msg: any, payload: string) {
    if (msg?.type === 'ball') {
      if (typeof msg.seq === 'number') {
        if (msg.seq <= client.lastSentSeq) return; // duplicate, drop
        client.lastSentSeq = msg.seq;
      }
    }
    this.sendRaw(client, payload);
  }

  broadcast(msg: any) {
    // Stringify ONCE per message, send the same string to every client
    // (was one stringify of the full scorecard DTO per client).
    const payload = JSON.stringify(msg);
    for (const client of this.clients) {
      if (msg?.matchId && msg.matchId !== client.matchId) continue;
      if (!client.live) { client.buffer.push({ msg, payload }); continue; }
      this.deliver(client, msg, payload);
    }
  }

  close() {
    clearInterval(this.heartbeat);
    for (const c of this.clients) { try { c.ws.terminate(); } catch { /* noop */ } }
    this.wss.close();
  }
}
