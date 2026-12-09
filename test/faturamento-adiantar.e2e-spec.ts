import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeCourse, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * Plano de correções da usabilidade do fluxo comercial, fase 4: adiantar com
 * motivo e marca, vencimento da parcela adiantada, aviso de ordem, conta de
 * contrato travada e a sugestão de concluir o contrato.
 */
describe('Faturamento: adiantar, vencimento e fechamento (e2e)', () => {
  const COMMERCIAL = ['list_comercial', 'create_comercial', 'update_comercial', 'inactive_comercial', 'activate_comercial', 'view_custos_comercial'];
  const FINANCE = ['list_financeiro', 'create_financeiro', 'update_financeiro', 'inactive_financeiro', 'activate_financeiro'];
  const ALL = [...COMMERCIAL, ...FINANCE, 'create_classes'];
  const YEAR = new Date().getFullYear();
  const TODAY = new Date().toISOString().slice(0, 10);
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

  const auth = (companyId: number, permissions: string[] = ALL) => ({
    Authorization: `Bearer ${jwt.sign(
      { data: encryptPayload({ sub: userId, companyId, permissions, profile: 'admin' }) },
      { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' },
    )}`,
  });
  const api = () => request(httpServer());
  const addDays = (date: string, days: number) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

  async function makeCustomer(companyId: number, name = 'Indústria Alfa') {
    const db = testDb();
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId } });
    const state = (await db.dOM_States.findFirst()) ?? (await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } }));
    const city = (await db.dOM_Cities.findFirst()) ?? (await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } }));
    return db.customer.create({ data: {
      name, corporateName: `${name} SA`, cnpj: String(11222333000100 + ++cnpj), companyId,
      rankId: rank.id, phone: '8133334444', email: 'compras@alfa.local', stateId: state.id, cityId: city.id,
    } });
  }

  /** Proposta de serviço enviada, pronta para o aceite. */
  async function cenario(extra: Record<string, unknown> = {}) {
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const customer = await makeCustomer(company.id);
    const h = auth(company.id);
    const options = (await api().get('/commercial/proposals/options').set(h).expect(200)).body;
    const professionalId = options.professionals.find((p: any) => p.name === 'Alpinista N1').id;
    const proposal = (await api().post('/commercial/proposals').set(h).send({
      kind: 'servico', customerId: customer.id, title: 'Jateamento de estrutura', contactName: 'Maria Souza', workDays: 22, contingencyRate: 0.05,
      commission: { rate: 0.02, base: 'faturado' },
      sections: [{ title: 'Mão de obra', kind: 'mao_de_obra', margin: 0.26, items: [{ type: 'mao_de_obra', professionalId, quantity: 1 }] }],
      installments: [
        { percent: 0.3, dueRule: 'dias_apos_aceite', dueDays: 5, description: 'Entrada' },
        { percent: 0.4, dueRule: 'percentual_obra', workPercent: 50, description: 'Metade da obra' },
        { percent: 0.3, dueRule: 'dias_apos_nf', dueDays: 28, description: 'Saldo' },
      ],
      ...extra,
    }).expect(201)).body;
    const sent = (await api().patch(`/commercial/proposals/status/${proposal.id}`).set(h).send({ status: 'enviada' }).expect(200)).body;
    return { company, customer, h, proposal: sent };
  }
  // como a página do cliente: aceita dizendo qual documento leu (o hash do congelado no envio)
  const aceitarPeloLink = (sent: { publicKey: string; documentHash: string }) => api().post(`/commercial/public/proposals/${sent.publicKey}/accept`).set('X-Forwarded-For', `192.0.2.${++ipSeq}`)
    .send({ name: 'Maria Souza', cpf: '529.982.247-25', role: 'Gerente de Suprimentos', email: 'maria@alfa.local', declaration: true, termsAccepted: true, hash: sent.documentHash });
  async function contratoAceito(extra: Record<string, unknown> = {}) {
    const base = await cenario(extra);
    await aceitarPeloLink(base.proposal).expect(201);
    const list = (await api().get('/commercial/contracts').set(base.h).expect(200)).body;
    const contract = (await api().get(`/commercial/contracts/${list.rows[0].id}`).set(base.h).expect(200)).body;
    return { ...base, contract };
  }
  const faturar = (h: Record<string, string>, contractId: number, installmentId: number, body: Record<string, unknown> = {}) =>
    api().post(`/commercial/contracts/${contractId}/installments/${installmentId}/bill`).set(h).send({ invoiceNumber: 'NF-1001', ...body });

  it('parcela que espera a obra: adiantar pede motivo, fica marcada e vence na data da nota + prazo do contrato', async () => {
    const { h, contract } = await contratoAceito();
    const db = testDb();
    const [entrada, meio, saldo] = contract.installments;
    expect(meio).toMatchObject({ waitingFor: expect.stringContaining('a obra chegar a 50%'), pendingBefore: 'A parcela 1/3 (entrada) ainda não foi faturada', suggestedDue: addDays(TODAY, 28), dueWarning: null, billedEarly: false });
    expect(entrada).toMatchObject({ waitingFor: null, pendingBefore: null });
    expect(saldo.pendingBefore).toBe('A parcela 1/3 (entrada) ainda não foi faturada');

    // sem motivo não adianta (o front manda force + motivo)
    await faturar(h, contract.id, meio.id).expect(409).then((r) => expect(r.body.message).toContain('espera a obra chegar a 50%'));
    await faturar(h, contract.id, meio.id, { force: true }).expect(409);
    const billed = (await faturar(h, contract.id, meio.id, { force: true, earlyReason: 'Cliente pediu a nota antes do fechamento do mês' }).expect(201)).body;
    const inst = await db.commercial_ContractInstallment.findUniqueOrThrow({ where: { id: meio.id } });
    expect(inst).toMatchObject({ billedEarly: true, billedEarlyReason: 'Cliente pediu a nota antes do fechamento do mês' });
    const record = await db.financialRecords.findUniqueOrThrow({ where: { id: billed.financialRecordId } });
    expect(record.dueDate!.toISOString().slice(0, 10)).toBe(addDays(TODAY, 28));
    expect(record.observations).toContain('Adiantada: Cliente pediu a nota antes do fechamento do mês');
    const after = billed.installments.find((i: any) => i.id === meio.id);
    expect(after).toMatchObject({ billedEarly: true, waitingFor: null, record: expect.objectContaining({ id: record.id }) });

    // a fila do A faturar mostra a marca
    const queue = (await api().get('/commercial/contracts/billing').set(h).expect(200)).body;
    expect(queue.rows.find((r: any) => r.id === meio.id)).toMatchObject({ stage: 'faturada', billedEarly: true });

    // desfazer tira a marca
    await api().post(`/commercial/contracts/${contract.id}/installments/${meio.id}/unbill`).set(h).expect(201);
    expect(await db.commercial_ContractInstallment.findUniqueOrThrow({ where: { id: meio.id } })).toMatchObject({ billedEarly: false, billedEarlyReason: null });
  });

  it('conta a receber do contrato: cliente e valor travados; tudo faturado com a OS concluída sugere concluir', async () => {
    const { h, contract, company } = await contratoAceito();
    const db = testDb();
    const [entrada, meio, saldo] = contract.installments;
    const id = (await faturar(h, contract.id, entrada.id, { invoiceNumber: 'NF-41' }).expect(201)).body.financialRecordId;
    const other = await makeCustomer(company.id, 'Outra Indústria');
    await api().put(`/financial-records/${id}`).set(h).send({ value: 1 }).expect(409)
      .then((r) => expect(r.body.message).toContain('Conta de contrato'));
    await api().put(`/financial-records/${id}`).set(h).send({ customerId: other.id }).expect(409);
    // o resto continua editável (descrição, observações), mesmo reenviando o valor igual
    await api().put(`/financial-records/${id}`).set(h).send({ description: 'Entrada da obra', value: entrada.value }).expect(200);

    await faturar(h, contract.id, saldo.id, { invoiceNumber: 'NF-42' }).expect(201);
    let fresh = (await faturar(h, contract.id, meio.id, { invoiceNumber: 'NF-43', force: true, earlyReason: 'Medição combinada' }).expect(201)).body;
    // tudo faturado, mas a OS ainda não terminou: sem sugestão
    expect(fresh.closingHint).toBe(false);
    await db.service_Order.update({ where: { contractId: contract.id }, data: { status: 'concluida' } });
    fresh = (await api().get(`/commercial/contracts/${contract.id}`).set(h).expect(200)).body;
    // a conclusão continua manual: só a sugestão
    expect(fresh).toMatchObject({ closingHint: true, status: 'vigente' });
  });
});
