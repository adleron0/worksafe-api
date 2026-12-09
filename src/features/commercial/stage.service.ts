import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { proposalsVisibleTo } from './ownership';

/**
 * CRM: as etapas do funil de propostas. A equipe cria as próprias etapas e
 * arrasta a proposta entre elas à vontade; a situação da proposta (enviada,
 * visualizada, aceita...) continua automática e não muda aqui.
 *
 * Etapa com aprovação: ao entrar nela, a proposta fica "aguardando aprovação"
 * e só segue adiante depois que alguém autorizado aprova. Quem aprova são as
 * pessoas escolhidas na etapa (ou, sem ninguém escolhido, quem tem a
 * permissão de aprovar etapas), nunca o vendedor ou quem criou a proposta.
 * Negada, a proposta volta para a etapa em que estava.
 */
export const STAGES_MANAGE_PERMISSION = 'manage_etapas_comercial';
export const STAGES_APPROVE_PERMISSION = 'approve_etapas_comercial';
export const STAGE_PENDING = 'pendente';
export const STAGE_APPROVED = 'aprovada';

export interface StageActor { userId: number; companyId: number; seesAll: boolean; permissions: string[] }
type Body = Record<string, unknown>;
type Tx = Prisma.TransactionClient;

const MAX_STAGES = 20;
const COLOR = /^#[0-9a-f]{6}$/i;
const clean = (value: unknown, max: number) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
/** Proposta que não anda mais no funil: a versão substituída por revisão. */
const OUT_OF_FUNNEL = ['substituida'];

type StageRow = { id: number; name: string; order: number; requiresApproval: boolean; approverIds: number[] };
type ProposalStageRow = {
  id: number; number: string; status: string; sellerId: number | null; createdByUserId: number | null; stageId: number | null;
  stageApproval: string | null; stagePreviousId: number | null; stage: StageRow | null;
};
const PROPOSAL_STAGE = {
  id: true, number: true, status: true, sellerId: true, createdByUserId: true, stageId: true, stageApproval: true, stagePreviousId: true,
  stage: { select: { id: true, name: true, order: true, requiresApproval: true, approverIds: true } },
} as const;

@Injectable()
export class CommercialStageService {
  constructor(private readonly prisma: PrismaService) {}

  // ------------------------------------------------------------------ etapas

  private active(companyId: number) {
    return this.prisma.commercial_Stage.findMany({ where: { companyId, inactiveAt: null }, orderBy: [{ order: 'asc' }, { id: 'asc' }] });
  }

