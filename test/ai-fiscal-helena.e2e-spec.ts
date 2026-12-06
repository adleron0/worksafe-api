import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as nock from 'nock';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { ToolCatalogService } from 'src/features/ai/tools/tool-catalog.service';
import { ToolContext } from 'src/features/ai/tools/tool.types';
import { BOT_DEFAULTS } from 'src/features/ai/bots/bot.defaults';
import { makeTestPfx } from 'src/features/fiscal/test-certificate';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb, setUserPermissions } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * Bot Fiscal (Helena) e as ferramentas fiscais novas (bots e MCP): situação
 * dos CNPJs, serviços fiscais, notas recebidas (lançar e ignorar), nota
 * emitida fora, excluir rascunho, conferir e o resumo para o contador.
 */
process.env.FISCAL_SECRET = 'chave-fiscal-de-teste-com-32-chars!!';

describe('Bot Fiscal e ferramentas fiscais novas (e2e)', () => {
  const ALL = ['usar_mcp', 'usar_bots', 'usar_bot_fiscal', 'usar_bot_financeiro', 'usar_bot_treinamentos', 'view_nfse', 'emitir_nfse', 'cancelar_nfse', 'config_fiscal', 'list_financeiro', 'create_financeiro'];
  const NOVAS = ['situacao_fiscal', 'servicos_fiscais', 'conferir_nota_fiscal', 'excluir_rascunho_nota', 'registrar_nota_emitida_fora', 'notas_recebidas', 'buscar_notas_recebidas', 'lancar_nota_recebida', 'ignorar_nota_recebida', 'pacote_do_contador'];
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
    const customer = await db.customer.create({ data: {
      name: 'Alfa', corporateName: 'Indústria Alfa SA', cnpj: '11222333000181', companyId: company.id, rankId: rank.id, email: 'nf@alfa.local',
      stateId: state.id, cityId: city.id, street: 'Rua do Bom Jesus', number: 123, neighborhood: 'Recife Antigo', zipcode: '50030230',
    } });
    const h = auth(company.id);
    await api().put('/fiscal/settings').set(h).send({ simplesNacional: 3, simplesRegime: 1, simplesTotalRate: 6, autoSendEmail: false }).expect(200);
    await api().post('/fiscal/settings/certificate').set(h).field('password', 'teste123').attach('file', makeTestPfx('12345678000195'), 'e.pfx').expect(200);
    const service = (await api().post('/fiscal/service-codes').set(h).send({ name: 'Treinamento', nationalCode: '080201', issRate: 5, description: 'Treinamento para {cliente}.', isDefault: true }).expect(201)).body;
    const entity = await db.company_Entity.findFirstOrThrow({ where: { companyId: company.id } });
    const ctx: ToolContext = { userId, companyId: company.id, permissions: ALL, origin: 'mcp' };
    const call = async (tool: string, input: Record<string, unknown> = {}) => {
      const out = await catalog.call(ctx, tool, input, null);
      return { ...out, data: JSON.parse(out.content) };
    };
    const confirm = async (pendingActionId: number | undefined) => (await api().post(`/ai/actions/${pendingActionId}/confirm`).set(h).expect(200)).body;
    return { company, customer, service, entity, h, call, confirm };
  }

  it('Helena nasce como bot padrão do Fiscal, com ferramentas que existem, e as novas aparecem no MCP', async () => {
    const helena = BOT_DEFAULTS.find((bot) => bot.key === 'fiscal')!;
    expect(helena).toMatchObject({ persona: 'Helena', name: 'Fiscal' });
    // nenhum bot padrão aponta para ferramenta que não existe
    for (const bot of BOT_DEFAULTS) expect(bot.tools.filter((tool) => !catalog.get(tool))).toEqual([]);
    expect(helena.tools).toEqual(expect.arrayContaining(NOVAS));
    // a gestão (Geraldo) não chama mais Helena
    expect(BOT_DEFAULTS.find((bot) => bot.key === 'gestao')!.persona).toBe('Geraldo');
    expect(catalog.visible(null, ALL).map((tool) => tool.name)).toEqual(expect.arrayContaining(NOVAS));

    const { company } = await cenario();
    const bots = (await api().get('/ai/bots').set(auth(company.id)).expect(200)).body as any[];
    expect(bots.find((bot) => bot.key === 'fiscal')).toMatchObject({ persona: 'Helena', role: 'Analista Fiscal' });
    expect(await testDb().permission.findUnique({ where: { name: 'usar_bot_fiscal' } })).not.toBeNull();

    // barra de pedidos: nota fiscal vai para a Helena; conta a pagar continua no Financeiro
    const route = (texto: string) => api().post('/ai/route').set(auth(company.id)).send({ texto }).expect(200);
    expect((await route('emitir a nota fiscal da Alfa')).body).toMatchObject({ key: 'fiscal', persona: 'Helena', via: 'palavras' });
    expect((await route('quais contas a pagar vencem no banco')).body).toMatchObject({ key: 'financeiro' });
  });

  it('situação fiscal, serviços fiscais, excluir rascunho e conferir (nota nunca enviada)', async () => {
    const { customer, service, call, confirm } = await cenario();
    const status = await call('situacao_fiscal');
    expect(status.data.cnpjs).toEqual([expect.objectContaining({ cnpj: '12345678000195', ambiente: expect.stringContaining('Testes'), prontoParaEmitir: true, certificado: expect.stringContaining('vence em') })]);

    const services = await call('servicos_fiscais');
    expect(services.data).toEqual([expect.objectContaining({ servicoFiscalId: service.id, codigoNacional: '080201', padrao: true, aliquotaIss: 5 })]);

    const draft = await call('rascunho_nota_fiscal', { origem: 'avulsa', clienteId: customer.id, valor: 300 });
    expect(draft.data.situacao).toBe('rascunho');
    // conferir só vale para nota já enviada
    const check = await call('conferir_nota_fiscal', { id: draft.data.id });
    expect(check.status).toBe('refused');
    expect(check.data.erro ?? JSON.stringify(check.data)).toContain('ainda não foi enviada');

    const card = await call('excluir_rascunho_nota', { id: draft.data.id });
    expect(card.status).toBe('pending');
    expect(await testDb().fiscal_Invoice.count()).toBe(1);
    await confirm(card.pendingActionId);
    expect(await testDb().fiscal_Invoice.count()).toBe(0);
  });

  it('notas recebidas: lista, lança como conta a pagar (com cartão) e ignora/desfaz', async () => {
    const { company, entity, call, confirm } = await cenario();
    const db = testDb();
    const base = { companyId: company.id, entityId: entity.id, issuerName: 'Fornecedor Beta Ltda', issuerDocument: '33444555000166', issuedAt: new Date(), competence: new Date() };
    const beta = await db.fiscal_ReceivedInvoice.create({ data: { ...base, nsu: 1, accessKey: '1'.repeat(50), number: '10', grossValue: 1000, netValue: 950, issWithheld: true, issValue: 50 } });
    const gama = await db.fiscal_ReceivedInvoice.create({ data: { ...base, nsu: 2, accessKey: '2'.repeat(50), number: '11', issuerName: 'Gama Serviços', issuerDocument: '44555666000177', grossValue: 200, netValue: 200 } });

    const list = await call('notas_recebidas', { situacao: 'nova' });
    expect(list.data.notas).toHaveLength(2);
    expect(list.data.notas).toEqual(expect.arrayContaining([expect.objectContaining({ id: beta.id, emitente: 'Fornecedor Beta Ltda', valor: 1000, liquido: 950, issRetido: 50, situacao: 'nova' })]));

    expect((await call('lancar_nota_recebida', { id: beta.id, vencimento: '10/12/2026' })).status).toBe('refused');
    const card = await call('lancar_nota_recebida', { id: beta.id, vencimento: '2026-12-20' });
    expect(card.status).toBe('pending');
    // o cartão avisa que a diferença (retenções) vai na guia
    expect(JSON.stringify((await db.ai_PendingAction.findUniqueOrThrow({ where: { id: card.pendingActionId! } })).details)).toContain('retenções');
    expect(await db.financial_Payable.count({ where: { companyId: company.id } })).toBe(0);
    const done = await confirm(card.pendingActionId);
    expect(done.result.message).toContain('Conta a pagar lançada');
    const payable = await db.financial_Payable.findFirstOrThrow({ where: { companyId: company.id } });
    expect(Number(payable.value)).toBe(950);
    expect((await db.fiscal_ReceivedInvoice.findUniqueOrThrow({ where: { id: beta.id } })).status).toBe('lancada');
    // de novo: recusa antes do cartão
    expect((await call('lancar_nota_recebida', { id: beta.id, vencimento: '2026-12-20' })).status).toBe('refused');

    expect((await call('ignorar_nota_recebida', { id: gama.id })).data.situacao).toBe('ignorada');
    expect((await db.fiscal_ReceivedInvoice.findUniqueOrThrow({ where: { id: gama.id } })).status).toBe('ignorada');
    await call('ignorar_nota_recebida', { id: gama.id, desfazer: true });
    expect((await db.fiscal_ReceivedInvoice.findUniqueOrThrow({ where: { id: gama.id } })).status).toBe('nova');

    // quem não lança no financeiro não vê a ferramenta de lançar
    expect(catalog.visible(null, ['usar_mcp', 'view_nfse']).map((tool) => tool.name)).not.toContain('lancar_nota_recebida');
  });

  it('nota emitida fora entra pelo cartão e aparece no resumo do contador do mês', async () => {
    const { company, customer, call, confirm } = await cenario();
    const month = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 7);
    expect((await call('registrar_nota_emitida_fora', { origem: 'avulsa', clienteId: customer.id, valor: 1500 })).status).toBe('refused');
    const card = await call('registrar_nota_emitida_fora', { numero: '321', emitidaEm: `${month}-02`, origem: 'avulsa', clienteId: customer.id, valor: 1500, competencia: `${month}-02` });
    expect(card.status).toBe('pending');
    expect(card.data.resumo).toContain('nº 321');
    expect(await testDb().fiscal_Invoice.count()).toBe(0);
    await confirm(card.pendingActionId);
    const inv = await testDb().fiscal_Invoice.findFirstOrThrow({ where: { companyId: company.id } });
    expect(inv).toMatchObject({ number: '321', status: 'autorizada', provider: 'externa', environment: 'producao' });

    const pack = await call('pacote_do_contador', { mes: month });
    expect(pack.data).toMatchObject({ mes: month, emitidas: { autorizadas: 1, valorAutorizado: 1500 }, recebidas: { quantidade: 0 } });
    expect(pack.data.link).toBe('/financeiro/notas');
  });
});
