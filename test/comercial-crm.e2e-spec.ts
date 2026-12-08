import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * Pedidos de 08/12/2026: CRM com etapas próprias e aprovação, datas escondidas do
 * cliente e anexos que o cliente vê, escolhidos arquivo por arquivo.
 */
describe('Comercial — CRM, datas escondidas e anexos do cliente (e2e)', () => {
  const COMMERCIAL = ['list_comercial', 'create_comercial', 'update_comercial', 'inactive_comercial', 'activate_comercial', 'view_custos_comercial'];
  const MANAGE = [...COMMERCIAL, 'manage_etapas_comercial'];
  const APPROVE = [...COMMERCIAL, 'approve_etapas_comercial', 'all_propostas'];
  let jwt: JwtService;
  let cnpj = 0;

  beforeAll(async () => {
    blockRealNetwork();
    const app = await bootTestApp();
    jwt = app.get(JwtService);
  });
  afterAll(async () => { await shutdownTestApp(); resetAsaasMock(); });
  beforeEach(async () => { await resetDb(); await flushCache(); resetAsaasMock(); });

  const auth = (companyId: number, sub: number, permissions: string[]) => ({
    Authorization: `Bearer ${jwt.sign(
      { data: encryptPayload({ sub, companyId, permissions, profile: 'admin' }) },
      { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' },
    )}`,
  });
  const api = () => request(httpServer());

  async function makeCustomer(companyId: number) {
    const db = testDb();
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId } });
    const state = (await db.dOM_States.findFirst()) ?? (await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } }));
    const city = (await db.dOM_Cities.findFirst()) ?? (await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } }));
    return db.customer.create({ data: {
      name: 'Indústria Alfa', corporateName: 'Indústria Alfa SA', cnpj: String(11222333000100 + ++cnpj), companyId,
      rankId: rank.id, phone: '8133334444', email: 'compras@alfa.local', stateId: state.id, cityId: city.id,
    } });
  }

  async function cenario() {
    const company = await makeCompany();
    const seller = await makeSeller(company.id, { name: 'Vendedora' });
    const boss = await makeSeller(company.id, { name: 'Diretora' });
    const customer = await makeCustomer(company.id);
    const vendedora = auth(company.id, seller.id, MANAGE);
    const diretora = auth(company.id, boss.id, APPROVE);
    return { company, seller, boss, customer, vendedora, diretora };
  }
  async function novaProposta(h: Record<string, string>, customerId: number, extra: Record<string, unknown> = {}) {
    const options = (await api().get('/commercial/proposals/options').set(h).expect(200)).body;
    const professionalId = options.professionals.find((p: any) => p.name === 'Alpinista N1').id;
    return (await api().post('/commercial/proposals').set(h).send({
      kind: 'servico', customerId, title: 'Jateamento de estrutura', contactName: 'Maria Souza', workDays: 22, validUntil: '2099-12-31',
      sections: [{ title: 'Mão de obra', kind: 'mao_de_obra', margin: 0.26, items: [{ type: 'mao_de_obra', professionalId, quantity: 1 }] }],
      installments: [{ percent: 1, dueRule: 'data_fixa', dueDate: '2099-03-10', description: 'Pagamento único' }],
      ...extra,
    }).expect(201)).body;
  }
  async function funil(h: Record<string, string>) {
    const ids: Record<string, number> = {};
    for (const [name, requiresApproval] of [['Orçamento', false], ['Aprovação da diretoria', true], ['Negociação', false]] as const) {
      ids[name] = (await api().post('/commercial/stages').set(h).send({ name, requiresApproval }).expect(201)).body.id;
    }
    return ids;
  }
  const mover = (h: Record<string, string>, id: number, stageId: number | null) => api().patch(`/commercial/proposals/${id}/stage`).set(h).send({ stageId });

  it('etapas: só quem tem a permissão cria; proposta nova nasce na primeira etapa', async () => {
    const { company, seller, customer, vendedora } = await cenario();
    // sem etapas, a proposta nasce sem etapa
    const antes = await novaProposta(vendedora, customer.id);
    expect(antes.stage).toBeNull();
    await api().post('/commercial/stages').set(auth(company.id, seller.id, COMMERCIAL)).send({ name: 'Orçamento' }).expect(403);
    const ids = await funil(vendedora);
    await api().post('/commercial/stages').set(vendedora).send({ name: 'orçamento' }).expect(409); // nome repetido
    const depois = await novaProposta(vendedora, customer.id);
    expect(depois.stage).toMatchObject({ id: ids['Orçamento'], name: 'Orçamento', approval: null });
    const list = (await api().get('/commercial/stages').set(vendedora).expect(200)).body;
    expect(list.rows.map((row: any) => row.name)).toEqual(['Orçamento', 'Aprovação da diretoria', 'Negociação']);
    expect(list.rows[0].count).toBe(1);
    expect(list.withoutStage).toBe(1);
    // reordenar
    await api().put('/commercial/stages/order').set(vendedora).send({ ids: [ids['Negociação'], ids['Orçamento'], ids['Aprovação da diretoria']] }).expect(200);
    const reordered = (await api().get('/commercial/stages').set(vendedora).expect(200)).body;
    expect(reordered.rows.map((row: any) => row.name)).toEqual(['Negociação', 'Orçamento', 'Aprovação da diretoria']);
  });

  it('aprovação: fica esperando, não segue adiante, o dono não aprova a própria, outro aprovador libera', async () => {
    const { customer, vendedora, diretora } = await cenario();
    const ids = await funil(vendedora);
    const proposta = await novaProposta(vendedora, customer.id);
    const pendente = (await mover(vendedora, proposta.id, ids['Aprovação da diretoria']).expect(200)).body;
    expect(pendente).toMatchObject({ stageId: ids['Aprovação da diretoria'], stageApproval: 'pendente' });
    // esperando aprovação, não pula para a etapa seguinte
    await mover(vendedora, proposta.id, ids['Negociação']).expect(409);
    // a vendedora não aprova (sem permissão) e, mesmo com a permissão, não aprova a própria proposta
    await api().patch(`/commercial/proposals/${proposta.id}/stage/approve`).set(vendedora).expect(403);
    const company = (await testDb().commercial_Proposal.findUniqueOrThrow({ where: { id: proposta.id } })).companyId;
    const sellerId = (await testDb().commercial_Proposal.findUniqueOrThrow({ where: { id: proposta.id } })).createdByUserId!;
    const own = await api().patch(`/commercial/proposals/${proposta.id}/stage/approve`).set(auth(company, sellerId, [...APPROVE])).expect(403);
    expect(own.body.message).toMatch(/própria proposta/);
    // a esteira da diretora mostra a proposta para aprovar
    const pipeline = (await api().get('/my-pipeline').set(diretora).expect(200)).body;
    expect(pipeline.blocks.find((block: any) => block.key === 'etapas_aprovar')?.count).toBe(1);
    const aprovada = (await api().patch(`/commercial/proposals/${proposta.id}/stage/approve`).set(diretora).send({ note: 'ok, margem boa' }).expect(200)).body;
    expect(aprovada.stageApproval).toBe('aprovada');
    await mover(vendedora, proposta.id, ids['Negociação']).expect(200);
    const detalhe = (await api().get(`/commercial/proposals/${proposta.id}`).set(vendedora).expect(200)).body;
    expect(detalhe.stage.name).toBe('Negociação');
    expect(detalhe.events.map((event: any) => event.type)).toEqual(expect.arrayContaining(['etapa', 'etapa_aprovada']));
  });

  it('aprovação negada volta para a etapa de antes e pede o motivo; lista de aprovadores vale', async () => {
    const { company, customer, vendedora, diretora, boss } = await cenario();
    const ids = await funil(vendedora);
    const outro = await makeSeller(company.id, { name: 'Outro gerente' });
    // só a diretora aprova esta etapa
    await api().put(`/commercial/stages/${ids['Aprovação da diretoria']}`).set(vendedora).send({ approverIds: [boss.id] }).expect(200);
    const proposta = await novaProposta(vendedora, customer.id);
    await mover(vendedora, proposta.id, ids['Aprovação da diretoria']).expect(200);
    await api().patch(`/commercial/proposals/${proposta.id}/stage/approve`).set(auth(company.id, outro.id, APPROVE)).expect(403);
    await api().patch(`/commercial/proposals/${proposta.id}/stage/reject`).set(diretora).send({}).expect(400);
    const negada = (await api().patch(`/commercial/proposals/${proposta.id}/stage/reject`).set(diretora).send({ note: 'desconto alto demais' }).expect(200)).body;
    expect(negada).toMatchObject({ stageId: ids['Orçamento'], stageApproval: null });
    // quem pode aprovar e não é dono já aprova ao mover
    const direto = (await mover(diretora, proposta.id, ids['Aprovação da diretoria']).expect(200)).body;
    expect(direto.stageApproval).toBe('aprovada');
  });

  it('revisão herda a etapa (com aprovação de novo); etapa removida leva as propostas para a escolhida', async () => {
    const { customer, vendedora, diretora } = await cenario();
    const ids = await funil(vendedora);
    const proposta = await novaProposta(vendedora, customer.id);
    await mover(diretora, proposta.id, ids['Aprovação da diretoria']).expect(200);
    await api().patch(`/commercial/proposals/status/${proposta.id}`).set(vendedora).send({ status: 'enviada' }).expect(200);
    const revisao = (await api().post(`/commercial/proposals/${proposta.id}/revise`).set(vendedora).expect(201)).body;
    expect(revisao.stage).toMatchObject({ id: ids['Aprovação da diretoria'], approval: 'pendente' });
    // a versão substituída não anda mais no funil
    await mover(vendedora, proposta.id, ids['Orçamento']).expect(409);
    // tirar a etapa: as propostas vão para "Negociação"
    await api().delete(`/commercial/stages/${ids['Aprovação da diretoria']}`).query({ moveTo: ids['Negociação'] }).set(vendedora).expect(200);
    const row = await testDb().commercial_Proposal.findUniqueOrThrow({ where: { id: revisao.id } });
    expect(row).toMatchObject({ stageId: ids['Negociação'], stageApproval: null });
  });

  it('datas escondidas: o documento e a página do cliente não mostram a validade; a proposta expira igual', async () => {
    const { customer, vendedora } = await cenario();
    const proposta = await novaProposta(vendedora, customer.id, { hiddenDates: ['validade', 'vencimentos', 'qualquer'] });
    expect(proposta.draft.hiddenDates).toEqual(['validade', 'vencimentos']);
    const sent = (await api().patch(`/commercial/proposals/status/${proposta.id}`).set(vendedora).send({ status: 'enviada' }).expect(200)).body;
    const page = (await api().get(`/commercial/public/proposals/${sent.publicKey}`).expect(200)).body;
    expect(page.validUntil).toBeNull();
    expect(page.html).not.toMatch(/válida até|31\/12\/2099|10\/03\/2099/);
    expect(page.html).toMatch(/dias úteis/); // o prazo não foi escondido
    // a validade continua valendo por dentro
    expect((await testDb().commercial_Proposal.findUniqueOrThrow({ where: { id: proposta.id } })).validUntil?.toISOString().slice(0, 10)).toBe('2099-12-31');
  });

  it('anexos: o cliente só vê o arquivo marcado, baixa pelo link e nada de versão substituída', async () => {
    const { company, seller, customer, vendedora } = await cenario();
    const proposta = await novaProposta(vendedora, customer.id);
    const PDF = Buffer.from('%PDF-1.4 memorial');
    const files = auth(company.id, seller.id, [...MANAGE]);
    const memorial = (await api().post(`/record-files/proposal/${proposta.id}`).set(files).attach('file', PDF, { filename: 'memorial.pdf', contentType: 'application/pdf' }).expect(201)).body;
    const interno = (await api().post(`/record-files/proposal/${proposta.id}`).set(files).attach('file', PDF, { filename: 'planilha interna.pdf', contentType: 'application/pdf' }).expect(201)).body;
    expect(memorial.clientVisible).toBe(false);
    const marked = (await api().put(`/record-files/files/${memorial.id}`).set(files).send({ clientVisible: true }).expect(200)).body;
    expect(marked.clientVisible).toBe(true);
    // arquivo de cliente (não de proposta) não vai para página nenhuma
    const doCliente = (await api().post(`/record-files/customer/${customer.id}`).set(auth(company.id, seller.id, ['list_clientes', 'update_clientes'])).attach('file', PDF, { filename: 'contrato.pdf', contentType: 'application/pdf' }).expect(201)).body;
    await api().put(`/record-files/files/${doCliente.id}`).set(auth(company.id, seller.id, ['list_clientes', 'update_clientes'])).send({ clientVisible: true }).expect(400);

    const sent = (await api().patch(`/commercial/proposals/status/${proposta.id}`).set(vendedora).send({ status: 'enviada' }).expect(200)).body;
    const page = (await api().get(`/commercial/public/proposals/${sent.publicKey}`).expect(200)).body;
    expect(page.attachments.map((file: any) => file.name)).toEqual(['memorial.pdf']);
    const link = (await api().get(`/commercial/public/proposals/${sent.publicKey}/files/${memorial.id}`).query({ download: 1 }).expect(200)).body;
    expect(link.url).toBeTruthy();
    // o arquivo interno não sai pelo link do cliente, nem com o id certo
    await api().get(`/commercial/public/proposals/${sent.publicKey}/files/${interno.id}`).expect(404);
    await api().get(`/commercial/public/proposals/${sent.publicKey}/files/${doCliente.id}`).expect(404);

    // a revisão mostra os anexos da versão anterior; a versão substituída não entrega mais nada
    const revisao = (await api().post(`/commercial/proposals/${proposta.id}/revise`).set(vendedora).expect(201)).body;
    const sentR1 = (await api().patch(`/commercial/proposals/status/${revisao.id}`).set(vendedora).send({ status: 'enviada' }).expect(200)).body;
    const pageR1 = (await api().get(`/commercial/public/proposals/${sentR1.publicKey}`).expect(200)).body;
    expect(pageR1.attachments.map((file: any) => file.name)).toEqual(['memorial.pdf']);
    await api().get(`/commercial/public/proposals/${sent.publicKey}/files/${memorial.id}`).expect(410);
    // desmarcado, some
    await api().put(`/record-files/files/${memorial.id}`).set(files).send({ clientVisible: false }).expect(200);
    expect((await api().get(`/commercial/public/proposals/${sentR1.publicKey}`).expect(200)).body.attachments).toEqual([]);
  });
});
