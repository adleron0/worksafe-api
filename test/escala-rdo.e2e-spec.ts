import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { runReportMigration, setTeam } from './setup/escala';

/**
 * Escala única (fase 3): o RDO confirma a Escala. Quem está na equipe do dia fica
 * "presente" com as horas; quem estava escalado e não veio fica como falta ou
 * dispensado; ao fechar, o escalado que não aparece conta como falta. Custo,
 * estatísticas e dias trabalhados leem a Escala.
 */
describe('Escala única: o RDO confirma a Escala (e2e)', () => {
  const PERMS = ['list_ordens_de_servico', 'view_ordens_de_servico', 'update_ordens_de_servico', 'update_rdo', 'all_ordens_de_servico', 'update_escala',
    'list_funcionarios', 'view_funcionarios', 'create_funcionarios', 'update_funcionarios', 'view_alocacao'];
  let jwt: JwtService;
  let userId = 0;

  beforeAll(async () => { jwt = (await bootTestApp()).get(JwtService); });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number) => {
    const payload = { sub: userId, companyId, permissions: PERMS, profile: 'admin' };
    return { Authorization: `Bearer ${jwt.sign({ data: encryptPayload(payload) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` };
  };
  const api = () => request(httpServer());
  const d = (value: string) => new Date(`${value}T00:00:00.000Z`);
  // segunda e terça da semana passada: o RDO não aceita dia que ainda não chegou
  const now = new Date(Date.now() - 3 * 3600 * 1000);
  const back = (days: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - days * 86400000).toISOString().slice(0, 10);
  const MON = back(((now.getUTCDay() + 6) % 7) + 7);
  const TUE = back(((now.getUTCDay() + 6) % 7) + 6);

  async function cenario() {
    const db = testDb();
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const h = auth(company.id);
    const alpinista = await db.commercial_Professional.create({ data: { companyId: company.id, name: 'Alpinista N2', salary: 4200 } });
    const novo = async (name: string) => (await api().post('/employees').set(h).send({ name, roles: [alpinista.id] }).expect(201)).body;
    const [jose, ana, pedro, carlos] = [await novo('José da Silva'), await novo('Ana Souza'), await novo('Pedro Alves'), await novo('Carlos Lima')];
    const order = await db.service_Order.create({ data: {
      companyId: company.id, number: 'OS-2027-0001', year: 2027, sequence: 1, contractId: 9001, proposalId: 9001, customerId: 9001,
      title: 'Obra 1', status: 'em_execucao', scope: [], checklist: [], startedAt: d(MON), plannedStart: d(MON), plannedEnd: d(TUE),
    } });
    await api().post('/service-assignments').set(h).send({ orderId: order.id, people: [{ employeeId: jose.id }, { employeeId: ana.id }, { employeeId: pedro.id }], from: MON, to: TUE, includeSundays: true }).expect(200);
    const line = (employeeId: number, date = MON) => db.service_Assignment.findFirst({ where: { orderId: order.id, employeeId, date: d(date) } });
    const member = (person: { id: number; name: string }, extra: Record<string, unknown> = {}) => ({ name: person.name, role: 'Alpinista N2', hours: 8, overtime: 0, employeeId: person.id, professionalId: alpinista.id, ...extra });
    return { db, company, h, alpinista, jose, ana, pedro, carlos, order, line, member };
  }

  it('a equipe do RDO só existe na Escala: a coluna antiga não é gravada e a ordem lançada se mantém', async () => {
    const { db, h, jose, ana, carlos, order, member } = await cenario();
    // Carlos não estava escalado (linha nova, id maior), mas foi lançado primeiro
    const created = (await api().post(`/service-orders/${order.id}/reports`).set(h).send({
      date: MON, startTime: '07:30', endTime: '17:00', crew: [member(carlos), member(jose), member(ana)],
    }).expect(201)).body;
    expect(created.crew.map((item: any) => item.name)).toEqual(['Carlos Lima', 'José da Silva', 'Ana Souza']);
    expect((await db.service_DailyReport.findUnique({ where: { id: created.id } }))!.crew).toEqual([]);
    // reordenar e trocar as horas: a Escala segue o que foi salvo
    const saved = (await api().put(`/service-reports/${created.id}`).set(h).send({ date: MON, startTime: '07:30', endTime: '17:00', crew: [member(ana, { hours: 4 }), member(carlos)] }).expect(200)).body;
    expect(saved.crew.map((item: any) => [item.name, item.hours])).toEqual([['Ana Souza', 4], ['Carlos Lima', 8]]);
    // fechar e reabrir não mexem na equipe nem na ordem
    await api().patch(`/service-reports/${created.id}/close`).set(h).expect(200);
    const reopened = (await api().patch(`/service-reports/${created.id}/reopen`).set(h).send({ note: 'Conferir horas' }).expect(200)).body;
    expect(reopened.crew.map((item: any) => item.name)).toEqual(['Ana Souza', 'Carlos Lima']);
    // a lista do diário conta pela Escala
    const list = (await api().get(`/service-orders/${order.id}/reports`).set(h).expect(200)).body;
    expect(list.rows[0]).toMatchObject({ people: 2, hours: 12 });
  });

  it('confirma a Escala do dia: presente com as horas, gente de fora nasce do RDO, falta informada e falta ao fechar; reabrir e apagar desfazem', async () => {
    const { db, h, jose, ana, pedro, carlos, order, line, member } = await cenario();
    const created = (await api().post(`/service-orders/${order.id}/reports`).set(h).send({
      date: MON, startTime: '07:30', endTime: '17:00', endCondition: 'normal', activities: 'Lavagem da fachada norte, primeira passada completa',
      crew: [member(jose, { overtime: 1 }), member(carlos)], absent: [{ employeeId: ana.id, status: 'falta', reason: 'Doente' }],
    }).expect(201)).body;
    expect(await line(jose.id)).toMatchObject({ status: 'presente', hours: 8, overtime: 1, reportId: created.id, origin: 'escala' });
    expect(await line(carlos.id)).toMatchObject({ status: 'presente', origin: 'rdo', reportId: created.id, shift: 'integral' });
    expect(await line(ana.id)).toMatchObject({ status: 'falta', leaveReason: 'Doente', reportId: created.id });
    expect(await line(pedro.id)).toMatchObject({ status: 'previsto', reportId: null });
    // o outro dia não muda
    expect(await line(jose.id, TUE)).toMatchObject({ status: 'previsto', reportId: null });

    expect(created.absent).toEqual([expect.objectContaining({ employeeId: ana.id, name: 'Ana Souza', status: 'falta', reason: 'Doente', auto: false })]);
    expect(created.scheduledOut).toEqual([expect.objectContaining({ employeeId: pedro.id, name: 'Pedro Alves' })]);
    const findings = JSON.stringify((await api().get(`/service-reports/${created.id}/findings`).set(h).expect(200)).body);
    expect(findings).toContain('Fora da Escala do dia: Carlos Lima.');
    expect(findings).toContain('Escalado e fora do RDO: Pedro Alves');

    // a mesma pessoa duas vezes, ou na equipe e na falta, não passa
    await api().put(`/service-reports/${created.id}`).set(h).send({ date: MON, crew: [member(jose), member(jose)] }).expect(400);
    await api().put(`/service-reports/${created.id}`).set(h).send({ date: MON, crew: [member(jose)], absent: [{ employeeId: jose.id, status: 'falta' }] }).expect(400);

    // fechar: quem estava escalado e não aparece vira falta; o dia trava na Escala
    const closed = (await api().patch(`/service-reports/${created.id}/close`).set(h).expect(200)).body;
    expect(await line(pedro.id)).toMatchObject({ status: 'falta', reportId: created.id });
    expect(closed.absent.map((item: any) => [item.name, item.status, item.auto])).toEqual([['Ana Souza', 'falta', false], ['Pedro Alves', 'falta', true]]);
    expect(closed.scheduledOut).toEqual([]);
    const again = (await api().post('/service-assignments').set(h).send({ orderId: order.id, people: [{ employeeId: pedro.id }], from: MON, to: MON }).expect(200)).body;
    expect(again.skipped).toEqual([expect.objectContaining({ reason: 'RDO fechado' })]);
    // a OS conta presenças e faltas pela Escala
    const people = (await api().get(`/service-orders/${order.id}/assignments`).set(h).expect(200)).body.people;
    expect(people.map((item: any) => [item.name, item.confirmed, item.absences])).toEqual([['Ana Souza', 0, 1], ['Carlos Lima', 1, 0], ['José da Silva', 1, 0], ['Pedro Alves', 0, 1]]);
    // o mapa (e o bot mapa_alocacao) mostra as faltas do dia
    const map = (await api().get('/employees/allocation').set(h).query({ from: MON, to: MON }).expect(200)).body;
    expect(map.missed.map((item: any) => [item.employeeId, item.number, item.date]).sort()).toEqual([[ana.id, 'OS-2027-0001', MON], [pedro.id, 'OS-2027-0001', MON]].sort());

    // reabrir: a falta posta pelo fechamento sai; a informada fica
    await api().patch(`/service-reports/${created.id}/reopen`).set(h).send({ note: 'Corrigir horas' }).expect(200);
    expect(await line(pedro.id)).toMatchObject({ status: 'previsto', reportId: null, leaveReason: null });
    expect(await line(ana.id)).toMatchObject({ status: 'falta', leaveReason: 'Doente' });

    // salvar sem a lista de faltas mantém as faltas; tirar alguém da equipe apaga a linha que o RDO criou
    await api().put(`/service-reports/${created.id}`).set(h).send({ date: MON, startTime: '07:30', crew: [member(jose, { hours: 6 })] }).expect(200);
    expect(await line(carlos.id)).toBeNull();
    expect(await line(jose.id)).toMatchObject({ status: 'presente', hours: 6 });
    expect(await line(ana.id)).toMatchObject({ status: 'falta' });
    await api().put(`/service-reports/${created.id}`).set(h).send({ date: MON, startTime: '07:30', crew: [member(jose, { hours: 6 })], absent: [] }).expect(200);
    expect(await line(ana.id)).toMatchObject({ status: 'previsto', reportId: null });

    // mudar a data do rascunho leva a confirmação junto
    await api().put(`/service-reports/${created.id}`).set(h).send({ date: TUE, startTime: '07:30', crew: [member(jose)] }).expect(200);
    expect(await line(jose.id)).toMatchObject({ status: 'previsto', reportId: null, hours: null });
    expect(await line(jose.id, TUE)).toMatchObject({ status: 'presente', reportId: created.id });

    // apagar o rascunho devolve o dia
    await api().delete(`/service-reports/${created.id}`).set(h).expect(200);
    expect(await line(jose.id, TUE)).toMatchObject({ status: 'previsto', reportId: null, hours: null });
    expect(await db.service_Assignment.count({ where: { reportId: { not: null } } })).toBe(0);
  });

  it('RDO de meio período só confirma aquela parte; nome solto vira cadastro uma vez só; custo, estatísticas e dias trabalhados leem a Escala', async () => {
    const { db, company, h, jose, ana, order, line, member } = await cenario();
    // RDO da manhã: quem estava escalado o dia inteiro e não aparece não vira falta (pode vir à tarde)
    const morning = (await api().post(`/service-orders/${order.id}/reports`).set(h).send({
      date: MON, shift: 'manha', startTime: '07:30', endTime: '12:00', activities: 'Montagem do acesso por corda no bloco B',
      crew: [member(jose, { hours: 4 }), { name: '  Zé   Avulso ', role: 'Ajudante', hours: 4, overtime: 0 }],
    }).expect(201)).body;
    const ze = await db.hr_Employee.findFirstOrThrow({ where: { companyId: company.id, name: 'Zé Avulso' } });
    expect(ze).toMatchObject({ contractType: 'terceiro', notes: 'Cadastro rápido feito pelo RDO' });
    expect(morning.crew.find((item: any) => item.name.includes('Avulso')).employeeId).toBe(ze.id);
    expect(await line(ze.id)).toMatchObject({ status: 'presente', origin: 'rdo', shift: 'manha', hours: 4, role: 'Ajudante' });
    // a linha do dia inteiro do José é a que confirma
    expect(await line(jose.id)).toMatchObject({ status: 'presente', shift: 'integral', hours: 4 });
    await api().put(`/service-reports/${morning.id}`).set(h).send({ date: MON, shift: 'manha', startTime: '07:30', endTime: '12:00', activities: 'Montagem do acesso por corda no bloco B', crew: [member(jose, { hours: 4 }), { name: 'zé avulso', role: 'Ajudante', hours: 4, overtime: 0 }] }).expect(200);
    expect(await db.hr_Employee.count({ where: { companyId: company.id, name: { contains: 'Avulso', mode: 'insensitive' } } })).toBe(1);
    await api().patch(`/service-reports/${morning.id}/close`).set(h).expect(200);
    expect(await line(ana.id)).toMatchObject({ status: 'previsto', reportId: null });

    // RDO da tarde: Ana veio; o José já confirmou o dia inteiro de manhã, então ganha a linha da tarde
    await api().post(`/service-orders/${order.id}/reports`).set(h).send({
      date: MON, shift: 'tarde', startTime: '13:00', endTime: '17:00', activities: 'Lavagem da fachada do bloco B', crew: [member(jose, { hours: 4 }), member(ana, { hours: 4, overtime: 2 })],
    }).expect(201);
    expect(await line(ana.id)).toMatchObject({ status: 'presente', shift: 'integral', hours: 4, overtime: 2 });
    expect(await db.service_Assignment.findFirst({ where: { orderId: order.id, employeeId: jose.id, date: d(MON), shift: 'tarde' } })).toMatchObject({ status: 'presente', origin: 'rdo', hours: 4 });

    // as horas da obra, as estatísticas e o mapa de alocação vêm da Escala
    const summary = (await api().get(`/service-orders/${order.id}/reports`).set(h).expect(200)).body.summary;
    expect(summary.hours.total).toBe(16);
    expect(summary.hours.overtime).toBe(2);
    const stats = (await api().get(`/service-reports/stats?from=${MON}&to=${MON}`).set(h).expect(200)).body;
    expect(stats.people).toMatchObject({ presences: 4, distinct: 3 });
    expect(stats.byPerson.find((item: any) => item.name === 'José da Silva')).toMatchObject({ days: 1, hours: 8 });
    const allocation = (await api().get(`/employees/allocation?from=${MON}&to=${MON}`).set(h).expect(200)).body;
    expect(JSON.stringify(allocation)).toContain('Zé Avulso');
  });

  it('a migração leva os RDOs lançados para a Escala: presente com as horas, quem não estava ganha linha, nome solto vira terceiro', async () => {
    const { db, company, jose, ana, pedro, order, alpinista } = await cenario();
    await setTeam(order.id, [{ employeeId: jose.id }, { employeeId: ana.id }, { employeeId: pedro.id }]);
    const report = (date: string, status: string, crew: unknown[], shift = 'integral') => db.service_DailyReport.create({ data: {
      companyId: company.id, orderId: order.id, date: d(date), shift, status, crew: crew as any, progress: [], occurrences: [], photos: [],
    } });
    const closed = await report(MON, 'fechado', [
      { name: 'José da Silva', role: 'Alpinista N2', hours: 8, overtime: 1.5, employeeId: jose.id, professionalId: alpinista.id },
      { name: 'ana souza', role: 'Alpinista N2', hours: '7', overtime: 0 },
      { name: 'Fulano Diarista', role: 'Ajudante', hours: 8, overtime: 0, out: '15:00', leaveReason: 'Médico' },
      { name: 'Fulano Diarista', role: 'Ajudante', hours: 8, overtime: 0 },
    ]);
    const draft = await report(TUE, 'rascunho', [{ name: 'José da Silva', role: 'Alpinista N2', hours: 8, overtime: 0, employeeId: jose.id }]);

    await runReportMigration();
    const lines = await db.service_Assignment.findMany({ where: { orderId: order.id }, include: { employee: { select: { name: true } } }, orderBy: [{ date: 'asc' }, { employeeId: 'asc' }] });
    const at = (date: string) => lines.filter((item) => item.date.toISOString().slice(0, 10) === date).map((item) => [item.employee.name, item.status, item.hours, item.overtime, item.origin, item.reportId]);
    const fulano = await db.hr_Employee.findFirstOrThrow({ where: { companyId: company.id, name: 'Fulano Diarista' } });
    expect(fulano).toMatchObject({ contractType: 'terceiro', notes: 'Cadastro rápido criado na passagem dos RDOs para a Escala' });
    // dia fechado: os da equipe confirmados; o Pedro (só na equipe antiga da OS) sai, sem virar falta
    expect(at(MON)).toEqual([
      ['José da Silva', 'presente', 8, 1.5, 'escala', closed.id],
      ['Ana Souza', 'presente', 7, 0, 'escala', closed.id],
      ['Fulano Diarista', 'presente', 8, 0, 'rdo', closed.id],
    ]);
    expect(lines.find((item) => item.employeeId === fulano.id)).toMatchObject({ outTime: '15:00', leaveReason: 'Médico', role: 'Ajudante' });
    // rascunho confirma também, mas não apaga o resto do dia
    expect(at(TUE)).toEqual([
      ['José da Silva', 'presente', 8, 0, 'escala', draft.id],
      ['Ana Souza', 'previsto', null, 0, 'escala', null],
      ['Pedro Alves', 'previsto', null, 0, 'escala', null],
    ]);
    // a equipe do RDO passa a apontar para o cadastro
    const crew = ((await db.service_DailyReport.findUniqueOrThrow({ where: { id: closed.id } })).crew as any[]);
    expect(crew.map((item) => item.employeeId)).toEqual([jose.id, ana.id, fulano.id, fulano.id]);
  });
});
