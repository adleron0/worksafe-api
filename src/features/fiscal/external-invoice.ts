import { Prisma } from '@prisma/client';

/**
 * NF emitida fora do sistema (Omie, emissor público) registrada como
 * Fiscal_Invoice provider 'externa'. A mesma nota pode chegar também pela
 * distribuição do ambiente nacional (Fiscal_IssuedElsewhere): as duas viram uma
 * só, para o faturamento do mês (revenueOf) contar a nota uma vez.
 *
 * Este arquivo não importa serviços: o comercial usa estas funções sem ciclo
 * de módulos (o fiscal importa o comercial).
 */

type Tx = Prisma.TransactionClient;

/** Token do serviço que registra a NF externa ao faturar (FiscalInvoiceService, resolvido pelo ModuleRef). */
export const EXTERNAL_INVOICES = 'FISCAL_EXTERNAL_INVOICES';

export interface BillingExternalInput {
  contractId: number;
  number: string;
  /** data da nota (AAAA-MM-DD) */
  issuedAt: string;
  /** cada parcela faturada com esta nota: o valor da nota nela (antes da caução) e a conta a receber */
  installments: Array<{ installmentId: number; financialRecordId: number; amount: number }>;
  retentions: Array<{ tax: string; rate?: number | null; value: number }>;
}

export interface ExternalInvoices {
  /** Antes de faturar: recusa (409) número de nota que já é de outro cliente, de outro contrato ou de outro tomador no ambiente nacional. */
  checkBilling(actor: { companyId: number; userId: number }, input: { contractId: number; number: string }): Promise<void>;
  registerFromBilling(actor: { companyId: number; userId: number }, input: BillingExternalInput): Promise<{ invoiceId: number | null; warnings: string[] }>;
}

/** Maior número de nota aceito (Fiscal_Invoice.number é VarChar(20); o nNFSe nacional tem até 13 dígitos). */
export const MAX_INVOICE_NUMBER = 20;

/**
 * Trava, até o fim da transação, quem grava a mesma nota (CNPJ + número
 * normalizado): o faturamento e a leitura do ambiente nacional não gravam as
 * duas ao mesmo tempo (seria a mesma nota contada duas vezes).
 */
