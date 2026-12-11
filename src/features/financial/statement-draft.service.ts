import { Prisma } from '@prisma/client';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrivateStorageService } from 'src/common/storage/private-storage.service';
import { pdfText } from 'src/features/fiscal/pgdas';
import { PrismaService } from 'src/prisma/prisma.service';
import { assertClassification } from './classification';
import { round } from './ledger.filters';
import { PayableActor } from './payable.service';
import { StatementLine, TreasuryService } from './treasury.service';
import { matchLines, parseStatementText, PdfSummary, sameMoney, sumLines } from './statement-pdf';

type Body = Record<string, any>;
const fail = (message: string): never => { throw new BadRequestException(message); };
const isDay = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
const toInt = (value: unknown) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined);
const MAX_LINES = 1500;
const ACTIONS = ['baixar', 'vincular', 'criar', 'transferir', 'ignorar'] as const;

/** O que o assistente (ou a pessoa) sugere para uma linha. Só vira lançamento na hora de lançar. */
export interface LineSuggestion {
  action?: (typeof ACTIONS)[number];
  type?: 'payable' | 'receivable';
  targetId?: number;
  /** baixa de várias contas de uma vez */
  targetIds?: number[];
  chartAccountId?: number;
  costCenterId?: number;
  supplierId?: number;
  customerId?: number;
  employeeId?: number;
  otherBankAccountId?: number;
  description?: string;
  paymentMethod?: string;
}
export interface DraftLine extends StatementLine {
  suggestion?: LineSuggestion;
  /** achada no texto do PDF pela data e pelo valor (ausente = sem PDF para conferir) */
  pdf?: boolean;
}

/**
 * Conferência com o PDF, guardada no rascunho. `blocks` trava o lançamento.
 * - confere: todas as linhas estão no PDF e a soma bate com o resumo do banco;
 * - nao_confere: linha que não existe no PDF, soma diferente do resumo, ou PDF sem como provar;
 * - sem_pdf: linhas mandadas sem PDF (MCP); só trava quando o saldo zerado não prova a soma.
 */
export interface PdfCheck {
  source: 'pdf' | 'none';
  status: 'confere' | 'nao_confere' | 'sem_pdf';
  blocks: boolean;
  reasons: string[];
  fileName?: string | null;
  /** resumo lido do PDF */
  summary?: PdfSummary;
  /** quantos valores o texto do PDF tem nos dias (movimentos + saldos) */
  values?: number;
  found?: number;
  missing?: number;
  missingLines?: Array<{ line: number; date: string; amount: number; memo: string }>;
  /** totais que quem leu disse ter visto no resumo (sem PDF) */
  declared?: { credits: number; debits: number } | null;
  /** soma das linhas deste rascunho */
  sums?: { credits: number; debits: number };
  /** partes do mesmo PDF (rascunhos vivos): somam juntas contra o resumo */
  group?: { draftIds: number[]; credits: number; debits: number };
}

