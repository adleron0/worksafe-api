import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as nock from 'nock';
import * as request from 'supertest';
import PDFDocument = require('pdfkit');
import { encryptPayload } from 'src/utils/crypto';
import { PrivateStorageService } from 'src/common/storage/private-storage.service';
import { ToolCatalogService } from 'src/features/ai/tools/tool-catalog.service';
import { ToolContext } from 'src/features/ai/tools/tool.types';
import { BOT_DEFAULTS } from 'src/features/ai/bots/bot.defaults';
import { makeTestPfx } from 'src/features/fiscal/test-certificate';
import { ADN_URLS, packXml } from 'src/features/fiscal/sefin.client';
import { parsePgdas } from 'src/features/fiscal/pgdas';
import { FiscalTaxCheckService } from 'src/features/fiscal/tax-check.service';
import { annexFor, expectedDas, pct, pisCofinsRetentionEnded, semesterOf, simplesRates } from 'src/features/fiscal/simples';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb, setUserPermissions } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * Faturamento dos 12 meses por trás dos panos (Helena): notas que o CNPJ emitiu
 * fora do sistema lidas do ambiente nacional (sem conta a receber), extrato do
 * PGDAS-D lido sem IA, prioridade digitado/extrato > notas > falta, a pergunta
 * do "!", a tabela do Simples de 2027 e a escolha de IBS/CBS por semestre.
 */
process.env.FISCAL_SECRET = 'chave-fiscal-de-teste-com-32-chars!!';

