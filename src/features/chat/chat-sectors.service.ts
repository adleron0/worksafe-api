import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { normalizeSettings, normalizeText } from './chat.settings';
import { sanitizeDoc, sectorsOf } from './chat-flow.engine';

export interface SectorActor { userId: number; companyId: number; permissions: string[] }

/** O que uma pessoa enxerga nas Conversas (plano 02, seção 2.2). */
export interface ChatAccess {
  /** visão geral (todas_conversas): vê tudo */
  all: boolean;
  /** setores em que está na equipe (vê a fila deles) */
  sectorIds: number[];
  /** setores em que vê também as conversas dos colegas (responsável ou "equipe toda vê") */
  fullIds: number[];
}

export const DEFAULT_SECTORS = [
  { key: 'comercial', name: 'Comercial' },
  { key: 'servicos', name: 'Serviços' },
  { key: 'treinamentos', name: 'Treinamentos' },
  { key: 'financeiro', name: 'Financeiro' },
  { key: 'operacao', name: 'Operação' },
  { key: 'geral', name: 'Geral' },
];

const ROLES = ['atende', 'responsavel'];
const DISTRIBUTIONS = ['manual', 'rodizio', 'menos_ocupado'];
const SECTOR_BOT_MODES = ['desligado', 'sugere', 'atende'];
const goal = (value: unknown) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 24 * 60) : null;
};
const slug = (value: string) => normalizeText(value).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'setor';

