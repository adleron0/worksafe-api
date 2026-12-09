import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Response } from 'express';
import type Redis from 'ioredis';
import { CacheService } from 'src/common/cache/cache.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { ChatActor } from './chat-channels.service';
import { ChatAccess, ChatSectorsService } from './chat-sectors.service';

/**
 * Tempo real da caixa de entrada (SSE).
 *
 * Quem muda alguma coisa publica um evento pequeno no Redis (vale com várias
 * réplicas da API); cada réplica entrega aos navegadores conectados nela que
 * podem ver aquele número. O evento só avisa "mudou": a tela busca os dados
 * de novo pelas rotas normais, que conferem a permissão.
 *
 * O EventSource do navegador não manda cabeçalho, então a tela pede antes um
 * ticket de uso único (vale 60 s) com o login normal.
 */

export type ChatEventKind = 'message' | 'status' | 'conversation' | 'channel' | 'alert';
export interface ChatEvent {
  companyId: number;
  kind: ChatEventKind;
  channelId?: number | null;
  conversationId?: number | null;
  assignedUserId?: number | null;
  /** mensagem nova do cliente (a tela pode avisar com som) */
  inbound?: boolean;
  contactName?: string | null;
  preview?: string | null;
  /** número: status novo (o aviso "caiu" aparece em qualquer tela) */
  channelStatus?: string | null;
  channelName?: string | null;
  changed?: boolean;
  /** só para estas pessoas (alertas de espera vão aos responsáveis do setor) */
  targetUserIds?: number[];
  /** além das `targetUserIds`, quem tem a visão geral */
  toAll?: boolean;
}

interface Client {
  id: number;
  res: Response;
  companyId: number;
  userId: number;
  permissions: string[];
  all: boolean;
  /** números que a pessoa usa (avisos de conexão) */
  channelIds: Set<number>;
  /** setores e papéis (quem vê cada conversa) */
  access: ChatAccess;
  refreshedAt: number;
}

const TOPIC = 'chat:events';
const TICKET_TTL = 60;
const PING_MS = 25000;
const REFRESH_MS = 60000;
/** De quanto em quanto tempo quem está com o sistema aberto conta como "visto" (presença no atendimento). */
const SEEN_MS = 60000;

