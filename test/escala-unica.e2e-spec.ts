import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { WRITE_TOOLS } from 'src/features/ai/tools/write.tools';
import { ToolDeps } from 'src/features/ai/tools/tool.deps';
import { ToolContext } from 'src/features/ai/tools/tool.types';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { runTeamMigration } from './setup/escala';

/**
 * Escala única (fase 1): a equipe sai da OS e vive na Escala, uma linha por
 * pessoa, obra, dia e parte do dia. A OS, o mapa, a folha, a esteira, o bot e o
 * modelo do RDO leem dali.
 */
describe('Escala única (e2e)', () => {
  const OS = ['list_ordens_de_servico', 'view_ordens_de_servico', 'update_ordens_de_servico', 'update_rdo', 'all_ordens_de_servico', 'update_escala'];
  const RH = ['list_funcionarios', 'view_funcionarios', 'create_funcionarios', 'update_funcionarios', 'view_alocacao'];
  const ALL = [...OS, ...RH];
  let jwt: JwtService;
  let deps: ToolDeps;
  let userId = 0;

  beforeAll(async () => {
    const app = await bootTestApp();
    jwt = app.get(JwtService);
    deps = app.get(ToolDeps);
  });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number, permissions: string[] = ALL, sub = userId) => {
    const payload = { sub, companyId, permissions, profile: 'admin' };
    return { Authorization: `Bearer ${jwt.sign({ data: encryptPayload(payload) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` };
  };
  const api = () => request(httpServer());
  const d = (value: string) => new Date(`${value}T00:00:00.000Z`);
  // 01/03/2027 é segunda-feira; 07 e 14 são domingos
  const MON = '2027-03-01';

  async function cenario() {
    const db = testDb();
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const alpinista = await db.commercial_Professional.create({ data: { companyId: company.id, name: 'Alpinista N2', salary: 4200 } });
    const ajudante = await db.commercial_Professional.create({ data: { companyId: company.id, name: 'Ajudante', salary: 2200 } });
    const novo = async (name: string, extra: Record<string, any> = {}) => (await api().post('/employees').set(auth(company.id)).send({ name, roles: [alpinista.id], ...extra }).expect(201)).body;
    const jose = await novo('José da Silva');
    const ana = await novo('Ana Souza');
    const os = (number: number, extra: Record<string, any> = {}) => db.service_Order.create({ data: {
      companyId: company.id, number: `OS-2027-000${number}`, year: 2027, sequence: number, contractId: 9000 + number, proposalId: 9000 + number, customerId: 9000 + number,
      title: `Obra ${number}`, status: 'agendada', scope: [], checklist: [], plannedStart: d(MON), plannedEnd: d('2027-03-14'), ...extra,
    } });
    const escalar = (body: Record<string, unknown>, permissions = ALL) => api().post('/service-assignments').set(auth(company.id, permissions)).send(body);
    const linhas = (orderId: number) => db.service_Assignment.findMany({ where: { orderId }, orderBy: [{ employeeId: 'asc' }, { date: 'asc' }] });
    return { db, company, alpinista, ajudante, jose, ana, novo, os, escalar, linhas };
  }

  it('escala o período sem domingo, com a função principal, e grava o evento na OS', async () => {
    const { db, jose, ana, ajudante, os, escalar, linhas } = await cenario();
    const a = await os(1);
    const out = (await escalar({ orderId: a.id, people: [{ employeeId: jose.id }, { employeeId: ana.id, professionalId: ajudante.id }], from: MON, to: '2027-03-14' }).expect(200)).body;
    expect(out.created).toBe(24);
    expect(out.skipped.filter((item: any) => item.reason === 'domingo')).toHaveLength(4);
    const rows = await linhas(a.id);
    expect(rows.some((row) => row.date.getUTCDay() === 0)).toBe(false);
    expect(rows.find((row) => row.employeeId === jose.id)).toMatchObject({ role: 'Alpinista N2', status: 'previsto', origin: 'escala', shift: 'integral' });
    expect(rows.find((row) => row.employeeId === ana.id)).toMatchObject({ role: 'Ajudante', professionalId: ajudante.id });
    expect(await db.flow_Event.count({ where: { entityId: a.id, type: 'escala' } })).toBe(1);

    // de novo, com domingo: só entram os domingos; a função muda nos previstos
    const again = (await escalar({ orderId: a.id, people: [{ employeeId: jose.id, professionalId: ajudante.id }], from: MON, to: '2027-03-14', includeSundays: true }).expect(200)).body;
    expect(again.created).toBe(2);
    expect(again.updated).toBe(12);
    expect((await linhas(a.id)).filter((row) => row.employeeId === jose.id).every((row) => row.role === 'Ajudante')).toBe(true);

    // a OS mostra a equipe que vem da Escala
    const order = (await api().get(`/service-orders/${a.id}`).set(auth(a.companyId)).expect(200)).body;
    expect(order.team.map((member: any) => [member.name, member.from, member.to, member.days])).toEqual([
      ['Ana Souza', MON, '2027-03-13', 12],
      ['José da Silva', MON, '2027-03-14', 14],
    ]);
  });

  it('recusa inativo e desligado antes do início; desligado no meio para na data', async () => {
    const { db, jose, ana, os, escalar, linhas } = await cenario();
    const a = await os(1);
    await db.hr_Employee.update({ where: { id: jose.id }, data: { inactiveAt: new Date() } });
    expect((await escalar({ orderId: a.id, people: [{ employeeId: jose.id }], from: MON, to: '2027-03-05' }).expect(400)).body.message).toMatch(/inativo/);

    await db.hr_Employee.update({ where: { id: ana.id }, data: { terminationDate: d('2027-02-20') } });
    expect((await escalar({ orderId: a.id, people: [{ employeeId: ana.id }], from: MON, to: '2027-03-05' }).expect(400)).body.message).toMatch(/desligad/);

    await db.hr_Employee.update({ where: { id: ana.id }, data: { terminationDate: d('2027-03-04') } });
    const out = (await escalar({ orderId: a.id, people: [{ employeeId: ana.id }], from: MON, to: '2027-03-05' }).expect(200)).body;
    expect(out.created).toBe(3);
    expect((await linhas(a.id)).map((row) => row.date.toISOString().slice(0, 10))).toEqual([MON, '2027-03-02', '2027-03-03']);

    // sem cadastro (nome solto) não entra: terceiro vai pelo cadastro rápido
    await escalar({ orderId: a.id, people: [{ name: 'Fulano' }], from: MON }).expect(400);
  });

  it('dia com RDO fechado fica travado; só o previsto sai ou muda', async () => {
    const { db, company, jose, os, escalar, linhas } = await cenario();
    const a = await os(1);
    await escalar({ orderId: a.id, people: [{ employeeId: jose.id }], from: MON, to: '2027-03-05' }).expect(200);
    await db.service_DailyReport.create({ data: { companyId: company.id, orderId: a.id, date: d('2027-03-02'), status: 'fechado', crew: [], progress: [], occurrences: [], photos: [] } as any });
    const presente = (await linhas(a.id)).find((row) => row.date.toISOString().startsWith('2027-03-03'))!;
    await db.service_Assignment.update({ where: { id: presente.id }, data: { status: 'presente' } });

    // de manhã cruza com o RDO do dia inteiro: pula o dia 02
    const out = (await escalar({ orderId: a.id, people: [{ employeeId: jose.id }], from: '2027-03-02', to: '2027-03-02', shift: 'manha' }).expect(200)).body;
    expect(out.skipped).toEqual([expect.objectContaining({ date: '2027-03-02', reason: 'RDO fechado' })]);

    const removed = (await api().post('/service-assignments/remove').set(auth(company.id)).send({ orderId: a.id, employeeId: jose.id, from: MON, to: '2027-03-05' }).expect(200)).body;
    expect(removed.removed).toBe(3);
    expect(removed.kept).toBe(2);
    expect((await linhas(a.id)).map((row) => row.date.toISOString().slice(0, 10))).toEqual(['2027-03-02', '2027-03-03']);

    const travada = (await linhas(a.id))[0];
    await api().patch(`/service-assignments/${travada.id}`).set(auth(company.id)).send({ shift: 'tarde' }).expect(409);
    await api().patch(`/service-assignments/${presente.id}`).set(auth(company.id)).send({ shift: 'tarde' }).expect(409);
  });

  it('avisa outra obra só na mesma parte do dia, e dia fora do período da obra', async () => {
    const { jose, ana, os, escalar } = await cenario();
    const a = await os(1);
    const b = await os(2);
    await escalar({ orderId: a.id, people: [{ employeeId: jose.id }], from: MON, to: '2027-03-03', shift: 'manha' }).expect(200);
    await escalar({ orderId: a.id, people: [{ employeeId: ana.id }], from: MON, to: '2027-03-03' }).expect(200);

    const tarde = (await escalar({ orderId: b.id, people: [{ employeeId: jose.id }], from: MON, to: '2027-03-03', shift: 'tarde' }).expect(200)).body;
    expect(tarde.warnings).toEqual([]);
    const inteiro = (await escalar({ orderId: b.id, people: [{ employeeId: ana.id }], from: '2027-03-03', to: '2027-03-16' }).expect(200)).body;
    expect(inteiro.warnings).toEqual([
      'Ana Souza: também escalado na OS-2027-0001 em 1 dia (03/03/2027).',
      'A obra termina em 14/03/2027 (previsto): há dias escalados depois disso.',
    ]);
  });

  it('sem update_escala não escala; a OS não aceita mais a equipe', async () => {
    const { company, jose, os, escalar } = await cenario();
    const a = await os(1);
    await escalar({ orderId: a.id, people: [{ employeeId: jose.id }], from: MON }, ALL.filter((item) => item !== 'update_escala')).expect(403);
    const res = await api().put(`/service-orders/${a.id}`).set(auth(company.id)).send({ team: [{ employeeId: jose.id }] }).expect(400);
    expect(res.body.message).toMatch(/Escala/);
  });

  it('quem está na Escala vê a OS sem ver todas; o mapa de alocação lê a Escala', async () => {
    const { db, company, jose, os, escalar } = await cenario();
    const a = await os(1);
    const b = await os(2);
    const login = await makeSeller(company.id);
    await db.hr_Employee.update({ where: { id: jose.id }, data: { userId: login.id } });
    const mine = OS.filter((item) => item !== 'all_ordens_de_servico');
    const ids = async () => (await api().get('/service-orders').set(auth(company.id, mine, login.id)).expect(200)).body.rows.map((row: any) => row.id);
    expect(await ids()).toEqual([]);
    await escalar({ orderId: a.id, people: [{ employeeId: jose.id }], from: MON, to: '2027-03-09' }).expect(200);
    expect(await ids()).toEqual([a.id]);
    await api().get(`/service-orders/${b.id}/assignments`).set(auth(company.id, mine, login.id)).expect(404);

    const map = (await api().get(`/employees/allocation?from=${MON}&to=2027-03-14`).set(auth(company.id)).expect(200)).body;
    // o domingo vazio não quebra a barra: de 01 a 09 é um período só
    const spans = map.spans.filter((span: any) => span.employeeId === jose.id);
    expect(spans).toEqual([expect.objectContaining({ orderId: a.id, start: MON, end: '2027-03-09' })]);
  });

  it('bot escalar_equipe_os usa a Escala com as datas da obra e avisa conflitos', async () => {
    const { company, jose, ana, os, escalar, linhas } = await cenario();
    const a = await os(1);
    const b = await os(2, { plannedStart: d('2027-03-08'), plannedEnd: d('2027-03-10') });
    await escalar({ orderId: a.id, people: [{ employeeId: ana.id }], from: MON, to: '2027-03-14' }).expect(200);
    const ctx: ToolContext = { userId, companyId: company.id, permissions: ALL, origin: 'bots' };
    const tool = WRITE_TOOLS.find((item) => item.name === 'escalar_equipe_os')!;
    expect(tool.permissions).toEqual(['update_escala']);
    const out: any = await tool.run!(ctx, { osId: b.id, pessoas: [{ funcionarioId: jose.id, parteDoDia: 'tarde' }, { funcionarioId: ana.id }] }, deps);
    expect(out).toMatchObject({ os: 'OS-2027-0002', periodo: { de: '2027-03-08', ate: '2027-03-10' }, diasEscalados: 6 });
    expect(out.avisos).toEqual(['Ana Souza: também escalado na OS-2027-0001 em 3 dias (08/03/2027, 09/03/2027, 10/03/2027).']);
    const rows = await linhas(b.id);
    expect(rows.filter((row) => row.employeeId === jose.id).every((row) => row.shift === 'tarde')).toBe(true);
  });

  it('o modelo do RDO traz quem está na Escala do dia e a pendência avisa quem está fora', async () => {
    const { company, jose, ana, os, escalar } = await cenario();
    // RDO não aceita data futura: uma segunda-feira passada
    const now = new Date(Date.now() - 3 * 3600 * 1000);
    const back = (days: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - days * 86400000).toISOString().slice(0, 10);
    const mon = back(((now.getUTCDay() + 6) % 7) + 7);
    const tue = back(((now.getUTCDay() + 6) % 7) + 6);
    const a = await os(1, { status: 'em_execucao', startedAt: d(mon), plannedStart: d(mon), plannedEnd: d(tue) });
    await escalar({ orderId: a.id, people: [{ employeeId: jose.id }], from: mon, to: tue, shift: 'manha' }).expect(200);
    await escalar({ orderId: a.id, people: [{ employeeId: ana.id }], from: tue, to: tue, shift: 'tarde' }).expect(200);
    const h = auth(company.id);
    const manha = (await api().get(`/service-orders/${a.id}/reports/template?date=${tue}&shift=manha`).set(h).expect(200)).body;
    expect(manha.crew.map((member: any) => [member.name, member.role, member.employeeId])).toEqual([['José da Silva', 'Alpinista N2', jose.id]]);
    const inteiro = (await api().get(`/service-orders/${a.id}/reports/template?date=${tue}`).set(h).expect(200)).body;
    expect(inteiro.crew.map((member: any) => member.name)).toEqual(['José da Silva', 'Ana Souza']);

    const res = await api().post(`/service-orders/${a.id}/reports`).set(h).send({
      date: mon, shift: 'manha', startTime: '07:30', crew: [{ name: 'José da Silva', role: 'Alpinista N2', hours: 8, overtime: 0, employeeId: jose.id }, { name: 'Ana Souza', role: 'Alpinista N2', hours: 8, overtime: 0, employeeId: ana.id }],
    });
    expect(res.status).toBe(201);
    const findings = (await api().get(`/service-reports/${res.body.id}/findings`).set(h).expect(200)).body;
    expect(JSON.stringify(findings)).toContain('Fora da Escala do dia: Ana Souza.');
  });

  it('obras abertas mostram quantas pessoas têm; cadastro rápido de terceiro por quem escala', async () => {
    const { db, company, jose, ajudante, os, escalar } = await cenario();
    const a = await os(1);
    const b = await os(2, { status: 'em_execucao', startedAt: d(MON) });
    await os(3, { status: 'concluida' });
    await escalar({ orderId: a.id, people: [{ employeeId: jose.id }], from: MON, to: '2027-03-05' }).expect(200);
    const list = (await api().get('/service-assignments/orders').set(auth(company.id)).expect(200)).body;
    expect(list.rows.map((row: any) => [row.number, row.people])).toEqual([['OS-2027-0001', 1], ['OS-2027-0002', 0]]);
    expect(list.rows[1]).toMatchObject({ id: b.id, start: MON, end: '2027-03-14' });

    const quick = (body: Record<string, unknown>, permissions = ALL) => api().post('/service-assignments/quick-person').set(auth(company.id, permissions)).send(body);
    // quem escala, sem permissão de RH, cria o terceiro
    const only = ['list_ordens_de_servico', 'all_ordens_de_servico', 'update_escala'];
    const ze = (await quick({ name: '  Zé   Diarista ', professionalId: ajudante.id, phone: '81 99999-0000' }, only).expect(201)).body;
    expect(ze.name).toBe('Zé Diarista');
    expect(await db.hr_Employee.findUniqueOrThrow({ where: { id: ze.id }, include: { roles: true } })).toMatchObject({ contractType: 'terceiro', phone: '81 99999-0000', roles: [expect.objectContaining({ professionalId: ajudante.id, isPrimary: true })] });
    expect((await quick({ name: 'zé diarista' }).expect(409)).body.message).toMatch(/já está no cadastro/);
    await quick({ name: 'Ab' }).expect(400);
    await quick({ name: 'Fulano' }, ['list_ordens_de_servico']).expect(403);
    // e já entra na escala com a função
    await escalar({ orderId: b.id, people: [{ employeeId: ze.id }], from: MON, to: '2027-03-02' }).expect(200);
    expect((await db.service_Assignment.findFirstOrThrow({ where: { orderId: b.id } })).role).toBe('Ajudante');
  });

  it('a migração converte a equipe gravada na OS em dias da Escala, sem perder quem não tinha cadastro', async () => {
    const { db, company, jose, ana, alpinista, os, linhas } = await cenario();
    const login = await makeSeller(company.id);
    const paulo = await db.hr_Employee.create({ data: { companyId: company.id, name: 'Paulo Lima', userId: login.id } });
    const a = await os(1, { team: [
      { name: 'José da Silva', role: '', employeeId: jose.id, professionalId: alpinista.id, from: '2027-03-05', to: '2027-03-09', shift: 'manha' },
      { name: 'Ana Souza', role: 'Ajudante', employeeId: ana.id },
      { name: 'Paulo', role: 'Encarregado', userId: login.id },
      { name: 'Diarista João', role: 'Ajudante', from: MON, to: '2027-03-02' },
    ] });
    // o mesmo nome solto em outra obra liga ao mesmo cadastro rápido
    const b = await os(2, { team: [{ name: 'diarista joão ', role: 'Ajudante', from: MON, to: MON }] });
    await os(3, { status: 'cancelada', team: [{ name: 'Ana Souza', employeeId: ana.id }] });
    await runTeamMigration();

    const rows = await linhas(a.id);
    const of = (id: number) => rows.filter((row) => row.employeeId === id).map((row) => row.date.toISOString().slice(0, 10));
    // José: do dia 05 ao 09 sem o domingo 07, de manhã, com o nome da função
    expect(of(jose.id)).toEqual(['2027-03-05', '2027-03-06', '2027-03-08', '2027-03-09']);
    expect(rows.find((row) => row.employeeId === jose.id)).toMatchObject({ shift: 'manha', role: 'Alpinista N2', status: 'previsto' });
    // Ana: a obra inteira (12 dias úteis); a OS cancelada não entra
    expect(of(ana.id)).toHaveLength(12);
    // Paulo entrou pelo login: achado pelo funcionário ligado a ele
    expect(of(paulo.id)).toHaveLength(12);
    // o nome solto virou um cadastro rápido de terceiro, um só para as duas obras
    const terceiros = await db.hr_Employee.findMany({ where: { companyId: company.id, contractType: 'terceiro' } });
    expect(terceiros.map((item) => item.name)).toEqual(['Diarista João']);
    expect(of(terceiros[0].id)).toEqual([MON, '2027-03-02']);
    expect((await linhas(b.id)).map((row) => row.employeeId)).toEqual([terceiros[0].id]);
  });
});
