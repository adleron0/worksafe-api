import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { workProgressOf } from './work-progress';

/**
 * Boletim de medição por avanço (usabilidade 6.2, decisão D6 de 08/12/2026):
 * só ajuda, nunca trava. Serve às vendas de serviço com parcelas (o modo
 * "parcelas", inclusive as por % da obra): o sistema avisa quando a obra chega
 * ao % de uma parcela, quando chega a data prevista de uma parcela de data fixa
 * ou a medição combinada com o cliente, e deixa um rascunho pronto (etapas com o
 * % dos RDOs fechados, parcelas medidas, valor sugerido). O usuário revisa,
 * edita e decide quando mandar (PDF ou link, por clique dele). A aprovação do
 * cliente é só registro: nada libera nem bloqueia o faturamento das parcelas.
 *
 * Mesma tabela dos boletins de locação e de obra (`Commercial_Measurement`),
 * com `source = 'avanco'` e a mesma numeração BM-nn do contrato.
 */

type Tx = Prisma.TransactionClient;
type Body = Record<string, any>;

export type ProgressStatus = 'rascunho' | 'enviada' | 'aprovada';
export const PROGRESS_STATUSES: ProgressStatus[] = ['rascunho', 'enviada', 'aprovada'];

export interface ProgressLine {
  kind: 'etapa' | 'parcela';
  description: string;
  value: number;
  // etapa do cronograma da OS: peso (duração), % anterior, no período, acumulado e o que os RDOs dizem
  step?: number; weight?: number; prevPercent?: number; percent?: number; accPercent?: number; reportedPercent?: number | null;
  // parcela medida neste boletim (referência: a parcela é faturada como sempre)
  installmentId?: number; reason?: string;
}

