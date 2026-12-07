import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { FEDERAL_TAXES, FederalTax } from './invoice.calc';
import { FiscalActor, FiscalSettingsService } from './settings.service';
import { DasExpectation, IBS_CBS, SimplesRates, TRIBUTE_LABEL, annexFor, expectedDas, issRetentionRate, pct, pisCofinsRetentionEnded, semesterOf, simplesRates } from './simples';
import { parsePgdas, pdfText } from './pgdas';
import { round2, toNumber } from './fiscal.utils';

/**
 * Retenções e guias de imposto (Helena): faturamento mensal por CNPJ (base do
 * RBT12), o que o mês deve pagar de Simples e a conferência de uma guia (DAS,
 * ISS, INSS, DARF) contra as notas do mês e as retenções dos clientes.
 *
 * O caso que motivou: o cliente retém o ISS da nota e o DAS do mês cobra o ISS
 * de novo porque a receita foi declarada sem retenção.
 */

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const GUIDE_KINDS = ['das', 'iss', 'inss', 'darf'] as const;
export type GuideKind = (typeof GUIDE_KINDS)[number];
export const GUIDE_LABEL: Record<GuideKind, string> = { das: 'DAS (Simples Nacional)', iss: 'ISS (guia do município)', inss: 'INSS (DCTFWeb/GPS)', darf: 'DARF (tributos federais)' };