  /** As etapas, na ordem, com quantas propostas há em cada uma e quem pode aprovar. */
  async list(actor: StageActor) {
    const stages = await this.active(actor.companyId);
    const counts = await this.prisma.commercial_Proposal.groupBy({
      by: ['stageId'], where: { companyId: actor.companyId, inactiveAt: null, status: { notIn: OUT_OF_FUNNEL as never } }, _count: { _all: true },
    });
    const approverIds = [...new Set(stages.flatMap((stage) => stage.approverIds))];
    const users = approverIds.length ? await this.prisma.user.findMany({ where: { id: { in: approverIds }, companyId: actor.companyId }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map((user) => [user.id, user.name]));
    return {
      canManage: actor.permissions.includes(STAGES_MANAGE_PERMISSION),
      canApprove: actor.permissions.includes(STAGES_APPROVE_PERMISSION),
      rows: stages.map((stage) => ({
        id: stage.id, name: stage.name, color: stage.color, order: stage.order, requiresApproval: stage.requiresApproval,
        approvers: stage.approverIds.map((id) => ({ id, name: names.get(id) ?? `#${id}` })),
        count: counts.find((row) => row.stageId === stage.id)?._count._all ?? 0,
      })),
      withoutStage: counts.find((row) => row.stageId === null)?._count._all ?? 0,
    };
  }

  /** Pessoas que podem ser escolhidas para aprovar (as da empresa com a permissão de aprovar etapas). */
  async approverOptions(actor: StageActor) {
    this.needManage(actor);
    const users = await this.prisma.user.findMany({
      where: {
        companyId: actor.companyId, inactiveAt: null,
        OR: [
          { permissions: { some: { inactiveAt: null, permission: { name: STAGES_APPROVE_PERMISSION } } } },
          { profile: { permissions: { some: { inactiveAt: null, permission: { name: STAGES_APPROVE_PERMISSION } } } } },
        ],
      },
      select: { id: true, name: true }, orderBy: { name: 'asc' },
    });
    return users;
  }

  private needManage(actor: StageActor) {
    if (!actor.permissions.includes(STAGES_MANAGE_PERMISSION)) throw new ForbiddenException('Criar e editar as etapas do funil pede a permissão "Etapas do funil" no perfil');
  }

  private async stageData(actor: StageActor, body: Body, current?: { color: string; requiresApproval: boolean; approverIds: number[] }) {
    const name = clean(body.name, 60);
    if (name.length < 2) throw new BadRequestException('Dê um nome à etapa');
    const color = 'color' in body ? String(body.color ?? '') : current?.color ?? '#64748b';
    if (!COLOR.test(color)) throw new BadRequestException('Cor inválida');
    const requiresApproval = 'requiresApproval' in body ? body.requiresApproval === true : current?.requiresApproval ?? false;
    let approverIds = 'approverIds' in body
      ? [...new Set((Array.isArray(body.approverIds) ? body.approverIds : []).map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 20)
      : current?.approverIds ?? [];
    if (approverIds.length) {
      const found = await this.prisma.user.findMany({ where: { id: { in: approverIds }, companyId: actor.companyId }, select: { id: true } });
      if (found.length !== approverIds.length) throw new BadRequestException('Escolha aprovadores da empresa');
    }
    if (!requiresApproval) approverIds = [];
    return { name, color, requiresApproval, approverIds };
  }

  async create(actor: StageActor, body: Body) {
    this.needManage(actor);
    const stages = await this.active(actor.companyId);
    if (stages.length >= MAX_STAGES) throw new BadRequestException(`O funil tem no máximo ${MAX_STAGES} etapas`);
    const data = await this.stageData(actor, body);
    if (stages.some((stage) => stage.name.toLowerCase() === data.name.toLowerCase())) throw new ConflictException(`Já existe a etapa "${data.name}"`);
    const order = (stages.at(-1)?.order ?? -1) + 1;
    return this.prisma.commercial_Stage.create({ data: { companyId: actor.companyId, ...data, order } });
  }

  async update(actor: StageActor, id: number, body: Body) {
    this.needManage(actor);
    const stage = await this.prisma.commercial_Stage.findFirst({ where: { id, companyId: actor.companyId, inactiveAt: null } });
    if (!stage) throw new NotFoundException('Etapa não encontrada');
    const data = await this.stageData(actor, { name: stage.name, ...body }, stage);
    const twin = await this.prisma.commercial_Stage.findFirst({ where: { companyId: actor.companyId, inactiveAt: null, id: { not: id }, name: { equals: data.name, mode: 'insensitive' } } });
    if (twin) throw new ConflictException(`Já existe a etapa "${data.name}"`);
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.commercial_Stage.update({ where: { id }, data });
      // a etapa deixou de pedir aprovação: quem esperava fica liberado
      if (stage.requiresApproval && !data.requiresApproval) {
        await tx.commercial_Proposal.updateMany({ where: { companyId: actor.companyId, stageId: id, stageApproval: STAGE_PENDING }, data: { stageApproval: null, stagePreviousId: null } });
      }
      return row;
    });
  }