@Injectable()
export class ChatEventsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatEventsService.name);
  private readonly clients = new Map<number, Client>();
  private sub: Redis | null = null;
  private subscribed = false;
  private seq = 0;
  private ping: NodeJS.Timeout | null = null;
  private lastSeenWrite = 0;

  constructor(private readonly cache: CacheService, private readonly prisma: PrismaService, private readonly sectors: ChatSectorsService) {}

  onModuleInit() {
    try {
      this.sub = this.cache.client().duplicate();
      this.sub.on('error', (error) => this.logger.warn(`Redis (tempo real): ${error.message}`));
      this.sub.on('message', (_topic, raw) => {
        try { void this.deliver(JSON.parse(raw)); } catch { /* evento inválido */ }
      });
      this.sub.subscribe(TOPIC).then(() => { this.subscribed = true; }).catch((error) => this.logger.warn(`Tempo real sem Redis (só nesta réplica): ${error.message}`));
    } catch (error) {
      this.logger.warn(`Tempo real sem Redis (só nesta réplica): ${(error as Error).message}`);
    }
    this.ping = setInterval(() => {
      for (const client of this.clients.values()) client.res.write(': ping\n\n');
      if (Date.now() - this.lastSeenWrite >= SEEN_MS - 1000) void this.markSeen();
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
  emit(event: ChatEvent) {
    if (!event?.companyId) return;
    const raw = JSON.stringify(event);
    if (this.subscribed) {
      this.cache.client().publish(TOPIC, raw).catch(() => void this.deliver(event));
    } else {
      void this.deliver(event);
    }
  }

  // ---------------------------------------------------------------- conexão

  async ticket(actor: ChatActor): Promise<{ ticket: string; expiresIn: number }> {
    const ticket = randomBytes(24).toString('hex');
    await this.cache.set(`chat:ticket:${ticket}`, actor, TICKET_TTL);
    return { ticket, expiresIn: TICKET_TTL };
  }

  /** Troca o ticket pelo login (uma vez só). */
  async redeem(ticket: unknown): Promise<ChatActor | null> {
    if (typeof ticket !== 'string' || !/^[a-f0-9]{48}$/.test(ticket)) return null;
    const key = `chat:ticket:${ticket}`;
    const actor = await this.cache.get<ChatActor>(key).catch(() => null);
    if (!actor) return null;
    await this.cache.del(key).catch(() => undefined);
    return actor;
  }

  private async visibleChannels(actor: { companyId: number; userId: number }) {
    const rows = await this.prisma.chat_Channel.findMany({
      where: { companyId: actor.companyId, active: true, OR: [{ members: { some: { userId: actor.userId } } }, { sector: { members: { some: { userId: actor.userId } } } }] },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  async open(actor: ChatActor, res: Response) {
    const all = actor.permissions.includes('todas_conversas');
    const client: Client = {
      id: ++this.seq, res, companyId: actor.companyId, userId: actor.userId, permissions: actor.permissions, all,
      channelIds: all ? new Set() : await this.visibleChannels(actor), access: await this.sectors.access(actor), refreshedAt: Date.now(),
    };
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // nginx não segura os eventos
    res.flushHeaders?.();
    res.write(`retry: 5000\nevent: ready\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
    this.clients.set(client.id, client);
    res.on('close', () => this.clients.delete(client.id));
    void this.markSeen([client]);
  }

  /**
   * Quem está com o sistema aberto (fluxo conectado nesta réplica) conta como
   * visto agora: é o que o rodízio usa para saber quem está por aí.
   */
  async markSeen(list = [...this.clients.values()]) {
    if (list.length === this.clients.size) this.lastSeenWrite = Date.now();
    const users = new Map(list.map((c) => [c.userId, c.companyId]));
    if (!users.size) return;
    const ids = [...users.keys()];
    const companies = ids.map((id) => users.get(id)!);
    await this.prisma.$executeRaw`
      INSERT INTO "Chat_Presence" ("userId", "companyId", "available", "lastSeenAt", "updatedAt")
      SELECT u, c, true, now(), now() FROM unnest(${ids}::int[], ${companies}::int[]) AS t(u, c)
      ON CONFLICT ("userId") DO UPDATE SET "lastSeenAt" = now(), "updatedAt" = now()`.catch((error) => this.logger.warn(`Presença: ${error.message}`));
  }

  /** Quantas telas estão ouvindo nesta réplica (para os testes). */
  get listening() {
    return this.clients.size;
  }

  private async deliver(event: ChatEvent) {
    const payload = `event: chat\ndata: ${JSON.stringify({
      kind: event.kind, channelId: event.channelId ?? null, conversationId: event.conversationId ?? null, inbound: !!event.inbound,
      contactName: event.contactName ?? null, preview: event.preview ?? null, assignedUserId: event.assignedUserId ?? null,
      channelStatus: event.channelStatus ?? null, channelName: event.channelName ?? null, changed: !!event.changed,
    })}\n\n`;
    // quem não vê a conversa só fica sabendo que "alguma conversa mudou" (para a fila sair da tela dele), sem nome nem prévia
    const bare = event.kind === 'conversation' ? `event: chat\ndata: ${JSON.stringify({ kind: 'conversation', channelId: null, conversationId: event.conversationId ?? null, inbound: false, contactName: null, preview: null, assignedUserId: null, channelStatus: null, channelName: null, changed: false })}\n\n` : null;
    // a conversa como está agora (setor e dono), lida uma vez por evento
    let conversation: { sectorId: number | null; assignedUserId: number | null } | null | undefined;
    const current = async () => {
      if (conversation === undefined) {
        conversation = event.conversationId
          ? await this.prisma.chat_Conversation.findUnique({ where: { id: event.conversationId }, select: { sectorId: true, assignedUserId: true } }).catch(() => null)
          : null;
      }
      return conversation;
    };
    for (const client of this.clients.values()) {
      if (client.companyId !== event.companyId) continue;
      if (event.targetUserIds && !event.targetUserIds.includes(client.userId) && !(event.toAll && client.all)) continue;
      if (!client.all) {
        if (Date.now() - client.refreshedAt > REFRESH_MS || event.kind === 'channel') {
          client.refreshedAt = Date.now();
          client.channelIds = await this.visibleChannels(client).catch(() => client.channelIds);
          client.access = await this.sectors.access(client).catch(() => client.access);
        }
        // quem acabou de passar a conversa adiante recebe o aviso para tirá-la da lista
        const mine = !!event.assignedUserId && event.assignedUserId === client.userId;
        if (!mine) {
          const conv = await current();
          const visible = conv ? this.sectors.sees(client.userId, client.access, conv) : !event.channelId || client.channelIds.has(event.channelId);
          if (!visible) {
            if (bare && conv) client.res.write(bare);
            continue;
          }
        }
      }
      client.res.write(payload);
    }
  }
}
