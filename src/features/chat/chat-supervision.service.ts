import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { ChatActor } from './chat-channels.service';
import { ChatQueueService, ONLINE_MS, sectorClosed } from './chat-queue.service';
import { sanitizeDoc } from './chat-flow.engine';

const DAY = 86400000;
const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
};
const minutes = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 60000));
const pct = (part: number, total: number) => (total ? Math.round((part / total) * 100) : null);
/** a trilha resolveu sozinha (o cliente escolheu, a IA entendeu, quis continuar com a mesma pessoa) */
const ALONE = ['menu', 'ia', 'continuar', 'condicao'];

/**
 * Supervisão (plano 02, fase E): quem espera em cada setor e há quanto tempo,
 * quem está disponível e com quantas conversas, alertas de espera, métricas
 * por setor e da trilha (quanto o menu resolveu sozinho, opções mais
 * escolhidas, onde o cliente desiste). A visão geral vê todos os setores;
 * o responsável vê os setores dele.
 */
@Injectable()
export class ChatSupervisionService {
  constructor(private readonly prisma: PrismaService, private readonly queue: ChatQueueService) {}

  /** Setores que a pessoa supervisiona (null = todos). */
  private async scope(actor: ChatActor): Promise<number[] | null> {
    if (actor.permissions.includes('todas_conversas')) return null;
    const rows = await this.prisma.chat_SectorMember.findMany({ where: { userId: actor.userId, role: 'responsavel', sector: { companyId: actor.companyId, inactiveAt: null } }, select: { sectorId: true } });
    if (!rows.length) throw new ForbiddenException('A supervisão é para quem tem a visão geral ou é responsável por um setor.');
    return rows.map((r) => r.sectorId);
  }