const thisMonth = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 7);
export const shiftMonth = (month: string, delta: number) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
};
const monthRange = (from: string, count: number) => Array.from({ length: count }, (_, i) => shiftMonth(from, i));
const brl = (value: number) => round2(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const monthBr = (month: string) => month.split('-').reverse().join('/');
const pctBr = (n: number) => `${String(n).replace('.', ',')}%`;
const dec = (value: unknown) => (value === null || value === undefined ? null : Number(value));

/** De onde veio o número do mês: digitado/extrato valem mais; depois as notas (do sistema + emitidas fora); sem nada, falta. */
export type RevenueSource = 'extrato' | 'digitado' | 'notas' | 'falta';
export const REVENUE_ORIGIN_LABEL: Record<string, string> = { notas_sistema: 'notas do sistema', emitidas_fora: 'emitidas fora (ambiente nacional)', extrato: 'extrato do PGDAS-D', digitado: 'digitado' };

export interface MonthRevenue {
  month: string;
  value: number | null; // o que vale para o cálculo (nulo = falta)
  issWithheldValue: number; // parte com ISS retido
  source: RevenueSource;
  // o que compõe o valor: notas_sistema, emitidas_fora, extrato, digitado
  origins: string[];
  saved: { value: number; issWithheldValue: number | null; source: string; notes: string | null; updatedAt: Date } | null;
  invoices: { count: number; value: number; issWithheldValue: number }; // notas do sistema (autorizadas, produção)
  elsewhere: { count: number; value: number; issWithheldValue: number }; // emitidas fora, lidas do ambiente nacional
  notesValue: number | null; // notas do sistema + emitidas fora (nulo = nenhuma nota)
  outsideRetentions: number; // receita com ISS retido em contas a receber sem nota do sistema
}

export interface MonthNote {
  id: number; number: string | null; status: string; taker: string | null; competence: string; base: number;
  issWithheld: boolean; issRate: number | null; issValue: number; federal: Partial<Record<FederalTax, number>>; provider: string;
}

@Injectable()
export class FiscalTaxCheckService {
  constructor(private readonly prisma: PrismaService, private readonly settings: FiscalSettingsService) {}

  private monthOf(value: unknown, fallback = thisMonth()) {
    const month = String(value ?? '');
    if (!month) return fallback;
    if (!MONTH.test(month)) throw new BadRequestException('Mês inválido: use AAAA-MM');
    return month;
  }

  /**
   * Receita de cada mês, nesta ordem: o digitado ou o extrato do PGDAS-D (salvos);
   * sem eles, as notas autorizadas de produção do sistema mais as emitidas fora
   * (lidas do ambiente nacional); sem nada, falta. Cada mês guarda a origem.
   */
  async revenueOf(companyId: number, entityId: number, months: string[]): Promise<Map<string, MonthRevenue>> {
    const first = months[0];
    const last = months[months.length - 1];
    const range = { gte: new Date(`${first}-01T00:00:00Z`), lt: new Date(`${shiftMonth(last, 1)}-01T00:00:00Z`) };
    const [saved, invoices, elsewhere, outside] = await Promise.all([
      this.prisma.fiscal_MonthlyRevenue.findMany({ where: { companyId, entityId, month: { in: months } } }),
      this.prisma.fiscal_Invoice.findMany({
        where: { companyId, entityId, environment: 'producao', status: 'autorizada', competence: range },
        select: { competence: true, grossValue: true, discountValue: true, issWithheld: true },
      }),
      this.prisma.fiscal_IssuedElsewhere.findMany({
        where: { companyId, entityId, status: 'autorizada', competence: range },
        select: { competence: true, grossValue: true, discountValue: true, issWithheld: true },
      }),
      // ISS retido informado no financeiro em contas a receber sem nota emitida pelo sistema (notas de outro emissor)
      this.prisma.financial_Retention.findMany({
        where: { companyId, tax: 'iss', fiscalInvoiceId: null, accrualDate: { in: months }, financialRecord: { entityId, fiscalInvoiceId: null, inactiveAt: null, status: { not: 'cancelled' } } },
        select: { accrualDate: true, base: true },
      }),
    ]);
    type Row = { competence: Date; grossValue: Prisma.Decimal; discountValue: Prisma.Decimal; issWithheld: boolean };
    const totals = (rows: Row[], month: string) => {
      const ofMonth = rows.filter((i) => i.competence.toISOString().slice(0, 7) === month);
      const net = (i: Row) => Number(i.grossValue) - Number(i.discountValue);
      return { count: ofMonth.length, value: round2(ofMonth.reduce((s, i) => s + net(i), 0)), issWithheldValue: round2(ofMonth.filter((i) => i.issWithheld).reduce((s, i) => s + net(i), 0)) };
    };
    const out = new Map<string, MonthRevenue>();
    for (const month of months) {
      const row = saved.find((s) => s.month === month) ?? null;
      const inv = totals(invoices, month);
      const fora = totals(elsewhere, month);
      const outsideRetentions = round2(outside.filter((o) => o.accrualDate === month).reduce((s, o) => s + Number(o.base), 0));
      const hasNotes = inv.count + fora.count > 0;
      const notesValue = hasNotes ? round2(inv.value + fora.value) : null;
      // a retenção do financeiro sem nota do sistema costuma ser da mesma nota emitida fora: vale a maior das duas
      const computedWithheld = round2(inv.issWithheldValue + Math.max(fora.issWithheldValue, outsideRetentions));
      const value = row ? Number(row.value) : notesValue;
      const source: RevenueSource = row ? (row.source === 'pgdas' ? 'extrato' : 'digitado') : hasNotes ? 'notas' : 'falta';
      const origins = row ? [row.source === 'pgdas' ? 'extrato' : 'digitado'] : [...(inv.count ? ['notas_sistema'] : []), ...(fora.count ? ['emitidas_fora'] : [])];
      out.set(month, {
        month, value, source, origins,
        issWithheldValue: row?.issWithheldValue !== null && row?.issWithheldValue !== undefined ? Number(row.issWithheldValue) : value === null ? 0 : Math.min(computedWithheld, value),
        saved: row ? { value: Number(row.value), issWithheldValue: dec(row.issWithheldValue), source: row.source, notes: row.notes, updatedAt: row.updatedAt } : null,
        invoices: inv, elsewhere: fora, notesValue,
        outsideRetentions,
      });
    }
    return out;
  }

  /** RBT12 do mês: receita dos 12 meses anteriores. */
  async rbt12Of(companyId: number, entityId: number, month: string) {
    const months = monthRange(shiftMonth(month, -12), 12);
    const data = await this.revenueOf(companyId, entityId, months);
    const rows = months.map((m) => data.get(m)!);
    const missing = rows.filter((r) => r.value === null).map((r) => r.month);
    const rbt12 = round2(rows.reduce((s, r) => s + (r.value ?? 0), 0));
    return { month, rbt12, missing, rows, rates: simplesRates(rbt12, month) };
  }

  private async entityInfo(companyId: number, entityId: unknown) {
    const id = await this.settings.entityOf(companyId, entityId);
    const [emitter, row] = await Promise.all([this.settings.emitter(companyId, id), this.settings.settingsRow(companyId, id)]);
    return { id, tradeName: emitter.tradeName, cnpj: emitter.cnpj, simples: row.simplesNacional === 3 || row.simplesNacional === 2, mei: row.simplesNacional === 2 };
  }

  private ratesView(rates: SimplesRates | null) {
    if (!rates) return null;
    return {
      tabela: annexFor(rates.table === 'lc214-2027' ? '2027-01' : '2026-12')?.label ?? rates.table,
      faixa: rates.faixa, aliquotaNominal: pct(rates.nominal), parcelaADeduzir: rates.deduction, aliquotaEfetiva: pct(rates.effective), issEfetivo: pct(rates.issEffective),
      porTributo: Object.fromEntries(rates.tributes.map((t) => [t, pct(rates.byTribute[t] ?? 0)])), issNoTeto: rates.issCapped, issForaDoDas: rates.issOutside, foraDoSimples: rates.outOfSimples,
    };
  }

  /**
   * Tela "Faturamento 12 meses": os 13 meses antes do mês escolhido (12 para o
   * RBT12 do mês e mais 1 para o % do ISS das notas do mês, que usa o mês
   * anterior), o RBT12, a faixa, a alíquota efetiva e o % de ISS das notas.
   */
  async revenue(companyId: number, query: Record<string, unknown>) {
    const entity = await this.entityInfo(companyId, query.entityId);
    const month = this.monthOf(query.month);
    const months = monthRange(shiftMonth(month, -13), 13);
    const data = await this.revenueOf(companyId, entity.id, months);
    const rows = months.map((m) => data.get(m)!);
    const base = rows.slice(1); // M-12..M-1
    const prev = rows.slice(0, 12); // M-13..M-2 (RBT12 do mês anterior)
    const sum = (list: MonthRevenue[]) => round2(list.reduce((s, r) => s + (r.value ?? 0), 0));
    const rbt12 = sum(base);
    const rbt12Prev = sum(prev);
    const missing = base.filter((r) => r.value === null).map((r) => r.month);
    const missingPrev = prev.filter((r) => r.value === null).map((r) => r.month);
    const rates = simplesRates(rbt12, month);
    const ratesPrev = simplesRates(rbt12Prev, shiftMonth(month, -1));
    return {
      entity: { id: entity.id, tradeName: entity.tradeName, cnpj: entity.cnpj, simples: entity.simples },
      month, months: rows,
      rbt12, missing, complete: missing.length === 0,
      rates: this.ratesView(rates),
      // % do ISS a informar nas notas com ISS retido emitidas no mês (art. 21, §4º, I)
      issNoteRate: missingPrev.length ? null : issRetentionRate(ratesPrev),
      issNoteRateMissing: missingPrev,
      annex: 'III',
    };
  }

  /** Grava o faturamento de um ou mais meses (vazio = apaga e volta a valer a soma das notas). */
  async saveRevenue(actor: FiscalActor, body: Record<string, unknown>, source: 'manual' | 'bot' | 'pgdas' = 'manual') {
    const entity = await this.entityInfo(actor.companyId, body.entityId);
    const list = Array.isArray(body.months) ? (body.months as Array<Record<string, unknown>>) : [];
    if (!list.length) throw new BadRequestException('Informe pelo menos um mês');
    if (list.length > 36) throw new BadRequestException('No máximo 36 meses por vez');
    const current = thisMonth();
    const seen = new Set<string>();
    const ops: Prisma.PrismaPromise<unknown>[] = [];
    for (const item of list) {
      const month = String(item.month ?? '');
      if (!MONTH.test(month)) throw new BadRequestException(`Mês inválido: ${month || '(vazio)'} (use AAAA-MM)`);
      if (month > current) throw new BadRequestException(`${monthBr(month)} ainda não chegou`);
      if (seen.has(month)) throw new BadRequestException(`${monthBr(month)} informado duas vezes`);
      seen.add(month);
      const blank = item.value === null || item.value === undefined || item.value === '';
      if (blank) {
        ops.push(this.prisma.fiscal_MonthlyRevenue.deleteMany({ where: { companyId: actor.companyId, entityId: entity.id, month } }));
        continue;
      }
      const value = round2(toNumber(item.value));
      if (!Number.isFinite(value) || value < 0) throw new BadRequestException(`${monthBr(month)}: faturamento inválido`);
      const withheldBlank = item.issWithheldValue === null || item.issWithheldValue === undefined || item.issWithheldValue === '';
      const issWithheldValue = withheldBlank ? null : round2(toNumber(item.issWithheldValue));
      if (issWithheldValue !== null && (!Number.isFinite(issWithheldValue) || issWithheldValue < 0 || issWithheldValue > value)) throw new BadRequestException(`${monthBr(month)}: a receita com ISS retido vai de zero ao faturamento do mês`);
      const notes = typeof item.notes === 'string' ? item.notes.trim().slice(0, 255) || null : null;
      const data = { value, issWithheldValue, source, notes, updatedByUserId: actor.userId };
      ops.push(this.prisma.fiscal_MonthlyRevenue.upsert({
        where: { entityId_month: { entityId: entity.id, month } },
        create: { companyId: actor.companyId, entityId: entity.id, month, ...data },
        update: data,
      }));
    }
    await this.prisma.$transaction(ops);
    return this.revenue(actor.companyId, { entityId: entity.id, month: body.viewMonth || undefined });
  }

  /** Notas autorizadas de produção da competência (inclusive as registradas como emitidas fora). */
  private async notesOf(companyId: number, entityId: number, month: string): Promise<MonthNote[]> {
    const rows = await this.prisma.fiscal_Invoice.findMany({
      where: { companyId, entityId, environment: 'producao', status: 'autorizada', competence: { gte: new Date(`${month}-01T00:00:00Z`), lt: new Date(`${shiftMonth(month, 1)}-01T00:00:00Z`) } },
      orderBy: [{ number: 'asc' }, { id: 'asc' }],
      select: { id: true, number: true, status: true, taker: true, competence: true, grossValue: true, discountValue: true, issWithheld: true, issRate: true, issValue: true, federalRetentions: true, provider: true },
    });
    return rows.map((r) => {
      const fed = (r.federalRetentions ?? {}) as Partial<Record<FederalTax, number>>;
      return {
        id: r.id, number: r.number, status: r.status, taker: (r.taker as { name?: string } | null)?.name ?? null, competence: r.competence.toISOString().slice(0, 10),
        base: round2(Number(r.grossValue) - Number(r.discountValue)), issWithheld: r.issWithheld, issRate: dec(r.issRate), issValue: Number(r.issValue),
        federal: Object.fromEntries(FEDERAL_TAXES.filter((t) => Number(fed[t] ?? 0) > 0).map((t) => [t, Number(fed[t])])), provider: r.provider,
      };
    });
  }

  /** Retenções do mês informadas no financeiro (contas a receber do CNPJ), por imposto, e quantas ainda não marcadas como informadas na guia. */
  private async retentionsOf(companyId: number, entityId: number, month: string) {
    const rows = await this.prisma.financial_Retention.findMany({
      where: { companyId, accrualDate: month, financialRecord: { entityId, inactiveAt: null, status: { not: 'cancelled' } } },
      select: { tax: true, value: true, declaredAt: true },
    });
    const totals: Record<string, number> = {};
    for (const r of rows) totals[r.tax] = round2((totals[r.tax] ?? 0) + Number(r.value));
    return { totals, count: rows.length, pending: rows.filter((r) => !r.declaredAt).length, pendingTaxes: [...new Set(rows.filter((r) => !r.declaredAt).map((r) => r.tax))] };
  }

  /**
   * O que o mês deve pagar: receita, receita com ISS retido, RBT12, alíquota
   * efetiva, DAS esperado (por tributo), o % do ISS que as notas deveriam ter e
   * os avisos (meses faltando, alíquota retida diferente, retenção federal).
   */
  async month(companyId: number, query: Record<string, unknown>, override: { revenue?: number | null; issWithheldRevenue?: number | null } = {}) {
    const entity = await this.entityInfo(companyId, query.entityId);
    const month = this.monthOf(query.month, shiftMonth(thisMonth(), -1));
    const [base, basePrev, own, notes, retentions, regime] = await Promise.all([
      this.rbt12Of(companyId, entity.id, month),
      this.rbt12Of(companyId, entity.id, shiftMonth(month, -1)),
      this.revenueOf(companyId, entity.id, [month]),
      this.notesOf(companyId, entity.id, month),
      this.retentionsOf(companyId, entity.id, month),
      this.ibsCbsRegimeOf(companyId, entity.id, month),
    ]);
    const mine = own.get(month)!;
    const warnings: string[] = [];
    const hasOverride = override.revenue !== undefined && override.revenue !== null;
    const revenue = hasOverride ? round2(Number(override.revenue)) : mine.value;
    const issWithheldRevenue = override.issWithheldRevenue !== undefined && override.issWithheldRevenue !== null ? round2(Number(override.issWithheldRevenue)) : mine.issWithheldValue;
    if (hasOverride && mine.notesValue !== null && Math.abs(mine.notesValue - Number(revenue)) > 0.01) warnings.push(`A receita informada (${brl(Number(revenue))}) é diferente da soma das notas do mês (${brl(mine.notesValue)}, sistema + emitidas fora): confira se há nota cancelada ou que não chegou do ambiente nacional.`);
    if (!hasOverride && (mine.source === 'digitado' || mine.source === 'extrato') && mine.notesValue !== null && Math.abs(mine.notesValue - Number(mine.value)) > 0.01) warnings.push(`O faturamento ${mine.source === 'extrato' ? 'do extrato do PGDAS-D' : 'digitado'} de ${monthBr(month)} (${brl(Number(mine.value))}) é diferente da soma das notas (${brl(mine.notesValue)}, sistema + emitidas fora).`);
    if (revenue === null) warnings.push(`Falta o faturamento de ${monthBr(month)}: nenhuma nota de produção (nem do sistema nem emitida fora) e nada salvo. Peça o extrato do PGDAS-D (ler_extrato_simples) ou a receita do mês e grave com salvar_faturamento_mensal.`);
    if (base.missing.length) warnings.push(`Faltam ${base.missing.length} mês(es) no RBT12 (${base.missing.map(monthBr).join(', ')}): sem eles a alíquota sai errada. Peça o extrato do PGDAS-D (ler_extrato_simples) ou pergunte e grave com salvar_faturamento_mensal.`);
    if (!entity.simples) warnings.push('Este CNPJ não está marcado como optante do Simples na configuração fiscal: a conta do DAS não vale para ele.');
    if (entity.mei) warnings.push('MEI paga valor fixo (DAS-MEI): a conta por alíquota não vale.');
    const rates = base.rates;
    if (rates?.issCapped) warnings.push('5ª faixa com alíquota efetiva acima de 14,92537%: o ISS fica em 5% e o excedente vai para os tributos federais (nota do Anexo III).');
    if (rates?.issOutside) warnings.push('RBT12 acima do sublimite de R$ 3,6 milhões: o ISS sai do DAS e é pago ao município. Confirme com o contador.');
    if (rates?.outOfSimples) warnings.push('RBT12 acima de R$ 4,8 milhões: limite do Simples ultrapassado. Fale com o contador.');
    if (!annexFor(month)) warnings.push(`A tabela do Simples de ${month.slice(0, 4)} ainda não está no sistema (a repartição muda todo ano de 2029 a 2033): não dá para calcular o DAS.`);
    if (month >= '2027-01') {
      warnings.push('Desde 2027 o Simples usa a tabela da reforma (Anexo XX da LC 214; Res. CGSN 196/2026): CBS no lugar de PIS/COFINS e uma pequena parcela de IBS. A receita é sempre pela competência (o regime de caixa acabou).');
      if (regime === null) warnings.push(`Não sei se ${entity.tradeName} escolheu IBS/CBS dentro do DAS ou fora (regime regular) no ${semesterOf(month).endsWith('1') ? '1º' : '2º'} semestre de ${month.slice(0, 4)}: contei dentro do DAS. Pergunte (o contador sabe) e grave com salvar_regime_ibs_cbs.`);
      if (regime === 'regular') warnings.push('IBS/CBS fora do DAS neste semestre (regime regular): a guia do Simples sai sem as parcelas de CBS e IBS, que são apuradas e pagas à parte (LC 123, art. 13, §9º). A conta tira só essas duas parcelas; confirme com o contador.');
    } else {
      warnings.push('Conta pelo Anexo III e regime de competência (receita pela competência da nota). Se a empresa apura pelo regime de caixa ou tem atividade em outro anexo, confirme com o contador.');
    }

    // % do ISS que as notas com ISS retido deveriam informar (ISS efetivo do mês anterior)
    const noteRate = basePrev.missing.length ? null : issRetentionRate(basePrev.rates);
    const rateIssues = noteRate === null ? [] : notes.filter((n) => n.issWithheld && n.issRate !== null && Math.abs(n.issRate - noteRate) > 0.01);
    for (const n of rateIssues) {
      warnings.push(n.issRate! > noteRate
        ? `Nota ${n.number ?? n.id} (${n.taker ?? 'tomador'}): ISS retido a ${pctBr(n.issRate!)} e o ISS efetivo do Simples era ${pctBr(noteRate)}. O cliente reteve ${brl(round2((n.base * (n.issRate! - noteRate)) / 100))} a mais (art. 21, §4º, I): a nota deveria informar ${pctBr(noteRate)}.`
        : `Nota ${n.number ?? n.id} (${n.taker ?? 'tomador'}): ISS retido a ${pctBr(n.issRate!)}, abaixo do ISS efetivo de ${pctBr(noteRate)}. A diferença (${brl(round2((n.base * (noteRate - n.issRate!)) / 100))}) é paga pela empresa em guia própria do município (art. 21, §4º, VI).`);
    }
    if (notes.some((n) => n.issWithheld && n.issRate === null)) warnings.push('Há nota com ISS retido sem alíquota: sem % na nota, o cliente retém 5% (art. 21, §4º, V).');
    const federal = Object.fromEntries(FEDERAL_TAXES.map((t) => [t, round2(notes.reduce((s, n) => s + (n.federal[t] ?? 0), 0))])) as Record<FederalTax, number>;
    const federalTotal = round2(Object.values(federal).reduce((s, v) => s + v, 0));
    if (pisCofinsRetentionEnded(`${month}-01`) && (federal.pis > 0 || federal.cofins > 0)) warnings.push(`Nota de ${monthBr(month)} com PIS/COFINS retido: essa retenção acabou em 2027 (LC 214, art. 509 e art. 542). Só IR e CSLL continuam: peça ao cliente para não reter.`);
    if (entity.simples && federalTotal > 0) warnings.push(`Clientes retiveram ${brl(federalTotal)} de tributos federais (${FEDERAL_TAXES.filter((t) => federal[t] > 0).map((t) => t.toUpperCase()).join(', ')}) em notas deste mês. O DAS não desconta isso sozinho: confirme com o contador como compensar ou pedir restituição.`);

    const das: DasExpectation | null = rates && revenue !== null ? expectedDas(rates, revenue, issWithheldRevenue, { ibsCbsOutside: regime === 'regular' }) : null;
    // semestre sem a escolha informada: a outra conta (IBS/CBS fora), para a conferência reconhecer a guia
    const dasIfRegular: DasExpectation | null = rates && revenue !== null && regime === null && rates.tributes.some((t) => IBS_CBS.includes(t)) ? expectedDas(rates, revenue, issWithheldRevenue, { ibsCbsOutside: true }) : null;
    return {
      entity: { id: entity.id, tradeName: entity.tradeName, cnpj: entity.cnpj, simples: entity.simples },
      month,
      revenue, issWithheldRevenue: revenue === null ? null : Math.min(issWithheldRevenue, revenue), revenueSource: hasOverride ? 'informada' : mine.source,
      rbt12: base.rbt12, rbt12Missing: base.missing, rates: this.ratesView(rates),
      das, issNoteRate: noteRate,
      ibsCbs: month >= '2027-01' ? { semester: semesterOf(month), regime, dasIfRegular } : null,
      elsewhere: mine.elsewhere,
      notes: { count: notes.length, value: mine.invoices.value, issWithheldValue: mine.invoices.issWithheldValue, issRetained: round2(notes.filter((n) => n.issWithheld).reduce((s, n) => s + n.issValue, 0)), federal, list: notes.slice(0, 60) },
      outsideRetentions: mine.outsideRetentions,
      retentions,
      warnings,
    };
  }

  /**
   * Confere uma guia contra o mês e grava no histórico. A guia vem lida do PDF
   * pela Helena (ou digitada): tipo, competência, total e, no DAS, a composição.
   */
  async check(actor: FiscalActor & { botId?: number | null }, body: Record<string, unknown>) {
    const kind = String(body.kind ?? '').toLowerCase() as GuideKind;
    if (!GUIDE_KINDS.includes(kind)) throw new BadRequestException('Tipo de guia inválido (das, iss, inss ou darf)');
    const month = this.monthOf(body.month, '');
    if (!month) throw new BadRequestException('Informe a competência da guia (AAAA-MM)');
    const guideValue = round2(toNumber(body.guideValue));
    if (!(guideValue > 0)) throw new BadRequestException('Informe o valor total da guia');
    const parts = (body.parts && typeof body.parts === 'object' ? body.parts : {}) as Record<string, unknown>;
    const part = (t: string) => (parts[t] === undefined || parts[t] === null || parts[t] === '' ? null : round2(toNumber(parts[t])));
    const optional = (v: unknown) => (v === undefined || v === null || v === '' ? null : round2(toNumber(v)));
    const info = await this.month(actor.companyId, { entityId: body.entityId, month }, { revenue: optional(body.revenue), issWithheldRevenue: optional(body.issWithheldRevenue) });
    const tolerance = (n: number) => Math.max(1, Math.abs(n) * 0.005);
    const close = (a: number, b: number) => Math.abs(a - b) <= tolerance(b);

    let expected: number | null = null;
    let verdict: string;
    let summary: string;
    const comparison: Array<{ item: string; guide: number | null; expected: number | null; difference: number | null }> = [];

    if (kind === 'das') {
      const das = info.das;
      if (!das) {
        verdict = 'incompleta';
        summary = `Não deu para calcular o DAS de ${monthBr(month)}: ${info.revenue === null ? 'falta o faturamento do mês' : 'falta o faturamento dos 12 meses anteriores (RBT12)'}.`;
      } else {
        expected = das.total;
        for (const t of Object.keys(TRIBUTE_LABEL) as Array<keyof typeof TRIBUTE_LABEL>) {
          const g = part(t);
          if (g === null) continue;
          const e = das.byTribute[t] ?? 0;
          comparison.push({ item: TRIBUTE_LABEL[t], guide: g, expected: e, difference: round2(g - e) });
        }
        const issPart = part('iss');
        const notDeclared = das.issWithheldRevenue > 0 && (close(guideValue, das.totalIfNotDeclared) || (issPart !== null && info.rates && close(issPart, round2(das.revenue * (info.rates.issEfetivo / 100)))));
        if (close(guideValue, das.total)) {
          verdict = info.rbt12Missing.length ? 'incompleta' : 'ok';
          summary = verdict === 'ok'
            ? `DAS de ${monthBr(month)} confere: ${brl(guideValue)} (esperado ${brl(das.total)}, já sem o ISS de ${brl(das.issWithheldRevenue)} de receita com ISS retido).`
            : `O valor bate com a conta (${brl(das.total)}), mas faltam meses no RBT12 (${info.rbt12Missing.map(monthBr).join(', ')}): complete o faturamento para confirmar.`;
        } else if (info.ibsCbs?.dasIfRegular && close(guideValue, info.ibsCbs.dasIfRegular.total)) {
          verdict = 'incompleta';
          summary = `A guia (${brl(guideValue)}) bate com IBS/CBS FORA do DAS (${brl(info.ibsCbs.dasIfRegular.total)}), mas não sei se ${info.entity.tradeName} escolheu o regime regular no semestre. Pergunte e grave com salvar_regime_ibs_cbs: aí a conferência fecha.`;
        } else if (notDeclared) {
          verdict = 'retencao_nao_declarada';
          summary = `O DAS de ${monthBr(month)} (${brl(guideValue)}) cobra o ISS de novo: ${brl(das.issWithheldRevenue)} de receita teve ISS retido pelos clientes e a guia não descontou. Seriam ${brl(round2(guideValue - das.total))} a mais. Não pague: peça ao contador para retificar o PGDAS-D marcando o ISS retido.`;
        } else if (info.rbt12Missing.length || info.revenue === null) {
          verdict = 'incompleta';
          summary = `A guia (${brl(guideValue)}) não bate com a estimativa (${brl(das.total)}), mas faltam meses no RBT12 (${info.rbt12Missing.map(monthBr).join(', ')}): complete o faturamento e confira de novo.`;
        } else {
          verdict = 'divergente';
          const diff = round2(guideValue - das.total);
          summary = diff > 0
            ? `O DAS de ${monthBr(month)} (${brl(guideValue)}) está ${brl(diff)} acima do esperado (${brl(das.total)}). Confira a receita declarada, a faixa e as retenções antes de pagar.`
            : `O DAS de ${monthBr(month)} (${brl(guideValue)}) está ${brl(-diff)} abaixo do esperado (${brl(das.total)}): pode faltar receita na declaração (multa e juros depois). Confira antes de pagar.`;
        }
      }
    } else if (kind === 'iss') {
      const notes = info.notes.list;
      const noteRate = info.issNoteRate;
      if (info.entity.simples && !info.rates?.issForaDoDas) {
        // no Simples o ISS do mês vai no DAS; guia do município só cobre a diferença de alíquota retida a menor (art. 21, §4º, VI)
        const gap = noteRate === null ? null : round2(notes.filter((n) => n.issWithheld && n.issRate !== null && n.issRate < noteRate).reduce((s, n) => s + (n.base * (noteRate - (n.issRate ?? 0))) / 100, 0));
        const issOwn = round2(notes.filter((n) => !n.issWithheld).reduce((s, n) => s + n.issValue, 0));
        expected = gap;
        if (gap !== null && gap > 0 && close(guideValue, gap)) {
          verdict = 'ok';
          summary = `A guia de ISS de ${monthBr(month)} (${brl(guideValue)}) bate com a diferença de alíquota retida a menor nas notas (${brl(gap)}).`;
        } else if (info.notes.issRetained > 0 && close(guideValue, info.notes.issRetained)) {
          verdict = 'duplicada';
          summary = `A guia de ISS (${brl(guideValue)}) é igual ao ISS que os clientes já retiveram em ${monthBr(month)} (${brl(info.notes.issRetained)}): quem recolhe o retido é o cliente. Não pague sem confirmar com o contador.`;
        } else if (issOwn > 0 && close(guideValue, issOwn)) {
          verdict = 'duplicada';
          summary = `A guia de ISS (${brl(guideValue)}) é igual ao ISS das notas sem retenção (${brl(issOwn)}), que no Simples já vai dentro do DAS. Pagaria em dobro: confirme com o contador.`;
        } else {
          verdict = 'divergente';
          summary = `Empresa do Simples: o ISS do mês vai no DAS. Esta guia de ${brl(guideValue)} só se explicaria por diferença de alíquota retida a menor (${gap === null ? 'sem base para calcular' : brl(gap)}). Peça ao contador a origem antes de pagar.`;
        }
      } else {
        const issOwn = round2(notes.filter((n) => !n.issWithheld).reduce((s, n) => s + n.issValue, 0));
        expected = issOwn;
        verdict = close(guideValue, issOwn) ? 'ok' : info.notes.issRetained > 0 && close(guideValue, round2(issOwn + info.notes.issRetained)) ? 'retencao_nao_declarada' : 'divergente';
        summary = verdict === 'ok' ? `A guia de ISS de ${monthBr(month)} confere com o ISS das notas sem retenção (${brl(issOwn)}).`
          : verdict === 'retencao_nao_declarada' ? `A guia de ISS (${brl(guideValue)}) inclui o ISS já retido pelos clientes (${brl(info.notes.issRetained)}). Devido: ${brl(issOwn)}.`
            : `A guia de ISS (${brl(guideValue)}) não bate com o ISS das notas sem retenção (${brl(issOwn)}).`;
      }
    } else {
      // INSS e DARF dependem de folha e outros fatos: só mostra o que os clientes retiveram e deve ser descontado
      verdict = 'informativa';
      const fed = info.notes.federal;
      const fromFinance = info.retentions.totals;
      // desde 2027 não há retenção de PIS/COFINS (LC 214): no DARF só IR e CSLL
      const taxes = kind === 'inss' ? ['inss'] : pisCofinsRetentionEnded(`${month}-01`) ? ['ir', 'csll'] : ['ir', 'csll', 'pis', 'cofins'];
      const retained = round2(taxes.reduce((s, t) => s + Math.max(fed[t as FederalTax] ?? 0, fromFinance[t] ?? 0), 0));
      summary = retained > 0
        ? `Em ${monthBr(month)} os clientes retiveram ${brl(retained)} de ${taxes.map((t) => t.toUpperCase()).join('/')}. A guia de ${brl(guideValue)} precisa descontar esse valor (o retido já foi pago pelo cliente). Não dá para calcular o resto da guia sem a folha: confirme com o contador.`
        : `Nenhuma retenção de ${taxes.map((t) => t.toUpperCase()).join('/')} nas notas e contas de ${monthBr(month)}. O valor da guia depende de folha e outros fatos: conferência só do que foi retido.`;
      for (const t of taxes) comparison.push({ item: t.toUpperCase(), guide: part(t), expected: Math.max(fed[t as FederalTax] ?? 0, fromFinance[t] ?? 0), difference: null });
    }

    const difference = expected === null ? null : round2(guideValue - expected);
    const payableId = Number(body.payableId) > 0 ? Number(body.payableId) : null;
    if (payableId) {
      const payable = await this.prisma.financial_Payable.findFirst({ where: { id: payableId, companyId: actor.companyId }, select: { id: true } });
      if (!payable) throw new BadRequestException('Conta a pagar da guia não encontrada');
    }
    const details = {
      guide: { kind, label: GUIDE_LABEL[kind], month, total: guideValue, parts: Object.fromEntries(Object.entries(parts).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => [k, round2(toNumber(v))])), reference: typeof body.reference === 'string' ? body.reference.slice(0, 120) : null },
      revenue: info.revenue, issWithheldRevenue: info.issWithheldRevenue, revenueSource: info.revenueSource, rbt12: info.rbt12, rbt12Missing: info.rbt12Missing,
      rates: info.rates, das: info.das, ibsCbs: info.ibsCbs, issNoteRate: info.issNoteRate, comparison,
      notes: { count: info.notes.count, value: info.notes.value, issRetained: info.notes.issRetained, federal: info.notes.federal },
      retentions: info.retentions, warnings: info.warnings,
    };
    const saved = await this.prisma.fiscal_GuideCheck.create({
      data: {
        companyId: actor.companyId, entityId: info.entity.id, kind, month, guideValue, expectedValue: expected, difference, verdict, summary: summary.slice(0, 600),
        details: details as unknown as Prisma.InputJsonValue, payableId, userId: actor.userId || null, botId: actor.botId ?? null,
      },
    });
    return this.present(saved, info.entity);
  }

  // ------------------------------------------------------------------ IBS/CBS por semestre (2027 em diante)

  /** Escolha do semestre da competência: das, regular ou nulo (não informado). Antes de 2027, sempre nulo. */
  async ibsCbsRegimeOf(companyId: number, entityId: number, month: string): Promise<'das' | 'regular' | null> {
    if (month < '2027-01') return null;
    const row = await this.prisma.fiscal_SimplesPeriod.findUnique({ where: { entityId_period: { entityId, period: semesterOf(month) } } });
    return row && row.companyId === companyId ? (row.ibsCbsRegime as 'das' | 'regular') : null;
  }

  /** Escolhas gravadas de um CNPJ (ou de todos), mais recentes primeiro. */
  async simplesPeriods(companyId: number, query: Record<string, unknown>) {
    const where: Prisma.Fiscal_SimplesPeriodWhereInput = { companyId };
    if (Number(query.entityId) > 0) where.entityId = await this.settings.entityOf(companyId, query.entityId);
    const rows = await this.prisma.fiscal_SimplesPeriod.findMany({ where, orderBy: [{ period: 'desc' }, { entityId: 'asc' }] });
    return rows.map((r) => ({ id: r.id, entityId: r.entityId, period: r.period, ibsCbsRegime: r.ibsCbsRegime, notes: r.notes, updatedAt: r.updatedAt }));
  }

  /** Grava a escolha de IBS/CBS de um semestre ("AAAA-1" ou "AAAA-2", ou um mês AAAA-MM). Regime vazio apaga. */
  async saveSimplesPeriod(actor: FiscalActor, body: Record<string, unknown>) {
    const entityId = await this.settings.entityOf(actor.companyId, body.entityId);
    const raw = String(body.period ?? '');
    const period = /^\d{4}-[12]$/.test(raw) ? raw : MONTH.test(raw) ? semesterOf(raw) : '';
    if (!period) throw new BadRequestException('Informe o semestre (AAAA-1 para janeiro a junho, AAAA-2 para julho a dezembro)');
    if (period < '2027-1') throw new BadRequestException('A escolha de IBS/CBS dentro ou fora do DAS só existe a partir de 2027');
    const regime = String(body.ibsCbsRegime ?? '');
    if (!regime) {
      await this.prisma.fiscal_SimplesPeriod.deleteMany({ where: { companyId: actor.companyId, entityId, period } });
      return { ok: true, entityId, period, ibsCbsRegime: null };
    }
    if (regime !== 'das' && regime !== 'regular') throw new BadRequestException('Regime inválido: das (IBS/CBS dentro do DAS) ou regular (fora do DAS)');
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 255) || null : null;
    const data = { ibsCbsRegime: regime, notes, updatedByUserId: actor.userId };
    await this.prisma.fiscal_SimplesPeriod.upsert({
      where: { entityId_period: { entityId, period } },
      create: { companyId: actor.companyId, entityId, period, ...data },
      update: data,
    });
    return { ok: true, entityId, period, ibsCbsRegime: regime };
  }

  // ------------------------------------------------------------------ extrato do PGDAS-D

  /**
   * Lê o extrato do PGDAS-D (PDF) sem IA e grava os meses de "Receitas Brutas
   * Anteriores" com origem "pgdas". O CNPJ sai do próprio extrato (tem de ser
   * do grupo). Devolve o que gravou e o que mudou em relação ao que já havia.
   */
  async importPgdas(actor: FiscalActor, file: Buffer | null | undefined, body: Record<string, unknown> = {}) {
    let buffer = file ?? null;
    if (!buffer && typeof body.pdfBase64 === 'string' && body.pdfBase64) buffer = Buffer.from(body.pdfBase64, 'base64');
    if (!buffer?.length) throw new BadRequestException('Envie o PDF do extrato do PGDAS-D');
    if (buffer.length > 8 * 1024 * 1024) throw new BadRequestException('PDF grande demais (até 8 MB)');
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new BadRequestException('O arquivo não é um PDF');
    let text: string;
    try {
      text = await pdfText(buffer);
    } catch {
      throw new BadRequestException('Não consegui ler o texto deste PDF. Baixe de novo o extrato do PGDAS-D no portal do Simples (PDF gerado pela Receita, não foto ou digitalização).');
    }
    const parsed = parsePgdas(text);
    if (parsed.errors.length) throw new BadRequestException(parsed.errors.join(' '));
    const entities = await this.prisma.company_Entity.findMany({ where: { companyId: actor.companyId }, select: { id: true, cnpj: true, tradeName: true } });
    const byCnpj = parsed.cnpj ? entities.find((e) => String(e.cnpj ?? '').replace(/\D/g, '') === parsed.cnpj) : undefined;
    const wanted = Number(body.entityId) > 0 ? await this.settings.entityOf(actor.companyId, body.entityId) : null;
    if (!byCnpj) throw new BadRequestException(parsed.cnpj ? `O extrato é do CNPJ ${parsed.cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')}, que não é do grupo.` : 'Não achei o CNPJ no extrato.');
    if (wanted && wanted !== byCnpj.id) throw new BadRequestException(`O extrato é de ${byCnpj.tradeName}, não do CNPJ escolhido.`);
    const current = thisMonth();
    const months = parsed.months.filter((m) => m.month <= current);
    const list = [...months.map((m) => ({ month: m.month, value: m.total }))];
    if (parsed.rpa && parsed.rpa.month <= current && !list.some((m) => m.month === parsed.rpa!.month)) list.push({ month: parsed.rpa.month, value: parsed.rpa.total });
    if (!list.length) throw new BadRequestException('O extrato não trouxe nenhum mês para gravar.');
    const before = await this.revenueOf(actor.companyId, byCnpj.id, list.map((m) => m.month).sort());
    const label = `Extrato do PGDAS-D${parsed.pa ? ` (PA ${monthBr(parsed.pa)})` : ''}`;
    // a parte com ISS retido não está nos "Receitas Brutas Anteriores": continua saindo das notas e retenções
    await this.saveRevenue(actor, { entityId: byCnpj.id, months: list.map((m) => ({ month: m.month, value: m.value, issWithheldValue: null, notes: label })) }, 'pgdas');
    const saved = list.sort((a, b) => a.month.localeCompare(b.month)).map((m) => {
      const old = before.get(m.month)!;
      return { month: m.month, value: m.value, before: old.value, beforeSource: old.source, changed: old.value === null ? 'novo' : Math.abs(old.value - m.value) > 0.01 ? 'mudou' : 'igual' };
    });
    return {
      entity: { id: byCnpj.id, tradeName: byCnpj.tradeName, cnpj: byCnpj.cnpj },
      pa: parsed.pa, saved, rpa: parsed.rpa, rbt12Check: parsed.rbt12,
      months: parsed.months,
    };
  }

  // ------------------------------------------------------------------ o que a Helena precisa perguntar

  /**
   * Pendências do faturamento para o "!" da Helena: meses que faltam no RBT12 do
   * mês atual (por CNPJ do Simples) e a escolha de IBS/CBS do semestre (desde
   * 2027; em dezembro/junho, também a do semestre seguinte) não informada. Só conta CNPJ com alguma atividade (nota, faturamento
   * salvo ou configuração fiscal).
   */
  async pendingQuestions(companyId: number, now = thisMonth()) {
    const settings = await this.prisma.fiscal_Settings.findMany({ where: { companyId, entityId: { not: null }, simplesNacional: 3 }, select: { entityId: true } });
    const entities = await this.prisma.company_Entity.findMany({ where: { companyId, id: { in: settings.map((r) => r.entityId!) } }, select: { id: true, tradeName: true } });
    const out: Array<{ kind: 'faturamento' | 'ibs_cbs'; entityId: number; tradeName: string; text: string; months?: string[]; period?: string }> = [];
    for (const e of entities) {
      const base = await this.rbt12Of(companyId, e.id, now);
      if (base.missing.length) out.push({ kind: 'faturamento', entityId: e.id, tradeName: e.tradeName, months: base.missing, text: `${e.tradeName}: faltam ${base.missing.length} ${base.missing.length === 1 ? 'mês' : 'meses'} de faturamento (${base.missing.map(monthBr).join(', ')})` });
      // o semestre de agora e, no último mês de um semestre (junho ou dezembro), o que vem: a escolha já foi feita antes
      const next = shiftMonth(now, 1);
      const months = [now, ...(semesterOf(next) !== semesterOf(now) ? [next] : [])].filter((m) => m >= '2027-01');
      for (const m of months) {
        const period = semesterOf(m);
        const regime = await this.ibsCbsRegimeOf(companyId, e.id, m);
        if (regime === null) out.push({ kind: 'ibs_cbs', entityId: e.id, tradeName: e.tradeName, period, text: `${e.tradeName}: IBS/CBS dentro do DAS ou fora no ${period.endsWith('1') ? '1º' : '2º'} semestre de ${period.slice(0, 4)}?` });
      }
    }
    return out;
  }

  private present(row: { id: number; entityId: number; kind: string; month: string; guideValue: Prisma.Decimal; expectedValue: Prisma.Decimal | null; difference: Prisma.Decimal | null; verdict: string; summary: string; details: Prisma.JsonValue; payableId: number | null; userId: number | null; botId: number | null; createdAt: Date }, entity?: { tradeName: string; cnpj: string } | null) {
    return {
      id: row.id, entityId: row.entityId, entity: entity ? { tradeName: entity.tradeName, cnpj: entity.cnpj } : null, kind: row.kind, kindLabel: GUIDE_LABEL[row.kind as GuideKind] ?? row.kind,
      month: row.month, guideValue: Number(row.guideValue), expectedValue: dec(row.expectedValue), difference: dec(row.difference), verdict: row.verdict, summary: row.summary,
      details: row.details, payableId: row.payableId, userId: row.userId, botId: row.botId, createdAt: row.createdAt,
    };
  }

  /** Histórico das guias conferidas (mais recentes primeiro). */
  async list(companyId: number, query: Record<string, unknown>) {
    const where: Prisma.Fiscal_GuideCheckWhereInput = { companyId };
    if (Number(query.entityId) > 0) where.entityId = await this.settings.entityOf(companyId, query.entityId);
    if (query.month) where.month = this.monthOf(query.month);
    if (query.kind && GUIDE_KINDS.includes(String(query.kind) as GuideKind)) where.kind = String(query.kind);
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
    const [rows, entities] = await Promise.all([
      this.prisma.fiscal_GuideCheck.findMany({ where, orderBy: { id: 'desc' }, take: limit }),
      this.prisma.company_Entity.findMany({ where: { companyId }, select: { id: true, tradeName: true, cnpj: true } }),
    ]);
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId).filter((n): n is number => !!n))] } }, select: { id: true, name: true } });
    return rows.map((r) => ({ ...this.present(r, entities.find((e) => e.id === r.entityId)), userName: users.find((u) => u.id === r.userId)?.name ?? null }));
  }
}
