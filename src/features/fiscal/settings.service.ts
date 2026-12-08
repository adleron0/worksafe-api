import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CompanyEntityService } from 'src/features/company-entity/entity.service';
import { CertificateError, decryptCertificate, encryptCertificate, loadCertificate, LoadedCertificate } from './certificate';
import { NBS } from './data/nbs';
import { CORRELACAO_IBSCBS, IND_OP } from './data/ibscbs';
import { SERVICOS_NACIONAIS } from './data/servicos-nacionais';
import { clean, digits, normalizeName, toNumber } from './fiscal.utils';
import { isNonIssCode, isRentalCode, serviceDefaultsOf } from './invoice.calc';
import { SefinClient, SefinTransportError } from './sefin.client';

export interface FiscalActor { userId: number; companyId: number }

const SETTINGS_FIELDS = ['environment', 'municipalRegistration', 'simplesNacional', 'simplesRegime', 'specialRegime', 'simplesTotalRate', 'pisCofinsCst', 'dpsSeries', 'nextDpsNumber', 'nextDpsNumberTest', 'autoEmitTraining', 'ibsCbsEnabled', 'rentalNfseFrom', 'defaultNotes'] as const;
// preferências do grupo: a tela de Fiscal grava em todos os CNPJs de uma vez
const PREFERENCE_FIELDS = ['autoEmitTraining', 'ibsCbsEnabled', 'rentalNfseFrom', 'defaultNotes'] as const;
const CST_VALUES = new Set(['00', '01', '02', '03', '04', '05', '06', '07', '08', '09', '49', '50', '51', '52', '53', '54', '55', '56', '60', '61', '62', '63', '64', '65', '66', '67', '70', '71', '72', '73', '74', '75', '98', '99']);

/** Empresa emissora como a nota precisa dela. */
export interface Emitter {
  companyId: number;
  entityId: number;
  tradeName: string;
  cnpj: string;
  name: string;
  ibge: string | null;
  cityName: string | null;
  uf: string | null;
  address: string;
  email: string | null;
  phone: string | null;
  logoUrl: string | null;
}

/**
 * Configuração fiscal da empresa: dados de emissão, certificado A1, série da
 * DPS e o catálogo de serviços fiscais. O certificado nunca sai da API: a tela
 * recebe só titular, CNPJ e validade.
 */
/** Serviços fiscais que um CNPJ emite: os marcados para ele e os que valem para todos. */
export const servedBy = (entityId: number): Prisma.Fiscal_ServiceCodeWhereInput => ({ OR: [{ entityIds: { isEmpty: true } }, { entityIds: { has: entityId } }] });

@Injectable()
export class FiscalSettingsService {
  constructor(private readonly prisma: PrismaService, private readonly entities: CompanyEntityService) {}

  /** CNPJ do grupo de uma operação fiscal: o informado ou o padrão. */
  entityOf(companyId: number, entityId?: unknown) {
    return this.entities.resolveId(companyId, entityId);
  }

  /** Configuração fiscal de um CNPJ do grupo (criada na primeira vez). */
  async settingsRow(companyId: number, entityId?: number | null) {
    const id = await this.entities.resolveId(companyId, entityId ?? undefined);
    const found = await this.prisma.fiscal_Settings.findUnique({ where: { entityId: id } });
    if (found) return found;
    const entity = await this.prisma.company_Entity.findUnique({ where: { id }, select: { municipalRegistration: true } });
    try {
      return await this.prisma.fiscal_Settings.upsert({ where: { entityId: id }, create: { companyId, entityId: id, municipalRegistration: entity?.municipalRegistration?.slice(0, 15) ?? null }, update: {} });
    } catch (err) {
      // primeira abertura da tela Fiscal: duas requisições criam ao mesmo tempo e a segunda bate na chave única (P2002); relê a da outra
      if ((err as { code?: string })?.code !== 'P2002') throw err;
      return this.prisma.fiscal_Settings.findUniqueOrThrow({ where: { entityId: id } });
    }
  }

  /** Emitente da nota: o CNPJ do grupo (endereço, cidade, contato). */
  async emitter(companyId: number, entityId?: number | null): Promise<Emitter> {
    const e = await this.entities.identity(companyId, entityId);
    return {
      companyId, entityId: e.entityId, tradeName: e.tradeName, cnpj: e.cnpj, name: e.name, ibge: e.ibge, cityName: e.cityName, uf: e.uf,
      address: e.address, email: e.email, phone: e.phone, logoUrl: e.logoUrl,
    };
  }

