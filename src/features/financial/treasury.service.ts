import { Prisma } from '@prisma/client';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { FinancialrecordsService } from 'src/features/gateway/financialrecords/service';
import { PrismaService } from 'src/prisma/prisma.service';
import { BalanceService } from './balance.service';
import { assertClassification } from './classification';
import { RetentionService, ratesOf } from './retention.service';
import { Query, day, dayStart, plusDays, round, todayBr } from './ledger.filters';
import { PayableActor, PayableService } from './payable.service';
import { normalizePayable, payableDay, payableMoney } from './payable.rules';
import { ASAAS_CNPJ, MemoDocs, memoDocs, pixIn, ruleKey, subsetSum } from './statement-match';

type Body = Record<string, any>;
const fail = (message: string): never => { throw new BadRequestException(message); };
const blank = (value: unknown) => value === undefined || value === null || value === '';
const OPEN_RECEIVABLE = ['waiting', 'overdue', 'processing'] as const;

export interface StatementLine { fitId: string; date: string; amount: number; memo: string; type: string }

/** Lê um extrato OFX (SGML 1.x ou XML 2.x). Só o que importa: data, valor, identificador e histórico. */
export function parseOfx(content: string): { lines: StatementLine[]; bankId: string | null; accountId: string | null; ledger: { amount: number; date: string } | null } {
  const text = content.replace(/\r/g, '');
  if (!/<OFX>/i.test(text)) fail('Arquivo não parece ser um extrato OFX');
  const tag = (block: string, name: string) => {
    const match = new RegExp(`<${name}>([^<\\n]*)`, 'i').exec(block);
    return match ? match[1].trim() : '';
  };
  const lines: StatementLine[] = [];
  const blocks = text.split(/<STMTTRN>/i).slice(1);
  for (const raw of blocks) {
    const block = raw.split(/<\/STMTTRN>/i)[0];
    const posted = tag(block, 'DTPOSTED');
    const amountText = tag(block, 'TRNAMT').replace(',', '.');
    const amount = Number(amountText);
    if (!/^\d{8}/.test(posted) || !Number.isFinite(amount) || amount === 0) continue;
    const date = `${posted.slice(0, 4)}-${posted.slice(4, 6)}-${posted.slice(6, 8)}`;
    const memo = [tag(block, 'NAME'), tag(block, 'MEMO')].filter(Boolean).join(' · ').slice(0, 200);
    const fitId = (tag(block, 'FITID') || `${date}:${amount}:${memo}`).slice(0, 60);
    lines.push({ fitId, date, amount: round(amount), memo, type: tag(block, 'TRNTYPE') });
  }
  // saldo final informado pelo banco (LEDGERBAL): valor e data a que se refere
  const ledgerBlock = /<LEDGERBAL>([\s\S]*?)(<\/LEDGERBAL>|<AVAILBAL>|<\/STMTRS>|$)/i.exec(text)?.[1] ?? '';
  const ledgerAmount = Number(tag(ledgerBlock, 'BALAMT').replace(',', '.'));
  const ledgerDate = tag(ledgerBlock, 'DTASOF');
  const ledger = ledgerBlock && tag(ledgerBlock, 'BALAMT') !== '' && Number.isFinite(ledgerAmount) && /^\d{8}/.test(ledgerDate)
    ? { amount: round(ledgerAmount), date: `${ledgerDate.slice(0, 4)}-${ledgerDate.slice(4, 6)}-${ledgerDate.slice(6, 8)}` }
    : null;
  return { lines, bankId: tag(text, 'BANKID') || null, accountId: tag(text, 'ACCTID') || null, ledger };
}

/** Folga de data para achar o mesmo movimento lançado por outro extrato (fim de semana, data do PDF × do OFX). */
const DUPLICATE_DAYS = 3;
/** Pago depois do vencimento com até 10% a mais: juros e multa. */
const INTEREST_TOLERANCE = 0.1;
/** Pago com até 5% a menos: desconto (só quando o favorecido do extrato é o mesmo da conta). */
const DISCOUNT_TOLERANCE = 0.05;
const daysBetween = (a: string, b: string) => Math.abs((new Date(`${a}T12:00:00Z`).getTime() - new Date(`${b}T12:00:00Z`).getTime()) / 86400000);

/**
 * Tesouraria: transferências entre contas e conciliação do extrato bancário.
 * A conciliação casa cada linha do OFX com uma conta já lançada (mesmo valor,
 * data próxima); o que casar é baixado com a data do extrato, e o que não
 * tiver par pode virar conta a pagar já paga. Cada linha guarda o FITID, então
 * importar o mesmo extrato de novo não baixa nada duas vezes.
 */
