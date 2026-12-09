import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';

type Origin = 'entrada' | 'volta' | 'transferencia' | 'inicio';
interface Conv { id: number; companyId: number; sectorId: number | null; assignedUserId: number | null; ticketId: number | null }

/**
 * Atendimentos (protocolo). A conversa com o cliente é uma só; cada vez que
 * ela entra numa fila (chegou, voltou, foi transferida) nasce um atendimento.
 * Assumir a fila continua o mesmo atendimento; mudar de setor ou de pessoa
 * encerra o atual como "transferido" e abre outro.
 */
@Injectable()
export class ChatTicketsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Abre um atendimento (fechando o anterior, se ainda estiver aberto). */
  async open(conv: Conv, origin: Origin, target: { sectorId: number | null; assignedUserId: number | null }, byUserId: number | null = null) {
    const now = new Date();
    if (conv.ticketId) {
      await this.prisma.chat_Ticket.updateMany({ where: { id: conv.ticketId, endedAt: null }, data: { status: 'transferido', endedAt: now, endedByUserId: byUserId } });
    }
    const ticket = await this.prisma.chat_Ticket.create({
      data: {
        companyId: conv.companyId, conversationId: conv.id, sectorId: target.sectorId, assignedUserId: target.assignedUserId, origin,
        status: target.assignedUserId ? 'atendendo' : 'fila', startedAt: now, assignedAt: target.assignedUserId ? now : null,
      },
    });
    await this.prisma.chat_Conversation.update({ where: { id: conv.id }, data: { ticketId: ticket.id } });
    conv.ticketId = ticket.id;
    return ticket;
  }

  /** Conversa sem atendimento aberto (ex.: antiga) ganha um, sem mudar nada. */
  private async ensure(conv: Conv, byUserId: number | null) {
    if (conv.ticketId) {
      const open = await this.prisma.chat_Ticket.findFirst({ where: { id: conv.ticketId, endedAt: null } });
      if (open) return open;
    }
    return this.open({ ...conv, ticketId: null }, 'entrada', { sectorId: conv.sectorId, assignedUserId: conv.assignedUserId }, byUserId);
  }

  /**
   * Mudou setor e/ou dono. Pegar a conversa da fila (sem dono, mesmo setor)
   * continua o atendimento; qualquer outra mudança vira transferência.
   */
  async moved(conv: Conv, next: { sectorId: number | null; assignedUserId: number | null }, byUserId: number | null) {
    const ticket = await this.ensure(conv, byUserId);
    if (ticket.sectorId === next.sectorId && ticket.assignedUserId === next.assignedUserId) return ticket;
    if (ticket.sectorId === next.sectorId && !ticket.assignedUserId && next.assignedUserId) {
      return this.prisma.chat_Ticket.update({ where: { id: ticket.id }, data: { assignedUserId: next.assignedUserId, status: 'atendendo', assignedAt: new Date() } });
    }
    return this.open({ ...conv, ticketId: ticket.id }, 'transferencia', next, byUserId);
  }

  async resolve(conv: Conv, byUserId: number | null) {
    if (conv.ticketId) {
      await this.prisma.chat_Ticket.updateMany({ where: { id: conv.ticketId, endedAt: null }, data: { status: 'resolvido', endedAt: new Date(), endedByUserId: byUserId } });
    }
    await this.prisma.chat_Conversation.update({ where: { id: conv.id }, data: { ticketId: null } });
    conv.ticketId = null;
  }

  /** Primeira resposta de uma pessoa neste atendimento (métrica de 1ª resposta). */
  async replied(ticketId: number | null | undefined) {
    if (!ticketId) return;
    await this.prisma.chat_Ticket.updateMany({ where: { id: ticketId, firstReplyAt: null }, data: { firstReplyAt: new Date() } });
  }

  /** Por onde a conversa passou (para o painel "mais"). */
  async history(conversationId: number) {
    const rows = await this.prisma.chat_Ticket.findMany({ where: { conversationId }, orderBy: { id: 'desc' }, take: 30 });
    const sectorIds = [...new Set(rows.map((r) => r.sectorId).filter((id): id is number => !!id))];
    const userIds = [...new Set(rows.map((r) => r.assignedUserId).filter((id): id is number => !!id))];
    const [sectors, users] = await Promise.all([
      sectorIds.length ? this.prisma.chat_Sector.findMany({ where: { id: { in: sectorIds } }, select: { id: true, name: true } }) : [],
      userIds.length ? this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [],
    ]);
    return rows.map((r) => ({
      id: r.id, status: r.status, origin: r.origin, startedAt: r.startedAt, assignedAt: r.assignedAt, firstReplyAt: r.firstReplyAt, endedAt: r.endedAt,
      sector: sectors.find((s) => s.id === r.sectorId)?.name ?? null,
      user: users.find((u) => u.id === r.assignedUserId)?.name ?? null,
    }));
  }
}
