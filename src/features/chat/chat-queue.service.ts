import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ChatActor } from './chat-channels.service';
import { ChatEventsService } from './chat-events.service';
import { ChatInstagramService } from './chat-instagram.service';
import { ChatSendService } from './chat-send.service';
import { ChatTicketsService } from './chat-tickets.service';
import { Interactive } from './chat-flow.engine';
import { normalizeSettings, outOfHours } from './chat.settings';

/** Com o sistema aberto nos últimos minutos (o tempo real avisa a cada minuto). */
export const ONLINE_MS = 5 * 60000;
export const DISTRIBUTIONS = ['manual', 'rodizio', 'menos_ocupado'] as const;
const LABEL: Record<string, string> = { rodizio: 'rodízio', menos_ocupado: 'menos ocupado' };

type Sector = Prisma.Chat_SectorGetPayload<{ include: { members: true } }>;

/** Horário do setor no formato do número (enabled, dias, início, fim, mensagem). */
export function sectorHours(raw: unknown) {
  return normalizeSettings({ horario: raw ?? {} }).horario;
}
export function sectorClosed(sector: { hours: unknown } | null | undefined, now = new Date()) {
  if (!sector) return false;
  const horario = sectorHours(sector.hours);
  return horario.enabled && outOfHours({ horario } as any, now);
}

/**
 * Fila dos setores (plano 02, fase C): disponível/ausente, distribuição
 * (manual, rodízio, menos ocupado) com teto por atendente, aviso de posição,
 * mensagem de fora do horário do setor e alertas de espera (fase E).
 */
@Injectable()
export class ChatQueueService {
  private readonly logger = new Logger(ChatQueueService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly send: ChatSendService,
    private readonly instagram: ChatInstagramService,
    private readonly tickets: ChatTicketsService,
    private readonly events: ChatEventsService,
  ) {}

  // ---------------------------------------------------------------- presença

  async presence(actor: ChatActor) {
    const row = await this.prisma.chat_Presence.findUnique({ where: { userId: actor.userId } });
    return { available: row?.available ?? true, online: !!row?.lastSeenAt && Date.now() - row.lastSeenAt.getTime() < ONLINE_MS };
  }

  /** Disponível / ausente. Quem fica disponível já recebe o que estava esperando. */
  async setPresence(actor: ChatActor, available: boolean) {
    await this.prisma.chat_Presence.upsert({
      where: { userId: actor.userId },
      create: { userId: actor.userId, companyId: actor.companyId, available, lastSeenAt: new Date() },
      update: { available, lastSeenAt: new Date() },
    });
    if (available) {
      const sectors = await this.prisma.chat_SectorMember.findMany({ where: { userId: actor.userId, sector: { companyId: actor.companyId, inactiveAt: null, distribution: { not: 'manual' } } }, select: { sectorId: true } });
      if (sectors.length) await this.distributePending(sectors.map((s) => s.sectorId));
    }
    return this.presence(actor);
  }

  /** Quem da lista está disponível e com o sistema aberto. */
  async availableUsers(userIds: number[]) {
    if (!userIds.length) return [];
    const [rows, users] = await Promise.all([
      this.prisma.chat_Presence.findMany({ where: { userId: { in: userIds }, available: true, lastSeenAt: { gte: new Date(Date.now() - ONLINE_MS) } }, select: { userId: true } }),
      this.prisma.user.findMany({ where: { id: { in: userIds }, active: true, inactiveAt: null }, select: { id: true } }),
    ]);
    const active = new Set(users.map((u) => u.id));
    return rows.map((r) => r.userId).filter((id) => active.has(id));
  }

  /** Conversas abertas com cada pessoa agora. */
  async loads(userIds: number[]) {
    const rows = userIds.length ? await this.prisma.chat_Conversation.groupBy({ by: ['assignedUserId'], where: { assignedUserId: { in: userIds }, status: { not: 'resolvida' } }, _count: true }) : [];
    return new Map(userIds.map((id) => [id, rows.find((r) => r.assignedUserId === id)?._count ?? 0]));
  }

  // ---------------------------------------------------------------- distribuição

  /** Escolhe quem recebe (null = ninguém disponível ou todos no teto). */
  async pick(sector: Sector): Promise<number | null> {
    const team = [...new Set(sector.members.map((m) => m.userId))].sort((a, b) => a - b);
    const online = await this.availableUsers(team);
    if (!online.length) return null;
    const load = await this.loads(online);
    const free = online.filter((id) => !sector.maxPerAgent || (load.get(id) ?? 0) < sector.maxPerAgent).sort((a, b) => a - b);
    if (!free.length) return null;
    // ordem do rodízio: depois de quem recebeu por último
    const last = sector.lastAssignedUserId ?? 0;
    const turn = [...free.filter((id) => id > last), ...free.filter((id) => id <= last)];
    if (sector.distribution === 'menos_ocupado') {
      const min = Math.min(...turn.map((id) => load.get(id) ?? 0));
      return turn.find((id) => (load.get(id) ?? 0) === min) ?? null;
    }
    return turn[0] ?? null;
  }