@Injectable()
export class TreasuryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payables: PayableService,
    private readonly receivables: FinancialrecordsService,
    private readonly balance: BalanceService,
    private readonly retentions: RetentionService,
  ) {}

  // ------------------------------------------------------------ transferências

  async transfers(companyId: number, query: Query) {
    const from = day(query.from, 'Data inicial');
    const to = day(query.to, 'Data final');
    return this.prisma.financial_Transfer.findMany({
      where: {
        companyId, ...(query.inactive === 'true' ? {} : { inactiveAt: null }),
        ...(from || to ? { date: { ...(from ? { gte: dayStart(from) } : {}), ...(to ? { lt: dayStart(plusDays(to, 1)) } : {}) } } : {}),
      },
      include: { fromBankAccount: { select: { id: true, name: true, entityId: true } }, toBankAccount: { select: { id: true, name: true, entityId: true } } },
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
      take: 300,
    }).then((rows) => rows.map((t) => ({
      ...t,
      // contas de CNPJs diferentes: é um empréstimo entre empresas do grupo (mútuo), não só uma troca de conta
      betweenEntities: !!t.fromBankAccount.entityId && !!t.toBankAccount.entityId && t.fromBankAccount.entityId !== t.toBankAccount.entityId,
    })));
  }

  async createTransfer(actor: PayableActor, body: Body, statementRef?: string) {
    const fromId = Number(body.fromBankAccountId), toId = Number(body.toBankAccountId);
    if (!fromId || !toId) fail('Informe a conta de origem e a de destino');
    if (fromId === toId) fail('A conta de origem e a de destino precisam ser diferentes');
    await assertClassification(this.prisma, actor.companyId, { bankAccountId: fromId });
    await assertClassification(this.prisma, actor.companyId, { bankAccountId: toId });
    const value = payableMoney(body.value, 'Valor', 'value', fail);
    const date = payableDay(blank(body.date) ? todayBr() : body.date, 'Data', 'date', fail);
    if (date.toISOString().slice(0, 10) > todayBr()) fail('A data da transferência não pode ser futura');
    return this.prisma.financial_Transfer.create({
      data: {
        companyId: actor.companyId, fromBankAccountId: fromId, toBankAccountId: toId, value, date,
        description: String(body.description ?? '').trim().slice(0, 255) || null, statementRef: statementRef ?? null, createdByUserId: actor.userId || null,
      },
    });
  }

  async archiveTransfer(actor: PayableActor, id: number) {
    const row = await this.prisma.financial_Transfer.findFirst({ where: { id, companyId: actor.companyId } });
    if (!row) throw new NotFoundException('Transferência não encontrada');
    if (row.inactiveAt) throw new ConflictException('Transferência já desfeita');
    return this.prisma.financial_Transfer.update({ where: { id }, data: { inactiveAt: new Date() } });
  }

  // ------------------------------------------------------------ conciliação

  private ref(bankAccountId: number, fitId: string) { return `${bankAccountId}:${fitId}`.slice(0, 80); }

  /**
   * Lançamentos desta conta que já foram conciliados por linhas que NÃO estão
   * neste extrato. Servem para pegar o mesmo movimento entrando duas vezes com
   * identificadores diferentes: o mês importado em OFX e depois lido do PDF, ou
   * o PDF relido com o histórico escrito de outro jeito.
   */
  private async conciliatedElsewhere(companyId: number, bankAccountId: number, refs: string[], from: Date, to: Date) {
    const elsewhere = { not: null, notIn: refs };
    const [payables, records, transfers, banks] = await Promise.all([
      this.prisma.financial_Payable.findMany({
        where: { companyId, status: 'paga', inactiveAt: null, bankAccountId, statementRef: elsewhere, paidAt: { gte: from, lt: to } },
        select: { id: true, description: true, paidValue: true, paidAt: true, supplier: { select: { name: true } } },
      }),
      this.prisma.financialRecords.findMany({
        where: { companyId, status: 'received', inactiveAt: null, bankAccountId, statementRef: elsewhere, paidAt: { gte: from, lt: to } },
        select: { id: true, description: true, receivedValue: true, netValue: true, value: true, paidAt: true, customer: { select: { name: true } }, trainee: { select: { name: true } } },
      }),
      this.prisma.financial_Transfer.findMany({
        where: { companyId, inactiveAt: null, statementRef: elsewhere, date: { gte: from, lt: to }, OR: [{ fromBankAccountId: bankAccountId }, { toBankAccountId: bankAccountId }] },
        select: { id: true, description: true, value: true, date: true, statementRef: true, fromBankAccountId: true, toBankAccountId: true },
      }),
      this.prisma.financial_BankAccount.findMany({ where: { companyId }, select: { id: true, name: true } }),
    ]);
    const bankName = new Map(banks.map((b) => [b.id, b.name]));
    type Other = { key: string; type: 'payable' | 'receivable' | 'transfer'; id: number; label: string; who: string; value: number; date: string; sign: number; how: string };
    const out: Other[] = [];
    for (const p of payables) out.push({ key: `p${p.id}`, type: 'payable', id: p.id, label: p.description, who: p.supplier?.name ?? '', value: Number(p.paidValue ?? 0), date: p.paidAt!.toISOString().slice(0, 10), sign: -1, how: 'conta a pagar já conciliada por outro extrato' });
    for (const r of records) out.push({ key: `r${r.id}`, type: 'receivable', id: r.id, label: r.description ?? 'Conta a receber', who: r.customer?.name ?? r.trainee?.name ?? '', value: Number(r.receivedValue ?? r.netValue ?? r.value ?? 0), date: r.paidAt!.toISOString().slice(0, 10), sign: 1, how: 'conta a receber já conciliada por outro extrato' });
    for (const t of transfers) {
      const outgoing = t.fromBankAccountId === bankAccountId;
      const other = outgoing ? t.toBankAccountId : t.fromBankAccountId;
      // conciliada pelo extrato da outra conta: o movimento já existe, aqui não se lança de novo
      const otherSide = !String(t.statementRef).startsWith(`${bankAccountId}:`);
      out.push({
        key: `t${t.id}`, type: 'transfer', id: t.id, label: t.description || `Transferência ${outgoing ? 'para' : 'de'} ${bankName.get(other) ?? 'outra conta'}`, who: bankName.get(other) ?? '',
        value: Number(t.value), date: t.date.toISOString().slice(0, 10), sign: outgoing ? -1 : 1,
        how: otherSide ? `transferência já lançada pelo extrato de ${bankName.get(other) ?? 'outra conta'}` : 'transferência já conciliada por outro extrato',
      });
    }
    return out;
  }

  /**
   * Quem é o favorecido de cada linha, pelo que o histórico traz: CNPJ/CPF
   * completo, CPF mascarado pelo banco (***.123.456-**) ou a chave PIX
   * cadastrada. E as linhas que são dinheiro da própria empresa mudando de
   * conta: repasse do Asaas ou outra conta de um CNPJ do grupo.
   */
  private async partiesOf(companyId: number, bankAccountId: number, docs: MemoDocs[]) {
    const full = [...new Set(docs.flatMap((d) => d.full))];
    const masked = docs.some((d) => d.masked.length);
    const [suppliers, customers, employees, entities, banks] = await Promise.all([
      this.prisma.financial_Supplier.findMany({
        where: { companyId, inactiveAt: null, OR: [{ document: { not: null } }, { pixKey: { not: null } }] },
        select: { id: true, name: true, document: true, pixKey: true }, take: 5000,
      }),
      full.length ? this.prisma.customer.findMany({ where: { companyId, inactiveAt: null, cnpj: { in: full } }, select: { id: true, name: true, cnpj: true } }) : Promise.resolve([]),
      full.length || masked ? this.prisma.hr_Employee.findMany({ where: { companyId, inactiveAt: null, cpf: { not: null } }, select: { id: true, name: true, cpf: true } }) : Promise.resolve([]),
      this.prisma.company_Entity.findMany({ where: { companyId }, select: { id: true, cnpj: true } }),
      this.prisma.financial_BankAccount.findMany({ where: { companyId, inactiveAt: null }, select: { id: true, name: true, type: true, gateway: true, entityId: true, holderDocument: true } }),
    ]);
    const here = banks.find((b) => b.id === bankAccountId);
    const ownDocs = new Set(entities.map((e) => e.cnpj));
    type Party = { kind: 'supplier' | 'customer' | 'employee'; id: number; name: string; how: string };
    const byLine = (index: number, amount: number): Party | null => {
      const d = docs[index];
      if (!d) return null;
      const found = new Map<string, Party>();
      const add = (p: Party) => { if (!found.has(`${p.kind}${p.id}`)) found.set(`${p.kind}${p.id}`, p); };
      for (const doc of d.full) {
        if (ownDocs.has(doc)) continue;
        const how = doc.length === 14 ? 'CNPJ no histórico' : 'CPF no histórico';
        for (const s of suppliers) if (s.document === doc) add({ kind: 'supplier', id: s.id, name: s.name, how });
        for (const c of customers) if (c.cnpj === doc) add({ kind: 'customer', id: c.id, name: c.name, how });
        for (const e of employees) if (e.cpf === doc) add({ kind: 'employee', id: e.id, name: e.name, how });
      }
      for (const mid of d.masked) {
        for (const e of employees) if (e.cpf && e.cpf.slice(3, 9) === mid) add({ kind: 'employee', id: e.id, name: e.name, how: 'CPF mascarado no histórico' });
        for (const s of suppliers) if (s.document?.length === 11 && s.document.slice(3, 9) === mid) add({ kind: 'supplier', id: s.id, name: s.name, how: 'CPF mascarado no histórico' });
      }
      if (!found.size) for (const s of suppliers) if (pixIn(s.pixKey, d)) add({ kind: 'supplier', id: s.id, name: s.name, how: 'chave PIX no histórico' });
      let list = [...found.values()];
      // saída é de fornecedor ou funcionário; entrada, de cliente
      if (list.length > 1) list = list.filter((p) => (amount < 0 ? p.kind !== 'customer' : p.kind === 'customer'));
      return list.length === 1 ? list[0] : null;
    };
    const transfer = (index: number, amount: number): { otherBankAccountId: number; name: string; reason: string } | null => {
      const d = docs[index];
      if (!d) return null;
      if (d.full.includes(ASAAS_CNPJ) || /\basaas\b/.test(d.text)) {
        const gateways = banks.filter((b) => b.id !== bankAccountId && b.type === 'gateway' && b.gateway === 'asaas');
        const pick = gateways.find((b) => b.entityId && b.entityId === here?.entityId) ?? (gateways.length === 1 ? gateways[0] : null);
        if (pick) return { otherBankAccountId: pick.id, name: pick.name, reason: amount > 0 ? 'repasse do saldo do Asaas' : 'envio para o Asaas' };
      }
      for (const doc of d.full) {
        const entity = entities.find((e) => e.cnpj === doc);
        const options = banks.filter((b) => b.id !== bankAccountId && b.type !== 'gateway' && (b.holderDocument?.replace(/\D/g, '') === doc || (!!entity && b.entityId === entity.id)));
        if (options.length === 1) return { otherBankAccountId: options[0].id, name: options[0].name, reason: 'conta da própria empresa' };
      }
      return null;
    };
    return { byLine, transfer };
  }

  /**
   * Quanto de imposto o cliente deve reter em cada conta a receber ainda sem
   * retenção informada: pela nota autorizada ligada a ela (ISS retido e
   * retenções federais) ou, sem nota, pelas alíquotas do contrato.
   */
  private async retentionHints(companyId: number, receivables: Array<{ id: number; value: Prisma.Decimal | null; netValue: Prisma.Decimal | null; contractId: number | null; _count: { retentions: number } }>) {
    const out = new Map<number, { total: number; list: Array<{ tax: string; value: number }> }>();
    const pending = receivables.filter((r) => !r._count.retentions && r.netValue === null && Number(r.value ?? 0) > 0);
    if (!pending.length) return out;
    const links = await this.prisma.fiscal_InvoiceLink.findMany({
      where: { financialRecordId: { in: pending.map((r) => r.id) }, invoice: { companyId, status: 'autorizada' } },
      select: { financialRecordId: true, amount: true, invoice: { select: { grossValue: true, issWithheld: true, issValue: true, federalRetentions: true } } },
    });
    const contracts = await this.prisma.commercial_Contract.findMany({
      where: { id: { in: [...new Set(pending.map((r) => r.contractId).filter((id): id is number => !!id))] } }, select: { id: true, retentionRates: true },
    });
    const FEDERAL: Record<string, string> = { inss: 'inss', ir: 'ir', irrf: 'ir', csll: 'csll', pis: 'pis', cofins: 'cofins' };
    for (const r of pending) {
      const list: Array<{ tax: string; value: number }> = [];
      const link = links.find((l) => l.financialRecordId === r.id);
      if (link) {
        const gross = Number(link.invoice.grossValue);
        const share = gross > 0 ? Math.min(1, Number(link.amount) / gross) : 1;
        if (link.invoice.issWithheld && Number(link.invoice.issValue) > 0) list.push({ tax: 'iss', value: round(Number(link.invoice.issValue) * share) });
        const federal = (link.invoice.federalRetentions ?? {}) as Record<string, unknown>;
        for (const [key, raw] of Object.entries(federal)) {
          const tax = FEDERAL[key.toLowerCase()];
          const value = round(Number(raw) * share);
          if (tax && value > 0 && !list.some((x) => x.tax === tax)) list.push({ tax, value });
        }
      } else if (r.contractId) {
        const rates = ratesOf(contracts.find((c) => c.id === r.contractId)?.retentionRates);
        for (const [tax, rate] of Object.entries(rates)) list.push({ tax, value: round((Number(r.value ?? 0) * Number(rate)) / 100) });
      }
      const total = round(list.reduce((sum, x) => sum + x.value, 0));
      if (total > 0) out.set(r.id, { total, list });
    }
    return out;
  }

  /** Regras aprendidas do extrato, para propor a mesma classificação ao mesmo histórico. */
  private async rulesOf(companyId: number) {
    const rows = await this.prisma.financial_StatementRule.findMany({ where: { companyId, inactiveAt: null } });
    const map = new Map(rows.map((r) => [`${r.direction}:${r.key}`, r]));
    return {
      match: (memo: string, amount: number) => {
        const key = ruleKey(memo);
        const rule = key ? map.get(`${amount < 0 ? 'out' : 'in'}:${key}`) : undefined;
        if (!rule) return null;
        return {
          id: rule.id, action: rule.action, source: rule.source, hits: rule.hits, description: rule.description,
          chartAccountId: rule.chartAccountId, costCenterId: rule.costCenterId, supplierId: rule.supplierId, customerId: rule.customerId,
          employeeId: rule.employeeId, otherBankAccountId: rule.otherBankAccountId,
        };
      },
    };
  }

  /**
   * Aprende com o que foi lançado: o histórico (sem números) passa a propor a
   * mesma classificação. A última escolha vale, então uma correção substitui a regra.
   */
  async learnRule(companyId: number, userId: number | null, item: Body) {
    const memo = String(item.memo ?? '');
    const key = ruleKey(memo);
    if (!key) return;
    const action = String(item.action);
    const ids = (field: string) => (Number(item[field]) > 0 ? Number(item[field]) : null);
    const data = {
      action, example: memo.slice(0, 200), description: item.description && item.description !== memo ? String(item.description).slice(0, 255) : null,
      chartAccountId: ids('chartAccountId'), costCenterId: ids('costCenterId'), supplierId: ids('supplierId'), customerId: ids('customerId'),
      employeeId: ids('employeeId'), otherBankAccountId: ids('otherBankAccountId'),
    };
    if (action === 'criar' && !data.chartAccountId && !data.supplierId && !data.customerId && !data.employeeId) return;
    if (action === 'transferir' && !data.otherBankAccountId) return;
    const direction = Number(item.amount) < 0 ? 'out' : 'in';
    await this.prisma.financial_StatementRule.upsert({
      where: { companyId_key_direction: { companyId, key, direction } },
      create: { companyId, key, direction, ...data, source: 'aprendida', hits: 1, lastUsedAt: new Date(), createdByUserId: userId },
      update: { ...data, hits: { increment: 1 }, lastUsedAt: new Date(), inactiveAt: null },
    }).catch(() => undefined);
  }

  // ------------------------------------------------------------ regras do extrato

  async rules(companyId: number, query: Query) {
    const q = String(query.q ?? '').trim();
    const rows = await this.prisma.financial_StatementRule.findMany({
      where: { companyId, inactiveAt: null, ...(q ? { OR: [{ key: { contains: q.toLowerCase() } }, { example: { contains: q, mode: 'insensitive' } }] } : {}) },
      orderBy: [{ lastUsedAt: 'desc' }, { id: 'desc' }], take: 300,
    });
    const ids = (field: 'chartAccountId' | 'supplierId' | 'customerId' | 'employeeId' | 'otherBankAccountId' | 'costCenterId') => [...new Set(rows.map((r) => r[field]).filter((n): n is number => !!n))];
    const [accounts, suppliers, customers, employees, banks, centers] = await Promise.all([
      this.prisma.financial_ChartAccount.findMany({ where: { id: { in: ids('chartAccountId') }, companyId }, select: { id: true, code: true, name: true } }),
      this.prisma.financial_Supplier.findMany({ where: { id: { in: ids('supplierId') }, companyId }, select: { id: true, name: true } }),
      this.prisma.customer.findMany({ where: { id: { in: ids('customerId') }, companyId }, select: { id: true, name: true } }),
      this.prisma.hr_Employee.findMany({ where: { id: { in: ids('employeeId') }, companyId }, select: { id: true, name: true } }),
      this.prisma.financial_BankAccount.findMany({ where: { id: { in: ids('otherBankAccountId') }, companyId }, select: { id: true, name: true } }),
      this.prisma.financial_CostCenter.findMany({ where: { id: { in: ids('costCenterId') }, companyId }, select: { id: true, name: true } }),
    ]);
    const name = <T extends { id: number; name: string }>(list: T[], id: number | null) => (id ? list.find((x) => x.id === id)?.name ?? null : null);
    return rows.map((r) => ({
      id: r.id, key: r.key, direction: r.direction, action: r.action, example: r.example, description: r.description, source: r.source, hits: r.hits, lastUsedAt: r.lastUsedAt,
      chartAccountId: r.chartAccountId, chartAccount: (() => { const a = accounts.find((x) => x.id === r.chartAccountId); return a ? `${a.code} ${a.name}` : null; })(),
      costCenterId: r.costCenterId, costCenter: name(centers, r.costCenterId),
      supplierId: r.supplierId, supplier: name(suppliers, r.supplierId), customerId: r.customerId, customer: name(customers, r.customerId),
      employeeId: r.employeeId, employee: name(employees, r.employeeId), otherBankAccountId: r.otherBankAccountId, otherBankAccount: name(banks, r.otherBankAccountId),
    }));
  }

  /** Salva uma regra à mão (pela pessoa ou pelo assistente) a partir de um histórico de exemplo. */
  async saveRule(actor: PayableActor, body: Body) {
    const example = String(body.example ?? body.memo ?? '').trim();
    const key = ruleKey(example);
    if (!key) fail('Esse histórico é genérico demais para virar regra (ex.: só "PIX RECEBIDO"): use um que tenha o nome de quem pagou ou recebeu');
    const direction = body.direction === 'in' ? 'in' : body.direction === 'out' ? 'out' : fail('Diga se a regra é de saída (out) ou de entrada (in)');
    const action = ['criar', 'transferir', 'ignorar'].includes(String(body.action)) ? String(body.action) : 'criar';
    const id = (field: string) => (Number(body[field]) > 0 ? Number(body[field]) : null);
    const data = {
      action, example: example.slice(0, 200), description: body.description ? String(body.description).slice(0, 255) : null,
      chartAccountId: id('chartAccountId'), costCenterId: id('costCenterId'), supplierId: id('supplierId'), customerId: id('customerId'),
      employeeId: id('employeeId'), otherBankAccountId: id('otherBankAccountId'),
    };
    await assertClassification(this.prisma, actor.companyId, { chartAccountId: data.chartAccountId, costCenterId: data.costCenterId, ...(data.otherBankAccountId ? { bankAccountId: data.otherBankAccountId } : {}) });
    if (data.chartAccountId) {
      const account = await this.prisma.financial_ChartAccount.findFirst({ where: { id: data.chartAccountId, companyId: actor.companyId }, select: { nature: true } });
      if (account && account.nature !== (direction === 'out' ? 'despesa' : 'receita')) fail(direction === 'out' ? 'Saída usa conta de despesa' : 'Entrada usa conta de receita');
    }
    if (action === 'transferir' && !data.otherBankAccountId) fail('Transferência precisa da outra conta');
    if (data.supplierId && !(await this.prisma.financial_Supplier.count({ where: { id: data.supplierId, companyId: actor.companyId } }))) fail('Fornecedor não encontrado');
    if (data.customerId && !(await this.prisma.customer.count({ where: { id: data.customerId, companyId: actor.companyId } }))) fail('Cliente não encontrado');
    if (data.employeeId && !(await this.prisma.hr_Employee.count({ where: { id: data.employeeId, companyId: actor.companyId } }))) fail('Funcionário não encontrado');
    const row = await this.prisma.financial_StatementRule.upsert({
      where: { companyId_key_direction: { companyId: actor.companyId, key: key!, direction } },
      create: { companyId: actor.companyId, key: key!, direction, ...data, source: 'manual', createdByUserId: actor.userId || null },
      update: { ...data, source: 'manual', inactiveAt: null },
    });
    return (await this.rules(actor.companyId, {})).find((r) => r.id === row.id);
  }

  async archiveRule(actor: PayableActor, id: number) {
    const { count } = await this.prisma.financial_StatementRule.updateMany({ where: { id, companyId: actor.companyId, inactiveAt: null }, data: { inactiveAt: new Date() } });
    if (!count) throw new NotFoundException('Regra não encontrada');
    return { id, removed: true };
  }

  /**
   * Fechamento do período de um extrato: o que venceu e não apareceu (conta
   * esquecida, cliente que não pagou) e o que está baixado nesta conta sem
   * estar no extrato (baixa na conta errada, lançamento duplicado ou extrato
   * incompleto). Mais o saldo do sistema no último dia.
   */
  async closing(companyId: number, bankAccountIdRaw: unknown, fromRaw: unknown, toRaw: unknown, statementClosing: number | null = null) {
    const bankAccountId = Number(bankAccountIdRaw);
    if (!bankAccountId) fail('Escolha a conta bancária');
    await assertClassification(this.prisma, companyId, { bankAccountId });
    const from = day(fromRaw, 'Data inicial') ?? fail('Informe a data inicial');
    const to = day(toRaw, 'Data final') ?? fail('Informe a data final');
    const range = { gte: dayStart(from), lt: dayStart(plusDays(to, 1)) };
    const [bank, openPayables, openReceivables, paidPayables, receivedRecords] = await Promise.all([
      this.prisma.financial_BankAccount.findFirst({ where: { id: bankAccountId, companyId }, select: { entityId: true, isDefault: true } }),
      this.prisma.financial_Payable.findMany({
        where: { companyId, status: 'aberta', inactiveAt: null, dueDate: range },
        select: { id: true, description: true, value: true, dueDate: true, entityId: true, supplier: { select: { name: true } }, employee: { select: { name: true } } }, orderBy: { dueDate: 'asc' }, take: 200,
      }),
      this.prisma.financialRecords.findMany({
        where: { companyId, gateway: 'manual', status: { in: [...OPEN_RECEIVABLE] }, inactiveAt: null, dueDate: range },
        select: { id: true, description: true, value: true, netValue: true, dueDate: true, entityId: true, customer: { select: { name: true } }, trainee: { select: { name: true } } }, orderBy: { dueDate: 'asc' }, take: 200,
      }),
      this.prisma.financial_Payable.findMany({
        where: { companyId, status: 'paga', inactiveAt: null, bankAccountId, statementRef: null, paidAt: range },
        select: { id: true, description: true, paidValue: true, paidAt: true, supplier: { select: { name: true } }, employee: { select: { name: true } } }, orderBy: { paidAt: 'asc' }, take: 200,
      }),
      this.prisma.financialRecords.findMany({
        where: { companyId, status: 'received', inactiveAt: null, bankAccountId, statementRef: null, paidAt: range },
        select: { id: true, description: true, receivedValue: true, value: true, paidAt: true, customer: { select: { name: true } }, trainee: { select: { name: true } } }, orderBy: { paidAt: 'asc' }, take: 200,
      }),
    ]);
    // com vários CNPJs, só as contas do CNPJ desta conta (sem CNPJ na conta: todas)
    const sameEntity = (entityId: number | null) => !bank?.entityId || !entityId || entityId === bank.entityId;
    const { rows } = await this.balance.balances(companyId, to, [bankAccountId]);
    const system = rows[0]?.balance ?? 0;
    const d = (date: Date | null) => date?.toISOString().slice(0, 10) ?? null;
    return {
      bankAccountId, period: { from, to },
      balance: { system, statement: statementClosing, difference: statementClosing === null ? null : round(statementClosing - system) },
      overdue: {
        payables: openPayables.filter((p) => sameEntity(p.entityId)).map((p) => ({ id: p.id, description: p.description, who: p.supplier?.name ?? p.employee?.name ?? '', value: Number(p.value), dueDate: d(p.dueDate) })),
        receivables: openReceivables.filter((r) => sameEntity(r.entityId)).map((r) => ({ id: r.id, description: r.description ?? 'Conta a receber', who: r.customer?.name ?? r.trainee?.name ?? '', value: Number(r.netValue ?? r.value ?? 0), dueDate: d(r.dueDate) })),
      },
      notInStatement: {
        payables: paidPayables.map((p) => ({ id: p.id, description: p.description, who: p.supplier?.name ?? p.employee?.name ?? '', value: Number(p.paidValue ?? 0), paidAt: d(p.paidAt) })),
        receivables: receivedRecords.map((r) => ({ id: r.id, description: r.description ?? 'Conta a receber', who: r.customer?.name ?? r.trainee?.name ?? '', value: Number(r.receivedValue ?? r.value ?? 0), paidAt: d(r.paidAt) })),
      },
    };
  }

  async preview(companyId: number, bankAccountIdRaw: unknown, content: string) {
    const bankAccountId = Number(bankAccountIdRaw);
    if (!bankAccountId) fail('Escolha a conta bancária do extrato');
    await assertClassification(this.prisma, companyId, { bankAccountId });
    const { lines, bankId, accountId, ledger } = parseOfx(content);
    if (!lines.length) fail('Nenhum lançamento encontrado no extrato');
    return { ...(await this.previewLines(companyId, bankAccountId, lines, ledger)), bankId, accountId };
  }

  /**
   * Motor da conciliação: recebe as linhas já prontas (do OFX ou lidas do PDF
   * pelo assistente) e diz o que já foi conciliado, o que tem par e o que não tem.
   */
  async previewLines(companyId: number, bankAccountId: number, lines: StatementLine[], ledger: { amount: number; date: string } | null) {
    const { accounts } = await this.balance.accounts(companyId, [bankAccountId]);
    const start = accounts[0]?.start ?? null;
    const refs = lines.map((l) => this.ref(bankAccountId, l.fitId));
    const dates = lines.map((l) => l.date).sort();
    const from = dayStart(plusDays(dates[0], -20)), to = dayStart(plusDays(dates[dates.length - 1], 21));

    const [usedPayables, usedReceivables, usedTransfers, openPayables, openReceivables, paidPayables, receivedRecords] = await Promise.all([
      this.prisma.financial_Payable.findMany({ where: { companyId, statementRef: { in: refs } }, select: { id: true, statementRef: true, description: true } }),
      this.prisma.financialRecords.findMany({ where: { companyId, statementRef: { in: refs } }, select: { id: true, statementRef: true, description: true } }),
      this.prisma.financial_Transfer.findMany({ where: { companyId, statementRef: { in: refs }, inactiveAt: null }, select: { id: true, statementRef: true } }),
      this.prisma.financial_Payable.findMany({
        where: { companyId, status: 'aberta', inactiveAt: null, dueDate: { gte: from, lt: to } },
        select: { id: true, description: true, value: true, dueDate: true, supplierId: true, employeeId: true, supplier: { select: { name: true } }, employee: { select: { name: true } } },
        orderBy: { dueDate: 'asc' },
      }),
      this.prisma.financialRecords.findMany({
        where: { companyId, gateway: 'manual', status: { in: [...OPEN_RECEIVABLE] }, inactiveAt: null, dueDate: { gte: from, lt: to } },
        select: {
          id: true, description: true, value: true, netValue: true, dueDate: true, customerId: true, contractId: true,
          customer: { select: { name: true } }, trainee: { select: { name: true } }, _count: { select: { retentions: true } },
        },
        orderBy: { dueDate: 'asc' },
      }),
      this.prisma.financial_Payable.findMany({
        where: { companyId, status: 'paga', inactiveAt: null, statementRef: null, bankAccountId, paidAt: { gte: from, lt: to } },
        select: { id: true, description: true, paidValue: true, paidAt: true, supplier: { select: { name: true } } },
      }),
      this.prisma.financialRecords.findMany({
        where: { companyId, status: 'received', inactiveAt: null, statementRef: null, bankAccountId, paidAt: { gte: from, lt: to } },
        select: { id: true, description: true, receivedValue: true, value: true, netValue: true, paidAt: true, customer: { select: { name: true } }, trainee: { select: { name: true } } },
      }),
    ]);
    const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
    // já conciliado por OUTRA linha (outro extrato, OFX × PDF, releitura com histórico diferente):
    // mesmo dinheiro, mesma conta, data próxima. Cada lançamento só "explica" uma linha.
    const others = await this.conciliatedElsewhere(companyId, bankAccountId, refs, from, to);
    const usedOthers = new Set<string>();
    const docs = lines.map((line) => memoDocs(line.memo));
    const parties = await this.partiesOf(companyId, bankAccountId, docs);
    const retentionHints = await this.retentionHints(companyId, openReceivables);
    const rules = await this.rulesOf(companyId);

    type Candidate = {
      type: 'payable' | 'receivable'; mode: 'baixar' | 'vincular'; id: number; label: string; who: string; value: number; date: string; distance: number;
      /** baixa de várias contas de uma vez (um PIX pagando três boletos) */
      ids?: number[];
      /** diferença paga a mais (juros/multa) ou a menos (desconto) */
      adjustment?: number;
      /** retenções de imposto que explicam o recebimento menor que a conta */
      retentions?: Array<{ tax: string; value: number }>;
    };
    const items = lines.map((line, index) => {
      const ref = this.ref(bankAccountId, line.fitId);
      const done = usedPayables.find((p) => p.statementRef === ref) ?? usedReceivables.find((r) => r.statementRef === ref) ?? usedTransfers.find((t) => t.statementRef === ref);
      if (done) return { ...line, status: 'conciliado' as const, candidates: [] };
      // antes da data inicial: já está dentro do saldo inicial, não se lança
      if (start && line.date < start) return { ...line, status: 'antes_inicio' as const, candidates: [] };
      const duplicate = others
        .filter((o) => !usedOthers.has(o.key) && o.sign === Math.sign(line.amount) && near(o.value, Math.abs(line.amount)) && daysBetween(o.date, line.date) <= DUPLICATE_DAYS)
        .sort((a, b) => daysBetween(a.date, line.date) - daysBetween(b.date, line.date))[0];
      if (duplicate) usedOthers.add(duplicate.key);
      const party = parties.byLine(index, line.amount);
      const value = Math.abs(line.amount);
      const candidates: Candidate[] = [];
      const late = (due: Date) => line.date > due.toISOString().slice(0, 10);
      if (line.amount < 0) {
        const mine = (p: (typeof openPayables)[number]) => !!party && ((party.kind === 'supplier' && p.supplierId === party.id) || (party.kind === 'employee' && p.employeeId === party.id));
        for (const p of openPayables) {
          const due = p.dueDate.toISOString().slice(0, 10);
          if (daysBetween(due, line.date) > 20) continue;
          const expected = Number(p.value);
          const who = p.supplier?.name ?? p.employee?.name ?? '';
          // valor exato; ou com juros/multa (pago depois do vencimento, até 10% a mais); ou com desconto (até 5% a menos, só do mesmo favorecido)
          const exact = near(expected, value);
          const withInterest = !exact && value > expected && value <= round(expected * (1 + INTEREST_TOLERANCE)) && late(p.dueDate);
          const withDiscount = !exact && value < expected && value >= round(expected * (1 - DISCOUNT_TOLERANCE)) && mine(p);
          if (!exact && !withInterest && !withDiscount) continue;
          candidates.push({
            type: 'payable', mode: 'baixar', id: p.id, label: p.description, who, value: expected, date: due,
            distance: daysBetween(due, line.date) - (mine(p) ? 50 : 0) + (exact ? 0 : 30),
            ...(exact ? {} : { adjustment: round(value - expected) }),
          });
        }
        for (const p of paidPayables) if (near(Number(p.paidValue), value) && daysBetween(p.paidAt!.toISOString().slice(0, 10), line.date) <= 5) {
          candidates.push({ type: 'payable', mode: 'vincular', id: p.id, label: p.description, who: p.supplier?.name ?? '', value: Number(p.paidValue), date: p.paidAt!.toISOString().slice(0, 10), distance: daysBetween(p.paidAt!.toISOString().slice(0, 10), line.date) - 100 });
        }
        if (!candidates.length && !duplicate) {
          // um pagamento quitando várias contas do mesmo favorecido
          const groups = new Map<string, typeof openPayables>();
          for (const p of openPayables) {
            const key = p.supplierId ? `s${p.supplierId}` : p.employeeId ? `e${p.employeeId}` : null;
            if (!key || daysBetween(p.dueDate.toISOString().slice(0, 10), line.date) > 20) continue;
            groups.set(key, [...(groups.get(key) ?? []), p]);
          }
          const preferred = party ? `${party.kind === 'supplier' ? 's' : 'e'}${party.id}` : null;
          const keys = [...groups.keys()].sort((a, b) => (a === preferred ? -1 : b === preferred ? 1 : 0));
          for (const key of keys) {
            const group = groups.get(key)!;
            const hit = subsetSum(group.map((p) => Number(p.value)), value);
            if (!hit) continue;
            const chosen = hit.map((i) => group[i]);
            candidates.push({
              type: 'payable', mode: 'baixar', id: chosen[0].id, ids: chosen.map((p) => p.id), who: chosen[0].supplier?.name ?? chosen[0].employee?.name ?? '',
              label: `${chosen.length} contas: ${chosen.map((p) => p.description).join(' + ')}`.slice(0, 200), value, date: chosen[0].dueDate.toISOString().slice(0, 10), distance: key === preferred ? -40 : 10,
            });
            break;
          }
        }
      } else {
        const mine = (r: (typeof openReceivables)[number]) => !!party && party.kind === 'customer' && r.customerId === party.id;
        for (const r of openReceivables) {
          if (!r.dueDate) continue;
          const due = r.dueDate.toISOString().slice(0, 10);
          if (daysBetween(due, line.date) > 20) continue;
          const expected = Number(r.netValue ?? r.value ?? 0);
          const who = r.customer?.name ?? r.trainee?.name ?? '';
          const label = r.description ?? 'Conta a receber';
          if (near(expected, value) || near(Number(r.value ?? 0), value)) {
            candidates.push({ type: 'receivable', mode: 'baixar', id: r.id, label, who, value: expected, date: due, distance: daysBetween(due, line.date) - (mine(r) ? 50 : 0) });
            continue;
          }
          // recebeu menos: o cliente reteve imposto (a nota ou o contrato dizem quanto)
          const hint = value < expected ? retentionHints.get(r.id) : undefined;
          if (hint && near(round(Number(r.value ?? 0) - hint.total), value)) {
            candidates.push({ type: 'receivable', mode: 'baixar', id: r.id, label, who, value: Number(r.value ?? 0), date: due, distance: daysBetween(due, line.date) - (mine(r) ? 50 : 0) + 5, retentions: hint.list });
            continue;
          }
          // juros de quem pagou depois do vencimento (até 10% a mais); desconto só do mesmo cliente
          const withInterest = value > expected && value <= round(expected * (1 + INTEREST_TOLERANCE)) && late(r.dueDate);
          const withDiscount = value < expected && value >= round(expected * (1 - DISCOUNT_TOLERANCE)) && mine(r);
          if (withInterest || withDiscount) {
            candidates.push({ type: 'receivable', mode: 'baixar', id: r.id, label, who, value: expected, date: due, distance: daysBetween(due, line.date) - (mine(r) ? 50 : 0) + 30, adjustment: round(value - expected) });
          }
        }
        for (const r of receivedRecords) {
          const got = Number(r.receivedValue ?? r.netValue ?? r.value ?? 0);
          if (near(got, value) && daysBetween(r.paidAt!.toISOString().slice(0, 10), line.date) <= 5) {
            candidates.push({ type: 'receivable', mode: 'vincular', id: r.id, label: r.description ?? 'Conta a receber', who: r.customer?.name ?? r.trainee?.name ?? '', value: got, date: r.paidAt!.toISOString().slice(0, 10), distance: daysBetween(r.paidAt!.toISOString().slice(0, 10), line.date) - 100 });
          }
        }
        if (!candidates.length && !duplicate) {
          // um depósito pagando várias contas do mesmo cliente
          const groups = new Map<number, typeof openReceivables>();
          for (const r of openReceivables) {
            if (!r.customerId || !r.dueDate || daysBetween(r.dueDate.toISOString().slice(0, 10), line.date) > 20) continue;
            groups.set(r.customerId, [...(groups.get(r.customerId) ?? []), r]);
          }
          const preferred = party?.kind === 'customer' ? party.id : null;
          const keys = [...groups.keys()].sort((a, b) => (a === preferred ? -1 : b === preferred ? 1 : 0));
          for (const key of keys) {
            const group = groups.get(key)!;
            const hit = subsetSum(group.map((r) => Number(r.netValue ?? r.value ?? 0)), value);
            if (!hit) continue;
            const chosen = hit.map((i) => group[i]);
            candidates.push({
              type: 'receivable', mode: 'baixar', id: chosen[0].id, ids: chosen.map((r) => r.id), who: chosen[0].customer?.name ?? '',
              label: `${chosen.length} contas: ${chosen.map((r) => r.description ?? 'Conta a receber').join(' + ')}`.slice(0, 200), value, date: chosen[0].dueDate!.toISOString().slice(0, 10), distance: key === preferred ? -40 : 10,
            });
            break;
          }
        }
      }
      candidates.sort((a, b) => a.distance - b.distance);
      // mais de uma conta com juros/desconto possível e nenhuma do favorecido do histórico: a pessoa escolhe
      const inexact = candidates.filter((c) => c.adjustment !== undefined);
      const ambiguous = !!candidates[0]?.adjustment && inexact.length > 1 && inexact.every((c) => c.distance > -20);
      const shown = candidates.slice(0, 5).map(({ distance: _d, ...c }) => c);
      const extras = {
        ...(party ? { party: { kind: party.kind, id: party.id, name: party.name, how: party.how } } : {}),
        ...(parties.transfer(index, line.amount) ? { transfer: parties.transfer(index, line.amount)! } : {}),
        ...(() => { const rule = rules.match(line.memo, line.amount); return rule ? { rule } : {}; })(),
      };
      if (duplicate) {
        const { key: _k, sign: _s, ...info } = duplicate;
        return { ...line, status: 'repetido' as const, candidates: shown, duplicate: info, ...extras };
      }
      return { ...line, status: candidates.length ? ('sugerido' as const) : ('sem_par' as const), candidates: shown, ...(ambiguous ? { ambiguous: true } : {}), ...extras };
    });
    // conferência: saldo do extrato x saldo do sistema na mesma data
    const checkDate = ledger?.date ?? dates[dates.length - 1];
    const { rows } = await this.balance.balances(companyId, checkDate, [bankAccountId]);
    return {
      bankAccountId, start,
      period: { from: dates[0], to: dates[dates.length - 1] },
      totals: {
        lines: items.length, reconciled: items.filter((i) => i.status === 'conciliado').length, suggested: items.filter((i) => i.status === 'sugerido').length,
        unmatched: items.filter((i) => i.status === 'sem_par').length, beforeStart: items.filter((i) => i.status === 'antes_inicio').length,
        duplicates: items.filter((i) => i.status === 'repetido').length,
      },
      balance: { date: checkDate, statement: ledger?.amount ?? null, system: rows[0]?.balance ?? 0, opening: rows[0]?.opening ?? 0 },
      items,
    };
  }

  /**
   * Aplica as escolhas da conciliação. Ações por linha: `baixar` (conta em
   * aberto vira paga/recebida na data do extrato), `vincular` (já estava
   * baixada, só marca como conciliada), `criar` (saída sem par vira conta a
   * pagar já paga), `transferir` (movimento entre contas) e `ignorar`.
   */
  async apply(actor: PayableActor, body: Body) {
    const bankAccountId = Number(body.bankAccountId);
    if (!bankAccountId) fail('Escolha a conta bancária do extrato');
    await assertClassification(this.prisma, actor.companyId, { bankAccountId });
    const items: Body[] = Array.isArray(body.items) ? body.items : [];
    if (!items.length) fail('Nada para conciliar');
    const { accounts } = await this.balance.accounts(actor.companyId, [bankAccountId]);
    const start = accounts[0]?.start ?? null;
    const done: Array<{ fitId: string; action: string; id?: number }> = [];
    const errors: Array<{ fitId: string; reason: string }> = [];
    for (const item of items) {
      const fitId = String(item.fitId ?? '').slice(0, 60);
      const action = String(item.action ?? 'ignorar');
      if (!fitId || action === 'ignorar') continue;
      const ref = this.ref(bankAccountId, fitId);
      const date = String(item.date ?? '').slice(0, 10);
      const amount = Number(item.amount);
      try {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amount) || amount === 0) fail('Linha do extrato inválida');
        if (start && date < start && action !== 'vincular') fail('Linha anterior à data inicial da conta: já está no saldo inicial');
        const value = round(Math.abs(amount));
        const already = await this.prisma.financial_Payable.count({ where: { companyId: actor.companyId, statementRef: ref } })
          + await this.prisma.financialRecords.count({ where: { companyId: actor.companyId, statementRef: ref } })
          + await this.prisma.financial_Transfer.count({ where: { companyId: actor.companyId, statementRef: ref, inactiveAt: null } });
        if (already) fail('Linha já conciliada');
        const paidAt = date > todayBr() ? todayBr() : date;
        const many = Array.isArray(item.targetIds) ? [...new Set((item.targetIds as unknown[]).map(Number).filter((n) => n > 0))] : [];
        if (action === 'baixar' && many.length > 1) {
          // um movimento quitando várias contas: cada uma baixa pelo próprio valor e a soma tem de bater
          const isPayable = item.type === 'payable';
          const rows = isPayable
            ? (await this.prisma.financial_Payable.findMany({ where: { id: { in: many }, companyId: actor.companyId, status: 'aberta', inactiveAt: null }, select: { id: true, value: true } })).map((r) => ({ id: r.id, value: Number(r.value) }))
            : (await this.prisma.financialRecords.findMany({ where: { id: { in: many }, companyId: actor.companyId, gateway: 'manual', status: { in: [...OPEN_RECEIVABLE] }, inactiveAt: null }, select: { id: true, value: true, netValue: true } })).map((r) => ({ id: r.id, value: Number(r.netValue ?? r.value ?? 0) }));
          if (rows.length !== many.length) fail('Alguma das contas já foi baixada ou não existe');
          if (Math.abs(round(rows.reduce((sum, r) => sum + r.value, 0)) - value) >= 0.01) fail('A soma das contas não bate com o valor do extrato');
          for (const row of rows) {
            if (isPayable) await this.payables.settle(row.id, { paidAt, paidValue: row.value, bankAccountId, paymentMethod: item.paymentMethod }, actor, null, ref);
            else await this.receivables.settle(row.id, { paidAt, receivedValue: row.value, bankAccountId }, actor, null, ref);
          }
          done.push({ fitId, action, id: rows[0].id });
        } else if (action === 'baixar' && item.type === 'payable') {
          await this.payables.settle(Number(item.targetId), { paidAt, paidValue: value, bankAccountId, paymentMethod: item.paymentMethod }, actor, null, ref);
          done.push({ fitId, action, id: Number(item.targetId) });
        } else if (action === 'baixar' && item.type === 'receivable') {
          // recebeu menos porque o cliente reteve imposto: grava a retenção antes (o líquido passa a ser o recebido)
          if (Array.isArray(item.retentions) && item.retentions.length) {
            await this.retentions.setForRecord(actor, Number(item.targetId), { retentions: item.retentions });
          }
          await this.receivables.settle(Number(item.targetId), { paidAt, receivedValue: value, bankAccountId }, actor, null, ref);
          done.push({ fitId, action, id: Number(item.targetId) });
        } else if (action === 'vincular') {
          const model = item.type === 'receivable' ? this.prisma.financialRecords : this.prisma.financial_Payable;
          const { count } = await (model as typeof this.prisma.financial_Payable).updateMany({ where: { id: Number(item.targetId), companyId: actor.companyId, statementRef: null }, data: { statementRef: ref } });
          if (!count) fail('Conta não encontrada ou já conciliada');
          done.push({ fitId, action, id: Number(item.targetId) });
        } else if (action === 'criar') {
          if (amount > 0) {
            // entrada sem par (rendimento, estorno, depósito): conta a receber já recebida
            await assertClassification(this.prisma, actor.companyId, { chartAccountId: item.chartAccountId || null, costCenterId: item.costCenterId || null });
            if (item.customerId && !(await this.prisma.customer.count({ where: { id: Number(item.customerId), companyId: actor.companyId } }))) fail('Cliente não encontrado');
            const noon = new Date(`${paidAt}T12:00:00.000Z`);
            const record = await this.prisma.financialRecords.create({
              data: {
                companyId: actor.companyId, gateway: 'manual', status: 'received', paymentMethod: 'transferencia',
                description: String(item.description || item.memo || 'Entrada do extrato').slice(0, 255),
                value, receivedValue: value, dueDate: noon, paidAt: noon, accrualDate: paidAt.slice(0, 7),
                chartAccountId: item.chartAccountId ? Number(item.chartAccountId) : null, costCenterId: item.costCenterId ? Number(item.costCenterId) : null,
                customerId: item.customerId ? Number(item.customerId) : null,
                bankAccountId, statementRef: ref, settledByUserId: actor.userId || null,
              },
            });
            done.push({ fitId, action, id: record.id });
            await this.learnRule(actor.companyId, actor.userId || null, item);
            continue;
          }
          const created = await this.prisma.$transaction(async (tx) => {
            const data = await normalizePayable(tx, actor.companyId, {
              description: String(item.description || item.memo || 'Saída do extrato').slice(0, 255), value, dueDate: date,
              supplierId: item.supplierId, employeeId: item.employeeId, chartAccountId: item.chartAccountId, costCenterId: item.costCenterId, paymentMethod: item.paymentMethod,
            }, null, fail);
            return tx.financial_Payable.create({ data: { ...data, companyId: actor.companyId, status: 'aberta', origin: 'manual', createdByUserId: actor.userId || null } as Prisma.Financial_PayableUncheckedCreateInput });
          });
          await this.payables.settle(created.id, { paidAt, paidValue: value, bankAccountId, paymentMethod: item.paymentMethod }, actor, null, ref);
          done.push({ fitId, action, id: created.id });
          await this.learnRule(actor.companyId, actor.userId || null, item);
        } else if (action === 'transferir') {
          const other = Number(item.otherBankAccountId);
          const transfer = await this.createTransfer(actor, {
            fromBankAccountId: amount < 0 ? bankAccountId : other, toBankAccountId: amount < 0 ? other : bankAccountId, value, date: paidAt, description: item.memo,
          }, ref);
          done.push({ fitId, action, id: transfer.id });
          await this.learnRule(actor.companyId, actor.userId || null, item);
        } else {
          fail('Ação desconhecida');
        }
      } catch (error) {
        errors.push({ fitId, reason: (error as Error).message });
      }
    }
    return { applied: done.length, done, errors };
  }
}