  /** Situação fiscal de cada CNPJ do grupo (pronto para emitir? o que falta?). */
  async overview(companyId: number) {
    const list = await this.entities.list(companyId);
    return Promise.all(list.map(async (e) => {
      const info = await this.get(companyId, e.id);
      return { entityId: e.id, tradeName: e.tradeName, cnpj: e.cnpj, color: e.color, environment: info.environment, hasCertificate: info.hasCertificate, certificateDaysLeft: info.certificateDaysLeft, ready: info.ready, pending: info.pending };
    }));
  }

  /** O que a tela de configuração mostra, com a lista do que falta para emitir. */
  async get(companyId: number, entityId?: number | null) {
    const id = await this.entities.resolveId(companyId, entityId ?? undefined);
    const serviceWhere: Prisma.Fiscal_ServiceCodeWhereInput = { companyId, inactiveAt: null, ...servedBy(id) };
    const [row, emitter, services] = await Promise.all([
      this.settingsRow(companyId, id),
      this.emitter(companyId, id),
      this.prisma.fiscal_ServiceCode.count({ where: serviceWhere }),
    ]);
    const { certificateEncrypted, ...rest } = row;
    const pending: string[] = [];
    if (!process.env.FISCAL_SECRET) pending.push('O servidor ainda não tem a chave FISCAL_SECRET (sem ela o certificado não pode ser guardado).');
    if (!emitter.ibge) pending.push(`Cadastre a cidade do CNPJ ${emitter.tradeName} (Empresa → CNPJs): o código IBGE sai dela.`);
    if (!certificateEncrypted) pending.push(`Envie o certificado digital A1 (.pfx) de ${emitter.tradeName} (Empresa → CNPJs → aba Fiscal).`);
    if (row.certificateValidTo && row.certificateValidTo.getTime() < Date.now()) pending.push('O certificado digital venceu. Envie o novo.');
    if (row.certificateDocument && row.certificateDocument.slice(0, 8) !== emitter.cnpj.slice(0, 8)) pending.push(`O certificado é de outro CNPJ. Envie o certificado de ${emitter.tradeName}.`);
    if (row.simplesNacional === 3 && (row.simplesTotalRate === null || Number(row.simplesTotalRate) <= 0)) pending.push('Informe o % aproximado dos tributos no Simples (vai na nota).');
    if (!services) pending.push('Cadastre pelo menos um serviço fiscal (código de tributação nacional).');
    if (row.ibsCbsEnabled) {
      const missing = await this.prisma.fiscal_ServiceCode.count({ where: { ...serviceWhere, AND: [{ OR: [{ ibsCbsIndOp: null }, { ibsCbsClassTrib: null }] }] } });
      if (missing) pending.push(`IBS/CBS ligado: ${missing} serviço(s) fiscal(is) sem indicador da operação ou cClassTrib.`);
    }
    const daysLeft = row.certificateValidTo ? Math.floor((row.certificateValidTo.getTime() - Date.now()) / 86400000) : null;
    return {
      ...rest,
      simplesTotalRate: row.simplesTotalRate === null ? null : Number(row.simplesTotalRate),
      hasCertificate: !!certificateEncrypted,
      certificateDaysLeft: daysLeft,
      emitter,
      serviceCodes: services,
      ready: pending.length === 0,
      pending,
    };
  }

  /**
   * Preferências que valem para o grupo todo (e-mail automático, observações,
   * IBS/CBS, data da NFS-e de locação, emissão automática de treinamento):
   * gravadas em todos os CNPJs, para a tela não precisar escolher um.
   */
  async updatePreferences(actor: FiscalActor, body: Record<string, unknown>) {
    const picked = Object.fromEntries(PREFERENCE_FIELDS.filter((f) => f in body).map((f) => [f, body[f]]));
    const list = await this.entities.list(actor.companyId);
    for (const e of list) await this.update(actor, picked, e.id);
    return this.get(actor.companyId);
  }