  /** Nova ordem das etapas: a lista de ids na ordem desejada (todas as ativas). */
  async reorder(actor: StageActor, body: Body) {
    this.needManage(actor);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number);
    const stages = await this.active(actor.companyId);
    if (ids.length !== stages.length || new Set(ids).size !== ids.length || !stages.every((stage) => ids.includes(stage.id))) {
      throw new BadRequestException('Mande todas as etapas, cada uma uma vez');
    }
    await this.prisma.$transaction(ids.map((id, order) => this.prisma.commercial_Stage.update({ where: { id }, data: { order } })));
    return this.list(actor);
  }

  /** Tira a etapa do funil. As propostas que estavam nela vão para a etapa escolhida (ou ficam sem etapa). */
  async remove(actor: StageActor, id: number, moveTo: number | null) {
    this.needManage(actor);
    const stage = await this.prisma.commercial_Stage.findFirst({ where: { id, companyId: actor.companyId, inactiveAt: null } });
    if (!stage) throw new NotFoundException('Etapa não encontrada');
    let target: StageRow | null = null;
    if (moveTo) {
      if (moveTo === id) throw new BadRequestException('Escolha outra etapa para as propostas');
      target = await this.prisma.commercial_Stage.findFirst({ where: { id: moveTo, companyId: actor.companyId, inactiveAt: null } });
      if (!target) throw new BadRequestException('A etapa de destino não existe');
    }
    const moved = await this.prisma.$transaction(async (tx) => {
      await tx.commercial_Stage.update({ where: { id }, data: { inactiveAt: new Date() } });
      // indo para uma etapa com aprovação, a proposta passa a esperar a aprovação dela
      const changed = await tx.commercial_Proposal.updateMany({
        where: { companyId: actor.companyId, stageId: id },
        data: { stageId: target?.id ?? null, stageApproval: target?.requiresApproval ? STAGE_PENDING : null, stagePreviousId: null, stageMovedAt: new Date(), stageMovedByUserId: actor.userId || null },
      });
      await tx.commercial_Proposal.updateMany({ where: { companyId: actor.companyId, stagePreviousId: id }, data: { stagePreviousId: null } });
      return changed.count;
    });
    return { id, moved, moveTo: target?.id ?? null };
  }

  // ------------------------------------------------------------------ proposta no funil

  private async proposalOf(actor: StageActor, id: number, db: Tx | PrismaService = this.prisma): Promise<ProposalStageRow> {
    const row = await db.commercial_Proposal.findFirst({
      where: { AND: [{ id, companyId: actor.companyId, inactiveAt: null }, proposalsVisibleTo(actor)] }, select: PROPOSAL_STAGE,
    });
    if (!row) throw new NotFoundException('Proposta não encontrada');
    return row;
  }

  /** A pessoa pode aprovar esta etapa nesta proposta? (permissão, lista da etapa e nunca a própria proposta) */
  approvalBlock(actor: StageActor, proposal: { sellerId: number | null; createdByUserId: number | null }, stage: { approverIds: number[] }): string | null {
    if (!actor.permissions.includes(STAGES_APPROVE_PERMISSION)) return 'Aprovar etapas pede a permissão de aprovar etapas do funil';
    if (stage.approverIds.length && !stage.approverIds.includes(actor.userId)) return 'Você não está entre os aprovadores desta etapa';
    if (proposal.sellerId === actor.userId || proposal.createdByUserId === actor.userId) return 'Quem vende ou criou a proposta não aprova a própria proposta: peça a outro aprovador';
    return null;
  }

  private async event(tx: Tx, actor: StageActor, proposalId: number, type: string, note: string) {
    await tx.commercial_ProposalEvent.create({ data: { companyId: actor.companyId, proposalId, type, userId: actor.userId || null, note: note.slice(0, 1000) } });
  }

  /**
   * Arrastar a proposta para outra etapa. Enquanto espera aprovação, ela só pode
   * voltar (o pedido de aprovação é desfeito); seguir adiante, só aprovada.
   */
  async move(actor: StageActor, id: number, body: Body) {
    const stageId = body.stageId === null || body.stageId === '' ? null : Number(body.stageId);
    if (stageId !== null && (!Number.isInteger(stageId) || stageId <= 0)) throw new BadRequestException('Etapa inválida');
    const note = clean(body.note, 300);
    return this.prisma.$transaction(async (tx) => {
      const proposal = await this.proposalOf(actor, id, tx);
      if (OUT_OF_FUNNEL.includes(proposal.status)) throw new ConflictException('Esta versão foi substituída por uma revisão: mova a revisão');
      if (proposal.stageId === stageId) return this.present(proposal);
      const target = stageId ? await tx.commercial_Stage.findFirst({ where: { id: stageId, companyId: actor.companyId, inactiveAt: null } }) : null;
      if (stageId && !target) throw new BadRequestException('Etapa não encontrada');
      if (proposal.stageApproval === STAGE_PENDING && proposal.stage && target && target.order > proposal.stage.order) {
        throw new ConflictException(`A proposta espera aprovação em "${proposal.stage.name}": ela só segue adiante depois de aprovada`);
      }
      // quem pode aprovar e não é dono da proposta já aprova ao mover
      const approvesNow = !!target?.requiresApproval && !this.approvalBlock(actor, proposal, target);
      const approval = target?.requiresApproval ? (approvesNow ? STAGE_APPROVED : STAGE_PENDING) : null;
      // a mudança só vale se ninguém mexeu na etapa enquanto isso (duas abas, duas pessoas)
      const changed = await tx.commercial_Proposal.updateMany({
        where: { id, stageId: proposal.stageId, stageApproval: proposal.stageApproval },
        data: {
          stageId, stageApproval: approval, stagePreviousId: approval === STAGE_PENDING ? proposal.stageId : null,
          stageMovedAt: new Date(), stageMovedByUserId: actor.userId || null,
          stageApprovedAt: approval === STAGE_APPROVED ? new Date() : null, stageApprovedByUserId: approval === STAGE_APPROVED ? actor.userId || null : null,
        },
      });
      if (!changed.count) throw new ConflictException('A etapa desta proposta mudou enquanto isso: atualize a tela');
      const from = proposal.stage?.name ?? 'sem etapa', to = target?.name ?? 'sem etapa';
      await this.event(tx, actor, id, 'etapa', `${from} → ${to}${approval === STAGE_PENDING ? ' (aguardando aprovação)' : approval === STAGE_APPROVED ? ' (aprovada por quem moveu)' : ''}${note ? ` · ${note}` : ''}`);
      return this.present(await this.proposalOf(actor, id, tx));
    });
  }

  /** Aprovar a proposta na etapa em que ela espera aprovação. */
  async approve(actor: StageActor, id: number, body: Body) {
    return this.decide(actor, id, true, clean(body.note, 300));
  }

  /** Negar: a proposta volta para a etapa em que estava antes, com o motivo no histórico. */
  async reject(actor: StageActor, id: number, body: Body) {
    const note = clean(body.note, 300);
    if (note.length < 3) throw new BadRequestException('Diga o motivo: ele fica no histórico da proposta');
    return this.decide(actor, id, false, note);
  }

  private async decide(actor: StageActor, id: number, approved: boolean, note: string) {
    return this.prisma.$transaction(async (tx) => {
      // aprovar não depende do "só as minhas": o aprovador pode não ver todas as propostas
      const proposal = await tx.commercial_Proposal.findFirst({ where: { id, companyId: actor.companyId, inactiveAt: null }, select: PROPOSAL_STAGE });
      if (!proposal) throw new NotFoundException('Proposta não encontrada');
      if (proposal.stageApproval !== STAGE_PENDING || !proposal.stage) throw new ConflictException('Esta proposta não está esperando aprovação');
      const block = this.approvalBlock(actor, proposal, proposal.stage);
      if (block) throw new ForbiddenException(block);
      const previous = approved || !proposal.stagePreviousId ? null
        : await tx.commercial_Stage.findFirst({ where: { id: proposal.stagePreviousId, companyId: actor.companyId, inactiveAt: null }, select: { id: true, name: true } });
      const changed = await tx.commercial_Proposal.updateMany({
        where: { id, stageId: proposal.stageId, stageApproval: STAGE_PENDING },
        data: approved
          ? { stageApproval: STAGE_APPROVED, stagePreviousId: null, stageApprovedAt: new Date(), stageApprovedByUserId: actor.userId || null }
          : { stageId: previous?.id ?? null, stageApproval: null, stagePreviousId: null, stageMovedAt: new Date(), stageMovedByUserId: actor.userId || null, stageApprovedAt: null, stageApprovedByUserId: null },
      });
      if (!changed.count) throw new ConflictException('Outra pessoa decidiu esta aprovação enquanto isso: atualize a tela');
      await this.event(tx, actor, id, approved ? 'etapa_aprovada' : 'etapa_negada',
        approved ? `${proposal.stage.name}${note ? ` · ${note}` : ''}` : `${proposal.stage.name} → ${previous?.name ?? 'sem etapa'} · ${note}`);
      const row = await tx.commercial_Proposal.findFirst({ where: { id }, select: PROPOSAL_STAGE });
      return this.present(row!);
    });
  }

  /** Propostas esperando a aprovação desta pessoa (esteira e quadro). */
  async pendingFor(actor: StageActor) {
    if (!actor.permissions.includes(STAGES_APPROVE_PERMISSION)) return [];
    const rows = await this.prisma.commercial_Proposal.findMany({
      where: { companyId: actor.companyId, inactiveAt: null, stageApproval: STAGE_PENDING, stage: { inactiveAt: null } },
      select: { ...PROPOSAL_STAGE, title: true, total: true, stageMovedAt: true, customer: { select: { name: true } } },
      orderBy: { stageMovedAt: 'asc' }, take: 200,
    });
    return rows.filter((row) => !this.approvalBlock(actor, row, row.stage!));
  }

  private present(row: ProposalStageRow) {
    return { id: row.id, stageId: row.stageId, stageApproval: row.stageApproval, stage: row.stage ? { id: row.stage.id, name: row.stage.name } : null };
  }

}

// ------------------------------------------------------------------ usados pela proposta (sem injeção, dentro da transação dela)

/**
 * Etapa de quem nasce. Proposta nova (ou cópia): a primeira do funil. Revisão:
 * a mesma etapa da versão revisada; se ela pede aprovação, a revisão (com valores
 * novos) precisa ser aprovada de novo.
 */
export async function stageForNew(db: Tx, companyId: number, userId: number, from?: { stageId: number | null }) {
  const stage = from
    ? from.stageId ? await db.commercial_Stage.findFirst({ where: { id: from.stageId, companyId, inactiveAt: null }, select: { id: true, requiresApproval: true } }) : null
    : await db.commercial_Stage.findFirst({ where: { companyId, inactiveAt: null }, orderBy: [{ order: 'asc' }, { id: 'asc' }], select: { id: true, requiresApproval: true } });
  return { stageId: stage?.id ?? null, stageApproval: stage?.requiresApproval ? STAGE_PENDING : null, stageMovedAt: stage ? new Date() : null, stageMovedByUserId: stage ? userId || null : null };
}
