import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { syncProgressReminders } from 'src/features/commercial/progress-measurement';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * Boletim de medição por avanço (usabilidade 6.2, D6): só ajuda, nunca trava.
 * O sistema avisa (tarefa automática na agenda) quando a obra chega ao % de uma
 * parcela, quando chega a data de uma parcela de data fixa ou a medição
 * combinada, e deixa um rascunho pronto. O usuário revisa, gera o link de
 * leitura e marca enviado/aprovado (registro). Nada bloqueia o faturamento.
 */
describe('Boletim de medição por avanço (e2e)', () => {
  const ALL = ['list_comercial', 'create_comercial', 'update_comercial', 'inactive_comercial', 'activate_comercial', 'view_custos_comercial',
    'list_financeiro', 'create_financeiro', 'update_financeiro', 'inactive_financeiro', 'activate_financeiro'];
  const brToday = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const addDays = (date: string, days: number) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  let jwt: JwtService;
  let prisma: PrismaService;
  let userId = 0;
  let cnpj = 0;

  beforeAll(async () => {
    blockRealNetwork();
    const app = await bootTestApp();
    jwt = app.get(JwtService);
    prisma = app.get(PrismaService);
  });
  afterAll(async () => { await shutdownTestApp(); resetAsaasMock(); });
  beforeEach(async () => { await resetDb(); await flushCache(); resetAsaasMock(); });

  const auth = (companyId: number) => ({
    Authorization: `Bearer ${jwt.sign({ data: encryptPayload({ sub: userId, companyId, permissions: ALL, profile: 'admin' }) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}`,
  });
  const api = () => request(httpServer());

  async function makeCustomer(companyId: number) {
    const db = testDb();
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId } });
    const state = (await db.dOM_States.findFirst()) ?? (await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } }));
    const city = (await db.dOM_Cities.findFirst()) ?? (await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } }));
    return db.customer.create({ data: {
      name: 'Usina Gama', corporateName: 'Usina Gama SA', cnpj: String(11222333000100 + ++cnpj), companyId,
      rankId: rank.id, phone: '8133334444', email: 'obras@gama.local', stateId: state.id, cityId: city.id,
    } });
  }

  /** Venda de serviço aceita (a OS nasce no aceite), com as parcelas pedidas. */
  async function contrato(installments: unknown[]) {
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const customer = await makeCustomer(company.id);
    const h = auth(company.id);
    const options = (await api().get('/commercial/proposals/options').set(h).expect(200)).body;
    const professionalId = options.professionals.find((p: any) => p.name === 'Alpinista N1').id;
    const created = (await api().post('/commercial/proposals').set(h).send({
      kind: 'servico', customerId: customer.id, title: 'Pintura da esfera', contactName: 'Maria Souza', workDays: 22, contingencyRate: 0,
      sections: [{ title: 'Mão de obra', kind: 'mao_de_obra', margin: 0.26, items: [{ type: 'mao_de_obra', professionalId, quantity: 1 }] }],
      installments, schedule: { unit: 'dia', steps: [{ title: 'Jateamento', start: 1, duration: 10 }, { title: 'Pintura', start: 11, duration: 10 }] },
    }).expect(201)).body;
    await api().patch(`/commercial/proposals/status/${created.id}`).set(h).send({ status: 'enviada' }).expect(200);
    await api().patch(`/commercial/proposals/status/${created.id}`).set(h).send({ status: 'aceita' }).expect(200);
    const row = await testDb().commercial_Contract.findFirstOrThrow({ where: { proposalId: created.id } });
    const contract = (await api().get(`/commercial/contracts/${row.id}`).set(h).expect(200)).body;
    return { company, h, contract };
  }
  async function rdo(contractId: number, date: string, progress: Array<{ step: number; percent: number }>) {
    const order = await testDb().service_Order.findUniqueOrThrow({ where: { contractId } });
    return testDb().service_DailyReport.create({ data: {
      companyId: order.companyId, orderId: order.id, date: new Date(`${date}T00:00:00.000Z`), status: 'fechado', weather: 'bom',
      crew: [{ name: 'João', role: 'Alpinista N1', hours: 8, overtime: 0 }], activities: 'Jateamento do costado', progress: progress.map((p) => ({ ...p, title: '' })),
      occurrences: [], photos: [{ url: 'https://example.com/foto.jpg', caption: 'Costado' }],
    } });
  }
  const reminders = (companyId: number, contractId: number) => testDb().commercial_Activity.findMany({ where: { companyId, autoKey: { startsWith: `bm:${contractId}:` } }, orderBy: { id: 'asc' } });

  const series = [
    { description: 'Mobilização', percent: 0.3, dueRule: 'dias_apos_aceite', dueDays: 5 },
    { description: 'Metade da obra', percent: 0.5, dueRule: 'percentual_obra', workPercent: 50 },
    { description: 'Final', percent: 0.2, dueRule: 'percentual_obra', workPercent: 100 },
  ];

  it('marco atingido: aviso + rascunho pronto; revisar, link só de leitura, enviado e aprovado como registro; nada trava a parcela', async () => {
    const { company, h, contract } = await contrato(series);
    const [, half, last] = contract.installments;
    const base = `/commercial/contracts/${contract.id}/progress-measurements`;
    expect((await api().get(base).set(h).expect(200)).body).toEqual({ nextMeasurementAt: null, hasOrder: true, measurements: [] });

    // 45%: nenhum marco ainda, nenhum aviso
    const d1 = addDays(brToday(), -3);
    await rdo(contract.id, d1, [{ step: 0, percent: 80 }, { step: 1, percent: 10 }]);
    expect(await syncProgressReminders(prisma, contract.id)).toEqual({ created: 0, resolved: 0, draftId: null });

    // 60%: a parcela dos 50% chegou → aviso na agenda e rascunho montado pelo sistema
    const d2 = addDays(brToday(), -1);
    await rdo(contract.id, d2, [{ step: 0, percent: 100 }, { step: 1, percent: 20 }]);
    const first = await syncProgressReminders(prisma, contract.id);
    expect(first).toMatchObject({ created: 1, resolved: 0 });
    expect(first.draftId).toBeTruthy();
    let tasks = await reminders(company.id, contract.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ autoKey: `bm:${contract.id}:marco:${half.id}`, type: 'tarefa', doneAt: null, userId });
    expect(tasks[0].subject).toContain('a obra chegou a 60%');
    expect(tasks[0].subject).toContain('Boletim de medição pronto para revisar');
    // de novo: não repete o aviso nem o rascunho
    expect(await syncProgressReminders(prisma, contract.id)).toEqual({ created: 0, resolved: 0, draftId: null });

    let list = (await api().get(base).set(h).expect(200)).body.measurements;
    expect(list).toHaveLength(1);
    const draft = list[0];
    expect(draft).toMatchObject({ status: 'rascunho', auto: true, workPercent: 60, installmentIds: [half.id], value: half.value, periodEnd: brToday() });
    expect(draft.lines.filter((l: any) => l.kind === 'etapa').map((l: any) => [l.description, l.prevPercent, l.accPercent, l.reportedPercent])).toEqual([['Jateamento', 0, 100, 100], ['Pintura', 0, 20, 20]]);
    expect(draft.lines.find((l: any) => l.kind === 'parcela')).toMatchObject({ installmentId: half.id, value: half.value });
    expect(draft.lines.find((l: any) => l.kind === 'parcela').description).toContain('ao atingir 50% da obra');

    // o rascunho não trava nada: a parcela é faturada como sempre (e o aviso dela se resolve)
    // revisar: o usuário ajusta a Pintura para 30% e escolhe também a parcela final, com valor combinado
    const edited = (await api().put(`${base}/${draft.id}`).set(h).send({ steps: [{ step: 0, percent: 100 }, { step: 1, percent: 30 }], installmentIds: [half.id, last.id], value: '1234,5', notes: 'Medição combinada com o fiscal' }).expect(200)).body;
    expect(edited).toMatchObject({ auto: false, workPercent: 65, installmentIds: [half.id, last.id], value: 1234.5, notes: 'Medição combinada com o fiscal' });
    // valor vazio volta à soma das parcelas
    const summed = (await api().put(`${base}/${draft.id}`).set(h).send({ value: '' }).expect(200)).body;
    expect(summed.value).toBe(Math.round((half.value + last.value) * 100) / 100);
    await api().put(`${base}/${draft.id}`).set(h).send({ installmentIds: [half.id], value: '' }).expect(200);

    // papel: etapas, parcelas e o relatório do período (RDOs)
    const paper = (await api().get(`${base}/${draft.id}/report`).set(h).expect(200)).body;
    expect(paper).toMatchObject({ source: 'avanco', status: 'rascunho', workPercent: 65, prevWorkPercent: 0, value: half.value, measuredToDate: half.value });
    expect(paper.rdo.reports).toBe(2);
    expect(paper.rdo.photos).toHaveLength(2);

    // link: só gera a chave; a página do cliente é de leitura (sem aprovar pelo link)
    const { publicKey } = (await api().post(`${base}/${draft.id}/link`).set(h).expect(201)).body;
    expect(publicKey).toBeTruthy();
    expect((await api().post(`${base}/${draft.id}/link`).set(h).expect(201)).body.publicKey).toBe(publicKey);
    expect((await testDb().commercial_Measurement.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe('rascunho');
    const pub = (await api().get(`/commercial/public/measurements/${publicKey}`).expect(200)).body;
    expect(pub).toMatchObject({ source: 'avanco', canDecide: false, label: draft.label });
    await api().post(`/commercial/public/measurements/${publicKey}/decision`).send({ decision: 'aprovar', name: 'Fiscal da usina' }).expect(410);

    // enviado pelo usuário: o boletim cobre a parcela → o aviso se resolve
    const sent = (await api().patch(`${base}/${draft.id}/status`).set(h).send({ status: 'enviada' }).expect(200)).body;
    expect(sent.status).toBe('enviada');
    expect(sent.sentAt).toBeTruthy();
    tasks = await reminders(company.id, contract.id);
    expect(tasks[0].doneAt).toBeTruthy();
    await api().put(`${base}/${draft.id}`).set(h).send({ notes: 'x' }).expect(409);

    // aprovação do cliente = registro do usuário (quem, quando); data futura não
    await api().patch(`${base}/${draft.id}/status`).set(h).send({ status: 'aprovada' }).expect(400);
    await api().patch(`${base}/${draft.id}/status`).set(h).send({ status: 'aprovada', name: 'Carlos', at: addDays(brToday(), 1) }).expect(400);
    const approved = (await api().patch(`${base}/${draft.id}/status`).set(h).send({ status: 'aprovada', name: 'Carlos', role: 'Fiscal do contrato', note: 'Aprovado por e-mail', at: brToday() }).expect(200)).body;
    expect(approved).toMatchObject({ status: 'aprovada', decision: { decision: 'aprovada', manual: true, name: 'Carlos', role: 'Fiscal do contrato', note: 'Aprovado por e-mail' } });

    // o próximo boletim parte deste: etapas do % anterior, a parcela medida sai das sugeridas
    const next = (await api().get(`${base}/suggestion`).set(h).expect(200)).body;
    expect(next.steps.map((s: any) => [s.prevPercent, s.accPercent])).toEqual([[100, 100], [30, 30]]);
    expect(next.installments.map((i: any) => i.id)).not.toContain(half.id);
    expect(next).toMatchObject({ prevWorkPercent: 65, value: 0 });

    // a parcela continua faturável como sempre, com ou sem boletim aprovado
    await api().post(`/commercial/contracts/${contract.id}/installments/${half.id}/bill`).set(h).send({ invoiceNumber: 'NF-77' }).expect(201);

    // voltar para rascunho limpa o registro da aprovação; excluir não mexe em nada do faturamento
    const back = (await api().patch(`${base}/${draft.id}/status`).set(h).send({ status: 'rascunho' }).expect(200)).body;
    expect(back).toMatchObject({ status: 'rascunho', decision: null });
    await api().delete(`${base}/${draft.id}`).set(h).expect(200);
    expect((await testDb().commercial_ContractInstallment.findUniqueOrThrow({ where: { id: half.id } })).financialRecordId).toBeTruthy();
  });

  it('data fixa e medição combinada: aviso 2 dias antes; um rascunho só; rascunho excluído não volta; data apagada resolve o aviso', async () => {
    const soon = addDays(brToday(), 1);
    const later = addDays(brToday(), 30);
    const { company, h, contract } = await contrato([
      { description: 'Primeira medição', percent: 0.5, dueRule: 'data_fixa', dueDate: soon },
      { description: 'Segunda medição', percent: 0.5, dueRule: 'data_fixa', dueDate: later },
    ]);
    const [first, second] = contract.installments;
    const base = `/commercial/contracts/${contract.id}/progress-measurements`;

    // a parcela de amanhã avisa e já tem rascunho; a de daqui a 30 dias ainda não
    const out = await syncProgressReminders(prisma, contract.id);
    expect(out.created).toBe(1);
    let tasks = await reminders(company.id, contract.id);
    expect(tasks.map((t) => t.autoKey)).toEqual([`bm:${contract.id}:data:${first.id}:${soon}`]);
    expect(tasks[0].dueDate?.toISOString().slice(0, 10)).toBe(soon);
    let list = (await api().get(base).set(h).expect(200)).body.measurements;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ auto: true, installmentIds: [first.id], periodEnd: soon, value: first.value });

    // o rascunho em edição sugere a parcela quando o período chega à data dela
    const sug = (await api().get(`${base}/suggestion`).set(h).query({ periodEnd: soon, measurementId: list[0].id }).expect(200)).body;
    expect(sug.installments.find((i: any) => i.id === first.id)).toMatchObject({ suggested: true });
    expect(sug.installments.find((i: any) => i.id === second.id)).toMatchObject({ suggested: false });

    // medição combinada com o cliente para amanhã: novo aviso, mas não um segundo rascunho
    expect((await api().put(`${base}/next`).set(h).send({ date: soon }).expect(200)).body).toEqual({ nextMeasurementAt: soon });
    tasks = await reminders(company.id, contract.id);
    expect(tasks.map((t) => t.autoKey)).toEqual([`bm:${contract.id}:data:${first.id}:${soon}`, `bm:${contract.id}:combinada:${soon}`]);
    expect((await api().get(base).set(h).expect(200)).body).toMatchObject({ nextMeasurementAt: soon });
    expect((await api().get(base).set(h).expect(200)).body.measurements).toHaveLength(1);

    // o usuário exclui o rascunho: o mesmo aviso não cria outro
    await api().delete(`${base}/${list[0].id}`).set(h).expect(200);
    expect(await syncProgressReminders(prisma, contract.id)).toMatchObject({ created: 0, draftId: null });
    expect((await api().get(base).set(h).expect(200)).body.measurements).toHaveLength(0);

    // a data combinada apagada resolve o aviso dela (a parcela de data fixa continua avisando)
    await api().put(`${base}/next`).set(h).send({ date: '' }).expect(200);
    tasks = await reminders(company.id, contract.id);
    expect(tasks.map((t) => [t.autoKey, !!t.doneAt])).toEqual([[`bm:${contract.id}:data:${first.id}:${soon}`, false], [`bm:${contract.id}:combinada:${soon}`, true]]);

    // criar à mão, a qualquer hora, com o período e as parcelas que o usuário quiser
    const manual = (await api().post(base).set(h).send({ periodEnd: soon, installmentIds: [first.id, second.id], notes: 'Medição pedida pelo cliente' }).expect(201)).body;
    expect(manual).toMatchObject({ status: 'rascunho', auto: false, installmentIds: [first.id, second.id], value: Math.round((first.value + second.value) * 100) / 100 });

    // medição combinada para daqui a 2 dias; o boletim enviado que a alcança cumpre a data e ela sai da venda
    const inTwo = addDays(brToday(), 2);
    await api().put(`${base}/next`).set(h).send({ date: inTwo }).expect(200);
    expect((await reminders(company.id, contract.id)).find((t) => t.autoKey === `bm:${contract.id}:combinada:${inTwo}`)).toMatchObject({ doneAt: null });
    const sentNow = (await api().patch(`${base}/${manual.id}/status`).set(h).send({ status: 'enviada' }).expect(200)).body;
    expect(sentNow).toMatchObject({ status: 'enviada', agreedDone: inTwo });
    expect((await api().get(base).set(h).expect(200)).body).toMatchObject({ nextMeasurementAt: null });
    expect((await reminders(company.id, contract.id)).find((t) => t.autoKey === `bm:${contract.id}:combinada:${inTwo}`)?.doneAt).not.toBeNull();

    // uma data combinada depois do envio é uma medição nova: avisa e deixa outro rascunho pronto
    await api().put(`${base}/next`).set(h).send({ date: soon }).expect(200);
    expect((await reminders(company.id, contract.id)).find((t) => t.autoKey === `bm:${contract.id}:combinada:${soon}` && !t.doneAt)).toBeTruthy();
    list = (await api().get(base).set(h).expect(200)).body.measurements;
    expect(list.map((m: any) => [m.status, m.auto])).toEqual(expect.arrayContaining([['enviada', false], ['rascunho', true]]));
  });

  it('só vale para venda de serviço por parcelas', async () => {
    const { h, contract } = await contrato(series);
    await testDb().commercial_Contract.update({ where: { id: contract.id }, data: { billingMode: 'periodo' } });
    await api().get(`/commercial/contracts/${contract.id}/progress-measurements`).set(h).expect(409);
    expect(await syncProgressReminders(prisma, contract.id)).toEqual({ created: 0, resolved: 0, draftId: null });
  });
});
