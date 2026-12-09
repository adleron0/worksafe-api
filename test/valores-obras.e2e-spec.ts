import './setup/env'; // precisa ser o primeiro import

import { readFileSync } from 'fs';
import { join } from 'path';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';
import { blockRealNetwork, resetAsaasMock } from './setup/asaas-mock';

/**
 * Permissões de valores e de gestão das Obras (os-planejamento/03, parte 2).
 *
 * O que não pode quebrar:
 * - concluir, encerrar e reabrir a OS pedem `concluir_ordens_de_servico`;
 * - devolver RDO e reabrir o RDO de outra pessoa pedem `conferir_rdo`;
 * - o PDF do pedido do cliente só sai com `view_valores_os`;
 * - custos da obra (orçado da OS, mão de obra do RDO, compras com preço) seguem
 *   `view_custos_obras`, não mais a de custos do Comercial;
 * - a migração dá as novas a quem já fazia aquilo, para ninguém perder acesso.
 */
describe('Obras — permissões de valores e de gestão (e2e)', () => {
  const COMMERCIAL = ['list_comercial', 'create_comercial', 'update_comercial', 'all_propostas', 'update_acompanhamento', 'view_custos_comercial'];
  const VIEW = ['list_ordens_de_servico', 'all_ordens_de_servico'];
  const EDIT = [...VIEW, 'update_ordens_de_servico'];
  const MANAGER = [...EDIT, 'update_rdo', 'concluir_ordens_de_servico', 'conferir_rdo', 'view_custos_obras', 'view_valores_os'];
  const TODAY = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const day = (offset: number) => new Date(new Date(`${TODAY}T12:00:00Z`).getTime() + offset * 86400000).toISOString().slice(0, 10);
  let jwt: JwtService;
  let cnpj = 0;

  beforeAll(async () => {
    blockRealNetwork();
    const app = await bootTestApp();
    jwt = app.get(JwtService);
  });
  afterAll(async () => { await shutdownTestApp(); resetAsaasMock(); });
  beforeEach(async () => { await resetDb(); await flushCache(); resetAsaasMock(); });

  const auth = (companyId: number, userId: number, permissions: string[]) => ({
    Authorization: `Bearer ${jwt.sign(
      { data: encryptPayload({ sub: userId, companyId, permissions, profile: 'admin' }) },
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

  /** OS aceita com o pedido do cliente (número e PDF), e as pessoas da obra. */
  async function cenario() {
    const company = await makeCompany();
    const boss = (await makeSeller(company.id)).id;
    const foreman = (await makeSeller(company.id, { name: 'Encarregado' })).id;
    const editor = (await makeSeller(company.id, { name: 'Coordenador' })).id;
    const customer = await makeCustomer(company.id);
    const h = auth(company.id, boss, [...COMMERCIAL, ...MANAGER]);
    const options = (await api().get('/commercial/proposals/options').set(h).expect(200)).body;
    const professionalId = options.professionals.find((p: any) => p.name === 'Alpinista N1').id;
    const proposal = (await api().post('/commercial/proposals').set(h).send({
      kind: 'servico', customerId: customer.id, title: 'Jateamento', description: 'Jato e pintura', contactName: 'Maria', workDays: 10, contingencyRate: 0.05,
      sections: [{ title: 'Mão de obra', kind: 'mao_de_obra', margin: 0.26, items: [{ type: 'mao_de_obra', professionalId, quantity: 2 }] }],
      installments: [{ percent: 1, dueRule: 'dias_apos_conclusao', dueDays: 10, description: 'Fim da obra' }],
      schedule: { unit: 'dia', steps: [{ title: 'Execução', start: 1, duration: 10 }] },
    }).expect(201)).body;
    await api().patch(`/commercial/proposals/status/${proposal.id}`).set(h).send({ status: 'enviada' }).expect(200);
    const accepted = (await api().patch(`/commercial/proposals/status/${proposal.id}`).set(h).send({ status: 'aceita', customerOrderNumber: '4500123' }).expect(200)).body;
    await testDb().commercial_Contract.update({ where: { id: accepted.contract.id }, data: { customerOrderUrl: 'https://arquivos.local/pedido-4500123.pdf', customerOrderFileName: 'pedido-4500123.pdf' } });
    const id = accepted.contract.serviceOrder.id as number;
    return {
      company, id, h,
      as: (userId: number, permissions: string[]) => auth(company.id, userId, permissions),
      boss, foreman, editor,
    };
  }
  const mover = (h: Record<string, string>, id: number, body: Record<string, unknown>) => api().patch(`/service-orders/${id}/status`).set(h).send(body);
  const os = async (h: Record<string, string>, id: number) => (await api().get(`/service-orders/${id}`).set(h).expect(200)).body;

  it('concluir, encerrar e reabrir a OS pedem concluir_ordens_de_servico', async () => {
    const { id, h, as, editor } = await cenario();
    const coord = as(editor, EDIT);
    // quem altera a OS agenda e põe em execução
    await mover(coord, id, { status: 'agendada', plannedStart: day(-1) }).expect(200);
    await mover(coord, id, { status: 'em_execucao', date: day(-1) }).expect(200);
    // mas não conclui: a etapa nem aparece para ele
    const running = await os(coord, id);
    expect(running).toMatchObject({ status: 'em_execucao', canClose: false });
    expect(running.nextStatuses).not.toContain('concluida');
    expect(running.nextStatuses).toEqual(expect.arrayContaining(['agendada', 'cancelada']));
    const refused = await mover(coord, id, { status: 'concluida', date: TODAY }).expect(403);
    expect(refused.body.message).toMatch(/concluir, encerrar ou reabrir/);
    expect((await os(h, id)).nextStatuses).toContain('concluida');

    // o gestor conclui; o coordenador não reabre nem encerra
    await mover(h, id, { status: 'concluida', date: TODAY }).expect(200);
    expect((await os(coord, id)).nextStatuses).toEqual([]);
    await mover(coord, id, { status: 'em_execucao' }).expect(403);
    await mover(coord, id, { status: 'encerrada' }).expect(403);
    await mover(h, id, { status: 'encerrada' }).expect(200);
    await mover(coord, id, { status: 'concluida' }).expect(403);
    await mover(h, id, { status: 'concluida' }).expect(200);
    expect((await testDb().service_Order.findUniqueOrThrow({ where: { id } })).status).toBe('concluida');
  });

  it('devolver e reabrir o RDO de outra pessoa pedem conferir_rdo; o próprio, quem lança reabre', async () => {
    const { id, h, as, foreman, editor } = await cenario();
    await mover(h, id, { status: 'agendada', plannedStart: day(-2) }).expect(200);
    await mover(h, id, { status: 'em_execucao', date: day(-2) }).expect(200);
    const crewChief = as(foreman, [...VIEW, 'update_rdo']);
    const report = (await api().post(`/service-orders/${id}/reports`).set(crewChief).send({ date: day(-1), activities: 'Jateamento' }).expect(201)).body;
    expect(report.createdByUserId).toBe(foreman);
    const close = () => testDb().service_DailyReport.update({ where: { id: report.id }, data: { status: 'fechado', closedAt: new Date(), closedByUserId: foreman } });
    await close();

    // outro encarregado (sem conferir) não reabre o RDO alheio
    const other = as(editor, [...EDIT, 'update_rdo']);
    const refused = await api().patch(`/service-reports/${report.id}/reopen`).set(other).send({ note: 'Corrigir horas' }).expect(403);
    expect(refused.body.message).toMatch(/Só quem confere/);
    // nem devolve: devolver é conferência (antes bastava alterar a OS)
    await api().patch(`/service-reports/${report.id}/return`).set(other).send({ note: 'Faltou a foto' }).expect(403);
    // quem lançou reabre o próprio
    await api().patch(`/service-reports/${report.id}/reopen`).set(crewChief).send({ note: 'Esqueci uma atividade' }).expect(200);

    // quem confere reabre e devolve o de qualquer um
    await close();
    const reviewer = as(editor, [...VIEW, 'update_rdo', 'conferir_rdo']);
    await api().patch(`/service-reports/${report.id}/reopen`).set(reviewer).send({ note: 'Horas erradas' }).expect(200);
    const back = (await api().patch(`/service-reports/${report.id}/return`).set(as(editor, [...VIEW, 'conferir_rdo'])).send({ note: 'Faltou a foto' }).expect(200)).body;
    expect(back).toMatchObject({ status: 'rascunho', returned: { note: 'Faltou a foto' } });
  });

  it('o PDF do pedido do cliente só sai com view_valores_os; o número, para todos', async () => {
    const { id, as, editor } = await cenario();
    const plain = await os(as(editor, VIEW), id);
    expect(plain.customerOrder).toEqual({ number: '4500123', date: null, fileUrl: null, fileName: null, hasFile: true });
    expect(JSON.stringify(plain)).not.toContain('pedido-4500123');
    const valued = await os(as(editor, [...VIEW, 'view_valores_os']), id);
    expect(valued.customerOrder).toMatchObject({ number: '4500123', fileUrl: 'https://arquivos.local/pedido-4500123.pdf', fileName: 'pedido-4500123.pdf', hasFile: true });
  });

  it('custos da obra seguem view_custos_obras, não a de custos do Comercial', async () => {
    const { id, h, as, editor, foreman } = await cenario();
    await mover(h, id, { status: 'agendada', plannedStart: day(-2) }).expect(200);
    await mover(h, id, { status: 'em_execucao', date: day(-2) }).expect(200);
    await api().post(`/service-orders/${id}/reports`).set(as(foreman, [...VIEW, 'update_rdo'])).send({ date: day(-1), activities: 'Jato', crew: [{ name: 'João', role: 'Alpinista N1', hours: 8, overtime: 0 }] }).expect(201);
    await api().post('/purchase-orders').set(as(editor, [...VIEW, 'create_pedidos_de_compra'])).send({ title: 'Andaime', group: 'locacao', serviceOrderId: id, items: [{ description: 'Andaime', quantity: 1, unitPrice: 900 }] }).expect(201);

    // só a de custos do Comercial: a obra não mostra orçado, mão de obra nem preço das compras
    const sales = as(editor, [...VIEW, 'view_custos_comercial']);
    expect(await os(sales, id)).toMatchObject({ canSeeCosts: false, budget: null });
    expect((await api().get(`/service-orders/${id}/reports`).set(sales).expect(200)).body.summary.labor).toBeNull();
    expect((await api().get(`/purchase-orders/service-order/${id}`).set(sales).expect(200)).body).toMatchObject({ seesValues: false, committed: null });

    // custos das obras: tudo em R$
    const costs = as(editor, [...VIEW, 'view_custos_obras']);
    const order = await os(costs, id);
    expect(order.canSeeCosts).toBe(true);
    expect(order.budget.revenue).toBeGreaterThan(0);
    expect((await api().get(`/service-orders/${id}/reports`).set(costs).expect(200)).body.summary.labor.cost).toBeGreaterThan(0);
    const purchases = (await api().get(`/purchase-orders/service-order/${id}`).set(costs).expect(200)).body;
    expect(purchases.seesValues).toBe(true);
    expect(purchases.rows[0].total).toBe(900);
  });

  it('a migração dá as permissões novas a quem já fazia aquilo, e o super ganha todas', async () => {
    const db = testDb();
    const company = await makeCompany();
    const named = async (name: string) => db.permission.create({ data: { name, group: 'servicos' } });
    const costs = await named('view_custos_comercial');
    const edit = await named('update_ordens_de_servico');
    await named('list_ordens_de_servico');
    const gerente = await db.profile.create({ data: { name: 'gerente-obras', companyId: company.id } });
    const operacao = await db.profile.create({ data: { name: 'operacao-obras', companyId: company.id } });
    const super_ = await db.profile.findFirst({ where: { name: 'super' } }) ?? await db.profile.create({ data: { name: 'super' } });
    const leitura = await db.profile.create({ data: { name: 'leitura-obras', companyId: company.id } });
    await db.profilePermission.create({ data: { profileId: gerente.id, permissionId: costs.id } });
    await db.profilePermission.create({ data: { profileId: operacao.id, permissionId: edit.id } });
    // concessão desligada não conta
    await db.profilePermission.create({ data: { profileId: leitura.id, permissionId: edit.id, inactiveAt: new Date() } });
    const direct = await makeSeller(company.id);
    await db.userPermission.create({ data: { userId: direct.id, permissionId: edit.id } });

    const sql = readFileSync(join(__dirname, '../prisma/schema/migrations/20270131100000_permissoes_valores_obras/migration.sql'), 'utf8');
    const statements = sql.split(/;\s*\n/).map((statement) => statement.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
    await db.$transaction(async (tx) => { for (const statement of statements) await tx.$executeRawUnsafe(statement); });

    const of = async (profileId: number) => (await db.profilePermission.findMany({ where: { profileId, inactiveAt: null }, include: { permission: true } })).map((row) => row.permission.name).sort();
    expect(await of(gerente.id)).toEqual(['view_custos_comercial', 'view_custos_obras', 'view_resultado_obras']);
    expect(await of(operacao.id)).toEqual(['concluir_ordens_de_servico', 'conferir_rdo', 'update_ordens_de_servico']);
    expect(await of(leitura.id)).toEqual([]);
    expect(await of(super_.id)).toEqual(expect.arrayContaining(['concluir_ordens_de_servico', 'conferir_rdo', 'view_custos_obras', 'view_resultado_obras']));
    const user = (await db.userPermission.findMany({ where: { userId: direct.id }, include: { permission: true } })).map((row) => row.permission.name).sort();
    expect(user).toEqual(['concluir_ordens_de_servico', 'conferir_rdo', 'update_ordens_de_servico']);
    // rodar de novo não duplica nada
    await db.$transaction(async (tx) => { for (const statement of statements) await tx.$executeRawUnsafe(statement); });
    expect(await of(operacao.id)).toHaveLength(3);
  });
});
