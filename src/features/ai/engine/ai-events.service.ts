import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Response } from 'express';
import type Redis from 'ioredis';
import { CacheService } from 'src/common/cache/cache.service';

/**
 * Tempo real dos bots (SSE), no mesmo modelo das Conversas.
 *
 * O agente e as ações pendentes publicam eventos pequenos no Redis (vale com
 * várias réplicas); cada réplica entrega às telas conectadas nela. O evento só
 * avisa e leva o mínimo:
 * - run: um bot começou, deu um passo ou terminou. Vai para quem pode usar
 *   aquele bot; o texto do passo (label) e a situação final vão só para quem
 *   fez o pedido — os outros sabem que o bot está ocupado, não com o quê.
 * - action: ação pendente criada, decidida ou feita sozinha (confiança). Só
 *   para o dono da ação.
 * - presence: algum colega entrou, mudou de sala ou saiu. A tela busca a
 *   lista pela rota, que filtra por CNPJ.
 *
 * O EventSource do navegador não manda cabeçalho: a tela pede antes um ticket
 * de uso único (vale 60 s) com o login normal.
 */

export type AiEvent =
  | { type: 'run'; companyId: number; botId: number; permissionKey: string; userId: number; runId: number; phase: 'started' | 'step' | 'finished'; label?: string; tool?: string; status?: string; colleague?: string }
  | { type: 'action'; companyId: number; userId: number; botId: number | null; id: number | null; phase: 'created' | 'decided' | 'auto'; decision?: 'confirmed' | 'cancelled' | 'failed'; summary?: string }
  | { type: 'presence'; companyId: number; userId: number };

export interface AiStreamActor { userId: number; companyId: number; permissions: string[] }

interface Client extends AiStreamActor { id: number; res: Response }

const TOPIC = 'ai:events';
const TICKET_TTL = 60;
const PING_MS = 25000;

@Injectable()
export class AiEventsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AiEventsService.name);
  private readonly clients = new Map<number, Client>();
  private sub: Redis | null = null;
  private subscribed = false;
  private seq = 0;
  private ping: NodeJS.Timeout | null = null;

  constructor(private readonly cache: CacheService) {}

  onModuleInit() {
    try {
      this.sub = this.cache.client().duplicate();
      this.sub.on('error', (error) => this.logger.warn(`Redis (tempo real dos bots): ${error.message}`));
      this.sub.on('message', (_topic, raw) => {
        try { this.deliver(JSON.parse(raw)); } catch { /* evento inválido */ }
      });
      this.sub.subscribe(TOPIC).then(() => { this.subscribed = true; }).catch((error) => this.logger.warn(`Tempo real dos bots sem Redis (só nesta réplica): ${error.message}`));
    } catch (error) {
      this.logger.warn(`Tempo real dos bots sem Redis (só nesta réplica): ${(error as Error).message}`);
    }
    this.ping = setInterval(() => {
      for (const client of this.clients.values()) client.res.write(': ping\n\n');
    }, PING_MS);
    this.ping.unref?.();
  }

  onModuleDestroy() {
    if (this.ping) clearInterval(this.ping);
    for (const client of this.clients.values()) client.res.end();
    this.clients.clear();
    this.sub?.disconnect();
  }

  /** Avisa as telas. Nunca derruba quem chamou. */
  emit(event: AiEvent) {
    if (!event?.companyId) return;
    try {
      const raw = JSON.stringify(event);
      if (this.subscribed) this.cache.client().publish(TOPIC, raw).catch(() => this.deliver(event));
      else this.deliver(event);
    } catch { /* tempo real é um extra: o polling cobre */ }
  }

  // ---------------------------------------------------------------- conexão

  async ticket(actor: AiStreamActor): Promise<{ ticket: string; expiresIn: number }> {
    const ticket = randomBytes(24).toString('hex');
    await this.cache.set(`ai:ticket:${ticket}`, actor, TICKET_TTL);
    return { ticket, expiresIn: TICKET_TTL };
  }

  /** Troca o ticket pelo login (uma vez só). */
  async redeem(ticket: unknown): Promise<AiStreamActor | null> {
    if (typeof ticket !== 'string' || !/^[a-f0-9]{48}$/.test(ticket)) return null;
    const key = `ai:ticket:${ticket}`;
    const actor = await this.cache.get<AiStreamActor>(key).catch(() => null);
    if (!actor) return null;
    await this.cache.del(key).catch(() => undefined);
    return actor;
  }

  open(actor: AiStreamActor, res: Response) {
    const client: Client = { ...actor, id: ++this.seq, res };
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // nginx não segura os eventos
    res.flushHeaders?.();
    res.write(`retry: 5000\nevent: ready\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
    this.clients.set(client.id, client);
    res.on('close', () => this.clients.delete(client.id));
  }

  /** Quantas telas estão ouvindo nesta réplica (para os testes). */
  get listening() {
    return this.clients.size;
  }

  /** O que cada tela recebe do evento (null = nada). */
  static view(event: AiEvent, client: AiStreamActor): Record<string, unknown> | null {
    if (client.companyId !== event.companyId) return null;
    if (event.type === 'run') {
      if (!client.permissions.includes(event.permissionKey)) return null;
      const mine = client.userId === event.userId;
      return { type: 'run', botId: event.botId, runId: event.runId, phase: event.phase, mine, tool: event.tool ?? null, colleague: event.colleague ?? null, ...(mine ? { label: event.label ?? null, status: event.status ?? null } : {}) };
    }
    if (event.type === 'action') {
      if (client.userId !== event.userId) return null;
      return { type: 'action', botId: event.botId, id: event.id, phase: event.phase, decision: event.decision ?? null, summary: event.summary ?? null };
    }
    if (event.type === 'presence') return { type: 'presence', userId: event.userId };
    return null;
  }

  private deliver(event: AiEvent) {
    for (const client of this.clients.values()) {
      const data = AiEventsService.view(event, client);
      if (data) client.res.write(`event: ai\ndata: ${JSON.stringify(data)}\n\n`);
    }
  }
}
