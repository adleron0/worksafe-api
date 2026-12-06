import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { FEDERAL_TAXES, FederalTax } from './invoice.calc';
import { FiscalActor, FiscalSettingsService } from './settings.service';
import { DasExpectation, SIMPLES_TRIBUTES, SimplesRates, SimplesTribute, TRIBUTE_LABEL, expectedDas, issRetentionRate, pct, simplesRates } from './simples';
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

export interface MonthRevenue {
  month: string;
  value: number | null; // o que vale para o cálculo (nulo = falta)
  issWithheldValue: number; // parte com ISS retido
  source: 'salvo' | 'notas' | 'falta';
  saved: { value: number; issWithheldValue: number | null; source: string; notes: string | null; updatedAt: Date } | null;
  invoices: { count: number; value: number; issWithheldValue: number };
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

  /** Receita de cada mês: o salvo vale; sem ele, a soma das notas autorizadas de produção; sem notas, falta. */
  async revenueOf(companyId: number, entityId: number, months: string[]): Promise<Map<string, MonthRevenue>> {
    const first = months[0];
    const last = months[months.length - 1];
    const [saved, invoices, outside] = await Promise.all([
      this.prisma.fiscal_MonthlyRevenue.findMany({ where: { companyId, entityId, month: { in: months } } }),
      this.prisma.fiscal_Invoice.findMany({
        where: { companyId, entityId, environment: 'producao', status: 'autorizada', competence: { gte: new Date(`${first}-01T00:00:00Z`), lt: new Date(`${shiftMonth(last, 1)}-01T00:00:00Z`) } },
        select: { competence: true, grossValue: true, discountValue: true, issWithheld: true },
      }),
      // ISS retido informado no financeiro em contas a receber sem nota emitida pelo sistema (notas de outro emissor)
      this.prisma.financial_Retention.findMany({
        where: { companyId, tax: 'iss', fiscalInvoiceId: null, accrualDate: { in: months }, financialRecord: { entityId, fiscalInvoiceId: null, inactiveAt: null, status: { not: 'cancelled' } } },
        select: { accrualDate: true, base: true },
      }),
    ]);
    const out = new Map<string, MonthRevenue>();
    for (const month of months) {
      const row = saved.find((s) => s.month === month) ?? null;
      const ofMonth = invoices.filter((i) => i.competence.toISOString().slice(0, 7) === month);
      const invValue = round2(ofMonth.reduce((s, i) => s + Number(i.grossValue) - Number(i.discountValue), 0));
      const invWithheld = round2(ofMonth.filter((i) => i.issWithheld).reduce((s, i) => s + Number(i.grossValue) - Number(i.discountValue), 0));
      const outsideRetentions = round2(outside.filter((o) => o.accrualDate === month).reduce((s, o) => s + Number(o.base), 0));
      const computedWithheld = round2(invWithheld + outsideRetentions);
      const value = row ? Number(row.value) : ofMonth.length ? invValue : null;
      out.set(month, {
        month, value,
        issWithheldValue: row?.issWithheldValue !== null && row?.issWithheldValue !== undefined ? Number(row.issWithheldValue) : value === null ? 0 : Math.min(computedWithheld, value),
        source: row ? 'salvo' : ofMonth.length ? 'notas' : 'falta',
        saved: row ? { value: Number(row.value), issWithheldValue: dec(row.issWithheldValue), source: row.source, notes: row.notes, updatedAt: row.updatedAt } : null,
        invoices: { count: ofMonth.length, value: invValue, issWithheldValue: invWithheld },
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
    return { month, rbt12, missing, rows, rates: simplesRates(rbt12) };
  }

  private async entityInfo(companyId: number, entityId: unknown) {
    const id = await this.settings.entityOf(companyId, entityId);
    const [emitter, row] = await Promise.all([this.settings.emitter(companyId, id), this.settings.settingsRow(companyId, id)]);
    return { id, tradeName: emitter.tradeName, cnpj: emitter.cnpj, simples: row.simplesNacional === 3 || row.simplesNacional === 2, mei: row.simplesNacional === 2 };
  }

  private ratesView(rates: SimplesRates | null) {
    if (!rates) return null;
    return {
      faixa: rates.faixa, aliquotaNominal: pct(rates.nominal), parcelaADeduzir: rates.deduction, aliquotaEfetiva: pct(rates.effective), issEfetivo: pct(rates.issEffective),
      porTributo: Object.fromEntries(SIMPLES_TRIBUTES.map((t) => [t, pct(rates.byTribute[t])])), issNoTeto: rates.issCapped, issForaDoDas: rates.issOutside, foraDoSimples: rates.outOfSimples,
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
    const rates = simplesRates(rbt12);
    const ratesPrev = simplesRates(rbt12Prev);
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
  async saveRevenue(actor: FiscalActor, body: Record<string, unknown>, source: 'manual' | 'bot' = 'manual') {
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
    const [base, basePrev, own, notes, retentions] = await Promise.all([
      this.rbt12Of(companyId, entity.id, month),
      this.rbt12Of(companyId, entity.id, shiftMonth(month, -1)),
      this.revenueOf(companyId, entity.id, [month]),
      this.notesOf(companyId, entity.id, month),
      this.retentionsOf(companyId, entity.id, month),
    ]);
    const mine = own.get(month)!;
    const warnings: string[] = [];
    const hasOverride = override.revenue !== undefined && override.revenue !== null;
    const revenue = hasOverride ? round2(Number(override.revenue)) : mine.value;
    const issWithheldRevenue = override.issWithheldRevenue !== undefined && override.issWithheldRevenue !== null ? round2(Number(override.issWithheldRevenue)) : mine.issWithheldValue;
    if (hasOverride && mine.invoices.count && Math.abs(mine.invoices.value - Number(revenue)) > 0.01) warnings.push(`A receita informada (${brl(Number(revenue))}) é diferente da soma das notas do mês no sistema (${brl(mine.invoices.value)}): confira se há nota fora do sistema ou cancelada.`);
    if (!hasOverride && mine.source === 'salvo' && mine.invoices.count && Math.abs(mine.invoices.value - Number(mine.value)) > 0.01) warnings.push(`O faturamento salvo de ${monthBr(month)} (${brl(Number(mine.value))}) é diferente da soma das notas do sistema (${brl(mine.invoices.value)}).`);
    if (revenue === null) warnings.push(`Falta o faturamento de ${monthBr(month)}: nenhuma nota de produção no sistema e nada salvo. Pergunte a receita do mês (e quanto teve ISS retido) e grave com salvar_faturamento_mensal.`);
    if (base.missing.length) warnings.push(`Faltam ${base.missing.length} mês(es) no RBT12 (${base.missing.map(monthBr).join(', ')}): sem eles a alíquota sai errada. Pergunte e grave com salvar_faturamento_mensal.`);
    if (!entity.simples) warnings.push('Este CNPJ não está marcado como optante do Simples na configuração fiscal: a conta do DAS não vale para ele.');
    if (entity.mei) warnings.push('MEI paga valor fixo (DAS-MEI): a conta por alíquota não vale.');
    const rates = base.rates;
    if (rates?.issCapped) warnings.push('5ª faixa com alíquota efetiva acima de 14,92537%: o ISS fica em 5% e o excedente vai para os tributos federais (nota do Anexo III).');
    if (rates?.issOutside) warnings.push('RBT12 acima do sublimite de R$ 3,6 milhões: o ISS sai do DAS e é pago ao município. Confirme com o contador.');
    if (rates?.outOfSimples) warnings.push('RBT12 acima de R$ 4,8 milhões: limite do Simples ultrapassado. Fale com o contador.');
    if (month >= '2027-01') warnings.push('A partir de 2027 a repartição do Simples troca PIS/COFINS por CBS (LC 214/2025): compare o total e o ISS; a divisão dos federais pode não bater com a tabela antiga.');
    warnings.push('Conta pelo Anexo III e regime de competência (receita pela competência da nota). Se a empresa apura pelo regime de caixa ou tem atividade em outro anexo, confirme com o contador.');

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
    if (entity.simples && federalTotal > 0) warnings.push(`Clientes retiveram ${brl(federalTotal)} de tributos federais (${FEDERAL_TAXES.filter((t) => federal[t] > 0).map((t) => t.toUpperCase()).join(', ')}) em notas deste mês. O DAS não desconta isso sozinho: confirme com o contador como compensar ou pedir restituição.`);

    const das: DasExpectation | null = rates && revenue !== null ? expectedDas(rates, revenue, issWithheldRevenue) : null;
    return {
      entity: { id: entity.id, tradeName: entity.tradeName, cnpj: entity.cnpj, simples: entity.simples },
      month,
      revenue, issWithheldRevenue: revenue === null ? null : Math.min(issWithheldRevenue, revenue), revenueSource: hasOverride ? 'informada' : mine.source,
      rbt12: base.rbt12, rbt12Missing: base.missing, rates: this.ratesView(rates),
      das, issNoteRate: noteRate,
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
        for (const t of SIMPLES_TRIBUTES) {
          const g = part(t);
          if (g !== null) comparison.push({ item: TRIBUTE_LABEL[t as SimplesTribute], guide: g, expected: das.byTribute[t as SimplesTribute], difference: round2(g - das.byTribute[t as SimplesTribute]) });
        }
        const issPart = part('iss');
        const notDeclared = das.issWithheldRevenue > 0 && (close(guideValue, das.totalIfNotDeclared) || (issPart !== null && info.rates && close(issPart, round2(das.revenue * (info.rates.issEfetivo / 100)))));
        if (close(guideValue, das.total)) {
          verdict = info.rbt12Missing.length ? 'incompleta' : 'ok';
          summary = verdict === 'ok'
            ? `DAS de ${monthBr(month)} confere: ${brl(guideValue)} (esperado ${brl(das.total)}, já sem o ISS de ${brl(das.issWithheldRevenue)} de receita com ISS retido).`
            : `O valor bate com a conta (${brl(das.total)}), mas faltam meses no RBT12 (${info.rbt12Missing.map(monthBr).join(', ')}): complete o faturamento para confirmar.`;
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
      const taxes = kind === 'inss' ? ['inss'] : ['ir', 'csll', 'pis', 'cofins'];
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
      rates: info.rates, das: info.das, issNoteRate: info.issNoteRate, comparison,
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
