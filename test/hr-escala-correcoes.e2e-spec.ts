import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { READ_TOOLS } from 'src/features/ai/tools/read.tools';
import { WRITE_TOOLS } from 'src/features/ai/tools/write.tools';
import { ToolDeps } from 'src/features/ai/tools/tool.deps';
import { ToolContext } from 'src/features/ai/tools/tool.types';
import { EVENT_DETECTORS } from 'src/features/ai/reports/events';
import { postMovement } from 'src/features/stock/ledger';
import { EXTERNAL, holder } from 'src/features/stock/stock.rules';
import { PrismaService } from 'src/prisma/prisma.service';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { setTeam } from './setup/escala';

/**
 * Correções da escala (05/12/2026): avisos do bot que escala, parte do dia no
 * servidor, obras de outro CNPJ do grupo, gatilho de documento vencendo, leitura
 * da escala com corte por data e desligado fora da equipe e do estoque.
 */
describe('Escala: correções (e2e)', () => {
  const OS = ['list_ordens_de_servico', 'view_ordens_de_servico', 'update_ordens_de_servico', 'update_rdo', 'all_ordens_de_servico', 'update_escala'];
  const RH = ['list_funcionarios', 'view_funcionarios', 'create_funcionarios', 'update_funcionarios', 'update_ocorrencias_funcionarios', 'view_documentos_funcionarios', 'update_documentos_funcionarios', 'view_alocacao'];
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
  const day = (offset: number) => new Date(Date.now() - 3 * 3600 * 1000 + offset * 86400000).toISOString().slice(0, 10);
  const date = (offset: number) => new Date(`${day(offset)}T00:00:00.000Z`);

  async function cenario() {
    const db = testDb();
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const alpinista = await db.commercial_Professional.create({ data: { companyId: company.id, name: 'Alpinista N2', salary: 4200 } });
    const novo = async (name: string, extra: Record<string, any> = {}) => (await api().post('/employees').set(auth(company.id)).send({ name, roles: [alpinista.id], ...extra }).expect(201)).body;
    const jose = await novo('José da Silva');
    const ana = await novo('Ana Souza');
    const os = (number: number, extra: Record<string, any> = {}) => db.service_Order.create({ data: {
      companyId: company.id, number: `OS-2026-000${number}`, year: 2026, sequence: number, contractId: 9000 + number, proposalId: 9000 + number, customerId: 9000 + number,
      title: `Obra ${number}`, status: 'agendada', scope: [], checklist: [], plannedStart: date(5), plannedEnd: date(15), ...extra,
    } });
    /** Escala pela Escala: a obra inteira, com domingo (o teste não depende do dia da semana). */
    const equipe = (id: number, people: any[], from: string, to: string, shift?: string) => api().post('/service-assignments').set(auth(company.id)).send({ orderId: id, people, from, to, shift, includeSundays: true });
    const ctx: ToolContext = { userId, companyId: company.id, permissions: ALL, origin: 'bots' };
    const tool = (list: typeof READ_TOOLS, name: string, input: Record<string, unknown>) => list.find((item) => item.name === name)!.run!(ctx, input, deps) as Promise<any>;
    return { db, company, alpinista, jose, ana, os, equipe, tool };
  }

  it('bot escalar_equipe_os: avisa só de quem tem conflito de verdade, pela parte do dia', async () => {
    const { jose, ana, os, tool } = await cenario();
    const a = await os(1);
    const b = await os(2);
    // José está de manhã na obra A; Ana o dia inteiro
    await setTeam(a.id, [{ employeeId: jose.id, shift: 'manha' }, { employeeId: ana.id }]);

    // na obra B, José à tarde não conflita; Ana (dia inteiro na A) conflita
    const out = await tool(WRITE_TOOLS, 'escalar_equipe_os', { osId: b.id, pessoas: [{ funcionarioId: jose.id, parteDoDia: 'tarde' }, { funcionarioId: ana.id }], incluirDomingos: true });
    expect(out.periodo).toEqual({ de: day(5), ate: day(15) });
    expect(out.avisos.filter((item: string) => !item.includes('ASO'))).toEqual([expect.stringMatching(/^Ana Souza: também escalado na OS-2026-0001 em 11 dias/)]);
    const rows = await testDb().service_Assignment.findMany({ where: { orderId: b.id, employeeId: jose.id } });
    expect(rows).toHaveLength(11);
    expect(rows.every((row) => row.shift === 'tarde')).toBe(true);

    // ninguém ocupado: nenhum aviso de conflito
    const c = await os(3, { plannedStart: date(40), plannedEnd: date(45) });
    expect((await tool(WRITE_TOOLS, 'escalar_equipe_os', { osId: c.id, pessoas: [{ funcionarioId: jose.id }] })).avisos.filter((item: string) => !item.includes('ASO'))).toEqual([]);
  });

  it('parte do dia no servidor: livre por turno na escala, no bot e no mapa', async () => {
    const { company, jose, ana, os, equipe, tool } = await cenario();
    const a = await os(1, { status: 'em_execucao', startedAt: date(-1), plannedStart: date(-1), plannedEnd: date(3) });
    const b = await os(2, { plannedStart: date(0), plannedEnd: date(3) });
    await setTeam(a.id, [{ employeeId: jose.id, shift: 'manha' }]);

    const options = async (shift?: string) => (await api().get(`/service-orders/${b.id}/team-options`).query({ from: day(0), to: day(0), ...(shift ? { shift } : {}) }).set(auth(company.id, OS)).expect(200)).body.employees;
    const free = (list: any[], name: string) => list.find((employee: any) => employee.name === name).free;
    expect(free(await options(), 'José da Silva')).toBe(false); // dia inteiro: a manhã ocupa
    expect(free(await options('tarde'), 'José da Silva')).toBe(true);
    expect(free(await options('manha'), 'José da Silva')).toBe(false);
    expect(free(await options('tarde'), 'Ana Souza')).toBe(true);

    const tarde = await tool(READ_TOOLS, 'quem_esta_livre', { de: day(0), ate: day(0), parteDoDia: 'tarde' });
    expect(tarde.livres.map((person: any) => person.nome).sort()).toEqual(['Ana Souza', 'José da Silva']);
    const integral = await tool(READ_TOOLS, 'quem_esta_livre', { de: day(0), ate: day(0) });
    expect(integral.livres.map((person: any) => person.nome)).toEqual(['Ana Souza']);
    expect(integral.ocupados).toEqual([expect.objectContaining({ nome: 'José da Silva', com: ['OS OS-2026-0001 (Obra 1, manhã)'] })]);

    const map = (await api().get(`/employees/allocation/map?date=${day(0)}`).set(auth(company.id)).expect(200)).body;
    expect(map.free.map((person: any) => person.name)).toEqual(['Ana Souza']);
    expect(map.partlyFree).toEqual([expect.objectContaining({ name: 'José da Silva', shifts: ['Tarde', 'Noite'] })]);
    void ana;
  });

  it('CNPJ do grupo: obra de outro CNPJ ocupa a pessoa, sem mostrar qual é', async () => {
    const { db, company, jose, os, equipe, tool } = await cenario();
    const h = auth(company.id, [...ALL, 'config_empresas_grupo', 'view_empresas_grupo']);
    const servicos = (await api().get('/company-entities').set(h).expect(200)).body[0];
    const tr = (await api().post('/company-entities').set(h).send({ cnpj: '11222333000181', corporateName: 'WorkSafe Treinamentos Ltda', tradeName: 'WorkSafe Treinamentos', kinds: ['treinamento'] }).expect(201)).body;
    const a = await os(1, { plannedStart: date(0), plannedEnd: date(3), entityId: servicos.id });
    const b = await os(2, { plannedStart: date(0), plannedEnd: date(3), entityId: tr.id });
    await setTeam(a.id, [{ employeeId: jose.id }]);

    // usuário limitado a Treinamentos
    const limited = await makeSeller(company.id);
    await db.user.update({ where: { id: limited.id }, data: { entityIds: [tr.id] } });
    const lh = auth(company.id, ALL, limited.id);
    await api().get(`/service-orders/${a.id}`).set(lh).expect((r) => expect([403, 404]).toContain(r.status));

    const options = (await api().get(`/service-orders/${b.id}/team-options`).set(lh).expect(200)).body.employees;
    const jo = options.find((employee: any) => employee.name === 'José da Silva');
    expect(jo.free).toBe(false);
    expect(jo.busy).toEqual([expect.objectContaining({ number: 'Obra de outro CNPJ do grupo', title: '', hidden: true })]);

    const timeline = (await api().get(`/employees/allocation?from=${day(0)}&to=${day(3)}`).set(lh).expect(200)).body;
    expect(timeline.spans).toEqual([expect.objectContaining({ employeeId: jose.id, number: 'Obra de outro CNPJ do grupo', hidden: true, customer: null })]);
    const map = (await api().get(`/employees/allocation/map?date=${day(1)}`).set(lh).expect(200)).body;
    expect(map.free.map((person: any) => person.name)).toEqual(['Ana Souza']);
    expect(map.noPoint).toEqual([expect.objectContaining({ key: 'os-oculta', label: 'Obra de outro CNPJ do grupo', link: null })]);

    const dash = (await api().get('/dashboard').set(lh).expect(200)).body;
    const team = dash.team ?? dash.sections?.team ?? dash.people;
    if (team) expect(team.inField).toBe(1);

    // quem vê os dois CNPJs continua vendo a obra pelo número
    const full = (await api().get(`/service-orders/${b.id}/team-options`).set(auth(company.id)).expect(200)).body.employees;
    expect(full.find((employee: any) => employee.name === 'José da Silva').busy).toEqual([expect.objectContaining({ number: 'OS-2026-0001' })]);
    void tool;
  });

  it('gatilho documento_vencendo: só a versão vigente, sem desligado, na antecedência do tipo e com permissão', async () => {
    const { db, company, jose, ana } = await cenario();
    const prisma = db as unknown as PrismaService;
    const types = (await api().get('/hr-documents/types').set(auth(company.id)).expect(200)).body.rows;
    const aso = types.find((type: any) => type.name.startsWith('ASO'));
    await db.hr_DocumentType.update({ where: { id: aso.id }, data: { warnDays: 10 } });
    const doc = (employeeId: number, expiry: number, extra: Record<string, any> = {}) => db.hr_EmployeeDocument.create({ data: {
      companyId: company.id, employeeId, typeId: aso.id, issueDate: date(-300), expiryDate: date(expiry), fileKey: `hr/x/${employeeId}/${expiry}`, fileName: 'aso.pdf', mimeType: 'application/pdf', size: 10, uploadedByUserId: userId, ...extra,
    } });
    await doc(jose.id, 5); // dentro dos 10 dias do tipo
    await doc(jose.id, 20); // fora dos 10 dias
    await doc(jose.id, 3, { replacedAt: new Date() }); // versão substituída
    await doc(ana.id, 4);
    await db.hr_Employee.update({ where: { id: ana.id }, data: { terminationDate: date(-1) } }); // desligada

    const detect = EVENT_DETECTORS.documento_vencendo.detect;
    const byType = await detect(prisma, company.id, new Date(0), {});
    expect(byType.map((item) => item.text)).toEqual([expect.stringContaining(`José da Silva (funcionário id ${jose.id}) vence em`)]);
    expect(byType[0].text).toContain(day(5).split('-').reverse().join('/'));
    const fixed = await detect(prisma, company.id, new Date(0), { dias: 30 });
    expect(fixed).toHaveLength(2);

    // agendar o gatilho exige ver documentos
    const BOTS = ['usar_bots', 'agendar_bots'];
    const body = { name: 'Vencimentos', kind: 'ai', botId: 999999, prompt: 'Avise quem precisa renovar o documento', frequency: 'event', eventType: 'documento_vencendo', channels: ['system'] };
    const opts = (await api().get('/ai/schedules').set(auth(company.id, BOTS)).expect(200)).body;
    expect(opts.events.map((event: any) => event.key)).not.toContain('documento_vencendo');
    expect((await api().get('/ai/schedules').set(auth(company.id, [...BOTS, 'view_documentos_funcionarios'])).expect(200)).body.events.map((event: any) => event.key)).toContain('documento_vencendo');
    const refused = await api().post('/ai/schedules').set(auth(company.id, BOTS)).send(body);
    expect(refused.status).toBe(400);
    expect(refused.body.message).toContain('Documento vai vencer');
  });

  it('leitura da escala: obra concluída antes da janela não entra', async () => {
    const { company, jose, os, equipe } = await cenario();
    const old = await os(1, { status: 'em_execucao', plannedStart: date(-40), plannedEnd: date(-20), startedAt: date(-40) });
    await setTeam(old.id, [{ employeeId: jose.id, to: day(-20) }]);
    await testDb().service_Order.update({ where: { id: old.id }, data: { status: 'concluida', finishedAt: date(-20) } });
    const now = await os(2, { plannedStart: date(0), plannedEnd: date(2) });
    await setTeam(now.id, [{ employeeId: jose.id }]);
    const map = (await api().get(`/employees/allocation?from=${day(-5)}&to=${day(5)}`).set(auth(company.id)).expect(200)).body;
    expect(map.spans.map((span: any) => span.number)).toEqual(['OS-2026-0002']);
    const past = (await api().get(`/employees/allocation?from=${day(-30)}&to=${day(-25)}`).set(auth(company.id)).expect(200)).body;
    expect(past.spans.map((span: any) => span.number)).toEqual(['OS-2026-0001']);
  });

  it('desligado: não entra em equipe nova nem recebe item, mas fica nas equipes antigas e devolve', async () => {
    const { db, company, jose, ana, os, equipe } = await cenario();
    const a = await os(1, { plannedStart: date(-10), plannedEnd: date(-2) });
    await setTeam(a.id, [{ employeeId: ana.id }]);
    // antes de sair, Ana recebeu uma luva
    const luva = await db.stock_Item.create({ data: { companyId: company.id, code: 'LUV-1', name: 'Luva' } });
    const move = (from: any, to: any, type: string) => db.$transaction((tx) => postMovement(tx as any, { companyId: company.id, type: type as any, date: day(0), userId, skipUsableCheck: true, lines: [{ itemId: luva.id, quantity: 1, unitCost: 10, from, to }] } as any));
    await move(EXTERNAL, holder('funcionario', ana.id), 'entrada_avulsa');
    // Ana desligada ontem
    await db.hr_Employee.update({ where: { id: ana.id }, data: { terminationDate: date(-1) } });
    // a obra antiga continua com ela e aceita escalar o resto da equipe
    await equipe(a.id, [{ employeeId: jose.id }], day(-10), day(-2)).expect(200);
    expect((await api().get(`/service-orders/${a.id}`).set(auth(company.id)).expect(200)).body.team.map((member: any) => member.name)).toEqual(['Ana Souza', 'José da Silva']);

    const b = await os(2, { plannedStart: date(3), plannedEnd: date(8) });
    const refused = await equipe(b.id, [{ employeeId: ana.id }], day(3), day(8)).expect(400);
    expect(refused.body.message).toContain('foi desligado');
    // obra que começou antes do desligamento ainda aceita (até o dia anterior ao desligamento)
    const c = await os(3, { plannedStart: date(-5), plannedEnd: date(-2) });
    const partial = (await equipe(c.id, [{ employeeId: ana.id }], day(-5), day(0)).expect(200)).body;
    expect(partial.created).toBe(4);
    expect(partial.skipped.map((item: any) => item.date)).toEqual([day(-1), day(0)]);
    // cadastro inativo não entra
    await db.hr_Employee.update({ where: { id: jose.id }, data: { inactiveAt: new Date() } });
    await equipe(b.id, [{ employeeId: jose.id }], day(3), day(8)).expect(400);

    // estoque: não recebe; devolver continua liberado
    await expect(move(EXTERNAL, holder('funcionario', ana.id), 'entrada_avulsa')).rejects.toThrow('foi desligado e não pode receber itens');
    await expect(move(holder('funcionario', ana.id), EXTERNAL, 'baixa')).resolves.toBeTruthy();
  });
});
