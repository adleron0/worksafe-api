import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as nock from 'nock';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { makeTestPfx } from 'src/features/fiscal/test-certificate';
import { ADN_URLS, packXml } from 'src/features/fiscal/sefin.client';
import { FiscalTaxCheckService } from 'src/features/fiscal/tax-check.service';
import { normalNumber } from 'src/features/fiscal/external-invoice';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb, setUserPermissions } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * "Já emiti fora: registrar o número" ao faturar parcelas: a nota entra em
 * Notas fiscais como externa (Fiscal_Invoice provider 'externa'). A mesma nota
 * pode chegar pelo ambiente nacional (Fiscal_IssuedElsewhere): em qualquer
 * ordem as duas viram uma só, e o faturamento do mês (revenueOf) conta uma vez.
 */
process.env.FISCAL_SECRET = 'chave-fiscal-de-teste-com-32-chars!!';

describe('NF externa do faturamento × notas do ambiente nacional (e2e)', () => {
  const ALL = ['list_comercial', 'create_comercial', 'update_comercial', 'inactive_comercial', 'activate_comercial',
    'list_financeiro', 'create_financeiro', 'update_financeiro', 'inactive_financeiro', 'activate_financeiro',
    'view_nfse', 'emitir_nfse', 'cancelar_nfse', 'config_fiscal'];
  const CNPJ = '12345678000195';
  const ADN = ADN_URLS.producao;
  const TODAY = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const MONTH = TODAY.slice(0, 7);
  const XML_DAY = '2026-11-28';
  const key = (n: number) => `261160621234567800019500000000000${String(n).padStart(4, '0')}2611000000${String(n).padStart(4, '0')}`.slice(0, 50);
  let jwt: JwtService;
  let taxes: FiscalTaxCheckService;
  let userId = 0;
  let ipSeq = 0;
  let nsu = 0;

  beforeAll(async () => {
    blockRealNetwork();
    const app = await bootTestApp();
    jwt = app.get(JwtService); taxes = app.get(FiscalTaxCheckService);
  });
  afterAll(async () => { await shutdownTestApp(); resetAsaasMock(); nock.cleanAll(); });
  beforeEach(async () => { await resetDb(); await flushCache(); nock.cleanAll(); nsu = 0; });

  const auth = (companyId: number) => ({ Authorization: `Bearer ${jwt.sign({ data: encryptPayload({ sub: userId, companyId, permissions: ALL, profile: 'admin' }) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` });
  const api = () => request(httpServer());

  const nfse = (k: string, n: string, competence: string, gross: number) =>
    `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infNFSe Id="NFS${k}"><nNFSe>${n}</nNFSe><cStat>100</cStat><dhProc>${competence}T10:00:00-03:00</dhProc>` +
    `<emit><CNPJ>${CNPJ}</CNPJ><xNome>Emitente</xNome></emit><valores><vISSQN>${(gross * 0.05).toFixed(2)}</vISSQN><vLiq>${gross.toFixed(2)}</vLiq></valores>` +
    `<DPS><infDPS><dCompet>${competence}</dCompet><toma><CNPJ>11222333000181</CNPJ><xNome>Indústria Alfa SA</xNome></toma><serv><cServ><xDescServ>Jateamento</xDescServ></cServ></serv>` +
    `<valores><vServPrest><vServ>${gross.toFixed(2)}</vServ></vServPrest></valores></infDPS></DPS></infNFSe></NFSe>`;
  const cancelEvent = (k: string) =>
    `<evento xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infEvento Id="EVT${k}101101001"><verAplic>1</verAplic><ambGer>2</ambGer><nSeqEvento>1</nSeqEvento><dhProc>2026-12-01T10:00:00-03:00</dhProc><nDFSe>1</nDFSe>` +
    `<pedRegEvento versao="1.01"><infPedReg Id="PRE${k}101101"><tpAmb>1</tpAmb><verAplic>1</verAplic><dhEvento>2026-12-01T10:00:00-03:00</dhEvento><CNPJAutor>${CNPJ}</CNPJAutor><chNFSe>${k}</chNFSe><nPedRegEvento>1</nPedRegEvento>` +
    `<e101101><xDesc>Cancelamento de NFS-e</xDesc><cMotivo>1</cMotivo><xMotivo>Erro na emissão da nota</xMotivo></e101101></infPedReg></pedRegEvento></infEvento></evento>`;

  async function cenario() {
    const db = testDb();
    const state = await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } });
    const city = await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } });
    const company = await makeCompany({ cnpj: CNPJ, stateId: state.id, cityId: city.id, address: 'Rua da Aurora', addressNumber: '100', neighborhood: 'Boa Vista' });
    userId = (await makeSeller(company.id)).id;
    await setUserPermissions(userId, ALL);
    const h = auth(company.id);
    await api().put('/fiscal/settings').set(h).send({ simplesNacional: 3, simplesRegime: 1, simplesTotalRate: 6 }).expect(200);
    await api().post('/fiscal/settings/certificate').set(h).field('password', 'teste123').attach('file', makeTestPfx(CNPJ), 'e.pfx').expect(200);
    await api().post('/fiscal/service-codes').set(h).send({ name: 'Jateamento', nationalCode: '070201', issRate: 5, description: 'Serviço para {cliente}.', isDefault: true }).expect(201);
    const entity = await db.company_Entity.findFirstOrThrow({ where: { companyId: company.id } });

    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId: company.id } });
    const customer = await db.customer.create({ data: {
      name: 'Indústria Alfa', corporateName: 'Indústria Alfa SA', cnpj: '11222333000181', companyId: company.id,
      rankId: rank.id, phone: '8133334444', email: 'compras@alfa.local', stateId: state.id, cityId: city.id,
    } });
    const options = (await api().get('/commercial/proposals/options').set(h).expect(200)).body;
    const professionalId = options.professionals.find((p: any) => p.name === 'Alpinista N1').id;
    const proposal = (await api().post('/commercial/proposals').set(h).send({
      kind: 'servico', customerId: customer.id, title: 'Jateamento de estrutura', contactName: 'Maria Souza', workDays: 22, contingencyRate: 0.05,
      sections: [{ title: 'Mão de obra', kind: 'mao_de_obra', margin: 0.26, items: [{ type: 'mao_de_obra', professionalId, quantity: 1 }] }],
      installments: [
        { percent: 0.5, dueRule: 'dias_apos_aceite', dueDays: 5, description: 'Entrada' },
        { percent: 0.5, dueRule: 'dias_apos_nf', dueDays: 28, description: 'Saldo' },
      ],
    }).expect(201)).body;
    const sent = (await api().patch(`/commercial/proposals/status/${proposal.id}`).set(h).send({ status: 'enviada' }).expect(200)).body;
    await api().post(`/commercial/public/proposals/${sent.publicKey}/accept`).set('X-Forwarded-For', `192.0.2.${++ipSeq}`)
      .send({ name: 'Maria Souza', cpf: '529.982.247-25', role: 'Gerente', email: 'maria@alfa.local', declaration: true, termsAccepted: true, hash: sent.documentHash }).expect(201);
    const list = (await api().get('/commercial/contracts').set(h).expect(200)).body;
    const contract = (await api().get(`/commercial/contracts/${list.rows[0].id}`).set(h).expect(200)).body;

    const bill = (installmentId: number, invoiceNumber: string, body: Record<string, unknown> = {}) =>
      api().post(`/commercial/contracts/${contract.id}/installments/${installmentId}/bill`).set(h).send({ invoiceNumber, invoiceIssuedAt: TODAY, retentions: [{ tax: 'iss', rate: 5 }], ...body });
    const unbill = (installmentId: number) => api().post(`/commercial/contracts/${contract.id}/installments/${installmentId}/unbill`).set(h).expect(201);
    /** Lê a distribuição do ambiente nacional com estes documentos (NFS-e ou evento). */
    const adn = async (docs: Array<{ key: string; xml: string; event?: boolean }>) => {
      const from = nsu;
      const lote = docs.map((d) => ({ NSU: ++nsu, ChaveAcesso: d.key, TipoDocumento: d.event ? 'EVENTO' : 'NFSE', ArquivoXml: packXml(d.xml) }));
      nock(ADN).get(`/DFe/${from}`).query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(200, { LoteDFe: lote });
      nock(ADN).get(`/DFe/${nsu}`).query({ cnpjConsulta: CNPJ, lote: 'true' }).reply(404, {});
      return (await api().post('/fiscal/received/sync').set(h).expect(200)).body;
    };
    /** Faturamento do mês pelas notas (o que a Helena usa no RBT12). */
    const revenue = async (month: string) => (await taxes.revenueOf(company.id, entity.id, [month])).get(month)!;
    const externals = () => db.fiscal_Invoice.findMany({ where: { companyId: company.id, provider: 'externa' }, include: { links: true, events: true }, orderBy: { id: 'asc' } });
    const [a, b] = contract.installments as Array<{ id: number; value: number }>;
    /** Nota já autorizada no banco (emitida pelo sistema ou registrada antes), para os casos de reaproveitar o número. */
    const stored = (number: string, extra: Record<string, unknown> = {}) => db.fiscal_Invoice.create({ data: {
      companyId: company.id, entityId: entity.id, status: 'autorizada', environment: 'producao', provider: 'sefin', number,
      takerKind: 'cliente', customerId: customer.id, taker: { name: 'Indústria Alfa SA', document: '11222333000181' }, service: { nationalCode: '070201' },
      description: 'Serviço', placeOfService: '2611606', competence: new Date(`${MONTH}-01T00:00:00Z`), grossValue: 1000, netValue: 1000, issuedAt: new Date(), ...extra,
    } as never, include: { links: true } });
    return { company, entity, h, contract, customer, a, b, bill, unbill, adn, revenue, externals, stored };
  }

  it('número da nota: só os dígitos, sem zeros à esquerda', () => {
    expect(['000123', '123', 'NF-0123', ' 0123 '].map(normalNumber)).toEqual(['123', '123', '123', '123']);
    expect(normalNumber('000')).toBe('0');
    expect(normalNumber('abc')).toBe('ABC');
  });

  it('externa antes do ADN: o faturamento cria a nota externa e a nota do ambiente nacional só completa a chave e a competência', async () => {
    const { a, bill, adn, revenue, externals } = await cenario();
    const res = (await bill(a.id, '0000123').expect(201)).body;
    expect(res.warnings).toEqual([]);
    let [ext] = await externals();
    expect(ext).toMatchObject({ number: '0000123', status: 'autorizada', environment: 'producao', accessKey: null, origin: expect.objectContaining({ kind: 'installments', auto: 'faturamento', installmentIds: [a.id] }) });
    expect(Number(ext.grossValue)).toBe(a.value);
    expect(ext.links).toEqual([expect.objectContaining({ installmentId: a.id, financialRecordId: res.financialRecordId })]);
    const record = await testDb().financialRecords.findUniqueOrThrow({ where: { id: res.financialRecordId } });
    expect(record.fiscalInvoiceId).toBe(ext.id);
    expect((await revenue(MONTH)).value).toBe(a.value);

    // a mesma nota chega do ambiente nacional, sem os zeros à esquerda e com a competência do mês anterior
    const K = key(1);
    expect(await adn([{ key: K, xml: nfse(K, '123', XML_DAY, a.value) }])).toMatchObject({ issued: 0 });
    [ext] = await externals();
    expect(ext).toMatchObject({ accessKey: K });
    expect(ext.competence.toISOString().slice(0, 10)).toBe(XML_DAY);
    expect(ext.events.map((e) => e.kind)).toEqual(['emitida', 'conferida']);
    expect(await testDb().fiscal_IssuedElsewhere.count()).toBe(0);
    expect((await revenue('2026-11')).value).toBe(a.value);
    expect((await revenue(MONTH)).value).toBeNull();
  });

  it('ADN antes da externa: a nota lida fica "vinculada" e a externa assume chave, competência e valor do XML, com aviso da diferença', async () => {
    const { a, bill, adn, revenue, externals, h, contract } = await cenario();
    const K = key(2);
    const xmlGross = Math.round((a.value + 10) * 100) / 100;
    expect(await adn([{ key: K, xml: nfse(K, '456', XML_DAY, xmlGross) }])).toMatchObject({ issued: 1 });
    expect((await revenue('2026-11')).value).toBe(xmlGross);

    const res = (await bill(a.id, '456').expect(201)).body;
    expect(res.warnings).toEqual([expect.stringContaining('no ambiente nacional é de')]);
    const [ext] = await externals();
    expect(ext).toMatchObject({ accessKey: K, origin: expect.objectContaining({ issuedElsewhereId: expect.any(Number) }) });
    expect(ext.competence.toISOString().slice(0, 10)).toBe(XML_DAY);
    expect(Number(ext.grossValue)).toBe(xmlGross);
    const issued = await testDb().fiscal_IssuedElsewhere.findFirstOrThrow({ where: { accessKey: K } });
    expect(issued.status).toBe('vinculada');
    expect((ext.origin as any).issuedElsewhereId).toBe(issued.id);
    expect(ext.events.find((e) => e.kind === 'conferida')?.detail).toMatchObject({ issuedElsewhereId: issued.id });
    // uma nota só no mês
    expect(await revenue('2026-11')).toMatchObject({ value: xmlGross });
    const view = await taxes.revenueOf(ext.companyId, ext.entityId!, ['2026-11', MONTH]);
    expect(view.get(MONTH)!.value).toBeNull();
    // reler a distribuição não traz a nota de novo
    expect(await adn([{ key: K, xml: nfse(K, '456', XML_DAY, xmlGross) }])).toMatchObject({ issued: 0 });
    expect((await revenue('2026-11')).value).toBe(xmlGross);
    // o saldo do contrato conta pela parcela faturada
    const summary = (await api().get(`/fiscal/contracts/${contract.id}/summary`).set(h).expect(200)).body;
    expect(summary).toMatchObject({ invoiced: a.value, registered: [] });
  });

  it('zeros à esquerda nos dois sentidos, e o registro à mão não duplica a nota', async () => {
    const { a, b, bill, adn, revenue, externals, h, company } = await cenario();
    const K = key(3);
    await adn([{ key: K, xml: nfse(K, '000789', XML_DAY, a.value) }]);
    await bill(a.id, '789').expect(201);
    expect((await testDb().fiscal_IssuedElsewhere.findFirstOrThrow({ where: { accessKey: K } })).status).toBe('vinculada');
    expect((await revenue('2026-11')).value).toBe(a.value);
    // NF global: a outra parcela com a mesma nota se liga à mesma externa
    await bill(b.id, '0789').expect(201);
    const list = await externals();
    expect(list).toHaveLength(1);
    expect(list[0].links.map((l) => l.installmentId).sort()).toEqual([a.id, b.id].sort());
    // registrar à mão a mesma nota é recusado
    const customerId = (await testDb().customer.findFirstOrThrow({ where: { companyId: company.id } })).id;
    const dup = await api().post('/fiscal/invoices/external').set(h).send({ number: '00789', issuedAt: TODAY, takerKind: 'cliente', customerId, nationalCode: '070201', grossValue: 100 }).expect(400);
    expect(dup.body.message).toContain('já está no sistema');
    expect((await revenue('2026-11')).value).toBe(a.value);
  });

  it('cancelamento pelo ADN: a externa fica cancelada, com evento e aviso, sem mexer no financeiro', async () => {
    const { a, b, bill, adn, revenue, externals } = await cenario();
    const res = (await bill(a.id, '321').expect(201)).body;
    const K = key(4);
    await adn([{ key: K, xml: nfse(K, '321', XML_DAY, a.value) }]);
    expect((await revenue('2026-11')).value).toBe(a.value);
    expect(await adn([{ key: K, xml: cancelEvent(K), event: true }])).toMatchObject({ cancelled: 1 });
    const [ext] = await externals();
    expect(ext).toMatchObject({ status: 'cancelada', cancelReason: 'Cancelada no ambiente nacional' });
    expect(ext.events.map((e) => e.kind)).toEqual(['emitida', 'conferida', 'cancelada']);
    expect((ext.messages as any[]).map((m) => m.code)).toContain('cancelada_adn');
    const record = await testDb().financialRecords.findUniqueOrThrow({ where: { id: res.financialRecordId } });
    expect(record).toMatchObject({ status: 'waiting', inactiveAt: null, fiscalInvoiceId: ext.id });
    expect((await revenue('2026-11')).value).toBeNull();

    // vinculada à nota lida antes (as duas com a mesma chave): as duas ficam canceladas
    const K2 = key(5);
    await adn([{ key: K2, xml: nfse(K2, '654', XML_DAY, b.value) }]);
    await bill(b.id, '654').expect(201);
    expect((await revenue('2026-11')).value).toBe(b.value);
    expect(await adn([{ key: K2, xml: cancelEvent(K2), event: true }])).toMatchObject({ cancelled: 1 });
    const linked = (await externals()).find((e) => e.number === '654')!;
    expect(linked.status).toBe('cancelada');
    expect((await testDb().fiscal_IssuedElsewhere.findFirstOrThrow({ where: { accessKey: K2 } })).status).toBe('cancelada');
    expect((await revenue('2026-11')).value).toBeNull();
  });

  it('desfazer o faturamento: a externa automática sai e a nota do ambiente nacional volta a contar', async () => {
    const { a, b, bill, unbill, adn, revenue, externals } = await cenario();
    // com a nota lida antes
    const K = key(6);
    await adn([{ key: K, xml: nfse(K, '900', XML_DAY, a.value) }]);
    await bill(a.id, '900').expect(201);
    expect((await revenue('2026-11')).value).toBe(a.value);
    await unbill(a.id);
    expect(await externals()).toHaveLength(0);
    expect((await testDb().fiscal_IssuedElsewhere.findFirstOrThrow({ where: { accessKey: K } })).status).toBe('autorizada');
    expect((await revenue('2026-11')).value).toBe(a.value);

    // sem nota lida: NF global em duas parcelas; desfazer uma diminui a nota, desfazer a outra tira
    await bill(a.id, '901').expect(201);
    await bill(b.id, '901').expect(201);
    let [ext] = await externals();
    expect(Number(ext.grossValue)).toBe(Math.round((a.value + b.value) * 100) / 100);
    expect((await revenue(MONTH)).value).toBe(Math.round((a.value + b.value) * 100) / 100);
    await unbill(b.id);
    [ext] = await externals();
    expect(Number(ext.grossValue)).toBe(a.value);
    expect((ext.origin as any).installmentIds).toEqual([a.id]);
    expect((await revenue(MONTH)).value).toBe(a.value);
    await unbill(a.id);
    expect(await externals()).toHaveLength(0);
    expect((await revenue(MONTH)).value).toBeNull();
    // a nota lida continua contando uma vez
    expect((await revenue('2026-11')).value).toBe(a.value);
  });

  // ------------------------------------------------------------------ revisão (pontos 1 a 5)

  it('reaproveitar a nota que já cita a parcela completa o vínculo, sem repetir', async () => {
    const { a, contract, h, bill, stored } = await cenario();
    // nota emitida pelo sistema para a parcela, cujo faturamento falhou: a ficha manda faturar com "nota emitida fora" e o mesmo número
    const note = await stored('777', { grossValue: a.value, netValue: a.value, origin: { kind: 'installments', contractId: contract.id, installmentIds: [a.id] }, links: { create: [{ contractId: contract.id, installmentId: a.id, amount: a.value }] } });
    const res = (await bill(a.id, '0777').expect(201)).body;
    const links = await testDb().fiscal_InvoiceLink.findMany({ where: { invoiceId: note.id } });
    expect(links).toEqual([expect.objectContaining({ installmentId: a.id, financialRecordId: res.financialRecordId })]);
    const summary = (await api().get(`/fiscal/contracts/${contract.id}/summary`).set(h).expect(200)).body;
    expect(summary.invoiced).toBe(a.value);
    expect(await testDb().fiscal_Invoice.count({ where: { provider: 'externa' } })).toBe(0);
  });

  it('faturamento e leitura do ADN ao mesmo tempo: a nota conta uma vez', async () => {
    const { a, bill, adn, revenue, externals } = await cenario();
    const K = key(10);
    const [billed] = await Promise.all([bill(a.id, '800'), adn([{ key: K, xml: nfse(K, '800', XML_DAY, a.value) }])]);
    expect(billed.status).toBe(201);
    const list = await externals();
    expect(list).toHaveLength(1);
    expect(list[0].accessKey).toBe(K);
    const lidas = await testDb().fiscal_IssuedElsewhere.findMany();
    expect(lidas.filter((l) => l.status === 'autorizada')).toHaveLength(0);
    expect((await revenue('2026-11')).value).toBe(a.value);
  });

  it('número da nota com mais de 20 caracteres é recusado', async () => {
    const { a, bill, h, customer } = await cenario();
    const long = '1'.repeat(21);
    expect((await bill(a.id, long).expect(400)).body.message).toContain('no máximo 20');
    expect((await testDb().commercial_ContractInstallment.findUniqueOrThrow({ where: { id: a.id } })).financialRecordId).toBeNull();
    await api().post('/fiscal/invoices/external').set(h).send({ number: long, issuedAt: TODAY, takerKind: 'cliente', customerId: customer.id, nationalCode: '070201', grossValue: 100 }).expect(400);
    await bill(a.id, '1'.repeat(20)).expect(201);
  });

  it('cancelar pela tela a externa vinculada devolve a nota lida ao faturamento', async () => {
    const { a, bill, adn, revenue, externals, h } = await cenario();
    const K = key(11);
    await adn([{ key: K, xml: nfse(K, '910', XML_DAY, a.value) }]);
    await bill(a.id, '910').expect(201);
    const [ext] = await externals();
    await api().post(`/fiscal/invoices/${ext.id}/cancel`).set(h).send({ reason: 'Registro feito com o número errado', reasonCode: 9 }).expect(200);
    expect((await externals())[0].status).toBe('cancelada');
    expect((await testDb().fiscal_IssuedElsewhere.findFirstOrThrow({ where: { accessKey: K } })).status).toBe('autorizada');
    expect((await revenue('2026-11')).value).toBe(a.value);
    // a parcela voltou para "a faturar" (o cancelamento desfaz o faturamento)
    expect((await testDb().commercial_ContractInstallment.findUniqueOrThrow({ where: { id: a.id } })).financialRecordId).toBeNull();
  });

  it('número de nota de outro cliente, de outra venda ou de outro tomador no ADN é recusado antes de faturar', async () => {
    const { a, bill, adn, revenue, externals, stored, company, contract, customer } = await cenario();
    const db = testDb();
    const other = await db.customer.create({ data: { name: 'Outra', corporateName: 'Outra SA', cnpj: '99888777000166', companyId: company.id, rankId: customer.rankId, stateId: customer.stateId, cityId: customer.cityId, phone: '81', email: 'o@o.local' } });
    await stored('555', { customerId: other.id, taker: { name: 'Outra SA', document: '99888777000166' } });
    expect((await bill(a.id, '555').expect(409)).body.message).toContain('outro cliente');
    await stored('556', { origin: { kind: 'installments', contractId: contract.id + 99, label: 'CT-2099-0001 · parcela 1/1' } });
    expect((await bill(a.id, '556').expect(409)).body.message).toContain('outra venda');
    const K = key(12);
    await adn([{ key: K, xml: nfse(K, '557', XML_DAY, a.value).replace('<toma><CNPJ>11222333000181</CNPJ>', '<toma><CNPJ>99888777000166</CNPJ>') }]);
    expect((await bill(a.id, '557').expect(409)).body.message).toContain('outro tomador');
    expect((await db.commercial_ContractInstallment.findUniqueOrThrow({ where: { id: a.id } })).financialRecordId).toBeNull();
    expect(await externals()).toHaveLength(0);

    // ao contrário: a externa existe e o ADN traz o mesmo número para outro tomador: não junta, a externa avisa
    await bill(a.id, '558').expect(201);
    const K2 = key(13);
    expect(await adn([{ key: K2, xml: nfse(K2, '558', XML_DAY, 50).replace('<toma><CNPJ>11222333000181</CNPJ>', '<toma><CNPJ>99888777000166</CNPJ>') }])).toMatchObject({ issued: 1 });
    const [ext] = await externals();
    expect(ext.accessKey).toBeNull();
    expect((ext.messages as any[]).map((m) => m.code)).toContain('numero_adn');
    expect((await db.fiscal_IssuedElsewhere.findFirstOrThrow({ where: { accessKey: K2 } })).status).toBe('autorizada');
    // novembro: as duas notas lidas de outro tomador (557 e 558); a externa 558 fica no mês dela, com o aviso
    expect((await revenue('2026-11')).value).toBe(Math.round((a.value + 50) * 100) / 100);
  });
});
