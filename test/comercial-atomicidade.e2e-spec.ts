import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * Revisão de código de 08/12/2026: cliques e abas ao mesmo tempo não podem
 * criar duas vendas, gravar por cima de um aceite, criar duas contas de caução
 * nem deixar meia venda rápida gravada; e "só as minhas" vale em toda rota da venda.
 */
describe('Comercial — atomicidade, idempotência e "só as minhas" (e2e)', () => {
  const COMMERCIAL = ['list_comercial', 'create_comercial', 'update_comercial', 'inactive_comercial', 'activate_comercial', 'view_custos_comercial'];
  const FINANCE = ['list_financeiro', 'create_financeiro', 'update_financeiro', 'inactive_financeiro', 'activate_financeiro'];
  const ALL = [...COMMERCIAL, ...FINANCE, 'create_classes'];
  let jwt: JwtService;
  let userId = 0;
  let cnpj = 0;
  let ipSeq = 0;

  beforeAll(async () => {
    blockRealNetwork();
    const app = await bootTestApp();
    jwt = app.get(JwtService);
  });
  afterAll(async () => { await shutdownTestApp(); resetAsaasMock(); });
  beforeEach(async () => { await resetDb(); await flushCache(); resetAsaasMock(); });

  const auth = (companyId: number, permissions: string[] = ALL, sub = userId) => ({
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

  async function cenario(extra: Record<string, unknown> = {}) {
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const customer = await makeCustomer(company.id);
    const h = auth(company.id);
    const options = (await api().get('/commercial/proposals/options').set(h).expect(200)).body;
    const professionalId = options.professionals.find((p: any) => p.name === 'Alpinista N1').id;
    const proposal = (await api().post('/commercial/proposals').set(h).send({
      kind: 'servico', customerId: customer.id, title: 'Jateamento de estrutura', contactName: 'Maria Souza', workDays: 22, contingencyRate: 0.05,
      sections: [{ title: 'Mão de obra', kind: 'mao_de_obra', margin: 0.26, items: [{ type: 'mao_de_obra', professionalId, quantity: 1 }] }],
      installments: [
        { percent: 0.5, dueRule: 'dias_apos_aceite', dueDays: 5, description: 'Entrada' },
        { percent: 0.5, dueRule: 'dias_apos_aceite', dueDays: 30, description: 'Saldo' },
      ],
      ...extra,
    }).expect(201)).body;
    const sent = (await api().patch(`/commercial/proposals/status/${proposal.id}`).set(h).send({ status: 'enviada' }).expect(200)).body;
    return { company, customer, h, proposal, sent };
  }
  const aceitar = (sent: { publicKey: string; documentHash: string }) => api().post(`/commercial/public/proposals/${sent.publicKey}/accept`).set('X-Forwarded-For', `192.0.2.${++ipSeq}`)
    .send({ name: 'Maria Souza', cpf: '529.982.247-25', role: 'Gerente', email: 'maria@alfa.local', declaration: true, termsAccepted: true, hash: sent.documentHash });
  const contractsOf = (proposalId: number) => testDb().commercial_Contract.count({ where: { proposalId } });

  it('aceite do cliente e "Criar revisão" ao mesmo tempo: nunca as duas coisas', async () => {
    for (let round = 0; round < 3; round++) {
      const { h, sent } = await cenario();
      const [accepted, revised] = await Promise.all([aceitar(sent), api().post(`/commercial/proposals/${sent.id}/revise`).set(h)]);
      const original = await testDb().commercial_Proposal.findUniqueOrThrow({ where: { id: sent.id } });
      const revisions = await testDb().commercial_Proposal.count({ where: { rootId: sent.id } });
      if (accepted.status === 201) {
        // o cliente ganhou: a original continua aceita, com uma venda, e a revisão não nasce
        expect(revised.status).toBe(409);
        expect(original.status).toBe('aceita');
        expect(revisions).toBe(0);
        expect(await contractsOf(sent.id)).toBe(1);
      } else {
        // a revisão ganhou: o link deixa de valer e não há venda
        expect(revised.status).toBe(201);
        expect([409, 410]).toContain(accepted.status);
        expect(original.status).toBe('substituida');
        expect(revisions).toBe(1);
        expect(await contractsOf(sent.id)).toBe(0);
      }
      await resetDb();
    }
  });

  it('"Registrar aceite" à mão em duas abas cria uma venda só, e cancelar depois cancela a venda junto', async () => {
    const { h, sent } = await cenario();
    const results = await Promise.all([1, 2].map(() => api().patch(`/commercial/proposals/status/${sent.id}`).set(h).send({ status: 'aceita' })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await contractsOf(sent.id)).toBe(1);
    await api().patch(`/commercial/proposals/status/${sent.id}`).set(h).send({ status: 'cancelada' }).expect(200);
    expect((await testDb().commercial_Proposal.findUniqueOrThrow({ where: { id: sent.id } })).status).toBe('cancelada');
    expect((await testDb().commercial_Contract.findFirstOrThrow({ where: { proposalId: sent.id } })).status).toBe('cancelado');
  });

  it('sem travas: aceite à mão de rascunho (com confirmação), recusar a aceita cancela a venda, aceitar de novo reabre a mesma', async () => {
    const { h, proposal } = await cenario();
    const draft = (await api().post(`/commercial/proposals/${proposal.id}/duplicate`).set(h).expect(201)).body;
    const status = (body: Record<string, unknown>) => api().patch(`/commercial/proposals/status/${draft.id}`).set(h).send(body);
    const ask = (await status({ status: 'aceita' }).expect(409)).body;
    expect(ask.needsConfirm).toBe(true);
    expect(ask.warnings.join(' ')).toContain('ainda não foi enviada');
    expect(await contractsOf(draft.id)).toBe(0);
    await status({ status: 'aceita', force: true }).expect(200);
    const sale = await testDb().commercial_Contract.findFirstOrThrow({ where: { proposalId: draft.id } });
    expect(sale.documentHash).toBeTruthy();
    // recusar a aceita: avisa que a venda vai junto
    expect((await status({ status: 'recusada' }).expect(409)).body.warnings.join(' ')).toContain(sale.number);
    await status({ status: 'recusada', force: true }).expect(200);
    expect((await testDb().commercial_Contract.findUniqueOrThrow({ where: { id: sale.id } })).status).toBe('cancelado');
    // aceitar de novo reabre a venda de antes (não cria outra)
    expect((await status({ status: 'aceita' }).expect(409)).body.warnings.join(' ')).toContain('reaberta');
    await status({ status: 'aceita', force: true }).expect(200);
    expect(await contractsOf(draft.id)).toBe(1);
    expect((await testDb().commercial_Contract.findUniqueOrThrow({ where: { id: sale.id } })).status).toBe('vigente');
    await status({ status: 'aceita', force: true }).expect(409); // já aceita
  });

  it('editar a proposta enviada volta a rascunho: o cliente não aceita o documento velho e o reenvio usa o mesmo link', async () => {
    const { h, proposal, sent } = await cenario();
    const edited = (await api().put(`/commercial/proposals/${proposal.id}`).set(h).send({ ...sent.draft, title: 'Outro título' }).expect(200)).body;
    expect(edited).toMatchObject({ status: 'rascunho', editable: true });
    expect(edited.draft.title).toBe('Outro título');
    // o link continua, mas não mostra nem aceita o documento antigo
    expect((await api().get(`/commercial/public/proposals/${sent.publicKey}`).expect(200)).body).toMatchObject({ status: 'rascunho', html: null, canDecide: false });
    await aceitar(sent).expect(409);
    const again = (await api().patch(`/commercial/proposals/status/${proposal.id}`).set(h).send({ status: 'enviada' }).expect(200)).body;
    expect(again.publicKey).toBe(sent.publicKey);
    expect(again.documentHash).not.toBe(sent.documentHash);
  });

  it('venda rápida: parcelas que não fecham o total são recusadas sem deixar nada gravado', async () => {
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const customer = await makeCustomer(company.id);
    const h = auth(company.id);
    const bad = await api().post('/commercial/quick-sale').set(h).send({
      customerId: customer.id, title: 'NR-35 in company', value: 3000, installments: [{ percent: 0.5, dueRule: 'dias_apos_nf', dueDays: 0 }],
    }).expect(400);
    expect(JSON.stringify(bad.body)).toContain('não somam o total');
    expect(await testDb().commercial_Proposal.count({ where: { companyId: company.id } })).toBe(0);
    expect(await testDb().commercial_Contract.count({ where: { companyId: company.id } })).toBe(0);

    const ok = (await api().post('/commercial/quick-sale').set(h).send({ customerId: customer.id, title: 'NR-35 in company', value: 3000 }).expect(201)).body;
    expect(ok.total).toBe(3000);
    expect(await contractsOf(ok.proposalId)).toBe(1);
  });

  it('duas notas da mesma venda ao mesmo tempo: uma conta de caução só, com as duas retenções somadas', async () => {
    const { h, sent } = await cenario({ depositRate: 0.05, depositReleaseDays: 30 });
    await aceitar(sent).expect(201);
    const list = (await api().get('/commercial/contracts').set(h).expect(200)).body;
    const contract = (await api().get(`/commercial/contracts/${list.rows[0].id}`).set(h).expect(200)).body;
    const [a, b] = contract.installments;
    const bills = await Promise.all([a, b].map((inst: any, i: number) =>
      api().post(`/commercial/contracts/${contract.id}/installments/${inst.id}/bill`).set(h).send({ invoiceNumber: `NF-${2001 + i}` })));
    expect(bills.map((r) => r.status)).toEqual([201, 201]);
    const deposits = await testDb().financialRecords.findMany({ where: { contractId: contract.id, contractInstallmentId: null, inactiveAt: null } });
    expect(deposits).toHaveLength(1);
    const expected = contract.installments.reduce((sum: number, inst: any) => sum + Math.round(inst.value * 5) / 100, 0);
    expect(Number(deposits[0].value)).toBeCloseTo(expected, 2);
    const fresh = await testDb().commercial_Contract.findUniqueOrThrow({ where: { id: contract.id } });
    expect(fresh.depositRecordId).toBe(deposits[0].id);
  });

  it('cancelar a venda enquanto ela é faturada: o cancelamento sempre passa e nenhum título nasce depois dele', async () => {
    const { h, sent } = await cenario();
    await aceitar(sent).expect(201);
    const list = (await api().get('/commercial/contracts').set(h).expect(200)).body;
    const contract = (await api().get(`/commercial/contracts/${list.rows[0].id}`).set(h).expect(200)).body;
    const [bill, cancel] = await Promise.all([
      api().post(`/commercial/contracts/${contract.id}/installments/${contract.installments[0].id}/bill`).set(h).send({ invoiceNumber: 'NF-3001' }),
      api().patch(`/commercial/contracts/status/${contract.id}`).set(h).send({ status: 'cancelado' }),
    ]);
    const fresh = await testDb().commercial_Contract.findUniqueOrThrow({ where: { id: contract.id } });
    const open = await testDb().financialRecords.count({ where: { contractId: contract.id, inactiveAt: null } });
    expect(cancel.status).toBe(200);
    expect(fresh.status).toBe('cancelado');
    // faturou antes (título fica, é só aviso) ou chegou depois e foi recusado
    if (bill.status === 201) expect(open).toBe(1);
    else { expect(bill.status).toBe(409); expect(open).toBe(0); }
  });

  it('"só as minhas": quem não vê todas não mexe na venda de outro vendedor por nenhuma rota', async () => {
    const { company, h, sent } = await cenario();
    await aceitar(sent).expect(201);
    const contractId = (await api().get('/commercial/contracts').set(h).expect(200)).body.rows[0].id;
    const other = (await makeSeller(company.id)).id;
    const outsider = auth(company.id, ALL, other);
    await api().get(`/commercial/contracts/${contractId}`).set(outsider).expect(404);
    await api().get(`/commercial/contracts/${contractId}/document`).set(outsider).expect(404);
    await api().put(`/commercial/contracts/${contractId}`).set(outsider).send({ notes: 'x' }).expect(404);
    await api().patch(`/commercial/contracts/status/${contractId}`).set(outsider).send({ status: 'cancelado' }).expect(404);
    await api().put(`/commercial/contracts/${contractId}/retention-rates`).set(outsider).send({ rates: { iss: 5 } }).expect(404);
    expect((await testDb().commercial_Contract.findUniqueOrThrow({ where: { id: contractId } })).status).toBe('vigente');
    // com a permissão de ver todas, pode
    await api().get(`/commercial/contracts/${contractId}`).set(auth(company.id, [...ALL, 'all_propostas'], other)).expect(200);
  });
});