  /**
   * Conversa na fila de um setor automático, dentro do horário: vai para
   * alguém disponível. Atômico (só passa se continuar sem dono).
   */
  async distribute(conversationId: number): Promise<number | null> {
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: conversationId } });
    if (!conversation || conversation.assignedUserId || !conversation.sectorId || conversation.status === 'resolvida' || conversation.botId) return null;
    const sector = await this.prisma.chat_Sector.findUnique({ where: { id: conversation.sectorId }, include: { members: true } });
    if (!sector || sector.inactiveAt || sector.distribution === 'manual' || sectorClosed(sector)) return null;
    const userId = await this.pick(sector);
    if (!userId) return null;
    const done = await this.prisma.chat_Conversation.updateMany({ where: { id: conversationId, assignedUserId: null, sectorId: sector.id }, data: { assignedUserId: userId, status: 'aberta' } });
    if (!done.count) return null;
    await this.prisma.chat_Sector.update({ where: { id: sector.id }, data: { lastAssignedUserId: userId } });
    const ticket = await this.tickets.moved(conversation, { sectorId: sector.id, assignedUserId: userId }, null);
    await this.prisma.chat_Ticket.update({ where: { id: ticket.id }, data: { distributed: sector.distribution } });
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
    await this.note(conversation, `Distribuída para ${user?.name ?? 'alguém da equipe'} (${LABEL[sector.distribution] ?? sector.distribution})`);
    this.events.emit({ companyId: conversation.companyId, kind: 'conversation', channelId: conversation.channelId, conversationId, assignedUserId: userId });
    return userId;
  }

  /** O que está esperando nos setores automáticos (alguém ficou disponível, fechou conversa…). */
  async distributePending(sectorIds?: number[]) {
    const waiting = await this.prisma.chat_Conversation.findMany({
      where: {
        assignedUserId: null, botId: null, status: { not: 'resolvida' }, channel: { active: true }, contact: { hidden: false },
        sector: { distribution: { not: 'manual' }, inactiveAt: null, ...(sectorIds ? { id: { in: sectorIds } } : {}) },
      },
      orderBy: [{ lastMessageAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }], take: 50, select: { id: true },
    });
    let given = 0;
    for (const row of waiting) if (await this.distribute(row.id)) given++;
    return given;
  }

  // ---------------------------------------------------------------- entrada no setor

  /**
   * Mensagem automática para o cliente: WhatsApp pela fila de envio (com
   * ritmo e limites), Instagram na hora. `origin` 'auto' = fora do horário
   * (conta na trava de 12 h); 'trilha' = trilha, posição na fila.
   */
  async sendAuto(conversationId: number, text: string, opts: { origin?: 'auto' | 'trilha'; interactive?: Interactive | null } = {}) {
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: conversationId }, include: { channel: true, contact: true } });
    if (!conversation || !text.trim() || conversation.contact.optOut) return null;
    try {
      if (conversation.channel.type === 'instagram') {
        const owner = conversation.channel.termsAcceptedByUserId;
        if (!owner || conversation.channel.status !== 'conectado') return null;
        return await this.instagram.sendText({ companyId: conversation.companyId, userId: owner }, conversation.contact.externalId, text, null);
      }
      return await this.send.enqueue({ channel: conversation.channel, conversationId, contact: conversation.contact, text, origin: opts.origin ?? 'trilha', confirmedNew: true, interactive: opts.interactive ?? null });
    } catch (error) {
      this.logger.warn(`Mensagem automática da conversa ${conversationId} não saiu: ${(error as Error).message}`);
      await this.note(conversation, `A mensagem automática não saiu: ${(error as Error).message}`);
      return null;
    }
  }

  /** Mensagem de fora do horário recente (no máximo uma a cada 12 h por conversa). */
  async closedNoticeRecent(conversationId: number) {
    return (await this.prisma.chat_Message.count({ where: { conversationId, origin: 'auto', sentAt: { gte: new Date(Date.now() - 12 * 3600000) } } })) > 0;
  }

  /**
   * A conversa acabou de entrar na fila do setor (veio direto do número, da
   * trilha, de um bot ou de uma transferência). Dentro do horário: distribui
   * (se o setor for automático) e, se ficou esperando, avisa a posição.
   * Fora do horário: a mensagem do setor (ou o bot do setor assume).
   * `prefix` = o que a trilha ia responder: tudo sai numa mensagem só.
   */
  async entered(conversationId: number, opts: { prefix?: string[]; silent?: boolean } = {}) {
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: conversationId } });
    if (!conversation) return { assignedUserId: null };
    const texts = [...(opts.prefix ?? [])].filter((t) => t.trim());
    let origin: 'auto' | 'trilha' = 'trilha';
    let assignedUserId = conversation.assignedUserId;
    const sector = conversation.sectorId ? await this.prisma.chat_Sector.findUnique({ where: { id: conversation.sectorId } }) : null;
    if (sector && !opts.silent) {
      if (sectorClosed(sector)) {
        const botTakes = sector.botOutOfHours && !!sector.botId && !conversation.assignedUserId;
        const message = sectorHours(sector.hours).mensagemFora.trim();
        if (!botTakes && message && !(await this.closedNoticeRecent(conversationId))) {
          texts.push(message);
          origin = 'auto';
        }
      } else if (!assignedUserId) {
        assignedUserId = await this.distribute(conversationId);
        if (!assignedUserId && sector.announcePosition && !conversation.botId) {
          const position = await this.position(conversation.ticketId);
          if (position) {
            texts.push(`Você é o ${position}º da fila de ${sector.name}. Já já alguém te atende por aqui.`);
            await this.prisma.chat_Ticket.update({ where: { id: conversation.ticketId! }, data: { positionSentAt: new Date() } });
          }
        }
      }
    } else if (sector && opts.silent && !sectorClosed(sector) && !assignedUserId) {
      assignedUserId = await this.distribute(conversationId);
    }
    if (texts.length) await this.sendAuto(conversationId, texts.join('\n\n'), { origin });
    return { assignedUserId };
  }

  /** Posição do atendimento na fila do setor (1 = o próximo); null se já avisou ou não está na fila. */
  async position(ticketId: number | null | undefined) {
    if (!ticketId) return null;
    const ticket = await this.prisma.chat_Ticket.findUnique({ where: { id: ticketId } });
    if (!ticket || ticket.status !== 'fila' || ticket.endedAt || ticket.positionSentAt || !ticket.sectorId) return null;
    const ahead = await this.prisma.chat_Ticket.count({ where: { sectorId: ticket.sectorId, status: 'fila', endedAt: null, startedAt: { lt: ticket.startedAt } } });
    return ahead + 1;
  }

  /** Fora do horário do setor (cliente escreveu de novo): a mensagem do setor, no máximo a cada 12 h. */
  async closedReply(conversationId: number) {
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: conversationId } });
    const sector = conversation?.sectorId ? await this.prisma.chat_Sector.findUnique({ where: { id: conversation.sectorId } }) : null;
    if (!conversation || !sector || !sectorHours(sector.hours).enabled) return false; // sem horário próprio: vale o do número
    if (!sectorClosed(sector)) return true;
    if (sector.botOutOfHours && sector.botId && !conversation.assignedUserId) return true; // o bot assume
    const message = sectorHours(sector.hours).mensagemFora.trim();
    if (message && !(await this.closedNoticeRecent(conversationId))) await this.sendAuto(conversationId, message, { origin: 'auto' });
    return true;
  }

  // ---------------------------------------------------------------- alertas (fase E)

  /**
   * Cliente esperando na fila além da meta do setor: avisa (uma vez por
   * atendimento) os responsáveis do setor e quem tem a visão geral.
   */
  async waitAlerts() {
    const open = await this.prisma.chat_Ticket.findMany({
      where: { status: 'fila', endedAt: null, alertedAt: null, sectorId: { not: null } },
      select: { id: true, sectorId: true, startedAt: true, conversationId: true, companyId: true }, take: 500,
    });
    if (!open.length) return 0;
    const sectors = await this.prisma.chat_Sector.findMany({ where: { id: { in: [...new Set(open.map((t) => t.sectorId!))] }, waitGoalMin: { not: null } }, include: { members: { where: { role: 'responsavel' } } } });
    let sent = 0;
    for (const ticket of open) {
      const sector = sectors.find((s) => s.id === ticket.sectorId);
      if (!sector?.waitGoalMin || sectorClosed(sector)) continue;
      const minutes = Math.floor((Date.now() - ticket.startedAt.getTime()) / 60000);
      if (minutes < sector.waitGoalMin) continue;
      const claimed = await this.prisma.chat_Ticket.updateMany({ where: { id: ticket.id, alertedAt: null }, data: { alertedAt: new Date() } });
      if (!claimed.count) continue;
      const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: ticket.conversationId }, include: { contact: true } });
      if (!conversation || conversation.assignedUserId || conversation.status === 'resolvida') continue;
      this.events.emit({
        companyId: ticket.companyId, kind: 'alert', channelId: conversation.channelId, conversationId: conversation.id,
        contactName: (conversation.contact.name || conversation.contact.pushName || 'Cliente').split(' ')[0], preview: `Esperando há ${minutes} min na fila de ${sector.name}`,
        targetUserIds: sector.members.map((m) => m.userId), toAll: true,
      });
      sent++;
    }
    return sent;
  }

  private async note(conversation: { id: number; companyId: number; channelId: number }, text: string) {
    await this.prisma.chat_Message.create({ data: { companyId: conversation.companyId, channelId: conversation.channelId, conversationId: conversation.id, direction: 'note', type: 'event', text: text.slice(0, 2000), status: 'sent', origin: 'system' } });
    this.events.emit({ companyId: conversation.companyId, kind: 'message', channelId: conversation.channelId, conversationId: conversation.id });
  }
}