export async function lockInvoiceNumber(tx: Tx, companyId: number, entityId: number | null, number: string | null | undefined) {
  const norm = normalNumber(number);
  if (!norm) return;
  const key = `nf:${companyId}:${entityId ?? 0}:${norm}`;
  await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${key}))) AS l`;
}

/** O tomador da nota lida é outro (com documento nos dois lados e diferentes). */
export function otherTaker(issued: { takerDocument: string | null }, document: string | null | undefined): boolean {
  const a = String(issued.takerDocument ?? '').replace(/\D/g, '');
  const b = String(document ?? '').replace(/\D/g, '');
  return !!a && !!b && a !== b;
}

/** Número da nota para comparar: só dígitos e sem zeros à esquerda ("000123" = "123"); sem dígitos, o texto em maiúsculas. */
export function normalNumber(value: unknown): string {
  const text = String(value ?? '').trim();
  const only = text.replace(/\D/g, '');
  if (!only) return text.toUpperCase();
  return only.replace(/^0+/, '') || '0';
}

/** Filtro do banco que traz os candidatos (o fim do número bate); a comparação exata é com normalNumber. */
const numberLike = (norm: string) => ({ endsWith: norm });

/** Nota do sistema (externa ou emitida) com o mesmo número no mesmo CNPJ. */
export async function invoiceByNumber(db: Tx, companyId: number, entityId: number | null, number: string, providers: Array<'externa' | 'sefin'> = ['externa', 'sefin']) {
  const norm = normalNumber(number);
  if (!norm) return null;
  const rows = await db.fiscal_Invoice.findMany({
    where: { companyId, entityId, provider: { in: providers }, environment: 'producao', status: 'autorizada', number: numberLike(norm) },
    orderBy: { id: 'asc' },
  });
  return rows.find((r) => normalNumber(r.number) === norm) ?? null;
}

/** Nota lida do ambiente nacional, ainda contando no faturamento, com o mesmo número no mesmo CNPJ (ou a mesma chave). */
export async function issuedElsewhereFor(db: Tx, companyId: number, entityId: number | null, number: string, accessKey?: string | null) {
  if (accessKey) {
    const byKey = await db.fiscal_IssuedElsewhere.findFirst({ where: { companyId, accessKey, status: 'autorizada' } });
    if (byKey) return byKey;
  }
  const norm = normalNumber(number);
  if (!norm || !entityId) return null;
  const rows = await db.fiscal_IssuedElsewhere.findMany({ where: { companyId, entityId, status: 'autorizada', number: numberLike(norm) }, orderBy: { id: 'asc' } });
  return rows.find((r) => normalNumber(r.number) === norm) ?? null;
}

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const federalOf = (raw: unknown) => {
  const r = (raw ?? {}) as Record<string, unknown>;
  return Object.fromEntries(['inss', 'ir', 'csll', 'pis', 'cofins'].map((t) => [t, round2(Number(r[t] ?? 0) || 0)]));
};

/**
 * Liga a NF externa à nota lida do ambiente nacional: a lida sai do faturamento
 * (status "vinculada") e a externa fica com a chave, a competência e os valores
 * do XML (o documento fiscal é a fonte). Diferença de valor acima de 1 centavo
 * volta como aviso.
 */
export async function linkIssuedElsewhere(tx: Tx, invoiceId: number, issued: Prisma.Fiscal_IssuedElsewhereGetPayload<object>, userId: number | null): Promise<string[]> {
  const invoice = await tx.fiscal_Invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  const warnings: string[] = [];
  const billed = round2(Number(invoice.grossValue) - Number(invoice.discountValue));
  const xml = round2(Number(issued.grossValue) - Number(issued.discountValue));
  if (Math.abs(billed - xml) > 0.01) warnings.push(`A nota ${invoice.number} no ambiente nacional é de ${brl(xml)}, e o faturamento foi de ${brl(billed)}. O faturamento do mês usa o valor da nota; confira o faturamento.`);
  const origin = { ...((invoice.origin ?? {}) as Record<string, unknown>), issuedElsewhereId: issued.id };
  await tx.fiscal_Invoice.update({
    where: { id: invoiceId },
    data: {
      accessKey: invoice.accessKey ?? issued.accessKey, competence: issued.competence,
      grossValue: issued.grossValue, discountValue: issued.discountValue, netValue: issued.netValue, issWithheld: issued.issWithheld, issValue: issued.issValue,
      ...(issued.retentions ? { federalRetentions: federalOf(issued.retentions) as Prisma.InputJsonValue } : {}),
      origin: origin as Prisma.InputJsonValue,
      ...(warnings.length ? { messages: [...((invoice.messages as Array<{ code: string; message: string }> | null) ?? []), ...warnings.map((message) => ({ code: 'valor_adn', message }))] as unknown as Prisma.InputJsonValue } : {}),
    },
  });
  await tx.fiscal_IssuedElsewhere.update({ where: { id: issued.id }, data: { status: 'vinculada' } });
  await tx.fiscal_InvoiceEvent.create({ data: { invoiceId, kind: 'conferida', detail: { adn: true, issuedElsewhereId: issued.id, accessKey: issued.accessKey, competencia: issued.competence.toISOString().slice(0, 10), valorXml: xml, valorFaturado: billed } as Prisma.InputJsonValue, userId } });
  return warnings;
}

/**
 * Desfazer o faturamento de uma parcela: a NF externa criada pelo faturamento
 * (origin.auto = 'faturamento') solta a parcela. Sem mais parcelas, a nota sai
 * e a nota lida do ambiente nacional que ela tinha vinculado volta a contar.
 * NF registrada à mão, nota emitida pelo sistema e nota já cancelada (o
 * cancelamento pela tela desfaz o faturamento e chega aqui) não são tocadas.
 */
export async function releaseAutoExternal(tx: Tx, companyId: number, financialRecordId: number | null, installmentId: number) {
  const links = await tx.fiscal_InvoiceLink.findMany({
    where: { OR: [...(financialRecordId ? [{ financialRecordId }] : []), { installmentId }], invoice: { companyId, provider: 'externa', status: 'autorizada' } },
    include: { invoice: { select: { id: true, origin: true, grossValue: true, netValue: true } } },
  });
  const auto = links.filter((l) => (l.invoice.origin as { auto?: string } | null)?.auto === 'faturamento');
  if (!auto.length) return;
  await tx.fiscal_InvoiceLink.deleteMany({ where: { id: { in: auto.map((l) => l.id) } } });
  if (financialRecordId) {
    await tx.financialRecords.updateMany({ where: { id: financialRecordId }, data: { fiscalInvoiceId: null } });
    await tx.financial_Retention.updateMany({ where: { financialRecordId }, data: { fiscalInvoiceId: null } });
  }
  for (const invoiceId of new Set(auto.map((l) => l.invoiceId))) {
    const invoice = auto.find((l) => l.invoiceId === invoiceId)!.invoice;
    const origin = (invoice.origin ?? {}) as { issuedElsewhereId?: number; installmentIds?: number[] };
    const left = await tx.fiscal_InvoiceLink.findMany({ where: { invoiceId }, select: { amount: true, installmentId: true } });
    if (!left.length) {
      if (origin.issuedElsewhereId) await tx.fiscal_IssuedElsewhere.updateMany({ where: { id: origin.issuedElsewhereId, companyId, status: 'vinculada' }, data: { status: 'autorizada' } });
      await tx.fiscal_Invoice.delete({ where: { id: invoiceId } });
      continue;
    }
    // ainda cobre outras parcelas: sem nota do ambiente nacional, o valor acompanha o que sobrou
    const rest = round2(left.reduce((s, l) => s + Number(l.amount), 0));
    await tx.fiscal_Invoice.update({
      where: { id: invoiceId },
      data: {
        ...(origin.issuedElsewhereId ? {} : { grossValue: rest, netValue: round2(rest * (Number(invoice.netValue) / (Number(invoice.grossValue) || 1))), discountValue: 0 }),
        origin: { ...origin, installmentIds: left.map((l) => l.installmentId).filter((id): id is number => !!id) } as Prisma.InputJsonValue,
      },
    });
  }
}