  async update(actor: FiscalActor, body: Record<string, unknown>, entityId?: unknown) {
    const id = await this.entities.resolveId(actor.companyId, entityId ?? body.entityId);
    const current = await this.settingsRow(actor.companyId, id);
    const data: Prisma.Fiscal_SettingsUpdateInput = { updatedByUserId: actor.userId };
    for (const field of SETTINGS_FIELDS) {
      if (!(field in body)) continue;
      const value = body[field];
      switch (field) {
        case 'environment':
          if (value !== 'restrita' && value !== 'producao') throw new BadRequestException('Ambiente inválido');
          data.environment = value;
          break;
        case 'municipalRegistration':
          data.municipalRegistration = clean(value, 15) || null;
          break;
        case 'simplesNacional': {
          const n = Number(value);
          if (![1, 2, 3].includes(n)) throw new BadRequestException('Situação no Simples inválida');
          data.simplesNacional = n;
          break;
        }
        case 'simplesRegime': {
          const n = value === null || value === '' ? null : Number(value);
          if (n !== null && ![1, 2, 3].includes(n)) throw new BadRequestException('Regime de apuração do Simples inválido');
          data.simplesRegime = n;
          break;
        }
        case 'specialRegime': {
          const n = Number(value);
          if (![0, 1, 2, 3, 4, 5, 6, 9].includes(n)) throw new BadRequestException('Regime especial inválido');
          data.specialRegime = n;
          break;
        }
        case 'simplesTotalRate': {
          const n = value === null || value === '' ? null : toNumber(value);
          if (n !== null && (n < 0 || n > 100)) throw new BadRequestException('O % aproximado dos tributos vai de 0 a 100');
          data.simplesTotalRate = n;
          break;
        }
        case 'pisCofinsCst': {
          const cst = digits(value).padStart(2, '0');
          if (!CST_VALUES.has(cst)) throw new BadRequestException('CST do PIS/COFINS inválido');
          data.pisCofinsCst = cst;
          break;
        }
        case 'dpsSeries': {
          const n = Number(digits(value));
          if (!n || n < 1 || n > 49999) throw new BadRequestException('A série da DPS de sistema próprio vai de 1 a 49999');
          data.dpsSeries = String(n);
          break;
        }
        case 'nextDpsNumber':
        case 'nextDpsNumberTest': {
          const n = Number(value);
          if (!Number.isInteger(n) || n < 1) throw new BadRequestException('O próximo número da DPS precisa ser inteiro e maior que zero');
          const used = await this.prisma.fiscal_Invoice.aggregate({
            where: { companyId: actor.companyId, entityId: id, environment: field === 'nextDpsNumber' ? 'producao' : 'restrita', dpsSeries: String(body.dpsSeries ?? current.dpsSeries) },
            _max: { dpsNumber: true },
          });
          if (used._max.dpsNumber && n <= used._max.dpsNumber) throw new BadRequestException(`O número ${used._max.dpsNumber} já foi usado nesta série: o próximo precisa ser maior.`);
          data[field] = n;
          break;
        }
        case 'ibsCbsEnabled':
          data.ibsCbsEnabled = !!value;
          break;
        case 'rentalNfseFrom': {
          const text = String(value ?? '').slice(0, 10);
          if (value && !/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new BadRequestException('Data da NFS-e de locação inválida');
          data.rentalNfseFrom = value ? new Date(`${text}T00:00:00.000Z`) : null;
          break;
        }
        case 'autoEmitTraining':
          data.autoEmitTraining = !!value;
          // só os pagamentos de agora em diante: ligar não emite o que já estava pago
          if (value && !current.autoEmitTraining) data.autoEmitTrainingSince = new Date();
          if (!value) data.autoEmitTrainingSince = null;
          break;
        case 'defaultNotes':
          data.defaultNotes = clean(value) ? String(value).slice(0, 4000) : null;
          break;
      }
    }
    await this.prisma.fiscal_Settings.update({ where: { id: current.id }, data });
    return this.get(actor.companyId, id);
  }

  // ------------------------------------------------------------------ certificado

  async saveCertificate(actor: FiscalActor, file: Buffer | undefined, password: unknown, entityId?: unknown) {
    const id = await this.entities.resolveId(actor.companyId, entityId);
    if (!file?.length) throw new BadRequestException('Envie o arquivo do certificado (.pfx ou .p12)');
    if (file.length > 50_000) throw new BadRequestException('Arquivo grande demais para um certificado A1');
    let cert: LoadedCertificate;
    try {
      cert = loadCertificate(file, String(password ?? ''));
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Certificado inválido');
    }
    if (cert.validTo.getTime() < Date.now()) throw new BadRequestException(`Este certificado venceu em ${cert.validTo.toLocaleDateString('pt-BR')}.`);
    const emitter = await this.emitter(actor.companyId, id);
    if (cert.document && cert.document.length === 14 && cert.document.slice(0, 8) !== emitter.cnpj.slice(0, 8)) {
      throw new BadRequestException(`O certificado é do CNPJ ${cert.document}, mas ${emitter.tradeName} é ${emitter.cnpj}.`);
    }
    let encrypted: string;
    try {
      encrypted = encryptCertificate(file, String(password ?? ''));
    } catch (error) {
      throw new BadRequestException(error instanceof CertificateError ? error.message : 'Não foi possível guardar o certificado');
    }
    const row = await this.settingsRow(actor.companyId, id);
    await this.prisma.fiscal_Settings.update({
      where: { id: row.id },
      data: {
        certificateEncrypted: encrypted,
        certificateSubject: cert.subject.slice(0, 255),
        certificateDocument: cert.document,
        certificateValidFrom: cert.validFrom,
        certificateValidTo: cert.validTo,
        certificateUpdatedAt: new Date(),
        updatedByUserId: actor.userId,
      },
    });
    return this.get(actor.companyId, id);
  }

  async removeCertificate(actor: FiscalActor, entityId?: unknown) {
    const id = await this.entities.resolveId(actor.companyId, entityId);
    const row = await this.settingsRow(actor.companyId, id);
    await this.prisma.fiscal_Settings.update({
      where: { id: row.id },
      data: { certificateEncrypted: null, certificateSubject: null, certificateDocument: null, certificateValidFrom: null, certificateValidTo: null, certificateUpdatedAt: new Date(), updatedByUserId: actor.userId },
    });
    return this.get(actor.companyId, id);
  }

  /** Certificado aberto, pronto para assinar e conectar. */
  async certificate(companyId: number, entityId?: number | null): Promise<LoadedCertificate> {
    const row = await this.settingsRow(companyId, entityId);
    if (!row.certificateEncrypted) {
      const e = await this.emitter(companyId, row.entityId);
      throw new BadRequestException(`Envie o certificado digital A1 de ${e.tradeName} em Empresa → CNPJs → ${e.tradeName} → aba Fiscal.`);
    }
    try {
      const { pfx, password } = decryptCertificate(row.certificateEncrypted);
      const cert = loadCertificate(pfx, password);
      if (cert.validTo.getTime() < Date.now()) throw new BadRequestException('O certificado digital venceu. Envie o novo em Empresa → CNPJs, na aba Fiscal do CNPJ.');
      return cert;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(error instanceof Error ? error.message : 'Não foi possível abrir o certificado');
    }
  }

  /** Testa a conexão com o ambiente nacional usando o certificado (consulta de uma DPS que não existe). */
  async testConnection(companyId: number, entityId?: unknown) {
    const id = await this.entities.resolveId(companyId, entityId);
    const [row, emitter] = await Promise.all([this.settingsRow(companyId, id), this.emitter(companyId, id)]);
    const cert = await this.certificate(companyId, id);
    const client = new SefinClient(row.environment, cert, 20_000);
    const probe = `DPS${(emitter.ibge ?? '0000000').padStart(7, '0')}2${emitter.cnpj.padStart(14, '0')}${'49999'}${'9'.repeat(15)}`;
    const where = row.environment === 'producao' ? 'produção' : 'produção restrita';
    try {
      // A consulta de uma DPS que não existe responde 404 (ou 400 na produção restrita):
      // qualquer resposta do ambiente nacional que não seja recusa (401/403) prova que o
      // certificado foi aceito na conexão.
      const result = await client.getDps(probe);
      if (result.status === 401 || result.status === 403 || result.status === 495 || result.status === 496) {
        return { ok: false, environment: row.environment, message: 'O ambiente nacional recusou o certificado.' };
      }
      if (result.status >= 500) return { ok: false, environment: row.environment, message: `O ambiente nacional (${where}) está fora do ar agora (HTTP ${result.status}). Tente de novo em alguns minutos.` };
      return { ok: true, environment: row.environment, message: `Conexão com o ambiente nacional (${where}) funcionando: certificado aceito.`, exists: result.status === 200 };
    } catch (error) {
      const message = error instanceof SefinTransportError ? error.message : error instanceof Error ? error.message : 'Falha na conexão';
      return { ok: false, environment: row.environment, message: /403/.test(message) ? 'O ambiente nacional recusou o certificado.' : message };
    }
  }

  // ------------------------------------------------------------------ serviços fiscais

  /** Serviços fiscais; com `entityId`, só os que valem para aquele CNPJ (os dele e os de todos). */
  async listServiceCodes(companyId: number, includeInactive = false, entityId?: number | null) {
    const rows = await this.prisma.fiscal_ServiceCode.findMany({
      where: { companyId, ...(includeInactive ? {} : { inactiveAt: null }), ...(entityId ? servedBy(entityId) : {}) },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    });
    return rows.map((r) => this.serviceCodeOut(r));
  }

  serviceCodeOut(r: Prisma.Fiscal_ServiceCodeGetPayload<object>) {
    const nat = SERVICOS_NACIONAIS.find((s) => s[0] === r.nationalCode);
    const nbs = r.nbsCode ? NBS.find((n) => n[0] === r.nbsCode) : null;
    const indOp = r.ibsCbsIndOp ? IND_OP.find((i) => i[0] === r.ibsCbsIndOp) : null;
    return {
      ...r, issRate: r.issRate === null ? null : Number(r.issRate), nationalLabel: nat ? `${nat[1]} — ${nat[2]}` : null, nbsLabel: nbs?.[1] ?? null,
      defaults: serviceDefaultsOf(r.defaults), rental: isRentalCode(r.nationalCode), nonIss: isNonIssCode(r.nationalCode),
      ibsCbsIndOpLabel: indOp?.[1] ?? null, ibsCbsSuggestion: ibsCbsSuggestionOf(r.nationalCode),
    };
  }

  private serviceCodeData(body: Record<string, unknown>, partial: boolean): Prisma.Fiscal_ServiceCodeUncheckedUpdateInput {
    const data: Prisma.Fiscal_ServiceCodeUncheckedUpdateInput = {};
    if (!partial || 'name' in body) {
      const name = clean(body.name, 120);
      if (!name) throw new BadRequestException('Dê um nome ao serviço fiscal');
      data.name = name;
    }
    if (!partial || 'nationalCode' in body) {
      const code = digits(body.nationalCode).padStart(6, '0');
      if (!SERVICOS_NACIONAIS.some((s) => s[0] === code)) throw new BadRequestException('Código de tributação nacional não encontrado na lista oficial');
      data.nationalCode = code;
    }
    if ('municipalCode' in body) data.municipalCode = clean(body.municipalCode, 20) || null;
    if ('nbsCode' in body) {
      const nbs = digits(body.nbsCode);
      if (nbs && !NBS.some((n) => n[0] === nbs)) throw new BadRequestException('Código NBS não encontrado na tabela oficial');
      data.nbsCode = nbs || null;
    }
    if ('issRate' in body) {
      const rate = body.issRate === null || body.issRate === '' ? null : toNumber(body.issRate);
      if (rate !== null && (rate < 0 || rate > 5)) throw new BadRequestException('A alíquota do ISS vai de 0 a 5%');
      data.issRate = rate;
    }
    if ('issTaxation' in body) {
      const n = Number(body.issTaxation);
      if (![1, 2, 3, 4].includes(n)) throw new BadRequestException('Tributação do ISS inválida');
      data.issTaxation = n;
    }
    if (!partial || 'description' in body) {
      const description = String(body.description ?? '').trim();
      if (!description) throw new BadRequestException('Escreva a descrição padrão do serviço');
      data.description = description.slice(0, 2000);
    }
    if ('isDefault' in body) data.isDefault = !!body.isDefault;
    if ('defaults' in body) {
      const d = serviceDefaultsOf(body.defaults);
      data.defaults = Object.keys(d).length ? (d as Prisma.InputJsonValue) : Prisma.JsonNull;
    }
    // locação e demais códigos 99.02 a 99.05: o ISS não incide (tribISSQN 4), sem retenção nem alíquota
    if (typeof data.nationalCode === 'string' && isNonIssCode(data.nationalCode)) {
      data.issTaxation = 4;
      data.issRate = null;
      if (data.defaults && data.defaults !== Prisma.JsonNull) data.defaults = { ...(data.defaults as object), issWithheld: false } as Prisma.InputJsonValue;
    }
    // CNPJs que emitem o serviço (vazio = todos); "entityId" das telas antigas vira lista de um
    if ('entityIds' in body || 'entityId' in body) {
      const raw = 'entityIds' in body ? body.entityIds : body.entityId === null || body.entityId === '' ? [] : [body.entityId];
      const list = (Array.isArray(raw) ? raw : [raw]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      data.entityIds = [...new Set(list)];
      data.entityId = null;
    }
    if ('ibsCbsIndOp' in body) {
      const code = digits(body.ibsCbsIndOp);
      if (code && !IND_OP.some((i) => i[0] === code)) throw new BadRequestException('Indicador da operação não encontrado no Anexo C');
      data.ibsCbsIndOp = code || null;
    }
    if ('ibsCbsClassTrib' in body) {
      const code = digits(body.ibsCbsClassTrib);
      if (code && code.length !== 6) throw new BadRequestException('O cClassTrib tem 6 dígitos (os 3 primeiros são o CST)');
      data.ibsCbsClassTrib = code || null;
    }
    return data;
  }

  async createServiceCode(actor: FiscalActor, body: Record<string, unknown>) {
    const data = this.serviceCodeData(body, false) as Prisma.Fiscal_ServiceCodeUncheckedCreateInput;
    data.entityIds = await this.checkEntities(actor.companyId, data.entityIds as number[] | undefined);
    const created = await this.prisma.$transaction(async (tx) => {
      // um serviço padrão no grupo (vem escolhido na nota nova quando o CNPJ o emite)
      if (data.isDefault) await tx.fiscal_ServiceCode.updateMany({ where: { companyId: actor.companyId }, data: { isDefault: false } });
      return tx.fiscal_ServiceCode.create({ data: { ...data, companyId: actor.companyId } });
    });
    return this.serviceCodeOut(created);
  }

  async updateServiceCode(actor: FiscalActor, id: number, body: Record<string, unknown>) {
    const found = await this.prisma.fiscal_ServiceCode.findFirst({ where: { id, companyId: actor.companyId } });
    if (!found) throw new NotFoundException('Serviço fiscal não encontrado');
    const data = this.serviceCodeData(body, true);
    if (Array.isArray(data.entityIds)) data.entityIds = await this.checkEntities(actor.companyId, data.entityIds as number[]);
    if ('active' in body) data.inactiveAt = body.active ? null : new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      if (data.isDefault) await tx.fiscal_ServiceCode.updateMany({ where: { companyId: actor.companyId, id: { not: id } }, data: { isDefault: false } });
      return tx.fiscal_ServiceCode.update({ where: { id }, data });
    });
    return this.serviceCodeOut(updated);
  }