export interface ProgressContract {
  id: number; companyId: number; customerId: number; proposalId: number; sellerId: number | null; number: string; title: string;
  kind: string; billingMode: string; status: string; value: Prisma.Decimal | number; startDate: Date | null; acceptedAt: Date; nextMeasurementAt: Date | null;
}
type InstallmentRow = Prisma.Commercial_ContractInstallmentGetPayload<object>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const clamp = (value: number) => Math.min(100, Math.max(0, value));
export const iso = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null);
export const today = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
const asDate = (value: string) => new Date(`${value}T00:00:00.000Z`);
export const addDays = (value: string, days: number) => { const d = asDate(value); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
export const br = (value: string | null) => (value ? value.split('-').reverse().join('/') : '');
const pctText = (value: number) => `${(Math.round(value * 100) / 100).toString().replace('.', ',')}%`;
const clean = (value: unknown, max = 255) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const blank = (value: unknown) => value === undefined || value === null || value === '';

/** Dias antes da data prevista (parcela de data fixa ou medição combinada) em que o aviso e o rascunho aparecem. */
export const HEADS_UP_DAYS = 2;

export function dateOf(value: unknown, label: string): string {
  const out = String(value ?? '').slice(0, 10);
  if (!DATE.test(out) || Number.isNaN(asDate(out).getTime()) || asDate(out).toISOString().slice(0, 10) !== out) throw new BadRequestException(`${label}: data inválida`);
  return out;
}

const percentOf = (value: unknown): number | null => {
  if (blank(value)) return null;
  const n = Number(String(value).replace(',', '.'));
  return Number.isFinite(n) ? clamp(n) : null;
};

/** Venda que usa o boletim por avanço: serviço faturado por parcelas (não a medição de obra antiga nem a locação). */
export function progressEligible(contract: Pick<ProgressContract, 'kind' | 'billingMode' | 'status'>): boolean {
  return contract.kind === 'servico' && contract.billingMode === 'parcelas' && contract.status !== 'cancelado';
}

/** Rótulo da parcela no boletim e nos avisos. */
export function installmentLabel(inst: Pick<InstallmentRow, 'number' | 'total' | 'description' | 'dueRule' | 'workPercent' | 'dueDate'>): string {
  const head = `Parcela ${inst.number}/${inst.total}`;
  const rule = inst.dueRule === 'percentual_obra' ? `ao atingir ${pctText(Number(inst.workPercent ?? 0))} da obra`
    : inst.dueRule === 'data_fixa' && inst.dueDate ? `prevista para ${br(iso(inst.dueDate))}` : null;
  return [head, inst.description, rule].filter(Boolean).join(' · ');
}

interface ScheduleShape { steps?: Array<{ title?: string; duration?: number }> }

/**
 * Sugestão de um boletim: período (do fim do boletim anterior até a data), %
 * de cada etapa pelos RDOs fechados até o fim do período (nunca abaixo do
 * boletim anterior), % físico da obra e as parcelas que este boletim mede (as
 * por % já atingido e as de data fixa até o fim do período, ainda não medidas).
 */
export async function progressSuggestion(db: Tx | PrismaService, contract: ProgressContract, opts: { periodEnd?: string | null; beforeNumber?: number | null } = {}) {
  const [order, previous, installments] = await Promise.all([
    db.service_Order.findUnique({ where: { contractId: contract.id }, select: { id: true, number: true, schedule: true, plannedStart: true, startedAt: true } }),
    db.commercial_Measurement.findMany({
      where: { contractId: contract.id, source: 'avanco', ...(opts.beforeNumber ? { number: { lt: opts.beforeNumber } } : {}) },
      orderBy: { number: 'asc' }, select: { number: true, lines: true, periodEnd: true, workPercent: true, installmentIds: true },
    }),
    db.commercial_ContractInstallment.findMany({ where: { contractId: contract.id }, orderBy: { number: 'asc' } }),
  ]);
  const last = previous[previous.length - 1];
  const prevAcc = new Map<number, number>();
  for (const line of ((last?.lines as unknown as ProgressLine[]) ?? [])) if (line.kind === 'etapa' && line.step !== undefined) prevAcc.set(line.step, line.accPercent ?? 0);
  const measured = new Set(previous.flatMap((m) => m.installmentIds));
  const end = opts.periodEnd ?? today();
  const firstRdo = order && !last ? await db.service_DailyReport.findFirst({ where: { orderId: order.id, status: 'fechado', inactiveAt: null }, orderBy: { date: 'asc' }, select: { date: true } }) : null;
  // primeiro boletim: desde o começo da obra (ou o primeiro RDO fechado, se veio antes do previsto)
  const begin = iso(order?.startedAt) ?? iso(order?.plannedStart) ?? iso(contract.startDate) ?? iso(contract.acceptedAt)!;
  const start0 = iso(last?.periodEnd) ? addDays(iso(last!.periodEnd)!, 1) : [begin, iso(firstRdo?.date)].filter((d): d is string => !!d).reduce((a, b) => (a < b ? a : b));
  const start = start0 > end ? end : start0;

  const steps = ((order?.schedule as ScheduleShape | null)?.steps ?? []).map((step, index) => ({ step: index, title: clean(step.title, 200) || `Etapa ${index + 1}`, weight: Math.max(1, Number(step.duration) || 1) }));
  const reported = new Map<number, number>();
  let rdoDate: string | null = null;
  if (order) {
    const reports = await db.service_DailyReport.findMany({
      where: { orderId: order.id, status: 'fechado', inactiveAt: null, date: { lte: asDate(end) } }, orderBy: [{ date: 'asc' }, { id: 'asc' }], select: { date: true, progress: true },
    });
    for (const r of reports) for (const item of (r.progress as unknown as Array<{ step: number; percent: number }>) ?? []) reported.set(item.step, clamp(Number(item.percent) || 0));
    rdoDate = reports.length ? iso(reports[reports.length - 1].date) : null;
  }
  const stepRows = steps.map((s) => {
    const prev = prevAcc.get(s.step) ?? 0;
    const fromRdo = reported.has(s.step) ? reported.get(s.step)! : null;
    return { ...s, prevPercent: prev, reportedPercent: fromRdo, accPercent: Math.max(prev, fromRdo ?? prev) };
  });
  const workPercent = weighted(stepRows);
  const prevWorkPercent = Number(last?.workPercent ?? 0);
  const candidates = installments.filter((i) => !measured.has(i.id)).map((i) => {
    const reached = i.dueRule === 'percentual_obra' && workPercent + 1e-6 >= Number(i.workPercent ?? 0);
    const dated = i.dueRule === 'data_fixa' && !!i.dueDate && iso(i.dueDate)! <= end;
    return {
      id: i.id, number: i.number, total: i.total, label: installmentLabel(i), value: Number(i.value), dueRule: i.dueRule,
      workPercent: i.workPercent === null ? null : Number(i.workPercent), dueDate: iso(i.dueDate), billed: !!i.financialRecordId,
      suggested: reached || dated, reason: reached ? `obra em ${pctText(workPercent)}` : dated ? `data prevista ${br(iso(i.dueDate))}` : null,
    };
  });
  const suggested = candidates.filter((c) => c.suggested);
  return {
    periodStart: start, periodEnd: end, rdoDate, order: order ? { id: order.id, number: order.number } : null,
    steps: stepRows, workPercent, prevWorkPercent, installments: candidates,
    value: round2(suggested.reduce((sum, c) => sum + c.value, 0)),
  };
}

/** % físico da obra: média das etapas pesada pela duração (o mesmo das estatísticas do RDO). */
function weighted(rows: Array<{ weight: number; accPercent: number }>): number {
  const total = rows.reduce((sum, r) => sum + r.weight, 0);
  return total ? round2(rows.reduce((sum, r) => sum + r.weight * clamp(r.accPercent), 0) / total) : 0;
}

/** Monta as linhas, o % e o valor do boletim a partir da sugestão e do que o usuário mudou (etapas, parcelas, valor). */
export function buildProgress(suggestion: Awaited<ReturnType<typeof progressSuggestion>>, body: Body) {
  const typed = new Map<number, number>();
  for (const item of Array.isArray(body.steps) ? body.steps : []) {
    const step = Number(item?.step);
    const percent = percentOf(item?.percent);
    if (Number.isInteger(step) && percent !== null) typed.set(step, percent);
  }
  const etapas: ProgressLine[] = suggestion.steps.map((s) => {
    const acc = typed.has(s.step) ? typed.get(s.step)! : s.accPercent;
    return { kind: 'etapa', description: s.title, value: 0, step: s.step, weight: s.weight, prevPercent: s.prevPercent, percent: round2(Math.max(0, acc - s.prevPercent)), accPercent: acc, reportedPercent: s.reportedPercent };
  });
  const workPercent = weighted(etapas.map((l) => ({ weight: l.weight ?? 1, accPercent: l.accPercent ?? 0 })));
  const known = new Map(suggestion.installments.map((c) => [c.id, c]));
  const chosenIds = Array.isArray(body.installmentIds)
    ? [...new Set(body.installmentIds.map(Number).filter((id: number) => known.has(id)))] as number[]
    : suggestion.installments.filter((c) => c.suggested).map((c) => c.id);
  const parcelas: ProgressLine[] = chosenIds.map((id) => {
    const c = known.get(id)!;
    return { kind: 'parcela', description: c.label, value: c.value, installmentId: id, reason: c.reason ?? undefined };
  });
  const sum = round2(parcelas.reduce((acc, l) => acc + l.value, 0));
  let value = sum;
  if (!blank(body.value)) {
    value = Number(String(body.value).replace(',', '.'));
    if (!Number.isFinite(value) || value < 0) throw new BadRequestException('Valor do boletim inválido');
    value = round2(value);
  }
  return { lines: [...etapas, ...parcelas], workPercent, installmentIds: chosenIds, value };
}

/** Período do boletim: o informado ou o sugerido. */
export function periodOf(body: Body, fallback: { start: string; end: string }) {
  const end = blank(body.periodEnd) ? fallback.end : dateOf(body.periodEnd, 'Fim do período');
  const start = blank(body.periodStart) ? (fallback.start > end ? end : fallback.start) : dateOf(body.periodStart, 'Início do período');
  if (start > end) throw new BadRequestException('O início do período não pode ser depois do fim');
  return { start, end };
}

/** Cria o boletim (sempre rascunho). `auto` = montado pelo sistema junto com um aviso. */
export async function createProgressDraft(tx: Tx, contract: ProgressContract, body: Body, opts: { userId: number | null; auto: boolean }) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(740132::int, ${contract.id}::int)`;
  const end = blank(body.periodEnd) ? today() : dateOf(body.periodEnd, 'Fim do período');
  const suggestion = await progressSuggestion(tx, contract, { periodEnd: end });
  const period = periodOf(body, { start: suggestion.periodStart, end });
  const built = buildProgress(suggestion, body);
  const lastNumber = await tx.commercial_Measurement.aggregate({ where: { contractId: contract.id }, _max: { number: true } });
  return tx.commercial_Measurement.create({ data: {
    companyId: contract.companyId, contractId: contract.id, number: (lastNumber._max.number ?? 0) + 1, source: 'avanco', status: 'rascunho', auto: opts.auto,
    periodStart: asDate(period.start), periodEnd: asDate(period.end), lines: built.lines as unknown as Prisma.InputJsonValue,
    value: built.value, invoiceValue: built.value, workPercent: built.workPercent, installmentIds: built.installmentIds,
    notes: clean(body.notes, 2000) || null, createdByUserId: opts.userId,
  } });
}

interface Wanted { key: string; dueDate: string; subject: string }

/**
 * Avisos do boletim por avanço, como tarefas automáticas da agenda (as mesmas
 * dos lembretes da locação, `autoKey = bm:<contrato>:...`):
 * - a obra chegou ao % de uma parcela ainda não medida nem faturada;
 * - faltam até 2 dias para a data de uma parcela de data fixa;
 * - faltam até 2 dias para a medição combinada com o cliente.
 * O aviso novo deixa um rascunho pronto, se não houver um aberto. O aviso se
 * resolve sozinho quando um boletim enviado ou aprovado mede a parcela, quando
 * ela é faturada ou quando a data muda. Nunca envia nada ao cliente.
 */
export async function syncProgressReminders(prisma: PrismaService, contractId: number): Promise<{ created: number; resolved: number; draftId: number | null }> {
  const contract = await prisma.commercial_Contract.findUnique({ where: { id: contractId }, include: { installments: { orderBy: { number: 'asc' } } } });
  const result = { created: 0, resolved: 0, draftId: null as number | null };
  if (!contract) return result;
  const prefix = `bm:${contract.id}:`;
  const pending = await prisma.commercial_Activity.findMany({ where: { companyId: contract.companyId, autoKey: { startsWith: prefix }, doneAt: null, inactiveAt: null } });
  const wanted: Wanted[] = [];
  const order = await prisma.service_Order.findUnique({ where: { contractId: contract.id }, select: { id: true, responsibleUserId: true } });
  if (progressEligible(contract) && contract.status === 'vigente' && order) {
    const now = today();
    const sent = await prisma.commercial_Measurement.findMany({ where: { contractId: contract.id, source: 'avanco', status: { in: ['enviada', 'aprovada'] } }, select: { installmentIds: true } });
    const covered = new Set(sent.flatMap((m) => m.installmentIds));
    const open = contract.installments.filter((i) => !i.financialRecordId && !covered.has(i.id));
    const marks = new Map([[contract.id, open.filter((i) => i.dueRule === 'percentual_obra').map((i) => Number(i.workPercent ?? 0))]]);
    const progress = (await workProgressOf(prisma, [contract.id], marks)).get(contract.id);
    for (const inst of open) {
      if (inst.dueRule === 'percentual_obra' && progress?.percent !== null && progress?.percent !== undefined && progress.percent + 1e-6 >= Number(inst.workPercent ?? 0)) {
        wanted.push({ key: `${prefix}marco:${inst.id}`, dueDate: now, subject: `${contract.number}: a obra chegou a ${pctText(progress.percent)} (${installmentLabel(inst)}). Boletim de medição pronto para revisar` });
      }
      const due = iso(inst.dueDate);
      if (inst.dueRule === 'data_fixa' && due && addDays(due, -HEADS_UP_DAYS) <= now) {
        wanted.push({ key: `${prefix}data:${inst.id}:${due}`, dueDate: due < now ? now : due, subject: `${contract.number}: medição prevista para ${br(due)} (${installmentLabel(inst)}). Boletim pronto para revisar` });
      }
    }
    const agreed = iso(contract.nextMeasurementAt);
    // a medição combinada avisa enquanto a data estiver na venda; o envio do boletim que a alcança limpa a data
    if (agreed && addDays(agreed, -HEADS_UP_DAYS) <= now) {
      wanted.push({ key: `${prefix}combinada:${agreed}`, dueDate: agreed < now ? now : agreed, subject: `${contract.number}: medição combinada com o cliente em ${br(agreed)}. Boletim pronto para revisar` });
    }
  }
  const keys = new Set(wanted.map((w) => w.key));
  const stale = pending.filter((p) => !keys.has(p.autoKey!));
  if (stale.length) {
    await prisma.commercial_Activity.updateMany({ where: { id: { in: stale.map((p) => p.id) } }, data: { doneAt: new Date(), result: 'Resolvido: o boletim foi enviado, a parcela foi faturada ou a data mudou' } });
    result.resolved = stale.length;
  }
  const freshDue: string[] = [];
  for (const w of wanted) {
    const exists = await prisma.commercial_Activity.findUnique({ where: { companyId_autoKey: { companyId: contract.companyId, autoKey: w.key } } });
    if (exists && (!exists.doneAt || exists.inactiveAt)) continue;
    if (exists) {
      // resolvido antes e valendo de novo (boletim voltou para rascunho, data combinada outra vez): reabre
      await prisma.commercial_Activity.update({ where: { id: exists.id }, data: { doneAt: null, result: null, subject: w.subject.slice(0, 200), dueDate: asDate(w.dueDate) } });
      result.created += 1;
      freshDue.push(w.dueDate);
      continue;
    }
    await prisma.commercial_Activity.create({ data: {
      companyId: contract.companyId, customerId: contract.customerId, proposalId: contract.proposalId, autoKey: w.key, type: 'tarefa',
      subject: w.subject.slice(0, 200), dueDate: asDate(w.dueDate), userId: contract.sellerId ?? order?.responsibleUserId ?? null,
    } });
    result.created += 1;
    freshDue.push(w.dueDate);
  }
  // aviso novo: deixa um rascunho pronto (só se não houver um aberto; um rascunho excluído não volta pelo mesmo aviso).
  // O período vai até a data do aviso (a parcela de data fixa de amanhã já entra no rascunho de hoje).
  if (freshDue.length) {
    const periodEnd = freshDue.reduce((a, b) => (a > b ? a : b));
    const draft = await prisma.$transaction(async (tx) => {
      const open = await tx.commercial_Measurement.findFirst({ where: { contractId: contract.id, source: 'avanco', status: 'rascunho' }, select: { id: true } });
      if (open) return null;
      return createProgressDraft(tx, contract, { periodEnd }, { userId: null, auto: true });
    });
    result.draftId = draft?.id ?? null;
  }
  return result;
}

/** Lembretes de todas as vendas que usam o boletim por avanço (rotina diária). Erro numa venda não para as outras. */
export async function syncAllProgressReminders(prisma: PrismaService, log?: (message: string) => void) {
  const rows = await prisma.commercial_Contract.findMany({ where: { kind: 'servico', billingMode: 'parcelas', status: 'vigente', inactiveAt: null }, select: { id: true } });
  let created = 0;
  for (const row of rows) {
    try { created += (await syncProgressReminders(prisma, row.id)).created; } catch (error) { log?.(`Boletim por avanço do contrato ${row.id}: ${(error as Error).message}`); }
  }
  return { contracts: rows.length, created };
}
