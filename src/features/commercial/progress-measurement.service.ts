import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { measurementLabel } from './measurement.service';
import {
  HEADS_UP_DAYS, PROGRESS_STATUSES, addDays, ProgressContract, ProgressLine, ProgressStatus, buildProgress, createProgressDraft, dateOf, iso, periodOf,
  progressEligible, progressSuggestion, syncAllProgressReminders, syncProgressReminders, today,
} from './progress-measurement';
import { WorkMeasurementService } from './work.service';

type Body = Record<string, any>;
export interface ProgressActor { userId: number; companyId: number }

const clean = (value: unknown, max = 255) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const blank = (value: unknown) => value === undefined || value === null || value === '';
const asDate = (value: string) => new Date(`${value}T00:00:00.000Z`);

/**
 * Boletim de medição por avanço (veja `progress-measurement.ts`): telas do
 * contrato, link de leitura do cliente e a rotina diária dos avisos. Nada aqui
 * fatura, bloqueia parcela ou envia algo ao cliente sem um clique do usuário.
 */
@Injectable()
export class ProgressMeasurementService {
  private readonly logger = new Logger(ProgressMeasurementService.name);

  constructor(private readonly prisma: PrismaService, private readonly works: WorkMeasurementService) {}

  private async contractOf(companyId: number, id: number): Promise<ProgressContract> {
    const row = await this.prisma.commercial_Contract.findFirst({ where: { id, companyId } });
    if (!row) throw new NotFoundException('Contrato não encontrado');
    if (!progressEligible(row)) throw new ConflictException('O boletim por avanço é para vendas de serviço faturadas por parcelas');
    return row;
  }

  private async byId(companyId: number, contractId: number, id: number) {
    const row = await this.prisma.commercial_Measurement.findFirst({ where: { id, contractId, companyId, source: 'avanco' } });
    if (!row) throw new NotFoundException('Boletim de medição não encontrado');
    return row;
  }

  /** Os avisos são ajuda: um erro neles nunca derruba a ação do usuário. */
  private async sync(contractId: number) {
    try { await syncProgressReminders(this.prisma, contractId); } catch (error) { this.logger.warn(`Avisos do boletim (contrato ${contractId}): ${(error as Error).message}`); }
  }

  private present(m: Prisma.Commercial_MeasurementGetPayload<object>) {
    return {
      id: m.id, number: m.number, label: measurementLabel(m.number), status: m.status as ProgressStatus, auto: m.auto,
      periodStart: iso(m.periodStart), periodEnd: iso(m.periodEnd), value: Number(m.value), workPercent: m.workPercent === null ? null : Number(m.workPercent),
      lines: (m.lines as unknown as ProgressLine[]) ?? [], installmentIds: m.installmentIds, notes: m.notes,
      publicKey: m.publicKey, sentAt: m.sentAt, decidedAt: m.decidedAt, decision: m.decision, createdAt: m.createdAt, updatedAt: m.updatedAt,
    };
  }

  /** Boletins por avanço do contrato e a próxima medição combinada. */
  async list(actor: ProgressActor, contractId: number) {
    const contract = await this.contractOf(actor.companyId, contractId);
    const rows = await this.prisma.commercial_Measurement.findMany({ where: { contractId, source: 'avanco' }, orderBy: { number: 'desc' } });
    const hasOrder = (await this.prisma.service_Order.count({ where: { contractId } })) > 0;
    return { nextMeasurementAt: iso(contract.nextMeasurementAt), hasOrder, measurements: rows.map((m) => this.present(m)) };
  }

  /** O que um boletim novo (ou o rascunho em edição) teria: etapas pelos RDOs, parcelas e valor. */
  async suggestion(actor: ProgressActor, contractId: number, query: Record<string, string>) {
    const contract = await this.contractOf(actor.companyId, contractId);
    const periodEnd = blank(query.periodEnd) ? today() : dateOf(query.periodEnd, 'Fim do período');
    const editing = Number(query.measurementId) || 0;
    const row = editing ? await this.byId(actor.companyId, contractId, editing) : null;
    return progressSuggestion(this.prisma, contract, { periodEnd, beforeNumber: row?.number ?? null });
  }

  async create(actor: ProgressActor, contractId: number, body: Body) {
    const contract = await this.contractOf(actor.companyId, contractId);
    const created = await this.prisma.$transaction((tx) => createProgressDraft(tx, contract, body, { userId: actor.userId, auto: false }));
    return this.present(created);
  }

  /** Edita o boletim (só o rascunho: o enviado volta a rascunho antes). Ao editar, deixa de ser "montado pelo sistema". */
  async update(actor: ProgressActor, contractId: number, id: number, body: Body) {
    const contract = await this.contractOf(actor.companyId, contractId);
    const row = await this.byId(actor.companyId, contractId, id);
    if (row.status !== 'rascunho') throw new ConflictException('Volte o boletim para rascunho antes de alterar');
    const end = blank(body.periodEnd) ? iso(row.periodEnd)! : dateOf(body.periodEnd, 'Fim do período');
    const suggestion = await progressSuggestion(this.prisma, contract, { periodEnd: end, beforeNumber: row.number });
    const current = (row.lines as unknown as ProgressLine[]) ?? [];
    const built = buildProgress(suggestion, {
      steps: Array.isArray(body.steps) ? body.steps : current.filter((l) => l.kind === 'etapa').map((l) => ({ step: l.step, percent: l.accPercent })),
      installmentIds: Array.isArray(body.installmentIds) ? body.installmentIds : row.installmentIds,
      value: 'value' in body ? body.value : Number(row.value),
    });
    const period = periodOf({ periodStart: body.periodStart ?? iso(row.periodStart), periodEnd: end }, { start: suggestion.periodStart, end });
    const saved = await this.prisma.commercial_Measurement.update({ where: { id }, data: {
      auto: false, periodStart: asDate(period.start), periodEnd: asDate(period.end), lines: built.lines as unknown as Prisma.InputJsonValue,
      value: built.value, invoiceValue: built.value, workPercent: built.workPercent, installmentIds: built.installmentIds,
      ...('notes' in body ? { notes: clean(body.notes, 2000) || null } : {}),
    } });
    return this.present(saved);
  }