  async panel(actor: ChatActor) {
    const allowed = await this.scope(actor);
    const sectors = (await this.prisma.chat_Sector.findMany({
      where: { companyId: actor.companyId, inactiveAt: null, ...(allowed ? { id: { in: allowed } } : {}) },
      include: { members: true }, orderBy: [{ order: 'asc' }, { id: 'asc' }],
    }));
    const now = new Date();
    const waiting = await this.prisma.chat_Ticket.findMany({
      where: { companyId: actor.companyId, status: 'fila', endedAt: null, sectorId: { in: sectors.map((s) => s.id) }, conversation: { status: { not: 'resolvida' }, assignedUserId: null, channel: { active: true }, contact: { hidden: false } } },
      select: { id: true, sectorId: true, startedAt: true, conversationId: true, conversation: { select: { contact: { select: { name: true, pushName: true } }, botId: true } } },
      orderBy: { startedAt: 'asc' },
    });
    const userIds = [...new Set(sectors.flatMap((s) => s.members.map((m) => m.userId)))];
    const [users, presence, loads] = await Promise.all([
      userIds.length ? this.prisma.user.findMany({ where: { id: { in: userIds }, active: true, inactiveAt: null }, select: { id: true, name: true, imageUrl: true } }) : [],
      userIds.length ? this.prisma.chat_Presence.findMany({ where: { userId: { in: userIds } } }) : [],
      this.queue.loads(userIds),
    ]);
    const presenceOf = (id: number) => {
      const row = presence.find((p) => p.userId === id);
      const online = !!row?.lastSeenAt && now.getTime() - row.lastSeenAt.getTime() < ONLINE_MS;
      return { online, available: online && (row?.available ?? true) };
    };
    const trail = allowed ? 0 : await this.prisma.chat_FlowSession.count({ where: { companyId: actor.companyId, status: 'ativa' } });
    const alerts: { conversationId: number; name: string; sector: string; minutes: number }[] = [];
    const rows = sectors.map((s) => {
      const mine = waiting.filter((w) => w.sectorId === s.id);
      const over = s.waitGoalMin ? mine.filter((w) => minutes(w.startedAt, now) >= s.waitGoalMin!) : [];
      for (const w of over) alerts.push({ conversationId: w.conversationId, name: (w.conversation.contact.name || w.conversation.contact.pushName || 'Cliente').split(' ')[0], sector: s.name, minutes: minutes(w.startedAt, now) });
      const team = s.members.map((m) => {
        const user = users.find((u) => u.id === m.userId);
        return user ? { userId: user.id, name: user.name, imageUrl: user.imageUrl, role: m.role, open: loads.get(user.id) ?? 0, ...presenceOf(user.id) } : null;
      }).filter((m): m is NonNullable<typeof m> => !!m).sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name));
      return {
        id: s.id, name: s.name, color: s.color, distribution: s.distribution, maxPerAgent: s.maxPerAgent, waitGoalMin: s.waitGoalMin, closed: sectorClosed(s),
        waiting: mine.length, oldestMin: mine[0] ? minutes(mine[0].startedAt, now) : null, over: over.length,
        available: team.filter((m) => m.available).length, team,
      };
    });
    return { sectors: rows, alerts: alerts.sort((a, b) => b.minutes - a.minutes), trail };
  }

  /** Métricas dos últimos `days` dias por setor e da trilha. */
  async metrics(actor: ChatActor, rawDays: unknown) {
    const allowed = await this.scope(actor);
    const days = [7, 30, 90].includes(Number(rawDays)) ? Number(rawDays) : 7;
    const since = new Date(Date.now() - days * DAY);
    const sectors = await this.prisma.chat_Sector.findMany({ where: { companyId: actor.companyId, ...(allowed ? { id: { in: allowed } } : {}) }, select: { id: true, name: true, color: true, waitGoalMin: true, replyGoalMin: true, inactiveAt: true }, orderBy: [{ order: 'asc' }, { id: 'asc' }] });
    const tickets = await this.prisma.chat_Ticket.findMany({
      where: { companyId: actor.companyId, startedAt: { gte: since }, sectorId: { in: sectors.map((s) => s.id) } },
      select: { sectorId: true, startedAt: true, assignedAt: true, firstReplyAt: true, endedAt: true, status: true, via: true, distributed: true, assignedUserId: true },
    });
    const bySector = sectors.filter((s) => !s.inactiveAt || tickets.some((t) => t.sectorId === s.id)).map((s) => {
      const list = tickets.filter((t) => t.sectorId === s.id);
      const waits = list.filter((t) => t.assignedAt).map((t) => minutes(t.startedAt, t.assignedAt!));
      const replies = list.filter((t) => t.firstReplyAt).map((t) => minutes(t.startedAt, t.firstReplyAt!));
      return {
        id: s.id, name: s.name, color: s.color, total: list.length, perDay: Math.round((list.length / days) * 10) / 10,
        waitMedian: median(waits), replyMedian: median(replies),
        waitOverGoal: s.waitGoalMin ? pct(waits.filter((m) => m > s.waitGoalMin!).length, waits.length) : null,
        replyOverGoal: s.replyGoalMin ? pct(replies.filter((m) => m > s.replyGoalMin!).length, replies.length) : null,
        resolved: list.filter((t) => t.status === 'resolvido').length, transferred: list.filter((t) => t.status === 'transferido').length,
        distributed: list.filter((t) => t.distributed).length, waitGoalMin: s.waitGoalMin, replyGoalMin: s.replyGoalMin,
      };
    });
    // por pessoa: atendimentos e mediana da 1ª resposta
    const people = new Map<number, number[]>();
    const handled = new Map<number, number>();
    for (const t of tickets) {
      if (!t.assignedUserId) continue;
      handled.set(t.assignedUserId, (handled.get(t.assignedUserId) ?? 0) + 1);
      if (t.firstReplyAt && t.assignedAt) people.set(t.assignedUserId, [...(people.get(t.assignedUserId) ?? []), minutes(t.assignedAt, t.firstReplyAt)]);
    }
    const names = handled.size ? await this.prisma.user.findMany({ where: { id: { in: [...handled.keys()] } }, select: { id: true, name: true } }) : [];
    const byPerson = [...handled.entries()].map(([userId, total]) => ({ userId, name: names.find((n) => n.id === userId)?.name ?? 'Usuário', total, replyMedian: median(people.get(userId) ?? []) })).sort((a, b) => b.total - a.total);
    return { days, sectors: bySector, people: byPerson, trail: allowed ? null : await this.trail(actor.companyId, since) };
  }

  /** Trilhas: quantas conversas passaram, quanto resolveram sozinhas, opções escolhidas e onde desistiram. */
  private async trail(companyId: number, since: Date) {
    const sessions = await this.prisma.chat_FlowSession.findMany({ where: { companyId, startedAt: { gte: since } }, select: { flowId: true, status: true, via: true, state: true, startedAt: true, endedAt: true } });
    const flows = await this.prisma.chat_Flow.findMany({ where: { companyId, id: { in: [...new Set(sessions.map((s) => s.flowId))] } }, select: { id: true, name: true, published: true, draft: true } });
    return flows.map((flow) => {
      const list = sessions.filter((s) => s.flowId === flow.id);
      const ended = list.filter((s) => s.status !== 'ativa' && s.status !== 'cancelada');
      const doc = sanitizeDoc(flow.published ?? flow.draft);
      const choices = new Map<string, number>();
      const dropped = new Map<string, number>();
      for (const s of list) {
        const state = (s.state ?? {}) as { nodeId?: string; path?: { node: string; choice?: string }[] };
        for (const step of state.path ?? []) {
          const node = doc.nodes[step.node];
          if (step.choice && node?.type === 'menu' && node.options?.some((o) => o.label === step.choice)) choices.set(step.choice, (choices.get(step.choice) ?? 0) + 1);
        }
        if (s.via === 'tempo' && state.nodeId) {
          const node = doc.nodes[state.nodeId];
          const where = node ? (node.type === 'menu' ? `Menu: ${(node.text ?? '').split('\n').pop()?.slice(0, 50)}` : node.type === 'question' ? `Pergunta: ${(node.text ?? '').slice(0, 50)}` : node.type) : 'Começo';
          dropped.set(where, (dropped.get(where) ?? 0) + 1);
        }
      }
      const via = (names: string[]) => ended.filter((s) => names.includes(String(s.via))).length;
      const durations = ended.filter((s) => s.endedAt).map((s) => Math.round((s.endedAt!.getTime() - s.startedAt.getTime()) / 1000));
      return {
        id: flow.id, name: flow.name, total: list.length, ended: ended.length,
        alone: via(ALONE), alonePct: pct(via(ALONE), ended.length),
        toPerson: via(['zero', 'tentativas']), noAnswer: via(['tempo']), byAi: via(['ia']),
        medianSeconds: median(durations),
        choices: [...choices.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count).slice(0, 12),
        dropped: [...dropped.entries()].map(([where, count]) => ({ where, count })).sort((a, b) => b.count - a.count).slice(0, 8),
      };
    });
  }
}
