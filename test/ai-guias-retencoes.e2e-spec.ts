import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as nock from 'nock';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { ToolCatalogService } from 'src/features/ai/tools/tool-catalog.service';
import { ToolContext } from 'src/features/ai/tools/tool.types';
import { trustEligible } from 'src/features/ai/tools/trust';
import { BOT_DEFAULTS } from 'src/features/ai/bots/bot.defaults';
import { expectedDas, issRetentionRate, pct, simplesRates } from 'src/features/fiscal/simples';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb, setUserPermissions } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * Retenções e guias de imposto (Helena e o Financeiro): faturamento dos 12
 * meses (RBT12 do Simples), DAS esperado, conferência de guias (DAS, ISS,
 * INSS), retenção informada na conta a receber e a marca "informado na guia".
 */
describe('Helena: retenções e guias de imposto (e2e)', () => {
  const ALL = ['usar_mcp', 'usar_bots', 'usar_bot_fiscal', 'usar_bot_financeiro', 'view_nfse', 'emitir_nfse', 'config_fiscal', 'list_financeiro', 'create_financeiro', 'update_financeiro'];
  const NOVAS = ['faturamento_12_meses', 'salvar_faturamento_mensal', 'impostos_do_mes', 'conferir_guia_imposto', 'guias_conferidas', 'retencoes_do_mes', 'marcar_retencoes_informadas', 'informar_retencao_recebimento'];
  let jwt: JwtService;
  let catalog: ToolCatalogService;
  let userId = 0;

  beforeAll(async () => { blockRealNetwork(); const app = await bootTestApp(); jwt = app.get(JwtService); catalog = app.get(ToolCatalogService); });
  afterAll(async () => { await shutdownTestApp(); resetAsaasMock(); nock.cleanAll(); });
  beforeEach(async () => { await resetDb(); await flushCache(); nock.cleanAll(); });

  const auth = (companyId: number, permissions: string[] = ALL) => ({ Authorization: `Bearer ${jwt.sign({ data: encryptPayload({ sub: userId, companyId, permissions, profile: 'admin' }) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` });
  const api = () => request(httpServer());

  async function cenario() {
    const db = testDb();
    const state = await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } });
    const city = await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } });
    const company = await makeCompany({ cnpj: '12345678000195', stateId: state.id, cityId: city.id });
    userId = (await makeSeller(company.id)).id;
    await setUserPermissions(userId, ALL);
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId: company.id } });
    const customer = await db.customer.create({ data: { name: 'Alfa', corporateName: 'Indústria Alfa SA', cnpj: '11222333000181', companyId: company.id, rankId: rank.id,
      stateId: state.id, cityId: city.id, street: 'Rua do Bom Jesus', number: 123, neighborhood: 'Recife Antigo', zipcode: '50030230' } });
    const h = auth(company.id);
    await api().put('/fiscal/settings').set(h).send({ simplesNacional: 3, simplesRegime: 1, simplesTotalRate: 6 }).expect(200);
    const entity = await db.company_Entity.findFirstOrThrow({ where: { companyId: company.id } });
    const ctx: ToolContext = { userId, companyId: company.id, permissions: ALL, origin: 'mcp' };
    const call = async (tool: string, input: Record<string, unknown> = {}) => {
      const out = await catalog.call(ctx, tool, input, null);
      return { ...out, data: JSON.parse(out.content) };
    };
    const confirm = async (pendingActionId: number | undefined) => (await api().post(`/ai/actions/${pendingActionId}/confirm`).set(h).expect(200)).body;
    /** Nota autorizada de produção direto no banco (o que a emissão grava). */
    const note = (number: string, month: string, gross: number, issWithheld: boolean, issRate = 5) => db.fiscal_Invoice.create({ data: {
      companyId: company.id, entityId: entity.id, status: 'autorizada', environment: 'producao', provider: 'externa', number, customerId: customer.id,
      taker: { name: 'Indústria Alfa SA', document: '11222333000181' }, service: { nationalCode: '170501' }, description: 'Serviço', placeOfService: '2611606',
      competence: new Date(`${month}-10T00:00:00Z`), grossValue: gross, issRate, issValue: Math.round(gross * issRate) / 100, issWithheld,
      netValue: issWithheld ? gross - Math.round(gross * issRate) / 100 : gross,
    } });
    return { company, customer, entity, h, call, confirm, note };
  }

  /** 13 meses de R$ 100 mil antes de dez/2026 (out/2025 a out/2026): RBT12 de nov/2026 = 1,2 milhão. */
  const thirteenMonths = () => Array.from({ length: 13 }, (_, i) => {
    const d = new Date(Date.UTC(2025, 9 + i, 1));
    return { mes: d.toISOString().slice(0, 7), faturamento: 100000, obs: 'PGDAS-D' };
  });

  it('tabela do Anexo III: alíquota efetiva, parte do ISS, teto da 5ª faixa e DAS sem o ISS retido', () => {
    // 1ª faixa: 6% e ISS de 33,5% dela
    expect(pct(simplesRates(100000)!.effective)).toBe(6);
    expect(pct(simplesRates(100000)!.issEffective)).toBe(2.01);
    // 4ª faixa: (1,2 mi × 16% − 35.640) ÷ 1,2 mi = 13,03%; ISS = 32,5% disso
    const r4 = simplesRates(1200000)!;
    expect(r4).toMatchObject({ faixa: 4, effective: 0.1303, issCapped: false });
    expect(issRetentionRate(r4)).toBe(4.23);
    // 5ª faixa acima de 14,92537%: ISS travado em 5% e a soma continua igual à efetiva
    const r5 = simplesRates(3000000)!;
    expect(r5.faixa).toBe(5);
    expect(r5.issCapped).toBe(true);
    expect(r5.issEffective).toBe(0.05);
    expect(Object.values(r5.byTribute).reduce((s, v) => s + v, 0)).toBeCloseTo(r5.effective, 6);
    // 6ª faixa: ISS fora do DAS
    expect(simplesRates(4000000)!).toMatchObject({ faixa: 6, issOutside: true });
    expect(simplesRates(0)).toBeNull();
    // DAS: R$ 100 mil no mês, R$ 40 mil com ISS retido
    const das = expectedDas(r4, 100000, 40000);
    expect(das.total).toBe(11336.1);
    expect(das.totalIfNotDeclared).toBe(13030);
    expect(das.overpayIfNotDeclared).toBe(1693.9);
  });

  it('Helena e Crise com as ferramentas novas, no MCP, roteador e confiança', async () => {
    const helena = BOT_DEFAULTS.find((bot) => bot.key === 'fiscal')!;
    const crise = BOT_DEFAULTS.find((bot) => bot.key === 'financeiro')!;
    expect(helena.tools).toEqual(expect.arrayContaining(NOVAS));
    expect(crise.tools).toEqual(expect.arrayContaining(['retencoes_do_mes', 'guias_conferidas', 'informar_retencao_recebimento', 'impostos_do_mes']));
    expect(crise.tools).not.toContain('marcar_retencoes_informadas');
    expect(helena.instructions).toContain('RETENÇÕES E GUIAS DE IMPOSTO');
    expect(crise.instructions).toContain('RETENÇÕES E GUIAS DE IMPOSTO');
    for (const bot of BOT_DEFAULTS) expect(bot.tools.filter((tool) => !catalog.get(tool))).toEqual([]);
    expect(catalog.visible(null, ALL).map((tool) => tool.name)).toEqual(expect.arrayContaining(NOVAS));
    // marcar como informada nunca sai sozinho
    expect(trustEligible(catalog.get('marcar_retencoes_informadas'))).toBe(false);

    const { company } = await cenario();
    const route = (texto: string) => api().post('/ai/route').set(auth(company.id)).send({ texto }).expect(200);
    expect((await route('confere essa guia de imposto do pgdas')).body).toMatchObject({ key: 'fiscal' });
  });

  it('faturamento dos 12 meses: falta, salva pela Helena, calcula a faixa e o % de ISS das notas', async () => {
    const { call, h } = await cenario();
    const empty = await call('faturamento_12_meses', { mes: '2026-11' });
    expect(empty.data.completo).toBe(false);
    expect(empty.data.mesesQueFaltam).toHaveLength(12);
    expect(empty.data.aliquotas).toBeNull();

    expect((await call('salvar_faturamento_mensal', { meses: [{ mes: '2099-01', faturamento: 10 }] })).status).not.toBe('ok');
    const saved = await call('salvar_faturamento_mensal', { meses: thirteenMonths() });
    expect(saved.data).toMatchObject({ ok: true, gravados: 13 });

    const full = await call('faturamento_12_meses', { mes: '2026-11' });
    expect(full.data).toMatchObject({ completo: true, rbt12: 1200000, mesesQueFaltam: [], issDasNotasDoMes: '4,23%' });
    expect(full.data.aliquotas).toMatchObject({ faixa: 4, aliquotaEfetiva: 13.03, issEfetivo: 4.23 });
    expect(full.data.meses[1]).toMatchObject({ mes: '2025-11', faturamento: 100000, origem: 'digitado', obs: 'PGDAS-D' });

    // a tela: vazio apaga o mês salvo e ele volta a faltar
    await api().put('/fiscal/revenue').set(h).send({ months: [{ month: '2026-10', value: '' }] }).expect(200);
    const again = (await api().get('/fiscal/revenue').query({ month: '2026-11' }).set(h).expect(200)).body;
    expect(again.missing).toEqual(['2026-10']);
    expect(await testDb().fiscal_MonthlyRevenue.count()).toBe(12);
  });

  it('DAS: confere, pega a retenção de ISS não declarada, o ISS retido a mais e grava o histórico ligado à guia', async () => {
    const { call, note } = await cenario();
    await call('salvar_faturamento_mensal', { meses: thirteenMonths() });
    // nov/2026: R$ 40 mil com ISS retido a 5% e R$ 60 mil sem retenção
    await note('101', '2026-11', 40000, true, 5);
    await note('102', '2026-11', 60000, false, 5);

    const month = await call('impostos_do_mes', { mes: '2026-11' });
    expect(month.data).toMatchObject({ receita: 100000, receitaComIssRetido: 40000, origemDaReceita: 'notas', issDasNotas: '4,23%' });
    expect(month.data.dasEsperado).toMatchObject({ total: 11336.1, seARetencaoNaoForDeclarada: 13030, pagariaAMais: 1693.9 });
    // nota 101 informou 5% e o ISS efetivo era 4,23%: cliente reteve R$ 308 a mais
    expect(month.data.avisos.join(' ').replace(/\u00a0/g, ' ')).toContain('R$ 308,00 a mais');

    // a Crise lança o DAS como conta a pagar marcada como guia
    const payable = await call('fin_cadastrar_despesa', { descricao: 'DAS nov/2026', valor: 13030, vencimento: '2026-12-20', competencia: '2026-11', guiaImposto: 'das' });
    const row = await testDb().financial_Payable.findFirstOrThrow({ where: { description: 'DAS nov/2026' } });
    expect(row.taxKind).toBe('das');
    expect(payable.status).toBe('ok');

    const ok = await call('conferir_guia_imposto', { tipo: 'das', competencia: '2026-11', valorTotal: 11336.1 });
    expect(ok.data).toMatchObject({ verdict: 'ok', esperado: 11336.1, diferenca: 0 });

    const twice = await call('conferir_guia_imposto', { tipo: 'das', competencia: '2026-11', valorTotal: 13030, composicao: { iss: 4234.75 }, contaAPagarId: row.id });
    expect(twice.data.verdict).toBe('retencao_nao_declarada');
    expect(twice.data.resumo.replace(/\u00a0/g, ' ')).toContain('R$ 1.693,90 a mais');
    expect(twice.data.porTributo).toEqual([expect.objectContaining({ item: 'ISS', guide: 4234.75, expected: 2540.85 })]);

    const odd = await call('conferir_guia_imposto', { tipo: 'das', competencia: '2026-11', valorTotal: 9000 });
    expect(odd.data.verdict).toBe('divergente');

    // ISS do município numa empresa do Simples: o ISS das notas sem retenção já vai no DAS
    const iss = await call('conferir_guia_imposto', { tipo: 'iss', competencia: '2026-11', valorTotal: 3000 });
    expect(iss.data.verdict).toBe('duplicada');

    const list = await call('guias_conferidas', { competencia: '2026-11' });
    expect(list.data.total).toBe(4);
    expect(list.data.guias.find((g: any) => g.verdict === 'retencao_nao_declarada')).toMatchObject({ contaAPagarId: row.id, valorDaGuia: 13030 });

    // sem faturamento do mês e sem notas: incompleta, pedindo os dados
    const missing = await call('conferir_guia_imposto', { tipo: 'das', competencia: '2026-12', valorTotal: 500 });
    expect(missing.data.verdict).toBe('incompleta');
  });

  it('retenção informada pela Crise entra no relatório e a Helena marca como informada (com cartão)', async () => {
    const { company, customer, call, confirm } = await cenario();
    const rec = await call('fin_cadastrar_conta_a_receber', { descricao: 'Nota 55 (emitida no sistema antigo)', valor: 10000, vencimento: '2026-12-15', competencia: '2026-11', clienteId: customer.id });
    expect(rec.status).toBe('ok');
    const record = await testDb().financialRecords.findFirstOrThrow({ where: { companyId: company.id, description: { startsWith: 'Nota 55' } } });

    const set = await call('informar_retencao_recebimento', { contaAReceberId: record.id, retencoes: [{ imposto: 'iss', aliquota: 5 }, { imposto: 'inss', valor: 1100 }] });
    expect(set.data).toMatchObject({ ok: true, liquido: 8400 });

    const report = await call('retencoes_do_mes', { de: '2026-11', ate: '2026-11' });
    expect(report.data).toMatchObject({ totalRetido: 1600 });
    expect(report.data.meses[0]).toMatchObject({ mes: '2026-11', naoMarcadasComoInformadas: 2 });

    // a nota de fora do sistema com ISS retido entra na receita com ISS retido do mês
    const month = await call('impostos_do_mes', { mes: '2026-11' });
    expect(month.data.retencoesNoFinanceiro).toMatchObject({ pending: 2 });

    // INSS: só informa o que foi retido
    const inss = await call('conferir_guia_imposto', { tipo: 'inss', competencia: '2026-11', valorTotal: 5000 });
    expect(inss.data.verdict).toBe('informativa');
    expect(inss.data.resumo.replace(/\u00a0/g, ' ')).toContain('R$ 1.100,00');

    const card = await call('marcar_retencoes_informadas', { mes: '2026-11', impostos: ['iss'] });
    expect(card.status).toBe('pending');
    expect(await testDb().financial_Retention.count({ where: { declaredAt: { not: null } } })).toBe(0);
    await confirm(card.pendingActionId);
    const rows = await testDb().financial_Retention.findMany({ orderBy: { tax: 'asc' } });
    expect(rows.find((r) => r.tax === 'iss')!.declaredAt).not.toBeNull();
    expect(rows.find((r) => r.tax === 'inss')!.declaredAt).toBeNull();
    // nada pendente de ISS: recusa antes do cartão
    expect((await call('marcar_retencoes_informadas', { mes: '2026-11', impostos: ['iss'] })).status).toBe('refused');
  });
});