  /** Exclui o boletim (não está ligado a nota nem a conta a receber). */
  async remove(actor: ProgressActor, contractId: number, id: number) {
    await this.contractOf(actor.companyId, contractId);
    await this.byId(actor.companyId, contractId, id);
    await this.prisma.commercial_Measurement.delete({ where: { id } });
    await this.sync(contractId);
    return { ok: true };
  }

  /**
   * Situação, sempre pelo usuário: rascunho, enviado (ele mandou o PDF ou o link)
   * ou aprovado pelo cliente (registro: quem, quando, como). Não muda nada nas parcelas.
   */
  async setStatus(actor: ProgressActor, contractId: number, id: number, body: Body) {
    await this.contractOf(actor.companyId, contractId);
    const row = await this.byId(actor.companyId, contractId, id);
    const status = String(body.status ?? '') as ProgressStatus;
    if (!PROGRESS_STATUSES.includes(status)) throw new BadRequestException('Situação inválida');
    let data: Prisma.Commercial_MeasurementUpdateInput;
    if (status === 'rascunho') data = { status, decision: Prisma.JsonNull, decidedAt: null };
    else if (status === 'enviada') data = { status, sentAt: row.sentAt ?? new Date(), decision: Prisma.JsonNull, decidedAt: null };
    else {
      const name = clean(body.name, 160);
      if (name.length < 2) throw new BadRequestException('Informe quem aprovou pelo cliente');
      const at = blank(body.at) ? today() : dateOf(body.at, 'Data da aprovação');
      if (at > today()) throw new BadRequestException('A data da aprovação não pode ser futura');
      data = {
        status, sentAt: row.sentAt ?? new Date(), decidedAt: new Date(`${at}T12:00:00.000Z`),
        decision: { decision: 'aprovada', manual: true, name, role: clean(body.role, 120) || null, note: clean(body.note, 1000) || null, at: `${at}T12:00:00.000Z`, userId: actor.userId },
      };
    }
    const saved = await this.prisma.commercial_Measurement.update({ where: { id }, data: { ...data, ...(status !== 'rascunho' ? { auto: false } : {}) } });
    // boletim enviado que alcança a medição combinada (até 2 dias antes): a data foi cumprida e sai da venda.
    // Uma data salva depois disso é uma medição nova e volta a avisar.
    let agreedDone: string | null = null;
    if (status !== 'rascunho') {
      const contract = await this.prisma.commercial_Contract.findUnique({ where: { id: contractId }, select: { nextMeasurementAt: true } });
      const agreed = iso(contract?.nextMeasurementAt ?? null);
      const end = iso(saved.periodEnd);
      if (agreed && end && end >= addDays(agreed, -HEADS_UP_DAYS)) {
        await this.prisma.commercial_Contract.update({ where: { id: contractId }, data: { nextMeasurementAt: null } });
        agreedDone = agreed;
      }
    }
    await this.sync(contractId);
    return { ...this.present(saved), agreedDone };
  }

  /** Link de leitura para o cliente (/medicao/<chave>): só gera; quem manda é o usuário. */
  async link(actor: ProgressActor, contractId: number, id: number) {
    await this.contractOf(actor.companyId, contractId);
    const row = await this.byId(actor.companyId, contractId, id);
    const publicKey = row.publicKey ?? randomBytes(18).toString('base64url');
    if (!row.publicKey) await this.prisma.commercial_Measurement.update({ where: { id }, data: { publicKey } });
    return { publicKey };
  }

  /** Boletim no papel (tela, PDF e link): etapas, parcelas, valor e o relatório do período pelos RDOs. */
  async report(actor: ProgressActor, contractId: number, id: number) {
    await this.contractOf(actor.companyId, contractId);
    const row = await this.byId(actor.companyId, contractId, id);
    return this.works.paper(actor.companyId, row);
  }

  /** Próxima medição combinada com o cliente (vazio = nenhuma): o aviso e o rascunho aparecem 2 dias antes. */
  async setNext(actor: ProgressActor, contractId: number, body: Body) {
    await this.contractOf(actor.companyId, contractId);
    const date = blank(body.date) ? null : dateOf(body.date, 'Data da medição');
    await this.prisma.commercial_Contract.update({ where: { id: contractId }, data: { nextMeasurementAt: date ? asDate(date) : null } });
    await this.sync(contractId);
    return { nextMeasurementAt: date };
  }

  /** Rotina diária (07:00 de Brasília): avisos de marco, data prevista e medição combinada. */
  @Cron('0 0 10 * * *')
  async daily() {
    if (process.env.NODE_ENV === 'test') return;
    const out = await syncAllProgressReminders(this.prisma, (message) => this.logger.warn(message));
    if (out.created) this.logger.log(`Boletim por avanço: ${out.created} aviso(s) em ${out.contracts} venda(s)`);
  }
}