describe('Helena: faturamento dos 12 meses por trás dos panos (e2e)', () => {
  const ALL = ['usar_mcp', 'usar_bots', 'usar_bot_fiscal', 'view_nfse', 'emitir_nfse', 'config_fiscal', 'list_financeiro', 'create_financeiro', 'update_financeiro'];
  const NOVAS = ['ler_extrato_simples', 'perguntas_do_faturamento', 'salvar_regime_ibs_cbs'];
  const CNPJ = '12345678000195';
  const ADN = ADN_URLS.producao;
  const KOWN1 = '26116062123456780001950000000000001026110000000010';
  const KOWN2 = '26116062123456780001950000000000001126110000000011';
  const KSYS = '26116062123456780001950000000000001226110000000012';
  const KFORN = '26116062112223330001810000000000000526110000000005';
  let jwt: JwtService;
  let catalog: ToolCatalogService;
  let storage: PrivateStorageService;
  let taxes: FiscalTaxCheckService;
  let userId = 0;

  beforeAll(async () => {
    blockRealNetwork();
    const app = await bootTestApp();
    jwt = app.get(JwtService); catalog = app.get(ToolCatalogService); storage = app.get(PrivateStorageService); taxes = app.get(FiscalTaxCheckService);
  });
  afterAll(async () => { await shutdownTestApp(); resetAsaasMock(); nock.cleanAll(); });
  beforeEach(async () => { await resetDb(); await flushCache(); nock.cleanAll(); });

  const auth = (companyId: number, permissions: string[] = ALL) => ({ Authorization: `Bearer ${jwt.sign({ data: encryptPayload({ sub: userId, companyId, permissions, profile: 'admin' }) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` });
  const api = () => request(httpServer());

  async function cenario(opts: { cert?: boolean } = {}) {
    const db = testDb();
    const state = await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } });
    const city = await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } });
    const company = await makeCompany({ cnpj: CNPJ, stateId: state.id, cityId: city.id, address: 'Rua da Aurora', addressNumber: '100', neighborhood: 'Boa Vista' });
    userId = (await makeSeller(company.id)).id;
    await setUserPermissions(userId, ALL);
    const h = auth(company.id);
    await api().put('/fiscal/settings').set(h).send({ simplesNacional: 3, simplesRegime: 1, simplesTotalRate: 6 }).expect(200);
    if (opts.cert) {
      await api().post('/fiscal/settings/certificate').set(h).field('password', 'teste123').attach('file', makeTestPfx(CNPJ), 'e.pfx').expect(200);
      await api().put('/fiscal/settings').set(h).send({ environment: 'producao' }).expect(200);
    }
    const entity = await db.company_Entity.findFirstOrThrow({ where: { companyId: company.id } });
    const ctx: ToolContext = { userId, companyId: company.id, permissions: ALL, origin: 'mcp' };
    const call = async (tool: string, input: Record<string, unknown> = {}, extra: Partial<ToolContext> = {}) => {
      const out = await catalog.call({ ...ctx, ...extra }, tool, input, null);
      return { ...out, data: JSON.parse(out.content) };
    };
    /** Nota autorizada de produção do sistema, direto no banco. */
    const note = (month: string, gross: number, accessKey: string | null = null, issWithheld = false) => db.fiscal_Invoice.create({ data: {
      companyId: company.id, entityId: entity.id, status: 'autorizada', environment: 'producao', provider: 'sefin', number: String(Math.floor(Math.random() * 9000) + 1000), accessKey,
      taker: { name: 'Indústria Alfa SA', document: '11222333000181' }, service: { nationalCode: '170501' }, description: 'Serviço', placeOfService: '2611606',
      competence: new Date(`${month}-10T00:00:00Z`), grossValue: gross, issRate: 5, issValue: gross * 0.05, issWithheld, netValue: gross,
    } });
    return { company, entity, h, call, note };
  }

  /** NFS-e no leiaute nacional (só os campos que o sistema lê). */
  const nfse = (key: string, n: string, issuer: string, taker: string, competence: string, gross: number, extra = '') =>
    `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infNFSe Id="NFS${key}"><nNFSe>${n}</nNFSe><cStat>100</cStat><dhProc>${competence}T10:00:00-03:00</dhProc>` +
    `<emit><CNPJ>${issuer}</CNPJ><xNome>Emitente</xNome></emit><valores><vISSQN>${(gross * 0.05).toFixed(2)}</vISSQN><vLiq>${gross.toFixed(2)}</vLiq></valores>` +
    `<DPS><infDPS><dCompet>${competence}</dCompet><toma><CNPJ>${taker}</CNPJ><xNome>Cliente Beta</xNome></toma><serv><cServ><xDescServ>Treinamento NR-35</xDescServ></cServ></serv>` +
    `<valores><vServPrest><vServ>${gross.toFixed(2)}</vServ></vServPrest>${extra}</valores></infDPS></DPS></infNFSe></NFSe>`;
  const cancelEvent = (key: string) =>
    `<evento xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infEvento Id="EVT${key}101101001"><verAplic>1</verAplic><ambGer>2</ambGer><nSeqEvento>1</nSeqEvento><dhProc>2026-11-20T10:00:00-03:00</dhProc><nDFSe>1</nDFSe>` +
    `<pedRegEvento versao="1.01"><infPedReg Id="PRE${key}101101"><tpAmb>1</tpAmb><verAplic>1</verAplic><dhEvento>2026-11-20T10:00:00-03:00</dhEvento><CNPJAutor>${CNPJ}</CNPJAutor><chNFSe>${key}</chNFSe><nPedRegEvento>1</nPedRegEvento>` +
    `<e101101><xDesc>Cancelamento de NFS-e</xDesc><cMotivo>1</cMotivo><xMotivo>Erro na emissão da nota</xMotivo></e101101></infPedReg></pedRegEvento></infEvento></evento>`;

  /** PDF parecido com o extrato do PGDAS-D: CNPJ, PA, RBT12 e a seção "Receitas Brutas Anteriores" em grade. */
  const pgdasPdf = (cnpj = '12.345.678/0001-95') => new Promise<Buffer>((resolve) => {
    const doc = new PDFDocument({ margin: 30, size: 'A4' });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.fontSize(9);
    doc.text('Extrato do Simples Nacional', 30, 30);
    doc.text(`CNPJ Matriz: ${cnpj}   Nome empresarial: EMPRESA TESTE LTDA`, 30, 45);
    doc.text('Período de Apuração (PA): 12/2026', 30, 60);
    doc.text('Receita Bruta do PA (RPA) - Competência   70.000,00   0,00   70.000,00', 30, 75);
    doc.text('Receita bruta acumulada nos doze meses anteriores ao PA (RBT12)   786.000,00   0,00   786.000,00', 30, 90);
    doc.text('2.2) Receitas Brutas Anteriores (R$)', 30, 120);
    doc.text('2.2.1) Mercado Interno', 30, 135);
    const months = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2025, 11 + i, 1)).toISOString().slice(0, 7));
    const values = months.map((_, i) => 60000 + i * 1000); // 60 mil a 71 mil = 786 mil
    for (let row = 0; row < 2; row++) {
      months.slice(row * 6, row * 6 + 6).forEach((m, i) => doc.text(m.split('-').reverse().join('/'), 30 + i * 85, 150 + row * 30));
      values.slice(row * 6, row * 6 + 6).forEach((v, i) => doc.text(v.toLocaleString('pt-BR', { minimumFractionDigits: 2 }), 30 + i * 85, 162 + row * 30));
    }
    doc.text('2.2.2) Mercado Externo', 30, 220);
    doc.text('11/2026', 30, 235);
    doc.text('500,00', 30, 247);
    doc.text('2.3) Folha de Salários Anteriores (R$)', 30, 270);
    doc.text('01/2026   12.000,00', 30, 285);
    doc.end();
  });

  it('tabela do Simples de 2027: CBS no lugar de PIS/COFINS, IBS pequeno, 6ª faixa a 32,90% e IBS/CBS fora do DAS', () => {
    expect(annexFor('2026-12')!.key).toBe('lc155');
    expect(annexFor('2027-01')!.key).toBe('lc214-2027');
    expect(annexFor('2029-01')).toBeNull();
    // 4ª faixa, 1,2 mi: efetiva 13,03% nas duas tabelas; a repartição muda
    const r26 = simplesRates(1200000, '2026-12')!;
    const r27 = simplesRates(1200000, '2027-03')!;
    expect(r27).toMatchObject({ faixa: 4, effective: 0.1303, table: 'lc214-2027' });
    expect(r27.byTribute.pis).toBeUndefined();
    expect(r27.byTribute.cofins).toBeUndefined();
    expect(r27.byTribute.cbs).toBeCloseTo(0.1303 * 0.1641, 8);
    expect(r27.byTribute.ibs).toBeCloseTo(0.1303 * 0.0019, 8);
    expect(pct(r27.issEffective)).toBe(pct(r26.issEffective)); // ISS igual (32,5%)
    const sum = (r: typeof r27) => Object.values(r.byTribute).reduce((s, v) => s + (v ?? 0), 0);
    expect(sum(r27)).toBeCloseTo(r27.effective, 6);
    // 5ª faixa acima do teto: ISS em 5% e o resto pelos % de redistribuição (com o IBS)
    const r5 = simplesRates(3000000, '2027-06')!;
    expect(r5.issCapped).toBe(true);
    expect(r5.byTribute.iss).toBe(0.05);
    expect(r5.byTribute.ibs).toBeCloseTo((r5.effective - 0.05) * 0.0026, 8);
    expect(sum(r5)).toBeCloseTo(r5.effective, 6);
    // 6ª faixa de 2027: 32,90%
    expect(simplesRates(4000000, '2027-01')!.nominal).toBe(0.329);
    expect(simplesRates(4000000, '2026-01')!.nominal).toBe(0.33);
    // IBS/CBS fora: a guia sai sem as duas parcelas
    const inside = expectedDas(r27, 100000, 0);
    const outside = expectedDas(r27, 100000, 0, { ibsCbsOutside: true });
    expect(outside.byTribute.cbs).toBeUndefined();
    expect(outside.outsideDas.cbs).toBe(inside.byTribute.cbs);
    expect(outside.total).toBeCloseTo(inside.total - inside.byTribute.cbs! - inside.byTribute.ibs!, 2);
    // retenção de PIS/COFINS acaba em 2027; semestres
    expect(pisCofinsRetentionEnded('2026-12-31')).toBe(false);
    expect(pisCofinsRetentionEnded('2027-01-01')).toBe(true);
    expect(semesterOf('2027-06')).toBe('2027-1');
    expect(semesterOf('2027-07')).toBe('2027-2');
  });

  it('leitura do texto do extrato: pares em linha ou em grade, interno + externo, para antes da folha e recusa quando não bate', () => {
    const grid = parsePgdas([
      'CNPJ: 12.345.678/0001-95', 'Período de Apuração (PA): 03/2026',
      '2.2) Receitas Brutas Anteriores (R$)', '2.2.1) Mercado Interno', '01/2026 02/2026', '1.000,00 2.000,50',
      '2.2.2) Mercado Externo', '02/2026 100,00', '2.3) Folha de Salários Anteriores (R$)', '01/2026 9.999,00',
    ].join('\n'));
    expect(grid.errors).toEqual([]);
    expect(grid).toMatchObject({ cnpj: '12345678000195', pa: '2026-03' });
    expect(grid.months).toEqual([{ month: '2026-01', internal: 1000, external: 0, total: 1000 }, { month: '2026-02', internal: 2000.5, external: 100, total: 2100.5 }]);
    const broken = parsePgdas('2.2) Receitas Brutas Anteriores (R$)\nMercado Interno\n01/2026 02/2026\n1.000,00\nFolha de Salários');
    expect(broken.months).toEqual([]);
    expect(broken.errors[0]).toContain('não bate');
    expect(parsePgdas('Documento qualquer 01/2026 1.000,00').errors[0]).toContain('Receitas Brutas Anteriores');
  });

  it('extrato do PGDAS-D em PDF: grava os meses com origem extrato, confere o RBT12 e recusa CNPJ de fora', async () => {
    const { company, entity, h } = await cenario();
    await api().post('/fiscal/revenue/pgdas').set(h).attach('file', Buffer.from('não é pdf'), 'x.pdf').expect(400);
    await api().post('/fiscal/revenue/pgdas').set(h).attach('file', await pgdasPdf('99.888.777/0001-66'), 'outro.pdf').expect(400);
    await api().post('/fiscal/revenue/pgdas').set(auth(company.id, ['view_nfse'])).attach('file', await pgdasPdf(), 'e.pdf').expect(403);

    const out = (await api().post('/fiscal/revenue/pgdas').set(h).attach('file', await pgdasPdf(), 'extrato.pdf').expect(200)).body;
    expect(out.entity.id).toBe(entity.id);
    expect(out.pa).toBe('2026-12');
    expect(out.rbt12Check).toEqual({ printed: 786000, sum: 786000, matches: true });
    // 12 meses anteriores + a receita do próprio PA (dez/2026, se já chegou)
    const nov = out.saved.find((m: any) => m.month === '2026-11');
    expect(nov).toMatchObject({ value: 71500, changed: 'novo' }); // 71 mil interno + 500 externo
    const rows = await testDb().fiscal_MonthlyRevenue.findMany({ where: { entityId: entity.id }, orderBy: { month: 'asc' } });
    expect(rows.length).toBeGreaterThanOrEqual(12);
    expect(rows.every((r) => r.source === 'pgdas')).toBe(true);
    expect(rows[0].notes).toContain('PGDAS-D');

    const view = (await api().get('/fiscal/revenue?month=2026-12').set(h).expect(200)).body;
    expect(view.complete).toBe(true);
    expect(view.rbt12).toBe(786500);
    expect(view.months.find((m: any) => m.month === '2026-11')).toMatchObject({ source: 'extrato', origins: ['extrato'], value: 71500 });

    // de novo, com um mês digitado diferente antes: avisa o que mudou
    await api().put('/fiscal/revenue').set(h).send({ months: [{ month: '2026-10', value: 1 }] }).expect(200);
    const again = (await api().post('/fiscal/revenue/pgdas').set(h).attach('file', await pgdasPdf(), 'extrato.pdf').expect(200)).body;
    expect(again.saved.find((m: any) => m.month === '2026-10')).toMatchObject({ before: 1, beforeSource: 'digitado', changed: 'mudou', value: 70000 });
  });

  it('notas emitidas fora (Omie) vindas do ambiente nacional: releitura desde o NSU 0, somam no mês, sem conta a receber, e o cancelamento tira', async () => {
    const { company, entity, h, note } = await cenario({ cert: true });
    // produção já tinha lido as recebidas até o NSU 5: as emitidas pelo CNPJ ficaram para trás
    await testDb().fiscal_Settings.updateMany({ where: { companyId: company.id }, data: { receivedLastNsu: 5 } });
    await note('2026-10', 1000, KSYS); // a do sistema também aparece na distribuição: não conta duas vezes
    nock(ADN).get('/DFe/0').query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(200, { LoteDFe: [
      { NSU: 1, ChaveAcesso: KOWN1, TipoDocumento: 'NFSE', ArquivoXml: packXml(nfse(KOWN1, '501', CNPJ, '11222333000181', '2026-10-15', 3000, '<trib><tribMun><tpRetISSQN>2</tpRetISSQN></tribMun></trib>')) },
      { NSU: 2, ChaveAcesso: KSYS, TipoDocumento: 'NFSE', ArquivoXml: packXml(nfse(KSYS, '12', CNPJ, '11222333000181', '2026-10-20', 1000)) },
      { NSU: 3, ChaveAcesso: KFORN, TipoDocumento: 'NFSE', ArquivoXml: packXml(nfse(KFORN, '5', '11222333000181', CNPJ, '2026-10-05', 800)) },
      { NSU: 6, ChaveAcesso: KOWN2, TipoDocumento: 'NFSE', ArquivoXml: packXml(nfse(KOWN2, '502', CNPJ, '11222333000181', '2026-11-03', 2000)) },
    ] });
    nock(ADN).get('/DFe/6').query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(404, {});
    const sync = (await api().post('/fiscal/received/sync').set(h).expect(200)).body;
    expect(sync).toMatchObject({ issued: 2, created: 0, lastNsu: 6 }); // a recebida do NSU 3 já tinha sido lida antes
    const settings = await testDb().fiscal_Settings.findFirstOrThrow({ where: { companyId: company.id } });
    expect(settings).toMatchObject({ receivedLastNsu: 6, issuedLastNsu: 6, issuedNsuEnvironment: 'producao' });

    const stored = await testDb().fiscal_IssuedElsewhere.findMany({ where: { companyId: company.id }, orderBy: { nsu: 'asc' } });
    expect(stored.map((r) => r.accessKey)).toEqual([KOWN1, KOWN2]);
    expect(stored[0]).toMatchObject({ entityId: entity.id, number: '501', takerName: 'Cliente Beta', issWithheld: true, status: 'autorizada' });
    // nada de financeiro nem de lista de notas
    expect(await testDb().financialRecords.count({ where: { companyId: company.id } })).toBe(0);
    expect(await testDb().fiscal_Invoice.count({ where: { companyId: company.id } })).toBe(1);

    const view = (await api().get('/fiscal/revenue?month=2026-12').set(h).expect(200)).body;
    const oct = view.months.find((m: any) => m.month === '2026-10');
    expect(oct).toMatchObject({ value: 4000, source: 'notas', origins: ['notas_sistema', 'emitidas_fora'], issWithheldValue: 3000 });
    expect(oct.elsewhere).toMatchObject({ count: 1, value: 3000 });
    expect(view.months.find((m: any) => m.month === '2026-11')).toMatchObject({ value: 2000, origins: ['emitidas_fora'] });

    // o digitado vale mais que as notas
    await api().put('/fiscal/revenue').set(h).send({ months: [{ month: '2026-10', value: 4200 }] }).expect(200);
    const month = (await api().get('/fiscal/tax-month?month=2026-10').set(h).expect(200)).body;
    expect(month).toMatchObject({ revenue: 4200, revenueSource: 'digitado' });
    expect(month.warnings.join(' ')).toContain('diferente da soma das notas');

    // cancelamento distribuído depois: sai do faturamento
    nock(ADN).get('/DFe/6').query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(200, { LoteDFe: [{ NSU: 7, ChaveAcesso: KOWN2, TipoDocumento: 'EVENTO', ArquivoXml: packXml(cancelEvent(KOWN2)) }] });
    nock(ADN).get('/DFe/7').query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(404, {});
    expect((await api().post('/fiscal/received/sync').set(h).expect(200)).body).toMatchObject({ cancelled: 1, issued: 0 });
    expect((await testDb().fiscal_IssuedElsewhere.findFirstOrThrow({ where: { accessKey: KOWN2 } })).status).toBe('cancelada');
    const after = (await api().get('/fiscal/revenue?month=2026-12').set(h).expect(200)).body;
    expect(after.months.find((m: any) => m.month === '2026-11')).toMatchObject({ value: null, source: 'falta' });
  });

  it('com a emissão em Testes, a distribuição continua vindo da produção (as notas reais do Omie entram)', async () => {
    const { company, h } = await cenario({ cert: true });
    await testDb().fiscal_Settings.updateMany({ where: { companyId: company.id }, data: { environment: 'restrita', receivedLastNsu: 4, issuedNsuEnvironment: 'restrita', issuedLastNsu: 4 } });
    const KEY = '35' + '9'.repeat(48);
    nock(ADN).get('/DFe/0').query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(200, { LoteDFe: [
      { NSU: 1, ChaveAcesso: KEY, TipoDocumento: 'NFSE', ArquivoXml: packXml(nfse(KEY, '777', CNPJ, '11222333000181', '2026-09-10', 1500)) },
    ] });
    nock(ADN).get('/DFe/1').query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(400, 'Requisicao invalida: NSU fora do intervalo');
    const res = (await api().post('/fiscal/received/sync').set(h).expect(400)).body;
    expect(JSON.stringify(res)).toContain('NSU fora do intervalo'); // o motivo do 400 aparece
    nock(ADN).get('/DFe/0').query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(200, { LoteDFe: [
      { NSU: 1, ChaveAcesso: KEY, TipoDocumento: 'NFSE', ArquivoXml: packXml(nfse(KEY, '777', CNPJ, '11222333000181', '2026-09-10', 1500)) },
    ] });
    nock(ADN).get('/DFe/1').query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(404, {});
    // a nota do lote antes do erro já ficou guardada: reler não duplica
    expect((await api().post('/fiscal/received/sync').set(h).expect(200)).body).toMatchObject({ issued: 0, seen: 1 });
    const stored = await testDb().fiscal_IssuedElsewhere.findMany({ where: { companyId: company.id } });
    expect(stored.map((r) => r.number)).toEqual(['777']);
    expect(await testDb().fiscal_Settings.findFirstOrThrow({ where: { companyId: company.id } })).toMatchObject({ issuedNsuEnvironment: 'producao', issuedLastNsu: 1, receivedLastNsu: 1 });
  });

  it('2027: escolha de IBS/CBS por semestre muda o DAS esperado e a Helena pergunta só o que falta', async () => {
    const { entity, h, call } = await cenario();
    // 12 meses de 100 mil antes de mar/2027 + o próprio mês
    const months = Array.from({ length: 13 }, (_, i) => ({ month: new Date(Date.UTC(2026, 2 + i, 1)).toISOString().slice(0, 7), value: 100000 }));
    await testDb().fiscal_MonthlyRevenue.createMany({ data: months.map((m) => ({ companyId: entity.companyId, entityId: entity.id, month: m.month, value: m.value, source: 'pgdas' })) });
    const info = (await api().get('/fiscal/tax-month?month=2027-03').set(h).expect(200)).body;
    expect(info.rates.porTributo.cbs).toBeGreaterThan(0);
    expect(info.rates.porTributo.pis).toBeUndefined();
    expect(info.ibsCbs).toMatchObject({ semester: '2027-1', regime: null });
    expect(info.warnings.join(' ')).toContain('salvar_regime_ibs_cbs');
    const inside = info.das.total;
    const regular = info.ibsCbs.dasIfRegular.total;
    expect(regular).toBeLessThan(inside);

    // guia sem IBS/CBS e escolha não informada: a Helena precisa perguntar
    const first = await call('conferir_guia_imposto', { tipo: 'das', empresaId: entity.id, competencia: '2027-03', valorTotal: regular });
    expect(first.data.verdict).toBe('incompleta');
    expect(first.data.perguntarAPessoa.join(' ')).toContain('IBS/CBS');

    await api().put('/fiscal/simples-periods').set(h).send({ entityId: entity.id, period: '2026-2', ibsCbsRegime: 'regular' }).expect(400);
    await api().put('/fiscal/simples-periods').set(h).send({ entityId: entity.id, period: '2027-1', ibsCbsRegime: 'talvez' }).expect(400);
    const saved = await call('salvar_regime_ibs_cbs', { empresaId: entity.id, semestre: '2027-03', regime: 'regular', obs: 'contador' });
    expect(saved.data).toMatchObject({ ok: true, semestre: '1º semestre de 2027' });
    expect((await api().get('/fiscal/simples-periods').set(h).expect(200)).body).toEqual([expect.objectContaining({ period: '2027-1', ibsCbsRegime: 'regular', notes: 'contador' })]);

    const second = await call('conferir_guia_imposto', { tipo: 'das', empresaId: entity.id, competencia: '2027-03', valorTotal: regular });
    expect(second.data.verdict).toBe('ok');
    expect(second.data.perguntarAPessoa).toBeUndefined();
    // julho é outro semestre: volta a perguntar
    expect((await api().get('/fiscal/tax-month?month=2027-07').set(h).expect(200)).body.ibsCbs).toMatchObject({ semester: '2027-2', regime: null });
    // DARF de 2027: só IR e CSLL
    const darf = await call('conferir_guia_imposto', { tipo: 'darf', empresaId: entity.id, competencia: '2027-03', valorTotal: 100 });
    expect(darf.data.porTributo.map((p: any) => p.item)).toEqual(['IR', 'CSLL']);
  });

  it('pendências do "!": meses que faltam por CNPJ, aparecem na equipe para a Helena e somem depois do extrato', async () => {
    const { company, h, call } = await cenario();
    const questions = (await api().get('/fiscal/revenue/questions').set(h).expect(200)).body;
    expect(questions[0]).toMatchObject({ kind: 'faturamento' });
    expect(questions[0].months).toHaveLength(12);
    const tool = await call('perguntas_do_faturamento');
    expect(tool.data.perguntas[0].pergunta).toContain('faltam 12 meses');

    await api().get('/ai/bots').set(h).expect(200); // cria os bots padrão
    const team = (await api().get('/ai/team').set(h).expect(200)).body;
    const helena = team.members.find((m: any) => m.key === 'fiscal');
    expect(helena.questions[0]).toContain('faltam 12 meses');
    expect(team.members.filter((m: any) => m.key !== 'fiscal').every((m: any) => m.questions.length === 0)).toBe(true);
    // sem ver o fiscal (view_nfse), a pergunta não vai
    const blind = (await api().get('/ai/team').set(auth(company.id, ['usar_bots', 'usar_bot_fiscal'])).expect(200)).body;
    expect(blind.members.find((m: any) => m.key === 'fiscal')?.questions ?? []).toEqual([]);
    // o extrato resolve os meses e a pergunta some
    await api().post('/fiscal/revenue/pgdas').set(h).attach('file', await pgdasPdf(), 'extrato.pdf').expect(200);
    const left = (await api().get('/fiscal/revenue/questions').set(h).expect(200)).body;
    expect(left.filter((q: any) => q.kind === 'faturamento')).toEqual([]);
    // a escolha de IBS/CBS: em dezembro pergunta a do semestre seguinte; em março, a do semestre
    const dec = await taxes.pendingQuestions(company.id, '2026-12');
    expect(dec.filter((q) => q.kind === 'ibs_cbs').map((q) => q.period)).toEqual(['2027-1']);
    const mar = await taxes.pendingQuestions(company.id, '2027-03');
    expect(mar.filter((q) => q.kind === 'ibs_cbs').map((q) => q.period)).toEqual(['2027-1']);
    expect((await taxes.pendingQuestions(company.id, '2026-10')).filter((q) => q.kind === 'ibs_cbs')).toEqual([]);
  });

  it('Helena lê o extrato anexado na conversa (sem IA nos números), tem as ferramentas novas e a nota de 2027 sai sem PIS/COFINS', async () => {
    const helena = BOT_DEFAULTS.find((bot) => bot.key === 'fiscal')!;
    expect(helena.tools).toEqual(expect.arrayContaining(NOVAS));
    expect(helena.instructions).toContain('ler_extrato_simples');
    for (const bot of BOT_DEFAULTS) expect(bot.tools.filter((tool) => !catalog.get(tool))).toEqual([]);
    // a leitura do anexo só existe nos bots (o MCP não tem anexo da conversa)
    expect(catalog.visible(null, ALL).map((t) => t.name)).toEqual(expect.arrayContaining(['perguntas_do_faturamento', 'salvar_regime_ibs_cbs']));

    const { company, entity, h, call } = await cenario();
    const bots = (await api().get('/ai/bots').set(h).expect(200)).body as any[];
    const bot = bots.find((b) => b.key === 'fiscal');
    const db = testDb();
    const conversation = await db.ai_Conversation.create({ data: { companyId: company.id, userId, botId: bot.id, title: 'Extrato' } });
    // sem anexo: recusa e explica
    const none = await call('ler_extrato_simples', {}, { origin: 'bots', conversationId: conversation.id, botId: bot.id });
    expect(none.data.erro ?? none.content).toMatch(/PDF/);
    const key = `ai/${company.id}/${conversation.id}/extrato-teste`;
    await storage.put(key, await pgdasPdf(), 'application/pdf');
    await db.ai_Message.create({ data: { conversationId: conversation.id, role: 'user', content: { text: 'segue o extrato', attachments: [{ name: 'extrato-pgdas.pdf', mediaType: 'application/pdf', size: 1, key }] } } });
    const read = await call('ler_extrato_simples', {}, { origin: 'bots', conversationId: conversation.id, botId: bot.id });
    expect(read.data).toMatchObject({ ok: true, empresaId: entity.id, periodoDeApuracao: '12/2026', rbt12Impresso: { bate: true } });
    expect(read.data.gravados.length).toBeGreaterThanOrEqual(12);
    // no MCP não há conversa com anexo
    const mcp = await call('ler_extrato_simples', {});
    expect(mcp.content).toMatch(/anexado|não encontrada|Ferramenta/i);

    // nota de 2027 com PIS/COFINS no pedido: o sistema tira e avisa
    await testDb().fiscal_Settings.updateMany({ where: { companyId: company.id }, data: { environment: 'restrita' } });
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId: company.id } });
    const state = await db.dOM_States.findFirstOrThrow();
    const city = await db.dOM_Cities.findFirstOrThrow();
    const customer = await db.customer.create({ data: { name: 'Alfa', corporateName: 'Indústria Alfa SA', cnpj: '11222333000181', companyId: company.id, rankId: rank.id,
      stateId: state.id, cityId: city.id, street: 'Rua do Bom Jesus', number: 123, neighborhood: 'Recife Antigo', zipcode: '50030230' } });
    const body = { customerId: customer.id, nationalCode: '080201', grossValue: 1000, issRate: 2, description: 'Treinamento', retentions: { pis: { rate: 0.65 }, cofins: { rate: 3 }, csll: { rate: 1 }, ir: { rate: 1.5 } } };
    const p26 = (await api().post('/fiscal/invoices/preview').set(h).send({ ...body, competence: '2026-12-10' }).expect(200)).body;
    const p27 = (await api().post('/fiscal/invoices/preview').set(h).send({ ...body, competence: '2027-01-10' }).expect(200)).body;
    const fed = (p: any) => p.calc?.federal ?? p.federal;
    expect(fed(p26).pis.value).toBeGreaterThan(0);
    expect(fed(p27).pis.value).toBe(0);
    expect(fed(p27).cofins.value).toBe(0);
    expect(fed(p27).csll.value).toBe(10);
    expect(fed(p27).ir.value).toBe(15);
    expect(JSON.stringify(p27.warnings)).toContain('PIS/COFINS');
  });
});
