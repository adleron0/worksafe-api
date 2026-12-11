import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { CompanyFileService } from 'src/features/files/file.service';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Pedido de 10/12/2026: vários anexos em cada conta a pagar e a receber, com
 * etiqueta (boleto, nota, comprovante...), contagem na lista e exclusão de vez.
 */
describe('Financeiro — anexos das contas (e2e)', () => {
  const FIN = ['list_financeiro', 'update_financeiro'];
  const PDF = Buffer.from('%PDF-1.4 boleto');
  const XML = Buffer.from('<?xml version="1.0"?><NFe/>');
  let jwt: JwtService;
  let files: CompanyFileService;

  beforeAll(async () => {
    const app = await bootTestApp();
    jwt = app.get(JwtService);
    files = app.get(CompanyFileService);
  });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number, sub: number, permissions: string[]) => ({
    Authorization: `Bearer ${jwt.sign(
      { data: encryptPayload({ sub, companyId, permissions, profile: 'admin' }) },
      { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' },
    )}`,
  });
  const api = () => request(httpServer());

  async function cenario() {
    const company = await makeCompany();
    const user = await makeSeller(company.id, { name: 'Financeiro' });
    const db = testDb();
    const conta = await db.financial_Payable.create({ data: { companyId: company.id, description: 'Aluguel galpão', value: 4800, dueDate: new Date('2026-12-10T12:00:00Z'), accrualDate: '2026-12', status: 'aberta', origin: 'manual' } });
    const imposto = await db.financial_Payable.create({ data: { companyId: company.id, description: 'DAS novembro', value: 900, dueDate: new Date('2026-12-20T12:00:00Z'), accrualDate: '2026-11', status: 'aberta', origin: 'manual', taxKind: 'das' } });
    const receber = await db.financialRecords.create({ data: { companyId: company.id, gateway: 'manual', status: 'waiting', paymentMethod: 'pix', value: 1500, dueDate: new Date('2026-12-15T12:00:00Z'), accrualDate: '2026-12', description: 'Treinamento NR-35' } });
    return { company, user, conta, imposto, receber, h: auth(company.id, user.id, FIN) };
  }
  const enviar = (h: Record<string, string>, entity: string, id: number, file: Buffer, filename: string, contentType: string, tag?: string) => {
    const req = api().post(`/record-files/${entity}/${id}`).set(h);
    if (tag) req.field('tag', tag);
    return req.attach('file', file, { filename, contentType });
  };

  it('vários anexos por conta, com a etiqueta escolhida ou a sugerida', async () => {
    const { conta, imposto, receber, h } = await cenario();
    const boleto = (await enviar(h, 'payable', conta.id, PDF, 'boleto-dez.pdf', 'application/pdf', 'boleto').expect(201)).body;
    expect(boleto.tag).toBe('boleto');
    // sem escolher: XML vira nota fiscal; o resto vira "outro"
    expect((await enviar(h, 'payable', conta.id, XML, 'nfe.xml', 'text/xml').expect(201)).body.tag).toBe('nota_fiscal');
    expect((await enviar(h, 'payable', conta.id, PDF, 'foto.pdf', 'application/pdf').expect(201)).body.tag).toBe('outro');
    // conta marcada como guia de imposto: o anexo nasce como guia
    expect((await enviar(h, 'payable', imposto.id, PDF, 'das.pdf', 'application/pdf').expect(201)).body.tag).toBe('guia_imposto');
    // etiqueta que não existe é recusada
    await enviar(h, 'payable', conta.id, PDF, 'x.pdf', 'application/pdf', 'qualquer').expect(400);
    // a receber também
    expect((await enviar(h, 'receivable', receber.id, PDF, 'comprovante.pdf', 'application/pdf', 'comprovante').expect(201)).body.tag).toBe('comprovante');

    const lista = (await api().get(`/record-files/payable/${conta.id}`).set(h).expect(200)).body;
    expect(lista.financial).toBe(true);
    expect(lista.record.label).toBe(`#${conta.id} · Aluguel galpão`);
    expect(lista.files.map((file: any) => [file.name, file.tag]).sort()).toEqual([['boleto-dez.pdf', 'boleto'], ['foto.pdf', 'outro'], ['nfe.xml', 'nota_fiscal']]);
  });

  it('a lista de contas traz quantos anexos cada uma tem', async () => {
    const { conta, imposto, receber, h } = await cenario();
    await enviar(h, 'payable', conta.id, PDF, 'a.pdf', 'application/pdf').expect(201);
    await enviar(h, 'payable', conta.id, PDF, 'b.pdf', 'application/pdf').expect(201);
    await enviar(h, 'receivable', receber.id, PDF, 'c.pdf', 'application/pdf').expect(201);
    const pagar = (await api().get('/financial/payables?view=todas').set(h).expect(200)).body;
    const count = (rows: any[], id: number) => rows.find((row) => row.id === id)?.attachments;
    expect(count(pagar.rows, conta.id)).toBe(2);
    expect(count(pagar.rows, imposto.id)).toBe(0);
    const receberRows = (await api().get('/financial/receivables?view=todas').set(h).expect(200)).body.rows;
    expect(count(receberRows, receber.id)).toBe(1);
  });

  it('trocar a etiqueta e enviar versão nova (a versão herda a etiqueta)', async () => {
    const { conta, h } = await cenario();
    const file = (await enviar(h, 'payable', conta.id, PDF, 'recibo.pdf', 'application/pdf').expect(201)).body;
    expect((await api().put(`/record-files/files/${file.id}`).set(h).send({ tag: 'recibo' }).expect(200)).body.tag).toBe('recibo');
    await api().put(`/record-files/files/${file.id}`).set(h).send({ tag: 'nada' }).expect(400);
    const nova = (await api().post(`/record-files/files/${file.id}/replace`).set(h).attach('file', PDF, { filename: 'recibo-v2.pdf', contentType: 'application/pdf' }).expect(201)).body;
    expect(nova.tag).toBe('recibo');
  });

  it('a miniatura (preview=1) traz o arquivo sem contar como "visualizado"; abrir de verdade conta', async () => {
    const { conta, h } = await cenario();
    const file = (await enviar(h, 'payable', conta.id, PDF, 'boleto.pdf', 'application/pdf', 'boleto').expect(201)).body;
    const vistos = () => testDb().flow_Event.count({ where: { entityId: file.id, type: 'visualizado' } });
    const previa = await api().get(`/record-files/files/${file.id}/file?preview=1`).set(h).expect(200);
    expect(previa.headers['content-type']).toContain('application/pdf');
    expect(await vistos()).toBe(0);
    await api().get(`/record-files/files/${file.id}/file`).set(h).expect(200);
    expect(await vistos()).toBe(1);
  });

  it('excluir apaga de vez, com as versões, do banco e do armazenamento', async () => {
    const { company, conta, h } = await cenario();
    const file = (await enviar(h, 'payable', conta.id, PDF, 'boleto.pdf', 'application/pdf', 'boleto').expect(201)).body;
    const nova = (await api().post(`/record-files/files/${file.id}/replace`).set(h).attach('file', PDF, { filename: 'boleto-2.pdf', contentType: 'application/pdf' }).expect(201)).body;
    const keys = (await testDb().file_Item.findMany({ where: { companyId: company.id } })).map((row) => row.fileKey);
    expect(keys).toHaveLength(2);
    await api().delete(`/record-files/files/${nova.id}/permanent`).set(h).expect(200);
    expect(await testDb().file_Item.count({ where: { companyId: company.id } })).toBe(0);
    for (const key of keys) await expect((files as any).storage.get(key)).rejects.toThrow();
    const lista = (await api().get(`/record-files/payable/${conta.id}`).set(h).expect(200)).body;
    expect(lista.files).toEqual([]);
    expect(lista.trashed).toEqual([]);
  });

  it('só exclui de vez anexo do financeiro; arquivo de outro registro continua indo para a lixeira', async () => {
    const { company, user } = await cenario();
    const db = testDb();
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId: company.id } });
    const state = (await db.dOM_States.findFirst()) ?? (await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } }));
    const city = (await db.dOM_Cities.findFirst()) ?? (await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } }));
    const customer = await db.customer.create({ data: { name: 'Alfa', corporateName: 'Alfa SA', cnpj: '11222333000181', companyId: company.id, rankId: rank.id, phone: '8133334444', email: 'a@alfa.local', stateId: state.id, cityId: city.id } });
    const h = auth(company.id, user.id, ['list_clientes', 'update_clientes']);
    const file = (await api().post(`/record-files/customer/${customer.id}`).set(h).field('tag', 'boleto').attach('file', PDF, { filename: 'contrato.pdf', contentType: 'application/pdf' }).expect(201)).body;
    expect(file.tag).toBeNull(); // fora do financeiro não há etiqueta
    await api().delete(`/record-files/files/${file.id}/permanent`).set(h).expect(400);
    await api().put(`/record-files/files/${file.id}`).set(h).send({ tag: 'boleto' }).expect(400);
  });

  it('permissões: quem só vê o financeiro vê os anexos, mas não envia nem exclui; sem financeiro, nada', async () => {
    const { company, user, conta, h } = await cenario();
    const file = (await enviar(h, 'payable', conta.id, PDF, 'boleto.pdf', 'application/pdf').expect(201)).body;
    const leitor = auth(company.id, user.id, ['list_financeiro']);
    const lista = (await api().get(`/record-files/payable/${conta.id}`).set(leitor).expect(200)).body;
    expect(lista.canWrite).toBe(false);
    expect(lista.files).toHaveLength(1);
    await enviar(leitor, 'payable', conta.id, PDF, 'outro.pdf', 'application/pdf').expect(403);
    await api().delete(`/record-files/files/${file.id}/permanent`).set(leitor).expect(403);
    await api().put(`/record-files/files/${file.id}`).set(leitor).send({ tag: 'recibo' }).expect(403);
    const estranho = auth(company.id, user.id, ['list_clientes']);
    await api().get(`/record-files/payable/${conta.id}`).set(estranho).expect(404);
    // outra empresa não alcança a conta nem o arquivo
    const outra = await makeCompany();
    const intruso = auth(outra.id, user.id, FIN);
    await api().get(`/record-files/payable/${conta.id}`).set(intruso).expect(404);
    await api().delete(`/record-files/files/${file.id}/permanent`).set(intruso).expect(404);
  });

  it('a conta que veio de uma OS mostra os arquivos da OS, só para consulta (e só para quem vê a OS)', async () => {
    const { company, user, conta, h } = await cenario();
    const db = testDb();
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId: company.id } });
    const state = (await db.dOM_States.findFirst()) ?? (await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } }));
    const city = (await db.dOM_Cities.findFirst()) ?? (await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } }));
    const customer = await db.customer.create({ data: { name: 'Alfa', corporateName: 'Alfa SA', cnpj: '11222333000181', companyId: company.id, rankId: rank.id, phone: '8133334444', email: 'a@alfa.local', stateId: state.id, cityId: city.id } });
    const proposal = await db.commercial_Proposal.create({ data: { companyId: company.id, number: 'P-2026-0001', year: 2026, sequence: 1, customerId: customer.id, title: 'Montagem de andaime', sellerId: user.id, referenceDate: new Date('2026-11-15T00:00:00.000Z'), snapshot: {} } as any });
    const order = await db.service_Order.create({ data: {
      companyId: company.id, number: 'OS-2026-0042', year: 2026, sequence: 42, contractId: 9001, proposalId: proposal.id, customerId: customer.id, title: 'Montagem', status: 'agendada', scope: [], checklist: [],
      responsibleUserId: user.id, team: [],
    } as any });
    await db.financial_Payable.update({ where: { id: conta.id }, data: { serviceOrderId: order.id } });
    const OS = ['list_ordens_de_servico', 'update_ordens_de_servico', 'all_ordens_de_servico'];
    await api().post(`/record-files/service_order/${order.id}`).set(auth(company.id, user.id, OS)).attach('file', PDF, { filename: 'contrato-obra.pdf', contentType: 'application/pdf' }).expect(201);

    const comOS = (await api().get(`/record-files/payable/${conta.id}`).set(auth(company.id, user.id, [...FIN, ...OS])).expect(200)).body;
    expect(comOS.related).toHaveLength(1);
    expect(comOS.related[0]).toMatchObject({ entity: 'service_order', id: order.id, label: 'OS-2026-0042 · Montagem' });
    expect(comOS.related[0].files.map((file: any) => file.name)).toEqual(['contrato-obra.pdf']);
    expect(comOS.files).toEqual([]); // não duplica na conta
    // sem acesso à OS: a conta abre, mas os arquivos da OS não aparecem
    const semOS = (await api().get(`/record-files/payable/${conta.id}`).set(h).expect(200)).body;
    expect(semOS.related).toEqual([]);
  });
});