const brl = (value: number | null | undefined) => (value === null || value === undefined ? '—' : Number(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const optionalMoney = (value: unknown) => (value === undefined || value === null || value === '' || !Number.isFinite(Number(value)) ? null : round(Math.abs(Number(value))));

/** Histórico sem acento, caixa e pontuação: o mesmo lançamento lido duas vezes dá o mesmo texto. */
const normMemo = (memo: string) => memo.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Extrato que não veio em OFX (PDF lido pelo assistente, ou linhas mandadas
 * pelo MCP). Vira um rascunho com a conferência aritmética (saldo inicial +
 * lançamentos = saldo final) e depois segue pela mesma conciliação do OFX:
 * mesmo motor, mesmas ações, mesma proteção contra lançar duas vezes. O
 * identificador de cada linha é sintético e estável, então reenviar o mesmo
 * extrato cai em "já conciliado".
 */
@Injectable()
export class StatementDraftService {
  constructor(private readonly prisma: PrismaService, private readonly treasury: TreasuryService, private readonly storage: PrivateStorageService) {}

  async create(actor: PayableActor, body: Body, extras: { source?: string; botId?: number | null } = {}) {
    const bankAccountId = toInt(body.bankAccountId) ?? fail('Escolha a conta bancária do extrato');
    await assertClassification(this.prisma, actor.companyId, { bankAccountId });
    const opening = Number(body.openingBalance);
    const closing = Number(body.closingBalance);
    if (body.openingBalance === undefined || body.openingBalance === null || !Number.isFinite(opening)) fail('Informe o saldo inicial do extrato (o saldo anterior ao primeiro lançamento)');
    if (body.closingBalance === undefined || body.closingBalance === null || !Number.isFinite(closing)) fail('Informe o saldo final do extrato');
    const raw: Body[] = Array.isArray(body.lines) ? body.lines : [];
    if (!raw.length) fail('Nenhum lançamento no extrato');
    if (raw.length > MAX_LINES) fail(`Extrato com mais de ${MAX_LINES} linhas: divida em partes`);

    const seen = new Map<string, number>();
    const lines: DraftLine[] = raw.map((item, index) => {
      const date = String(item.date ?? '').slice(0, 10);
      const amount = round(Number(item.amount));
      if (!isDay(date)) fail(`Linha ${index + 1}: data inválida (use AAAA-MM-DD)`);
      if (!Number.isFinite(amount) || amount === 0) fail(`Linha ${index + 1}: valor inválido (saída negativa, entrada positiva)`);
      const memo = String(item.memo ?? item.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      // dois lançamentos iguais no mesmo dia (duas tarifas, por exemplo) recebem ordens diferentes
      const base = `${date}|${amount.toFixed(2)}|${normMemo(memo)}`;
      const nth = (seen.get(base) ?? 0) + 1;
      seen.set(base, nth);
      const fitId = `x${createHash('sha1').update(`${base}|${nth}`).digest('hex').slice(0, 24)}`;
      const suggestion = this.cleanSuggestion(item.suggestion);
      return { fitId, date, amount, memo, type: amount < 0 ? 'DEBIT' : 'CREDIT', ...(suggestion ? { suggestion } : {}) };
    });

    // o PDF anexado na conversa: cada linha precisa estar no texto dele, pela data e pelo valor
    let pdfSha: string | null = null;
    let pdfCheck: PdfCheck;
    const declaredCredits = optionalMoney(body.totalCredits);
    const declaredDebits = optionalMoney(body.totalDebits);
    const declared = declaredCredits !== null && declaredDebits !== null ? { credits: declaredCredits, debits: declaredDebits } : null;
    if (body.pdfKey) {
      const pdfKey = String(body.pdfKey);
      if (!pdfKey.startsWith(`ai/${actor.companyId}/`) || pdfKey.includes('..')) fail('Anexo do extrato inválido');
      const buffer = await this.storage.get(pdfKey);
      pdfSha = createHash('sha256').update(buffer).digest('hex');
      let text = '';
      try { text = await pdfText(buffer); } catch { text = ''; }
      const parsed = parseStatementText(text);
      const found = matchLines(parsed, lines);
      lines.forEach((line, index) => { line.pdf = found[index]; });
      const missingLines = lines.map((line, index) => ({ line: index + 1, date: line.date, amount: line.amount, memo: line.memo })).filter((_, index) => !found[index]);
      pdfCheck = {
        source: 'pdf', status: 'nao_confere', blocks: true, reasons: [], fileName: body.pdfName ? String(body.pdfName).slice(0, 200) : null,
        summary: parsed.summary, values: parsed.values, found: lines.length - missingLines.length, missing: missingLines.length,
        missingLines: missingLines.slice(0, 300), declared, sums: sumLines(lines),
      };
    } else {
      pdfCheck = { source: 'none', status: 'sem_pdf', blocks: false, reasons: [], declared, sums: sumLines(lines) };
    }

    const dates = lines.map((line) => line.date).sort();
    const periodFrom = isDay(body.periodFrom) && body.periodFrom <= dates[0] ? body.periodFrom : dates[0];
    const periodTo = isDay(body.periodTo) && body.periodTo >= dates[dates.length - 1] ? body.periodTo : dates[dates.length - 1];
    const sum = lines.reduce((total, line) => total + line.amount, 0);
    const difference = round(round(opening) + sum - round(closing));
    const status = Math.abs(difference) < 0.01 ? 'rascunho' : 'nao_confere';

    const row = await this.prisma.financial_StatementDraft.create({
      data: {
        companyId: actor.companyId, bankAccountId, source: String(extras.source ?? body.source ?? 'pdf').slice(0, 10), status,
        fileName: body.fileName ? String(body.fileName).slice(0, 200) : null, periodFrom, periodTo,
        openingBalance: round(opening), closingBalance: round(closing), difference: Math.abs(difference) < 0.01 ? 0 : difference,
        lines: lines as unknown as Prisma.InputJsonValue, botId: extras.botId ?? null, createdByUserId: actor.userId || null,
        pdfCheck: pdfCheck as unknown as Prisma.InputJsonValue, pdfSha,
      },
    });
    await this.refreshPdfCheck(actor.companyId, row.id);
    return this.view(actor.companyId, row.id);
  }

  /**
   * Refaz a conferência com o PDF do rascunho e das outras partes do mesmo PDF
   * (mesmo sha, mesma conta, não descartadas): as partes somam juntas contra o
   * resumo do banco, então a chegada (ou o descarte) de uma parte muda as outras.
   */
  private async refreshPdfCheck(companyId: number, id: number) {
    const row = await this.prisma.financial_StatementDraft.findFirst({ where: { id, companyId }, select: { id: true, bankAccountId: true, pdfSha: true } });
    if (!row) return;
    const rows = await this.prisma.financial_StatementDraft.findMany({
      where: row.pdfSha ? { companyId, bankAccountId: row.bankAccountId, pdfSha: row.pdfSha, status: { not: 'descartado' } } : { id: row.id },
      orderBy: { periodFrom: 'asc' },
    });
    for (const draft of rows) {
      const check = this.evaluatePdf(draft, rows);
      await this.prisma.financial_StatementDraft.update({ where: { id: draft.id }, data: { pdfCheck: check as unknown as Prisma.InputJsonValue } });
    }
  }

  /** O veredito da conferência com o PDF para um rascunho, olhando as partes do mesmo PDF. */
  private evaluatePdf(draft: { id: number; lines: Prisma.JsonValue; pdfCheck: Prisma.JsonValue | null; openingBalance: Prisma.Decimal; closingBalance: Prisma.Decimal; periodFrom: string; periodTo: string },
    group: Array<{ id: number; lines: Prisma.JsonValue; openingBalance: Prisma.Decimal; closingBalance: Prisma.Decimal; periodFrom: string; periodTo: string }>): PdfCheck {
    const lines = draft.lines as unknown as DraftLine[];
    const own = (draft.pdfCheck as unknown as PdfCheck | null) ?? { source: 'none', status: 'sem_pdf', blocks: false, reasons: [], declared: null };
    const sums = sumLines(lines);
    const opening = Number(draft.openingBalance), closing = Number(draft.closingBalance);
    const reasons: string[] = [];
    if (own.source === 'pdf') {
      const parts = group.length ? group : [draft];
      const all = parts.flatMap((part) => part.lines as unknown as DraftLine[]);
      const groupSums = sumLines(all);
      const s = own.summary ?? { opening: null, closing: null, credits: null, debits: null };
      if (!own.values) reasons.push('Não achei movimentos no texto do PDF (PDF escaneado ou protegido?): peça o extrato em OFX');
      if (own.missing) reasons.push(`${own.missing} de ${lines.length} linha(s) não existem no PDF com essa data e esse valor`);
      const partsText = parts.length > 1 ? ` das ${parts.length} partes (rascunhos ${parts.map((part) => `#${part.id}`).join(', ')})` : '';
      if (s.credits !== null && s.debits !== null) {
        if (!sameMoney(groupSums.credits, s.credits) || !sameMoney(groupSums.debits, s.debits)) {
          reasons.push(`As linhas${partsText} somam ${brl(groupSums.credits)} de créditos e ${brl(groupSums.debits)} de débitos; o resumo do PDF diz ${brl(s.credits)} e ${brl(s.debits)}`);
        }
      } else if (s.opening === null || s.closing === null || (Math.abs(s.opening) < 0.01 && Math.abs(s.closing) < 0.01)) {
        // conta com resgate automático: começa e termina o dia em zero, então "saldo + linhas = saldo" fecha com qualquer coisa
        reasons.push('O PDF não traz o Total de Créditos e o Total de Débitos, e saldo zero no início e no fim não prova a soma (conta com resgate automático zera todo dia)');
      } else {
        const first = parts[0], last = parts[parts.length - 1];
        if (!sameMoney(Number(first.openingBalance), s.opening) || !sameMoney(Number(last.closingBalance), s.closing)) {
          reasons.push(`O PDF vai de ${brl(s.opening)} a ${brl(s.closing)}; o rascunho${partsText} diz ${brl(Number(first.openingBalance))} a ${brl(Number(last.closingBalance))}`);
        }
      }
      return {
        ...own, status: reasons.length ? 'nao_confere' : 'confere', blocks: reasons.length > 0, reasons, sums,
        group: { draftIds: parts.map((part) => part.id), credits: groupSums.credits, debits: groupSums.debits },
      };
    }
    // sem PDF: a conta da soma é a única prova, e saldo zerado nas duas pontas não prova nada
    if (Math.abs(opening) < 0.01 && Math.abs(closing) < 0.01) {
      if (!own.declared) reasons.push('Saldo zero no início e no fim não prova a soma (conta com resgate automático zera todo dia): informe o Total de Créditos e o Total de Débitos do resumo do banco, ou anexe o PDF');
      else if (!sameMoney(own.declared.credits, sums.credits) || !sameMoney(own.declared.debits, sums.debits)) {
        reasons.push(`As linhas somam ${brl(sums.credits)} de créditos e ${brl(sums.debits)} de débitos; o resumo informado diz ${brl(own.declared.credits)} e ${brl(own.declared.debits)}`);
      }
    }
    return { ...own, source: 'none', status: 'sem_pdf', blocks: reasons.length > 0, reasons, sums };
  }

  async list(companyId: number, query: Body) {
    const status = query.status ? String(query.status).split(',').filter(Boolean) : undefined;
    const rows = await this.prisma.financial_StatementDraft.findMany({
      where: { companyId, ...(status?.length ? { status: { in: status } } : { status: { not: 'descartado' } }), ...(toInt(query.bankAccountId) ? { bankAccountId: toInt(query.bankAccountId) } : {}) },
      orderBy: { id: 'desc' }, take: 50,
      select: { id: true, bankAccountId: true, source: true, status: true, fileName: true, periodFrom: true, periodTo: true, openingBalance: true, closingBalance: true, difference: true, createdAt: true, appliedAt: true, pdfCheck: true, bankAccount: { select: { name: true } } },
    });
    return rows.map(({ pdfCheck, ...row }) => {
      const pdf = pdfCheck as unknown as PdfCheck | null;
      return {
        ...row, openingBalance: Number(row.openingBalance), closingBalance: Number(row.closingBalance), difference: Number(row.difference), bankAccount: row.bankAccount.name,
        pdf: pdf ? { status: pdf.status, blocks: pdf.blocks, missing: pdf.missing ?? 0 } : null,
      };
    });
  }

  private async find(companyId: number, id: number) {
    const row = await this.prisma.financial_StatementDraft.findFirst({ where: { id, companyId }, include: { bankAccount: { select: { id: true, name: true } } } });
    if (!row) throw new NotFoundException('Extrato não encontrado');
    return row;
  }

  /** O rascunho com a mesma resposta da conciliação, mais a ação proposta para cada linha. */
  async view(companyId: number, id: number) {
    const row = await this.find(companyId, id);
    const lines = row.lines as unknown as DraftLine[];
    const preview = await this.treasury.previewLines(companyId, row.bankAccountId, lines, { amount: Number(row.closingBalance), date: row.periodTo });
    const byFit = new Map(lines.map((line) => [line.fitId, line]));
    const items = preview.items.map((item) => {
      const line = byFit.get(item.fitId);
      const suggestion = line?.suggestion;
      return { ...item, suggestion: suggestion ?? null, proposed: this.propose(item as Body, suggestion), pdf: line?.pdf === undefined ? null : line.pdf ? 'achada' : 'nao_achada' };
    });
    // rascunho antigo (de antes da conferência com o PDF): avaliado na hora, sem PDF
    const pdf = row.pdfCheck ? (row.pdfCheck as unknown as PdfCheck) : this.evaluatePdf(row, [row]);
    // outro extrato desta conta já lançado no mesmo período: sinal de mês importado duas vezes
    const overlaps = await this.prisma.financial_StatementDraft.findMany({
      where: { companyId, bankAccountId: row.bankAccountId, id: { not: row.id }, status: { in: ['lancado', 'parcial'] }, periodFrom: { lte: row.periodTo }, periodTo: { gte: row.periodFrom } },
      select: { id: true, status: true, source: true, fileName: true, periodFrom: true, periodTo: true }, orderBy: { id: 'desc' }, take: 5,
    });
    const credits = lines.filter((line) => line.amount > 0).reduce((total, line) => total + line.amount, 0);
    const debits = lines.filter((line) => line.amount < 0).reduce((total, line) => total + line.amount, 0);
    return {
      id: row.id, status: row.status, source: row.source, fileName: row.fileName, botId: row.botId,
      bankAccount: row.bankAccount, period: { from: row.periodFrom, to: row.periodTo },
      check: {
        opening: Number(row.openingBalance), closing: Number(row.closingBalance), credits: round(credits), debits: round(debits),
        difference: Number(row.difference), ok: Math.abs(Number(row.difference)) < 0.01,
        zeroBalances: Math.abs(Number(row.openingBalance)) < 0.01 && Math.abs(Number(row.closingBalance)) < 0.01,
      },
      pdf,
      // pode lançar: a soma confere e a conferência com o PDF não trava
      canApply: !['nao_confere', 'lancado', 'descartado'].includes(row.status) && !pdf.blocks,
      appliedAt: row.appliedAt, applyResult: row.applyResult,
      overlaps: overlaps.map((o) => ({ id: o.id, status: o.status, source: o.source, fileName: o.fileName, period: { from: o.periodFrom, to: o.periodTo } })),
      ...preview, items,
    };
  }

  /**
   * Ação que será aplicada se ninguém mudar nada. Ordem: a sugestão (do
   * assistente ou da pessoa); repetição de outro extrato = ignorar; o par
   * encontrado; transferência entre contas da empresa (Asaas, outro CNPJ do
   * grupo); a regra aprendida; senão criar, já com o favorecido do histórico.
   */
  private propose(item: Body, suggestion?: LineSuggestion) {
    if (item.status === 'conciliado' || item.status === 'antes_inicio') return null;
    const candidates: Body[] = item.candidates ?? [];
    const fromCandidate = (c: Body) => ({
      action: c.mode, type: c.type, targetId: c.id,
      ...(c.ids?.length ? { targetIds: c.ids } : {}), ...(c.retentions?.length ? { retentions: c.retentions } : {}),
    });
    const party = item.party as { kind: string; id: number } | undefined;
    const partyIds = party ? { [party.kind === 'supplier' ? 'supplierId' : party.kind === 'customer' ? 'customerId' : 'employeeId']: party.id } : {};
    const hasParty = (p: Body) => !!(p.supplierId || p.customerId || p.employeeId);
    if (suggestion?.action) {
      if ((suggestion.action === 'baixar' || suggestion.action === 'vincular') && suggestion.targetId && !suggestion.targetIds) {
        const match = candidates.find((c) => c.id === suggestion.targetId && (!suggestion.type || c.type === suggestion.type));
        if (match) return { ...fromCandidate(match), ...suggestion, ...(match.ids?.length ? { targetIds: match.ids } : {}) };
      }
      if (suggestion.action === 'criar' && !hasParty(suggestion)) return { ...suggestion, ...partyIds };
      return suggestion;
    }
    // o mesmo movimento já entrou por outro extrato: só lança se alguém decidir que é outro
    if (item.status === 'repetido') return { action: 'ignorar' as const };
    // várias contas com juros/desconto possíveis: não escolhe sozinho
    if (item.ambiguous) return { action: 'ignorar' as const };
    if (candidates[0]) return fromCandidate(candidates[0]);
    if (item.transfer) return { action: 'transferir' as const, otherBankAccountId: item.transfer.otherBankAccountId };
    const rule = item.rule as Body | undefined;
    if (rule) {
      const fromRule: Body = { action: rule.action };
      for (const key of ['chartAccountId', 'costCenterId', 'supplierId', 'customerId', 'employeeId', 'otherBankAccountId', 'description']) if (rule[key]) fromRule[key] = rule[key];
      if (party) { delete fromRule.supplierId; delete fromRule.customerId; delete fromRule.employeeId; Object.assign(fromRule, partyIds); }
      return fromRule;
    }
    return { action: 'criar' as const, ...partyIds };
  }

  /** Guarda as sugestões (categoria, fornecedor, ação) de uma ou mais linhas. */
  async suggest(actor: PayableActor, id: number, body: Body) {
    const row = await this.find(actor.companyId, id);
    if (['lancado', 'descartado'].includes(row.status)) fail('Este extrato já foi lançado ou descartado');
    const lines = row.lines as unknown as DraftLine[];
    const changes: Body[] = Array.isArray(body.items) ? body.items : [];
    if (!changes.length) fail('Nenhuma sugestão');
    let changed = 0;
    for (const change of changes) {
      const line = change.fitId ? lines.find((item) => item.fitId === change.fitId) : lines[Number(change.index)];
      if (!line) continue;
      const suggestion = this.cleanSuggestion(change);
      if (!suggestion) continue;
      await assertClassification(this.prisma, actor.companyId, { chartAccountId: suggestion.chartAccountId ?? null, costCenterId: suggestion.costCenterId ?? null });
      line.suggestion = { ...(line.suggestion ?? {}), ...suggestion };
      changed++;
    }
    await this.prisma.financial_StatementDraft.update({ where: { id: row.id }, data: { lines: lines as unknown as Prisma.InputJsonValue } });
    return { changed, draft: await this.view(actor.companyId, id) };
  }

  private cleanSuggestion(input: unknown): LineSuggestion | null {
    if (!input || typeof input !== 'object') return null;
    const raw = input as Body;
    const out: LineSuggestion = {};
    if (ACTIONS.includes(raw.action)) out.action = raw.action;
    if (raw.type === 'payable' || raw.type === 'receivable') out.type = raw.type;
    for (const key of ['targetId', 'chartAccountId', 'costCenterId', 'supplierId', 'customerId', 'employeeId', 'otherBankAccountId'] as const) {
      const value = toInt(raw[key]);
      if (value) out[key] = value;
    }
    if (Array.isArray(raw.targetIds)) {
      const ids = [...new Set((raw.targetIds as unknown[]).map(toInt).filter((n): n is number => !!n))].slice(0, 20);
      if (ids.length) { out.targetIds = ids; out.targetId ??= ids[0]; }
    }
    if (raw.description) out.description = String(raw.description).slice(0, 255);
    if (raw.paymentMethod) out.paymentMethod = String(raw.paymentMethod).slice(0, 20);
    return Object.keys(out).length ? out : null;
  }

  /**
   * Lança o rascunho pela conciliação. Sem `items` no corpo, usa a ação
   * proposta de cada linha; a tela manda `items` quando a pessoa ajustou.
   * Extrato cuja soma não confere não é lançado.
   */
  async apply(actor: PayableActor, id: number, body: Body = {}) {
    const row = await this.find(actor.companyId, id);
    if (row.status === 'nao_confere') fail(`A soma do extrato não confere (diferença de ${Number(row.difference).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}): corrija a leitura antes de lançar`);
    if (row.status === 'lancado') fail('Este extrato já foi lançado');
    if (row.status === 'descartado') fail('Este extrato foi descartado');
    const draft = await this.view(actor.companyId, id);
    if (draft.pdf.blocks) fail(`A conferência com o PDF não passou: ${draft.pdf.reasons.join('; ')}. Nada foi lançado`);
    const fits = new Set(draft.items.map((item) => item.fitId));
    let items: Body[];
    if (Array.isArray(body.items)) {
      items = body.items.filter((item: Body) => fits.has(String(item.fitId)));
    } else {
      items = draft.items.filter((item) => item.proposed).map((item) => ({ ...item.proposed, fitId: item.fitId, date: item.date, amount: item.amount, memo: item.memo }));
    }
    const pending = items.filter((item) => item.action && item.action !== 'ignorar');
    if (!pending.length) fail('Nada para lançar: as linhas já estão conciliadas ou foram ignoradas');
    const result = await this.treasury.apply(actor, { bankAccountId: row.bankAccountId, items });
    const ignored = new Set(items.filter((item) => item.action === 'ignorar').map((item) => String(item.fitId)));
    const remaining = (await this.view(actor.companyId, id)).items.filter((item) => item.status !== 'conciliado' && item.status !== 'antes_inicio' && !ignored.has(item.fitId)).length;
    const status = result.errors.length || remaining ? 'parcial' : 'lancado';
    await this.prisma.financial_StatementDraft.update({
      where: { id: row.id },
      data: { status, appliedAt: new Date(), applyResult: { applied: result.applied, errors: result.errors.slice(0, 50) } as unknown as Prisma.InputJsonValue },
    });
    return { ...result, status, remaining };
  }

  /** Fechamento do período deste extrato (contas vencidas que não apareceram e baixas fora do extrato). */
  async closing(companyId: number, id: number) {
    const row = await this.find(companyId, id);
    return { draftId: row.id, ...(await this.treasury.closing(companyId, row.bankAccountId, row.periodFrom, row.periodTo, Number(row.closingBalance))) };
  }

  async discard(actor: PayableActor, id: number) {
    const row = await this.find(actor.companyId, id);
    if (row.status === 'lancado') fail('Extrato já lançado: estorne pela conciliação, linha a linha');
    await this.prisma.financial_StatementDraft.update({ where: { id: row.id }, data: { status: 'descartado' } });
    // as outras partes do mesmo PDF somam sem esta
    if (row.pdfSha) {
      const other = await this.prisma.financial_StatementDraft.findFirst({ where: { companyId: actor.companyId, bankAccountId: row.bankAccountId, pdfSha: row.pdfSha, status: { not: 'descartado' } }, select: { id: true } });
      if (other) await this.refreshPdfCheck(actor.companyId, other.id);
    }
    return { id: row.id, status: 'descartado' };
  }
}
