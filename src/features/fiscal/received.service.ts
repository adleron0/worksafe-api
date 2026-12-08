import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { buildXlsx } from 'src/common/xlsx';
import { buildZip, ZipEntry, zipSafeName } from 'src/common/zip';
import { PrivateStorageService } from 'src/common/storage/private-storage.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { clean, digits, round2, todayBr } from './fiscal.utils';
import { FiscalInvoiceService } from './invoice.service';
import { invoiceByNumber, lockInvoiceNumber, otherTaker } from './external-invoice';
import { ParsedReceived, parseCancelEvent, parseReceivedXml } from './nfse-xml';
import { AdnClient, SefinTransportError } from './sefin.client';
import { FiscalActor, FiscalSettingsService } from './settings.service';

const brlOf = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const STATUS = ['nova', 'lancada', 'ignorada', 'cancelada'];
const dateOnly = (value: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? '').slice(0, 10)) ? String(value).slice(0, 10) : null);
const noonUtc = (date: string) => new Date(`${date}T15:00:00.000Z`);
/** De onde vem a distribuição de documentos (ADN): sempre produção. */
const ADN_ENVIRONMENT = 'producao' as const;

/**
 * Notas recebidas: as NFS-e que fornecedores emitiram contra a empresa, baixadas
 * da distribuição do ambiente nacional por NSU. Cada uma vira uma sugestão de
 * conta a pagar (fornecedor pelo CNPJ, valor líquido, vencimento a escolher).
 * A mesma leitura guarda as notas que o próprio CNPJ emitiu fora do sistema
 * (Omie, emissor público) só para o faturamento do mês (RBT12 do Simples) e
 * aplica os eventos de cancelamento.
 * Também monta o pacote mensal do contador (XML/PDF emitidas e recebidas +
 * planilha resumo).
 */