/** Setores de atendimento: cadastro, equipe e a regra de quem vê cada conversa. */
@Injectable()
export class ChatSectorsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Empresa que ainda não tem setores ganha os de sempre (Comercial, Serviços…). */
  async ensureDefaults(companyId: number) {
    const count = await this.prisma.chat_Sector.count({ where: { companyId } });
    if (count) return;
    await this.prisma.chat_Sector.createMany({ data: DEFAULT_SECTORS.map((s, i) => ({ companyId, key: s.key, name: s.name, order: i + 1 })), skipDuplicates: true });
  }

  /** Setores ativos, na ordem da tela (para listas e escolhas). */
  async options(companyId: number) {
    await this.ensureDefaults(companyId);
    return this.prisma.chat_Sector.findMany({ where: { companyId, inactiveAt: null }, select: { id: true, key: true, name: true, color: true }, orderBy: [{ order: 'asc' }, { id: 'asc' }] });
  }

  /** Setor das conversas de um número sem setor escolhido: "Geral" (ou o primeiro). */
  async fallback(companyId: number) {
    const rows = await this.options(companyId);
    return (rows.find((s) => s.key === 'geral') ?? rows[0])?.id ?? null;
  }

  async access(actor: SectorActor): Promise<ChatAccess> {
    if (actor.permissions.includes('todas_conversas')) return { all: true, sectorIds: [], fullIds: [] };
    const rows = await this.prisma.chat_SectorMember.findMany({
      where: { userId: actor.userId, sector: { companyId: actor.companyId, inactiveAt: null } },
      select: { sectorId: true, role: true, sector: { select: { teamSeesAll: true } } },
    });
    return {
      all: false,
      sectorIds: rows.map((r) => r.sectorId),
      fullIds: rows.filter((r) => r.role === 'responsavel' || r.sector.teamSeesAll).map((r) => r.sectorId),
    };
  }

  /**
   * Filtro das conversas que a pessoa vê:
   * - as que estão com ela;
   * - as da fila (sem dono) dos setores em que está na equipe;
   * - todas dos setores em que é responsável (ou em que a equipe toda vê).
   * Sem setor e sem dono (na trilha de entrada) só a visão geral vê.
   */
  where(actor: SectorActor, access: ChatAccess): Prisma.Chat_ConversationWhereInput {
    if (access.all) return {};
    return {
      OR: [
        { assignedUserId: actor.userId },
        ...(access.sectorIds.length ? [{ assignedUserId: null, sectorId: { in: access.sectorIds } }] : []),
        ...(access.fullIds.length ? [{ sectorId: { in: access.fullIds } }] : []),
      ],
    };
  }

  /** A mesma regra para uma conversa só (tempo real). */
  sees(userId: number, access: ChatAccess, conversation: { sectorId: number | null; assignedUserId: number | null }) {
    if (access.all || conversation.assignedUserId === userId) return true;
    if (conversation.sectorId == null) return false;
    if (access.fullIds.includes(conversation.sectorId)) return true;
    return conversation.assignedUserId == null && access.sectorIds.includes(conversation.sectorId);
  }

  /** Setor ativo da empresa (ou erro para a tela). */
  async assert(companyId: number, id: unknown) {
    const sector = await this.prisma.chat_Sector.findFirst({ where: { id: Number(id) || 0, companyId, inactiveAt: null } });
    if (!sector) throw new BadRequestException('Setor não encontrado');
    return sector;
  }

  /** Setor pelo código ou pelo nome (o que os bots mandam). */
  async byKey(companyId: number, value: string | null | undefined) {
    const wanted = normalizeText(String(value ?? ''));
    if (!wanted) return null;
    const rows = await this.options(companyId);
    return rows.find((s) => s.key === wanted || normalizeText(s.name) === wanted || slug(s.name) === slug(wanted)) ?? null;
  }

  // ---------------------------------------------------------------- cadastro

  private canEdit(actor: SectorActor) {
    if (!actor.permissions.includes('canais_conversas')) throw new ForbiddenException('Você não tem permissão para configurar os setores.');
  }

  /** Lista com a equipe e quantas conversas estão em cada setor agora. */
  async list(actor: SectorActor) {
    await this.ensureDefaults(actor.companyId);
    const rows = await this.prisma.chat_Sector.findMany({
      where: { companyId: actor.companyId, inactiveAt: null },
      include: { members: { select: { userId: true, role: true } } },
      orderBy: [{ order: 'asc' }, { id: 'asc' }],
    });
    const open = await this.prisma.chat_Conversation.groupBy({ by: ['sectorId'], where: { companyId: actor.companyId, status: { not: 'resolvida' }, sectorId: { in: rows.map((r) => r.id) } }, _count: true });
    const waiting = await this.prisma.chat_Conversation.groupBy({ by: ['sectorId'], where: { companyId: actor.companyId, status: { not: 'resolvida' }, assignedUserId: null, sectorId: { in: rows.map((r) => r.id) } }, _count: true });
    const channels = await this.prisma.chat_Channel.findMany({ where: { companyId: actor.companyId, active: true, sectorId: { in: rows.map((r) => r.id) } }, select: { id: true, name: true, sectorId: true } });
    const ids = [...new Set(rows.flatMap((r) => r.members.map((m) => m.userId)))];
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, imageUrl: true } }) : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => ({
      id: r.id, key: r.key, name: r.name, color: r.color, teamSeesAll: r.teamSeesAll, order: r.order,
      hours: normalizeSettings({ horario: r.hours ?? {} }).horario, botId: r.botId, botMode: r.botMode, botOutOfHours: r.botOutOfHours,
      distribution: r.distribution, maxPerAgent: r.maxPerAgent, announcePosition: r.announcePosition, waitGoalMin: r.waitGoalMin, replyGoalMin: r.replyGoalMin,
      members: r.members.map((m) => ({ userId: m.userId, role: m.role, name: userById.get(m.userId)?.name ?? 'Usuário', imageUrl: userById.get(m.userId)?.imageUrl ?? null })).sort((a, b) => a.name.localeCompare(b.name)),
      channels: channels.filter((c) => c.sectorId === r.id).map((c) => ({ id: c.id, name: c.name })),
      open: open.find((o) => o.sectorId === r.id)?._count ?? 0,
      waiting: waiting.find((o) => o.sectorId === r.id)?._count ?? 0,
    }));
  }

  async get(actor: SectorActor, id: number) {
    const found = (await this.list(actor)).find((s) => s.id === id);
    if (!found) throw new NotFoundException('Setor não encontrado');
    return found;
  }

  private async read(actor: SectorActor, body: Record<string, unknown>, current?: { id: number }) {
    const name = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!name) throw new BadRequestException('Dê um nome ao setor.');
    const twin = await this.prisma.chat_Sector.findFirst({ where: { companyId: actor.companyId, inactiveAt: null, name: { equals: name, mode: 'insensitive' }, ...(current ? { id: { not: current.id } } : {}) } });
    if (twin) throw new BadRequestException('Já existe um setor com esse nome.');
    const color = body.color ? String(body.color).slice(0, 20) : null;
    if (color && !/^#[0-9a-f]{6}$/i.test(color)) throw new BadRequestException('Cor inválida');
    const members = Array.isArray(body.members) ? body.members : [];
    const team = new Map<number, string>();
    for (const m of members as { userId?: unknown; role?: unknown }[]) {
      const userId = Number(m?.userId);
      if (!userId) continue;
      team.set(userId, ROLES.includes(String(m.role)) ? String(m.role) : 'atende');
    }
    if (team.size) {
      const valid = await this.prisma.user.count({ where: { id: { in: [...team.keys()] }, companyId: actor.companyId } });
      if (valid !== team.size) throw new BadRequestException('Alguém da equipe não foi encontrado.');
    }
    const distribution = DISTRIBUTIONS.includes(String(body.distribution)) ? String(body.distribution) : 'manual';
    const botMode = SECTOR_BOT_MODES.includes(String(body.botMode)) ? String(body.botMode) : 'desligado';
    const botId = body.botId ? Number(body.botId) : null;
    if (botId) {
      const bot = await this.prisma.ai_Bot.findFirst({ where: { id: botId, companyId: actor.companyId } });
      if (!bot) throw new BadRequestException('Bot não encontrado.');
    }
    if (botMode !== 'desligado' && !botId) throw new BadRequestException('Escolha o bot do setor (ou desligue o bot).');
    const maxPerAgent = goal(body.maxPerAgent);
    return {
      name, color, teamSeesAll: body.teamSeesAll === true, team,
      extra: {
        hours: body.hours ? (normalizeSettings({ horario: body.hours }).horario as any) : Prisma.DbNull,
        botId, botMode, botOutOfHours: body.botOutOfHours === true && !!botId,
        distribution, maxPerAgent: maxPerAgent ? Math.min(maxPerAgent, 100) : null, announcePosition: body.announcePosition === true,
        waitGoalMin: goal(body.waitGoalMin), replyGoalMin: goal(body.replyGoalMin),
      },
    };
  }

  private async saveTeam(sectorId: number, team: Map<number, string>) {
    await this.prisma.$transaction([
      this.prisma.chat_SectorMember.deleteMany({ where: { sectorId } }),
      this.prisma.chat_SectorMember.createMany({ data: [...team.entries()].map(([userId, role]) => ({ sectorId, userId, role })) }),
    ]);
  }

  async create(actor: SectorActor, body: Record<string, unknown>) {
    this.canEdit(actor);
    await this.ensureDefaults(actor.companyId);
    const data = await this.read(actor, body);
    let key = slug(data.name);
    // código único na empresa (inclusive entre os inativos)
    for (let i = 2; await this.prisma.chat_Sector.findFirst({ where: { companyId: actor.companyId, key } }); i++) key = `${slug(data.name).slice(0, 36)}_${i}`;
    const last = await this.prisma.chat_Sector.aggregate({ where: { companyId: actor.companyId }, _max: { order: true } });
    const sector = await this.prisma.chat_Sector.create({ data: { companyId: actor.companyId, key, name: data.name, color: data.color, teamSeesAll: data.teamSeesAll, order: (last._max.order ?? 0) + 1, ...data.extra } });
    await this.saveTeam(sector.id, data.team);
    return this.get(actor, sector.id);
  }

  async update(actor: SectorActor, id: number, body: Record<string, unknown>) {
    this.canEdit(actor);
    const current = await this.assert(actor.companyId, id);
    const keep = {
      name: current.name, color: current.color, teamSeesAll: current.teamSeesAll, hours: current.hours, botId: current.botId, botMode: current.botMode, botOutOfHours: current.botOutOfHours,
      distribution: current.distribution, maxPerAgent: current.maxPerAgent, announcePosition: current.announcePosition, waitGoalMin: current.waitGoalMin, replyGoalMin: current.replyGoalMin,
    };
    const data = await this.read(actor, { ...keep, ...body }, current);
    await this.prisma.chat_Sector.update({ where: { id }, data: { name: data.name, color: data.color, teamSeesAll: data.teamSeesAll, ...data.extra } });
    if (Array.isArray(body.members)) await this.saveTeam(id, data.team);
    return this.get(actor, id);
  }

  /** Sai das listas; só sem número apontando para ele e sem conversa aberta nele. */
  async remove(actor: SectorActor, id: number) {
    this.canEdit(actor);
    await this.assert(actor.companyId, id);
    const [channels, open] = await Promise.all([
      this.prisma.chat_Channel.count({ where: { companyId: actor.companyId, active: true, sectorId: id } }),
      this.prisma.chat_Conversation.count({ where: { companyId: actor.companyId, sectorId: id, status: { not: 'resolvida' } } }),
    ]);
    if (channels) throw new BadRequestException('Algum número manda as conversas novas para este setor. Troque o setor do número antes.');
    if (open) throw new BadRequestException(`Este setor tem ${open} conversa(s) aberta(s). Transfira ou resolva antes de remover.`);
    const flows = await this.prisma.chat_Flow.findMany({ where: { companyId: actor.companyId, inactiveAt: null }, select: { name: true, draft: true, published: true } });
    const flow = flows.find((f) => sectorsOf(sanitizeDoc(f.draft)).includes(id) || (f.published && sectorsOf(sanitizeDoc(f.published)).includes(id)));
    if (flow) throw new BadRequestException(`A trilha "${flow.name}" leva conversas para este setor. Mude a trilha antes de remover.`);
    await this.prisma.chat_Sector.update({ where: { id }, data: { inactiveAt: new Date() } });
    await this.prisma.chat_QuickReply.updateMany({ where: { companyId: actor.companyId, sectorId: id }, data: { sectorId: null } });
    return { ok: true };
  }

  /** Nova ordem das listas (ids na ordem da tela). */
  async reorder(actor: SectorActor, ids: unknown) {
    this.canEdit(actor);
    const list = Array.isArray(ids) ? ids.map(Number).filter(Boolean) : [];
    const rows = await this.prisma.chat_Sector.findMany({ where: { companyId: actor.companyId, inactiveAt: null }, select: { id: true }, orderBy: [{ order: 'asc' }, { id: 'asc' }] });
    const valid = new Set(rows.map((r) => r.id));
    // os da lista primeiro, na ordem pedida; os outros depois, como estavam
    const first = [...new Set(list.filter((id) => valid.has(id)))];
    const final = [...first, ...rows.map((r) => r.id).filter((id) => !first.includes(id))];
    await this.prisma.$transaction(final.map((id, i) => this.prisma.chat_Sector.update({ where: { id }, data: { order: i + 1 } })));
    return this.list(actor);
  }
}
