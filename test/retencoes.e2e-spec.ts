import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeCourse, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';
import { learnedRates, ratesFromOf, ratesOf, saveRatesOf } from 'src/features/financial/retention.service';

/**
 * Plano 08, fase 9: retenção de impostos no faturamento.
 *
 * Ao registrar a nota, informa-se o que o cliente reteve (ISS, INSS, IR, PIS,
 * COFINS, CSLL); a conta a receber fica com o líquido e cada retenção fica
 * registrada. O relatório mensal mostra o que não deve ser pago de novo na
 * guia, e os alertas pegam o pagamento em dobro (cliente reteve e pagou cheio;
 * guia paga de imposto que o cliente já reteve).
 */
describe('Retenção de impostos no faturamento (e2e)', () => {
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
        { percent: 0.5, dueRule: 'dias_apos_aceite', dueDays: 5, description: 'Entrada' },
        { percent: 0.5, dueRule: 'dias_apos_nf', dueDays: 28, description: 'Saldo' },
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

  const month = TODAY.slice(0, 7);

  it('nota com retenções: líquido na conta a receber, retenção por imposto, alíquotas do cliente no contrato', async () => {
    const { h, contract, company } = await contratoAceito();
    const db = testDb();
    // alíquotas que o cliente costuma reter ficam no contrato (sugestão ao faturar)
    await api().put(`/commercial/contracts/${contract.id}/retention-rates`).set(h).send({ rates: { iss: 5, inss: 11, ir: '' } }).expect(200)
      .then((r) => expect(r.body.retentionRates).toEqual({ iss: 5, inss: 11 }));
    await api().put(`/commercial/contracts/${contract.id}/retention-rates`).set(h).send({ rates: { icms: 3 } }).expect(400);

    const inst = contract.installments[0]; // 10.294,56
    // retenção inválida: imposto desconhecido, repetido, ou passando do valor da nota
    await faturar(h, contract.id, inst.id, { retentions: [{ tax: 'icms', rate: 5 }] }).expect(400);
    await faturar(h, contract.id, inst.id, { retentions: [{ tax: 'iss', rate: 5 }, { tax: 'iss', rate: 2 }] }).expect(400);
    await faturar(h, contract.id, inst.id, { retentions: [{ tax: 'iss', rate: 60 }, { tax: 'inss', rate: 50 }] }).expect(400);

    const billed = (await faturar(h, contract.id, inst.id, { retentions: [
      { tax: 'iss', rate: 5 }, { tax: 'inss', rate: 11 }, { tax: 'ir', value: 154.42 }, { tax: 'pis', rate: 0 },
    ] }).expect(201)).body;
    const record = await db.financialRecords.findUniqueOrThrow({ where: { id: billed.financialRecordId }, include: { retentions: { orderBy: { id: 'asc' } } } });
    // ISS 514,73 + INSS 1.132,40 + IR 154,42 = 1.801,55 → líquido 8.493,01
    expect(Number(record.value)).toBe(10294.56);
    expect(Number(record.netValue)).toBe(8493.01);
    expect(record.retentions.map((r) => [r.tax, r.rate === null ? null : Number(r.rate), Number(r.base), Number(r.value), r.accrualDate, r.invoiceNumber, r.contractId])).toEqual([
      ['iss', 5, 10294.56, 514.73, month, 'NF-1001', contract.id],
      ['inss', 11, 10294.56, 1132.4, month, 'NF-1001', contract.id],
      ['ir', null, 10294.56, 154.42, month, 'NF-1001', contract.id],
    ]);
    const after = (await api().get(`/commercial/contracts/${contract.id}`).set(h).expect(200)).body;
    expect(after.installments[0].record).toMatchObject({ netValue: 8493.01 });

    // corrigir as retenções depois, em qualquer conta a receber: o líquido acompanha
    const edited = (await api().put(`/financial/receivables/${record.id}/retentions`).set(h).send({ retentions: [{ tax: 'iss', rate: 2 }] }).expect(200)).body;
    expect(edited).toMatchObject({ value: 10294.56, netValue: 10088.67, base: 10294.56, retentions: [{ tax: 'iss', rate: 2, value: 205.89 }], suggested: { iss: 5, inss: 11 } });
    await api().put(`/financial/receivables/${record.id}/retentions`).set(h).send({ retentions: [] }).expect(200)
      .then((r) => expect(r.body).toMatchObject({ netValue: null, retentions: [] }));
    // desfazer o faturamento leva as retenções junto (a conta é cancelada e sai do relatório)
    await api().put(`/financial/receivables/${record.id}/retentions`).set(h).send({ retentions: [{ tax: 'iss', rate: 5 }] }).expect(200);
    await api().post(`/commercial/contracts/${contract.id}/installments/${inst.id}/unbill`).set(h).expect(201);
    expect((await api().get('/financial/retentions').set(h).expect(200)).body.total).toBe(0);
    // sem permissão do financeiro não vê o relatório
    await api().get('/financial/retentions').set(auth(company.id, ['list_comercial'])).expect(403);
  });

  it('uma nota para várias parcelas: cada parcela vira sua conta a receber, retenções rateadas', async () => {
    const { h, contract } = await contratoAceito();
    const db = testDb();
    const [a, b] = contract.installments;
    const due = addDays(TODAY, 40);
    const res = (await api().post(`/commercial/contracts/${contract.id}/installments/bill`).set(h).send({
      installmentIds: [b.id, a.id], invoiceNumber: 'NF-2002', dueDates: { [b.id]: due }, retentions: [{ tax: 'iss', rate: 5 }],
    }).expect(201)).body;
    expect(res.financialRecordIds).toHaveLength(2);
    const records = await db.financialRecords.findMany({ where: { contractId: contract.id }, include: { retentions: true }, orderBy: { installmentNumber: 'asc' } });
    expect(records.map((r) => [r.installmentNumber, r.invoiceNumber, Number(r.value), Number(r.netValue), r.retentions.map((x) => Number(x.value))])).toEqual([
      // ISS de 5% sobre 20.589,11 = 1.029,46, rateado 514,73 + 514,73
      [1, 'NF-2002', 10294.56, 9779.83, [514.73]],
      [2, 'NF-2002', 10294.55, 9779.82, [514.73]],
    ]);
    expect(records[1].dueDate!.toISOString().slice(0, 10)).toBe(due);
    expect(res.billed).toBe(20589.11);
    // a mesma parcela não entra em duas notas
    await api().post(`/commercial/contracts/${contract.id}/installments/bill`).set(h).send({ installmentIds: [a.id], invoiceNumber: 'NF-3' }).expect(409);
    await api().post(`/commercial/contracts/${contract.id}/installments/bill`).set(h).send({ installmentIds: [], invoiceNumber: 'NF-3' }).expect(400);
  });

  it('relatório mensal de retidos e os alertas de pagamento em dobro', async () => {
    const { h, contract, company } = await contratoAceito();
    const [a, b] = contract.installments;
    const first = (await faturar(h, contract.id, a.id, { invoiceNumber: 'NF-10', retentions: [{ tax: 'iss', rate: 5 }, { tax: 'inss', rate: 11 }] }).expect(201)).body.financialRecordId;
    const second = (await faturar(h, contract.id, b.id, { invoiceNumber: 'NF-11', retentions: [{ tax: 'iss', rate: 5 }] }).expect(201)).body.financialRecordId;

    let report = (await api().get(`/financial/retentions?from=${month}&to=${month}`).set(h).expect(200)).body;
    expect(report.months).toHaveLength(1);
    expect(report.months[0]).toMatchObject({ month, count: 3, pending: 3, declared: false, totals: { iss: 1029.46, inss: 1132.4, ir: 0 }, total: 2161.86, guides: [] });
    expect(report.rows.map((r: any) => [r.label, r.value, r.invoiceNumber])).toEqual([['ISS', 514.73, 'NF-10'], ['INSS', 1132.4, 'NF-10'], ['ISS', 514.73, 'NF-11']]);
    expect(report.alerts).toEqual([]);

    // guia do Simples do mesmo mês: o retido não pode ser pago de novo
    await api().post('/financial-payables').set(h).send({ description: 'DAS do mês', value: 1800, dueDate: addDays(TODAY, 20), accrualDate: month, taxKind: 'xyz' }).expect(400);
    const das = (await api().post('/financial-payables').set(h).send({ description: 'DAS do mês', value: 1800, dueDate: addDays(TODAY, 20), accrualDate: month, taxKind: 'das' }).expect(201)).body;
    report = (await api().get(`/financial/retentions?from=${month}&to=${month}`).set(h).expect(200)).body;
    expect(report.months[0].guides).toEqual([expect.objectContaining({ id: das.id, taxKind: 'das', value: 1800 })]);
    expect(report.alerts).toEqual([expect.objectContaining({ type: 'retido_e_pago', month, payableId: das.id, taxes: ['iss', 'inss'], retained: 2161.86 })]);
    // marcado como informado na guia: o alerta sai
    expect((await api().post('/financial/retentions/declare').set(h).send({ month }).expect(201)).body.updated).toBe(3);
    report = (await api().get(`/financial/retentions?from=${month}&to=${month}`).set(h).expect(200)).body;
    expect(report.months[0]).toMatchObject({ pending: 0, declared: true });
    expect(report.alerts).toEqual([]);
    await api().post('/financial/retentions/declare').set(h).send({ month, undo: true, taxes: ['inss'] }).expect(201).then((r) => expect(r.body.updated).toBe(1));
    report = (await api().get(`/financial/retentions?from=${month}&to=${month}`).set(h).expect(200)).body;
    expect(report.alerts).toEqual([expect.objectContaining({ type: 'retido_e_pago', taxes: ['inss'], retained: 1132.4 })]);
    await api().post('/financial/retentions/declare').set(h).send({ month }).expect(201);

    // cliente reteve e pagou cheio: alerta forte
    await api().patch(`/financial-records/settle/${first}`).set(h).send({ receivedValue: 10294.56 }).expect(200);
    // cliente pagou menos que o líquido esperado
    await api().patch(`/financial-records/settle/${second}`).set(h).send({ receivedValue: 9000 }).expect(200);
    report = (await api().get(`/financial/retentions?from=${month}&to=${month}`).set(h).expect(200)).body;
    expect(report.alerts.map((x: any) => [x.type, x.financialRecordId, x.invoiceNumber])).toEqual([['pagou_cheio', first, 'NF-10'], ['recebido_menor', second, 'NF-11']]);

    // outra empresa não vê nada
    const other = await makeCompany();
    expect((await api().get('/financial/retentions').set(auth(other.id)).expect(200)).body.total).toBe(0);
    expect(company.id).not.toBe(other.id);
  });

  it('conta de contrato paga a menos e sem retenção informada: avisa para informar a retenção', async () => {
    const { h, contract } = await contratoAceito();
    const id = (await faturar(h, contract.id, contract.installments[0].id, { invoiceNumber: 'NF-20' }).expect(201)).body.financialRecordId;
    await api().patch(`/financial-records/settle/${id}`).set(h).send({ receivedValue: 9779.83 }).expect(200);
    const report = (await api().get('/financial/retentions').set(h).expect(200)).body;
    expect(report.alerts).toEqual([expect.objectContaining({ type: 'retencao_nao_informada', financialRecordId: id, invoiceNumber: 'NF-20' })]);
    // informando a retenção, o alerta some
    await api().put(`/financial/receivables/${id}/retentions`).set(h).send({ retentions: [{ tax: 'iss', rate: 5 }] }).expect(200);
    expect((await api().get('/financial/retentions').set(h).expect(200)).body.alerts).toEqual([]);
  });
  it('o que o faturamento ensina ao contrato (regras puras)', () => {
    // alíquota vira taxa; valor sem alíquota mantém a anterior; imposto ausente sai
    expect(learnedRates({ iss: 5, inss: 11, ir: 1.5 }, [{ tax: 'iss', rate: 2, value: 10 }, { tax: 'inss', rate: null, value: 50 }])).toEqual({ iss: 2, inss: 11 });
    expect(learnedRates(null, [{ tax: 'inss', rate: null, value: 50 }])).toEqual({});
    // a marca de sugestão (_from) fica fora das alíquotas
    const raw = { iss: 5, inss: 11, _from: 'do contrato CT-2026-0001' };
    expect(ratesOf(raw)).toEqual({ iss: 5, inss: 11 });
    expect(ratesFromOf(raw)).toBe('do contrato CT-2026-0001');
    expect(ratesFromOf({ iss: 5 })).toBeNull();
    expect([saveRatesOf({ saveRates: true }), saveRatesOf({ saveRates: 'false' }), saveRatesOf({})]).toEqual(['always', null, 'unconfirmed']);
  });

  it('retenções numa fonte só: o faturamento ensina o contrato e o contrato novo do cliente já nasce com elas', async () => {
    const { h, contract, customer, company } = await contratoAceito();
    const db = testDb();
    expect(contract).toMatchObject({ retentionRates: {}, retentionRatesFrom: null, retained: 0 });
    const [a, b] = contract.installments;
    // contrato sem alíquotas: a primeira nota com retenção ensina (IR só em valor não vira alíquota)
    const first = (await faturar(h, contract.id, a.id, { invoiceNumber: 'NF-31', retentions: [{ tax: 'iss', rate: 5 }, { tax: 'inss', rate: 11 }, { tax: 'ir', value: 100 }] }).expect(201)).body;
    expect(first.warnings).toEqual([expect.stringContaining('cadastre um serviço fiscal')]);
    let fresh = (await api().get(`/commercial/contracts/${contract.id}`).set(h).expect(200)).body;
    expect(fresh).toMatchObject({ retentionRates: { iss: 5, inss: 11 }, retentionRatesFrom: null });
    // card "Retido (impostos)": ISS 514,73 + INSS 1.132,40 + IR 100
    expect(fresh.retained).toBe(1747.13);
    // alíquotas confirmadas: sem "guardar", outra nota não muda nada; com "guardar", passa a valer a da nota
    await faturar(h, contract.id, b.id, { invoiceNumber: 'NF-32', retentions: [{ tax: 'iss', rate: 2 }] }).expect(201);
    expect((await api().get(`/commercial/contracts/${contract.id}`).set(h).expect(200)).body.retentionRates).toEqual({ iss: 5, inss: 11 });
    await api().post(`/commercial/contracts/${contract.id}/installments/${b.id}/unbill`).set(h).expect(201);
    await faturar(h, contract.id, b.id, { invoiceNumber: 'NF-33', saveRates: true, retentions: [{ tax: 'iss', rate: 2 }, { tax: 'inss', value: 50 }] }).expect(201);
    fresh = (await api().get(`/commercial/contracts/${contract.id}`).set(h).expect(200)).body;
    // INSS só em valor mantém a alíquota que havia
    expect(fresh.retentionRates).toEqual({ iss: 2, inss: 11 });
    // sem serviço fiscal cadastrado a NF registrada não entra em Notas fiscais: conta no "Com nota" e no saldo pelo próprio registro
    const summary = (await api().get(`/fiscal/contracts/${contract.id}/summary`).set(auth(company.id, [...ALL, 'view_nfse'])).expect(200)).body;
    expect(summary.registered.map((r: any) => [r.number, r.amount])).toEqual([['NF-31', a.value], ['NF-33', b.value]]);
    expect(summary).toMatchObject({ invoiced: Math.round((a.value + b.value) * 100) / 100, balance: Math.round((contract.value - a.value - b.value) * 100) / 100, invoices: [] });
    expect(await db.fiscal_Invoice.count({ where: { companyId: company.id } })).toBe(0);

    // contrato novo do mesmo cliente: nasce com as alíquotas do último contrato, como sugestão
    const options = (await api().get('/commercial/proposals/options').set(h).expect(200)).body;
    const professionalId = options.professionals.find((p: any) => p.name === 'Alpinista N1').id;
    const second = (await api().post('/commercial/proposals').set(h).send({
      kind: 'servico', customerId: customer.id, title: 'Pintura', contactName: 'Maria Souza', workDays: 5,
      sections: [{ title: 'Mão de obra', kind: 'mao_de_obra', margin: 0.26, items: [{ type: 'mao_de_obra', professionalId, quantity: 1 }] }],
      installments: [{ percent: 1, dueRule: 'dias_apos_nf', dueDays: 28, description: 'Único' }],
    }).expect(201)).body;
    const sent = (await api().patch(`/commercial/proposals/status/${second.id}`).set(h).send({ status: 'enviada' }).expect(200)).body;
    await aceitarPeloLink(sent).expect(201);
    const row = await db.commercial_Contract.findFirstOrThrow({ where: { proposalId: second.id } });
    const next = (await api().get(`/commercial/contracts/${row.id}`).set(h).expect(200)).body;
    expect(next).toMatchObject({ retentionRates: { iss: 2, inss: 11 }, retentionRatesFrom: `do contrato ${contract.number}` });
    // sugestão confirmada pela primeira nota com retenção (sem precisar marcar "guardar")
    await faturar(h, row.id, next.installments[0].id, { invoiceNumber: 'NF-34', retentions: [{ tax: 'iss', rate: 3 }] }).expect(201);
    expect((await api().get(`/commercial/contracts/${row.id}`).set(h).expect(200)).body).toMatchObject({ retentionRates: { iss: 3 }, retentionRatesFrom: null });
    expect(company.id).toBeGreaterThan(0);
  });

  it('cliente sem contrato anterior: as alíquotas nascem do serviço fiscal padrão', async () => {
    const base = await cenario();
    const db = testDb();
    await db.fiscal_ServiceCode.create({ data: {
      companyId: base.company.id, name: 'Serviços em altura', nationalCode: '070201', description: 'Serviço', issRate: 5, isDefault: true,
      defaults: { issWithheld: true, retentions: { inss: 11 } },
    } });
    await aceitarPeloLink(base.proposal).expect(201);
    const row = await db.commercial_Contract.findFirstOrThrow({ where: { proposalId: base.proposal.id } });
    const contract = (await api().get(`/commercial/contracts/${row.id}`).set(base.h).expect(200)).body;
    expect(contract).toMatchObject({ retentionRates: { iss: 5, inss: 11 }, retentionRatesFrom: 'do serviço fiscal Serviços em altura' });
    // gravar pelo card confirma (tira a marca de sugestão)
    await api().put(`/commercial/contracts/${row.id}/retention-rates`).set(base.h).send({ rates: { iss: 5, inss: 11 } }).expect(200)
      .then((r) => expect(r.body).toMatchObject({ retentionRates: { iss: 5, inss: 11 }, retentionRatesFrom: null }));
  });
});