@Injectable()
export class FiscalReceivedService {
  private readonly logger = new Logger(FiscalReceivedService.name);
  private syncing = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: FiscalSettingsService,
    private readonly invoices: FiscalInvoiceService,
    private readonly storage: PrivateStorageService,
  ) {}

  /**
   * Busca as notas recebidas de todos os CNPJs do grupo que têm certificado (ou
   * só de um, com `entityId`). Cada CNPJ tem a própria distribuição e o próprio NSU.
   */
  async sync(companyId: number, entityId?: unknown) {
    const targets = entityId
      ? [await this.settings.entityOf(companyId, entityId)]
      : (await this.prisma.fiscal_Settings.findMany({ where: { companyId, certificateEncrypted: { not: null }, entityId: { not: null } }, select: { entityId: true } })).map((r) => r.entityId!);
    if (!targets.length) throw new BadRequestException('Nenhum CNPJ do grupo tem certificado digital: envie o A1 em Empresa → CNPJs, na aba Fiscal do CNPJ.');
    let created = 0;
    let issued = 0;
    let cancelled = 0;
    let seen = 0;
    let lastNsu = 0;
    const errors: string[] = [];
    for (const target of targets) {
      try {
        const r = await this.syncEntity(companyId, target);
        created += r.created;
        issued += r.issued;
        cancelled += r.cancelled;
        seen += r.seen;
        lastNsu = Math.max(lastNsu, r.lastNsu);
      } catch (error) {
        if (targets.length === 1) throw error;
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return { created, issued, cancelled, seen, lastNsu, errors };
  }

  /** Lê a distribuição de um CNPJ a partir do último NSU até não haver mais nada (no máximo 20 lotes por vez). */
  private async syncEntity(companyId: number, entityId: number) {
    const lock = `${companyId}:${entityId}`;
    if (this.syncing.has(lock)) throw new ConflictException('Já estou buscando as notas recebidas: aguarde um pouco');
    this.syncing.add(lock);
    try {
      const row = await this.settings.settingsRow(companyId, entityId);
      const emitter = await this.settings.emitter(companyId, entityId);
      const cert = await this.settings.certificate(companyId, entityId);
      // a distribuição é só leitura: sempre o ambiente nacional de PRODUÇÃO, mesmo com a emissão em Testes
      // (em produção restrita não existem as notas reais, nem as recebidas nem as emitidas pelo Omie)
      const client = new AdnClient(ADN_ENVIRONMENT, cert);
      // dois cursores: o das recebidas e o das notas que o próprio CNPJ emitiu fora do sistema (Omie etc.).
      // O segundo nasceu depois: recomeça do 0 (e de novo se o ambiente mudar), e a leitura parte do menor dos dois.
      // cursor lido em outro ambiente não vale aqui: recomeça do 0 (as recebidas não duplicam, a chave é única)
      const receivedFrom = row.issuedNsuEnvironment && row.issuedNsuEnvironment !== ADN_ENVIRONMENT ? 0 : row.receivedLastNsu;
      const issuedFrom = row.issuedNsuEnvironment === ADN_ENVIRONMENT ? row.issuedLastNsu : 0;
      let nsu = Math.min(receivedFrom, issuedFrom);
      let created = 0;
      let issued = 0;
      let cancelled = 0;
      let seen = 0;
      for (let round = 0; round < 20; round++) {
        const { docs, done, errors } = await client.fromNsu(nsu, emitter.cnpj);
        if (errors.length) throw new BadRequestException(errors.map((e) => `${e.code}: ${e.description}`).join(' '));
        for (const doc of docs) {
          seen++;
          nsu = Math.max(nsu, doc.nsu);
          if (!doc.xml) continue;
          const cancel = parseCancelEvent(doc.xml);
          if (cancel) {
            cancelled += await this.applyCancel(companyId, cancel.accessKey, cancel.processedAt);
            continue;
          }
          if (!/NFSE/i.test(doc.type)) continue;
          const parsed = parseReceivedXml(doc.xml);
          if (!parsed.accessKey) continue;
          // emitida pelo próprio CNPJ: as do sistema já estão na área fiscal; as de fora entram só no faturamento do mês
          if (digits(parsed.issuerDocument) === emitter.cnpj) {
            if (doc.nsu > issuedFrom) issued += await this.storeIssuedElsewhere(companyId, entityId, doc.nsu, doc.xml, parsed);
            continue;
          }
          // só o que este CNPJ TOMOU
          if (doc.nsu <= receivedFrom || digits(parsed.takerDocument) !== emitter.cnpj) continue;
          const exists = await this.prisma.fiscal_ReceivedInvoice.findUnique({ where: { companyId_accessKey: { companyId, accessKey: parsed.accessKey } } });
          if (exists) continue;
          const key = `fiscal/${companyId}/recebidas/${parsed.accessKey}.xml`;
          await this.storage.put(key, Buffer.from(doc.xml, 'utf8'), 'application/xml');
          const supplier = parsed.issuerDocument ? await this.prisma.financial_Supplier.findFirst({ where: { companyId, document: digits(parsed.issuerDocument) }, select: { id: true } }) : null;
          await this.prisma.fiscal_ReceivedInvoice.create({
            data: {
              companyId, entityId, nsu: doc.nsu, accessKey: parsed.accessKey, number: parsed.number ?? null,
              issuedAt: parsed.processedAt ? new Date(parsed.processedAt) : null,
              competence: parsed.competence ? new Date(`${parsed.competence}T00:00:00Z`) : null,
              issuerDocument: digits(parsed.issuerDocument).slice(0, 14), issuerName: clean(parsed.issuerName, 300) || 'Fornecedor',
              description: parsed.description ?? null, grossValue: parsed.gross, netValue: parsed.net || parsed.gross,
              issWithheld: parsed.issWithheld, issValue: parsed.issValue, retentions: parsed.retentions as unknown as Prisma.InputJsonValue,
              supplierId: supplier?.id ?? null, xmlKey: key,
            },
          });
          created++;
        }
        if (done) break;
      }
      await this.prisma.fiscal_Settings.update({
        where: { id: row.id },
        data: { receivedLastNsu: Math.max(nsu, receivedFrom), issuedLastNsu: Math.max(nsu, issuedFrom), issuedNsuEnvironment: ADN_ENVIRONMENT, receivedSyncedAt: new Date() },
      });
      return { created, issued, cancelled, seen, lastNsu: nsu };
    } catch (error) {
      if (error instanceof SefinTransportError) throw new BadRequestException(error.message);
      throw error;
    } finally {
      this.syncing.delete(lock);
    }
  }

  /**
   * Nota emitida pelo próprio CNPJ fora do sistema (Omie, emissor público): só
   * entra no faturamento do mês. Pula a que já está em Fiscal_Invoice (mesma
   * chave, ou a registrada como emitida fora com o mesmo número, comparado só
   * pelos dígitos e sem zeros à esquerda) e a repetida. A externa sem chave
   * recebe a chave, a competência e os valores do XML.
   */
  private async storeIssuedElsewhere(companyId: number, entityId: number, nsu: number, xml: string, parsed: ParsedReceived) {
    const accessKey = parsed.accessKey!;
    const competence = parsed.competence ?? (parsed.processedAt ? parsed.processedAt.slice(0, 10) : null);
    // com o número travado: o faturamento não grava a externa da mesma nota enquanto esta é lida
    return this.prisma.$transaction(async (tx) => {
      await lockInvoiceNumber(tx, companyId, entityId, parsed.number);
      const [byKey, again] = await Promise.all([
        tx.fiscal_Invoice.findFirst({ where: { companyId, accessKey }, select: { id: true } }),
        tx.fiscal_IssuedElsewhere.findUnique({ where: { companyId_accessKey: { companyId, accessKey } }, select: { id: true } }),
      ]);
      if (byKey || again) return 0;
      const external = parsed.number ? await invoiceByNumber(tx, companyId, entityId, parsed.number, ['externa']) : null;
      const takerDocument = digits(parsed.takerDocument).slice(0, 14) || null;
      if (external && otherTaker({ takerDocument }, (external.taker as { document?: string } | null)?.document)) {
        // mesmo número, outro tomador: não é a mesma nota (número digitado errado na externa); a lida entra e a externa avisa
        const message = `O número ${external.number} é, no ambiente nacional, de uma nota para ${clean(parsed.takerName, 300) || takerDocument}. Confira o número desta nota.`;
        await tx.fiscal_Invoice.update({ where: { id: external.id }, data: { messages: [...((external.messages as Array<{ code: string; message: string }> | null) ?? []), { code: 'numero_adn', message }] as unknown as Prisma.InputJsonValue } });
      } else if (external) {
        if (!external.accessKey && competence && parsed.gross > 0) await this.fillExternal(tx, external, accessKey, competence, parsed);
        return 0;
      }
      if (!competence || !(parsed.gross > 0)) return 0;
      const key = `fiscal/${companyId}/emitidas-fora/${accessKey}.xml`;
      await this.storage.put(key, Buffer.from(xml, 'utf8'), 'application/xml');
      await tx.fiscal_IssuedElsewhere.create({
        data: {
          companyId, entityId, nsu, accessKey, number: parsed.number ?? null,
          issuedAt: parsed.processedAt ? new Date(parsed.processedAt) : null,
          competence: new Date(`${competence}T00:00:00Z`),
          takerDocument, takerName: clean(parsed.takerName, 300) || null,
          description: parsed.description ?? null, grossValue: parsed.gross, discountValue: parsed.discount || 0, netValue: parsed.net || parsed.gross,
          issWithheld: parsed.issWithheld, issValue: parsed.issValue, retentions: parsed.retentions as unknown as Prisma.InputJsonValue, xmlKey: key,
        },
      });
      return 1;
    });
  }

  /** A NF registrada à mão ou ao faturar chegou pelo ambiente nacional: fica com a chave, a competência e os valores do XML. */
  private async fillExternal(tx: Prisma.TransactionClient, external: { id: number; number: string | null; grossValue: Prisma.Decimal; discountValue: Prisma.Decimal; messages: Prisma.JsonValue }, accessKey: string, competence: string, parsed: ParsedReceived) {
    const billed = round2(Number(external.grossValue) - Number(external.discountValue));
    const xmlValue = round2(parsed.gross - (parsed.discount || 0));
    const differs = Math.abs(billed - xmlValue) > 0.01;
    const message = `A nota ${external.number} no ambiente nacional é de ${brlOf(xmlValue)}, e o registro foi de ${brlOf(billed)}. O faturamento do mês usa o valor da nota; confira o faturamento.`;
    const retentions = (parsed.retentions ?? {}) as unknown as Record<string, unknown>;
    await tx.fiscal_Invoice.update({
      where: { id: external.id },
      data: {
        accessKey, competence: new Date(`${competence}T00:00:00Z`),
        grossValue: parsed.gross, discountValue: parsed.discount || 0, netValue: parsed.net || parsed.gross, issWithheld: parsed.issWithheld, issValue: parsed.issValue,
        federalRetentions: Object.fromEntries(['inss', 'ir', 'csll', 'pis', 'cofins'].map((t) => [t, round2(Number(retentions[t] ?? 0) || 0)])) as Prisma.InputJsonValue,
        ...(differs ? { messages: [...((external.messages as Array<{ code: string; message: string }> | null) ?? []), { code: 'valor_adn', message }] as unknown as Prisma.InputJsonValue } : {}),
      },
    });
    await tx.fiscal_InvoiceEvent.create({ data: { invoiceId: external.id, kind: 'conferida', detail: { adn: true, accessKey, competencia: competence, valorXml: xmlValue, valorRegistrado: billed } } });
  }

  /**
   * Evento de cancelamento: a emitida fora sai do faturamento; a recebida ainda
   * não lançada fica cancelada; a NF externa com a mesma chave fica cancelada
   * (o financeiro não é mexido: a ficha da nota avisa para conferir).
   */
  private async applyCancel(companyId: number, accessKey: string, processedAt?: string) {
    const when = processedAt ? new Date(processedAt) : new Date();
    const [issued, received, externals] = await Promise.all([
      this.prisma.fiscal_IssuedElsewhere.updateMany({ where: { companyId, accessKey, status: { not: 'cancelada' } }, data: { status: 'cancelada', cancelledAt: when } }),
      this.prisma.fiscal_ReceivedInvoice.updateMany({ where: { companyId, accessKey, status: { in: ['nova', 'ignorada'] } }, data: { status: 'cancelada', handledAt: when } }),
      this.prisma.fiscal_Invoice.findMany({ where: { companyId, accessKey, provider: 'externa', status: 'autorizada' }, select: { id: true, messages: true } }),
    ]);
    for (const invoice of externals) {
      const message = 'A nota foi cancelada no ambiente nacional (lida da distribuição). As contas a receber ligadas a ela não foram mexidas: confira o faturamento.';
      await this.prisma.$transaction([
        this.prisma.fiscal_Invoice.update({
          where: { id: invoice.id },
          data: {
            status: 'cancelada', cancelledAt: when, cancelReason: 'Cancelada no ambiente nacional',
            messages: [...((invoice.messages as Array<{ code: string; message: string }> | null) ?? []), { code: 'cancelada_adn', message }] as unknown as Prisma.InputJsonValue,
          },
        }),
        this.prisma.fiscal_InvoiceEvent.create({ data: { invoiceId: invoice.id, kind: 'cancelada', detail: { adn: true, accessKey, em: when.toISOString() } } }),
      ]);
    }
    return issued.count + received.count + (issued.count ? 0 : externals.length);
  }

  /** De tempos em tempos, para quem tem certificado: notas recebidas chegam sozinhas. */
  @Cron('0 20 */6 * * *')
  async scheduled() {
    if (process.env.FISCAL_AUTO_EMIT_DISABLED === 'true') return;
    const rows = await this.prisma.fiscal_Settings.findMany({ where: { certificateEncrypted: { not: null }, entityId: { not: null } }, select: { companyId: true, entityId: true } });
    for (const row of rows) await this.syncEntity(row.companyId, row.entityId!).catch((error) => this.logger.warn(`Notas recebidas (CNPJ ${row.entityId}): ${error instanceof Error ? error.message : error}`));
  }

  async list(companyId: number, query: Record<string, unknown>) {
    const where: Prisma.Fiscal_ReceivedInvoiceWhereInput = { companyId };
    const entityId = Number(query.entityId) > 0 ? Number(query.entityId) : undefined;
    if (entityId) where.entityId = entityId;
    if (STATUS.includes(String(query.status))) where.status = String(query.status);
    const q = clean(query.q);
    if (q) where.OR = [{ issuerName: { contains: q, mode: 'insensitive' } }, { number: { contains: q } }, { issuerDocument: { contains: digits(q) || q } }];
    const [rows, counts, synced, entities] = await Promise.all([
      this.prisma.fiscal_ReceivedInvoice.findMany({ where, orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }], take: 200 }),
      this.prisma.fiscal_ReceivedInvoice.groupBy({ by: ['status'], where: { companyId, ...(entityId ? { entityId } : {}) }, _count: true }),
      this.prisma.fiscal_Settings.aggregate({ where: { companyId, ...(entityId ? { entityId } : {}) }, _max: { receivedSyncedAt: true } }),
      this.prisma.company_Entity.findMany({ where: { companyId }, select: { id: true, tradeName: true, color: true, cnpj: true } }),
    ]);
    const names = new Map(entities.map((e) => [e.id, { tradeName: e.tradeName, color: e.color, cnpj: e.cnpj }]));
    return {
      data: rows.map((r) => ({ ...r, grossValue: Number(r.grossValue), netValue: Number(r.netValue), issValue: Number(r.issValue), entity: r.entityId ? names.get(r.entityId) ?? null : null })),
      byStatus: Object.fromEntries(counts.map((c) => [c.status, c._count])),
      syncedAt: synced._max.receivedSyncedAt,
    };
  }

  private async row(companyId: number, id: number) {
    const row = await this.prisma.fiscal_ReceivedInvoice.findFirst({ where: { id, companyId } });
    if (!row) throw new NotFoundException('Nota recebida não encontrada');
    return row;
  }

  /** Uma nota recebida (para o assistente conferir antes de lançar). */
  async get(companyId: number, id: number) {
    const r = await this.row(companyId, id);
    const entity = r.entityId ? await this.prisma.company_Entity.findFirst({ where: { id: r.entityId, companyId }, select: { tradeName: true, cnpj: true } }) : null;
    return { ...r, grossValue: Number(r.grossValue), netValue: Number(r.netValue), issValue: Number(r.issValue), entity };
  }

  async xml(companyId: number, id: number) {
    const row = await this.row(companyId, id);
    if (!row.xmlKey) throw new NotFoundException('XML não guardado');
    return { body: await this.storage.get(row.xmlKey), fileName: `NFS-e ${row.number ?? row.id} ${row.issuerName}.xml` };
  }

  /**
   * Lança a nota recebida como conta a pagar: fornecedor (o cadastrado ou um
   * novo pelo CNPJ da nota), valor líquido (o que a empresa paga ao fornecedor
   * depois das retenções), vencimento escolhido e o número da nota.
   */
  async createPayable(actor: FiscalActor, id: number, body: Record<string, unknown>) {
    const row = await this.row(actor.companyId, id);
    if (row.status === 'lancada') throw new ConflictException('Esta nota já virou conta a pagar');
    const dueDate = dateOnly(body.dueDate);
    if (!dueDate) throw new BadRequestException('Informe o vencimento');
    const value = body.value !== undefined && body.value !== null && body.value !== '' ? round2(Number(body.value)) : Number(row.netValue);
    if (!(value > 0)) throw new BadRequestException('Valor inválido');
    const payable = await this.prisma.$transaction(async (tx) => {
      let supplierId = Number(body.supplierId) || row.supplierId;
      if (!supplierId) {
        const found = await tx.financial_Supplier.findFirst({ where: { companyId: actor.companyId, document: row.issuerDocument }, select: { id: true } });
        supplierId = found?.id ?? (await tx.financial_Supplier.create({ data: { companyId: actor.companyId, name: row.issuerName.slice(0, 160), document: row.issuerDocument } })).id;
      }
      const competence = (row.competence ?? row.issuedAt ?? new Date()).toISOString().slice(0, 7);
      const created = await tx.financial_Payable.create({
        data: {
          companyId: actor.companyId, entityId: row.entityId, supplierId, value, dueDate: noonUtc(dueDate), accrualDate: competence, status: 'aberta', origin: 'nfse',
          description: clean(body.description, 255) || `NFS-e ${row.number ?? ''} · ${row.issuerName}`.slice(0, 255),
          documentNumber: row.number, paymentMethod: body.paymentMethod ? String(body.paymentMethod) : null,
          chartAccountId: Number(body.chartAccountId) || null, costCenterId: Number(body.costCenterId) || null,
          observations: Number(row.grossValue) !== value ? `Nota de ${Number(row.grossValue).toFixed(2).replace('.', ',')}; retenções descontadas: recolher na guia.` : null,
          createdByUserId: actor.userId,
        },
      });
      await tx.fiscal_ReceivedInvoice.update({ where: { id }, data: { status: 'lancada', payableId: created.id, supplierId, handledByUserId: actor.userId, handledAt: new Date() } });
      return created;
    });
    return { ok: true, payableId: payable.id };
  }

  async setStatus(actor: FiscalActor, id: number, status: 'ignorada' | 'nova') {
    const row = await this.row(actor.companyId, id);
    if (row.status === 'lancada') throw new ConflictException('Esta nota já virou conta a pagar');
    await this.prisma.fiscal_ReceivedInvoice.update({ where: { id }, data: { status, handledByUserId: actor.userId, handledAt: new Date() } });
    return { ok: true };
  }

  // ------------------------------------------------------------------ pacote do contador

  /**
   * ZIP do mês: XML e PDF das notas emitidas, XML das recebidas e a planilha
   * resumo. Cada CNPJ do grupo tem a própria escrituração: com `entityId` sai
   * só aquele; sem, uma pasta por CNPJ.
   */
  async accountantPackage(companyId: number, month: unknown, entityId?: unknown) {
    const m = String(month ?? '').slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new BadRequestException('Informe o mês (AAAA-MM)');
    const [y, mm] = m.split('-').map(Number);
    const from = new Date(Date.UTC(y, mm - 1, 1));
    const to = new Date(Date.UTC(y, mm, 1));
    const only = entityId ? await this.settings.entityOf(companyId, entityId) : undefined;
    const entities = await this.prisma.company_Entity.findMany({ where: { companyId, ...(only ? { id: only } : {}) }, select: { id: true, tradeName: true, cnpj: true }, orderBy: { id: 'asc' } });
    const multi = entities.length > 1;
    const folder = (id: number | null) => {
      if (!multi) return '';
      const e = entities.find((x) => x.id === id);
      return `${zipSafeName(e ? `${e.tradeName} ${e.cnpj}` : 'sem CNPJ')}/`;
    };
    const entityName = (id: number | null) => entities.find((x) => x.id === id)?.tradeName ?? '';
    const issued = await this.prisma.fiscal_Invoice.findMany({
      where: { companyId, ...(only ? { entityId: only } : {}), environment: 'producao', status: { in: ['autorizada', 'cancelada', 'substituida'] }, competence: { gte: from, lt: to } },
      orderBy: [{ number: 'asc' }, { id: 'asc' }],
    });
    const received = await this.prisma.fiscal_ReceivedInvoice.findMany({
      where: { companyId, ...(only ? { entityId: only } : {}), status: { not: 'cancelada' }, OR: [{ competence: { gte: from, lt: to } }, { competence: null, issuedAt: { gte: from, lt: to } }] },
      orderBy: [{ issuedAt: 'asc' }],
    });
    const entries: ZipEntry[] = [];
    for (const inv of issued) {
      const base = zipSafeName(`NFS-e ${inv.number ?? inv.id}`);
      if (inv.xmlKey) entries.push({ name: `${folder(inv.entityId)}emitidas/${base}.xml`, data: await this.storage.get(inv.xmlKey) });
      const pdf = await this.invoices.pdf(companyId, inv.id).catch(() => null);
      if (pdf) entries.push({ name: `${folder(inv.entityId)}emitidas/${base}.pdf`, data: pdf.body });
    }
    for (const rec of received) {
      if (rec.xmlKey) entries.push({ name: `${folder(rec.entityId)}recebidas/${zipSafeName(`${rec.issuerName} NFS-e ${rec.number ?? rec.id}`)}.xml`, data: await this.storage.get(rec.xmlKey) });
    }
    const fed = (json: unknown) => (json ?? {}) as Record<string, number>;
    const sheet = buildXlsx([
      {
        name: 'Emitidas',
        columns: [{ header: 'CNPJ emissor' }, { header: 'Número' }, { header: 'Situação' }, { header: 'Emissão' }, { header: 'Competência' }, { header: 'Tomador' }, { header: 'CPF/CNPJ' }, { header: 'Valor' }, { header: 'ISS' }, { header: 'ISS retido' }, { header: 'INSS' }, { header: 'IR' }, { header: 'CSLL' }, { header: 'PIS' }, { header: 'COFINS' }, { header: 'Líquido' }, { header: 'Chave' }],
        rows: issued.map((inv) => {
          const t = inv.taker as { name?: string; document?: string };
          const f = fed(inv.federalRetentions);
          return [entityName(inv.entityId), inv.number, inv.status, { date: inv.issuedAt }, { date: inv.competence }, t.name, t.document, { money: Number(inv.grossValue) }, { money: Number(inv.issValue) }, inv.issWithheld ? 'sim' : 'não',
            { money: f.inss ?? 0 }, { money: f.ir ?? 0 }, { money: f.csll ?? 0 }, { money: f.pis ?? 0 }, { money: f.cofins ?? 0 }, { money: Number(inv.netValue) }, inv.accessKey];
        }),
      },
      {
        name: 'Recebidas',
        columns: [{ header: 'CNPJ tomador' }, { header: 'Número' }, { header: 'Emissão' }, { header: 'Competência' }, { header: 'Fornecedor' }, { header: 'CNPJ' }, { header: 'Valor' }, { header: 'ISS retido' }, { header: 'INSS' }, { header: 'IR' }, { header: 'CSLL' }, { header: 'PIS' }, { header: 'COFINS' }, { header: 'Líquido' }, { header: 'Situação' }, { header: 'Chave' }],
        rows: received.map((r) => {
          const f = fed(r.retentions);
          return [entityName(r.entityId), r.number, { date: r.issuedAt }, { date: r.competence }, r.issuerName, r.issuerDocument, { money: Number(r.grossValue) }, r.issWithheld ? 'sim' : 'não',
            { money: f.inss ?? 0 }, { money: f.ir ?? 0 }, { money: f.csll ?? 0 }, { money: f.pis ?? 0 }, { money: f.cofins ?? 0 }, { money: Number(r.netValue) }, r.status, r.accessKey];
        }),
      },
    ]);
    entries.push({ name: `resumo-${m}.xlsx`, data: sheet });
    const suffix = only && entities[0] ? `-${zipSafeName(entities[0].tradeName).replace(/\s+/g, '-').toLowerCase()}` : '';
    return { body: buildZip(entries), fileName: `notas-fiscais-${m}${suffix}.zip`, counts: { issued: issued.length, received: received.length, generatedAt: todayBr() } };
  }
}