  /** Confere se os CNPJs escolhidos são do grupo (e visíveis para o usuário). */
  private async checkEntities(companyId: number, ids?: number[]): Promise<number[]> {
    const list = ids ?? [];
    for (const id of list) await this.entities.resolveId(companyId, id);
    return list;
  }

  // ------------------------------------------------------------------ tabelas oficiais

  searchNationalCodes(q: unknown) {
    const term = normalizeName(q);
    const code = digits(q);
    // "0802", "08.02" ou "802" acham o 080201; texto busca na descrição
    const byCode = (s: (typeof SERVICOS_NACIONAIS)[number]) => s[0].startsWith(code) || s[0].startsWith(`0${code}`) || digits(s[1]).startsWith(code);
    const textOnly = term.replace(/[\d\s]+/g, '');
    return SERVICOS_NACIONAIS.filter((s) => (!term && !code) || (code && byCode(s)) || (textOnly && normalizeName(`${s[1]} ${s[2]}`).includes(term)))
      .slice(0, 40)
      .map(([codigo, item, descricao]) => ({ code: codigo, item, description: descricao }));
  }

  listIndOp() {
    return IND_OP.map(([code, description, place]) => ({ code, description, place }));
  }

  searchNbs(q: unknown) {
    const term = normalizeName(q);
    const code = digits(q);
    return NBS.filter((n) => (!term && !code) || (code && n[0].startsWith(code)) || (term && normalizeName(n[1]).includes(term)))
      .slice(0, 40)
      .map(([codigo, descricao]) => ({ code: codigo, description: descricao }));
  }
}

/**
 * Sugestão de indicador da operação e cClassTrib pelo item da lista de serviços
 * (Anexo VIII, ainda "trabalho inicial": o contador confirma). Locação de bens
 * móveis (99.04) não está no anexo: vai o indicador geral com aviso.
 */
export function ibsCbsSuggestionOf(nationalCode: string): { indOp: string; classTrib: string; name: string; note?: string } | null {
  const item = `${nationalCode.slice(0, 2)}.${nationalCode.slice(2, 4)}`;
  if (item === '99.04') return { indOp: '100301', classTrib: '000001', name: 'Situações tributadas integralmente pelo IBS e CBS.', note: 'Locação de bens móveis ainda não está na tabela de correlação: confirme com o contador.' };
  const found = CORRELACAO_IBSCBS[item];
  return found ? { indOp: found[0], classTrib: found[1], name: found[2] } : null;
}
