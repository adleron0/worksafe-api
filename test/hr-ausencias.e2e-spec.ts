import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { addYears, nationalHolidays, vacationOf } from 'src/features/hr/absence';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Ausências pela alocação (plano 05, fases 2 a 4): tipos novos (atestado,
 * licença, folga, falta), lançamento em lote, lista, edição, anexo, estimativa
 * de férias e feriados.
 */
describe('Ausências do RH (e2e)', () => {
  const BASE = ['list_funcionarios', 'view_funcionarios', 'create_funcionarios', 'update_funcionarios'];
  const RH = [...BASE, 'view_ocorrencias_funcionarios', 'update_ocorrencias_funcionarios', 'view_alocacao', 'update_alocacao'];
  const ESCALA = ['view_alocacao'];
  let jwt: JwtService;
  let userId = 0;

  beforeAll(async () => {
    const app = await bootTestApp();
    jwt = app.get(JwtService);
  });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number, permissions: string[] = RH) => {
    const payload = { sub: userId, companyId, permissions, profile: 'admin' };
    return { Authorization: `Bearer ${jwt.sign({ data: encryptPayload(payload) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` };
  };
  const api = () => request(httpServer());
  const day = (offset: number) => new Date(Date.now() - 3 * 3600 * 1000 + offset * 86400000).toISOString().slice(0, 10);

  async function cenario() {
    const db = testDb();
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const mk = (name: string, extra: Record<string, any> = {}) => db.hr_Employee.create({ data: { companyId: company.id, name, contractType: 'clt', ...extra } });
    const [jose, ana, bia] = [await mk('José'), await mk('Ana'), await mk('Bia')];
    return { db, company, jose, ana, bia };
  }

  it('tipos novos: atestado fechado, licença com tipo, folga de um dia; quem não vê ocorrências vê "Indisponível"', async () => {
    const { company, jose, ana, bia } = await cenario();
    const h = auth(company.id);
    await api().post(`/employees/${jose.id}/events`).set(h).send({ type: 'atestado', startDate: day(0) }).expect(400); // atestado pede o fim
    await api().post(`/employees/${jose.id}/events`).set(h).send({ type: 'atestado', startDate: day(0), endDate: day(1), reason: '2 dias' }).expect(201);
    await api().post(`/employees/${ana.id}/events`).set(h).send({ type: 'licenca', startDate: day(0), endDate: day(4) }).expect(400); // sem o tipo
    const ana1 = (await api().post(`/employees/${ana.id}/events`).set(h).send({ type: 'licenca', subtype: 'paternidade', startDate: day(0), endDate: day(4) }).expect(201)).body;
    expect(ana1).toMatchObject({ status: 'licenca', statusLabel: 'De licença' });
    expect(ana1.events[0]).toMatchObject({ typeLabel: 'Licença-paternidade', subtype: 'paternidade' });
    const bia1 = (await api().post(`/employees/${bia.id}/events`).set(h).send({ type: 'folga', startDate: day(0) }).expect(201)).body;
    expect(bia1.events[0]).toMatchObject({ startDate: day(0), endDate: day(0) });

    // quem vê ocorrências: o nome de cada um
    const full = (await api().get(`/employees/allocation?from=${day(0)}&to=${day(5)}`).set(h).expect(200)).body;
    expect(full.unavailable.map((span: any) => span.label).sort()).toEqual(['Atestado médico', 'Folga / compensação', 'Licença-paternidade']);
    // só a escala: atestado vira "Indisponível", sem id do registro; licença e folga pelo nome
    const limited = (await api().get(`/employees/allocation?from=${day(0)}&to=${day(5)}`).set(auth(company.id, ESCALA)).expect(200)).body;
    const ofJose = limited.unavailable.find((span: any) => span.employeeId === jose.id);
    expect(ofJose).toMatchObject({ label: 'Indisponível', type: 'indisponivel', eventId: null });
    expect(limited.unavailable.find((span: any) => span.employeeId === ana.id)).toMatchObject({ label: 'Licença' });
    const map = (await api().get(`/employees/allocation/map?date=${day(0)}`).set(auth(company.id, ESCALA)).expect(200)).body;
    expect(map.unavailable.map((item: any) => [item.name, item.label]).sort()).toEqual([['Ana', 'Licença'], ['Bia', 'Folga / compensação'], ['José', 'Indisponível']]);
  });

  it('lançamento em lote: lança quem pode e diz por que recusou os outros', async () => {
    const { db, company, jose, ana, bia } = await cenario();
    await db.hr_Employee.update({ where: { id: bia.id }, data: { admissionDate: new Date(`${day(10)}T00:00:00Z`) } });
    await api().post(`/employees/${ana.id}/events`).set(auth(company.id)).send({ type: 'ferias', startDate: day(1), endDate: day(3) }).expect(201);
    const res = (await api().post('/employees/absences').set(auth(company.id)).send({ employeeIds: [jose.id, ana.id, bia.id], type: 'ferias', startDate: day(2), endDate: day(20) }).expect(201)).body;
    expect(res.created.map((item: any) => item.name)).toEqual(['José']);
    expect(res.refused.map((item: any) => item.name).sort()).toEqual(['Ana', 'Bia']);
    expect(res.refused.find((item: any) => item.name === 'Ana').reason).toMatch(/já tem férias/);
    expect(res.refused.find((item: any) => item.name === 'Bia').reason).toMatch(/admitido/);
    // sem a permissão de lançar, a rota recusa
    await api().post('/employees/absences').set(auth(company.id, [...BASE, 'view_ocorrencias_funcionarios'])).send({ employeeIds: [jose.id], type: 'folga', startDate: day(0) }).expect(403);
    // advertência não é ausência
    await api().post('/employees/absences').set(auth(company.id)).send({ employeeIds: [jose.id], type: 'advertencia', startDate: day(0), reason: 'x' }).expect(400);
  });

  it('lista de ausências: situação, filtros, resumo e o que cada um vê', async () => {
    const { company, jose, ana } = await cenario();
    const h = auth(company.id);
    await api().post(`/employees/${jose.id}/events`).set(h).send({ type: 'falta', startDate: day(-10), reason: 'não avisou' }).expect(201);
    await api().post(`/employees/${jose.id}/events`).set(h).send({ type: 'ferias', startDate: day(10), endDate: day(19) }).expect(201);
    await api().post(`/employees/${ana.id}/events`).set(h).send({ type: 'atestado', startDate: day(0), endDate: day(2) }).expect(201);

    const all = (await api().get('/employees/absences').set(h).expect(200)).body;
    expect(all.total).toBe(3);
    expect(all.summary).toEqual({ awayToday: 1, upcoming: 1 });
    expect(all.rows.map((row: any) => [row.employeeName, row.type, row.status, row.days])).toEqual([
      ['José', 'ferias', 'programada', 10], ['Ana', 'atestado', 'em_andamento', 3], ['José', 'falta', 'encerrada', 1],
    ]);
    expect((await api().get('/employees/absences?status=programada').set(h).expect(200)).body.rows).toHaveLength(1);
    expect((await api().get('/employees/absences?type=atestado,falta').set(h).expect(200)).body.total).toBe(2);
    expect((await api().get(`/employees/absences?from=${day(-1)}&to=${day(5)}`).set(h).expect(200)).body.rows.map((row: any) => row.type)).toEqual(['atestado']);

    const limited = (await api().get('/employees/absences').set(auth(company.id, ESCALA)).expect(200)).body;
    const falta = limited.rows.find((row: any) => row.status === 'encerrada');
    expect(falta).toMatchObject({ type: 'indisponivel', typeLabel: 'Indisponível', reason: null, hasFile: false, editable: false });
    expect(limited.types.map((type: any) => type.id)).toEqual(['ferias', 'licenca', 'folga', 'indisponivel']);
    await api().get('/employees/absences').set(auth(company.id, ['list_funcionarios'])).expect(403);
  });

  it('edição do período e anexo (só quem vê o histórico abre)', async () => {
    const { company, jose } = await cenario();
    const h = auth(company.id);
    const row = (await api().post(`/employees/${jose.id}/events`).set(h).send({ type: 'atestado', startDate: day(0), endDate: day(1) }).expect(201)).body;
    const eventId = row.events[0].id;
    const moved = (await api().patch(`/employees/${jose.id}/events/${eventId}`).set(h).send({ startDate: day(1), endDate: day(3), reason: 'CID não vai aqui' }).expect(200)).body;
    expect(moved.events[0]).toMatchObject({ startDate: day(1), endDate: day(3), reason: 'CID não vai aqui' });
    await api().patch(`/employees/${jose.id}/events/${eventId}`).set(h).send({ endDate: day(0) }).expect(400);

    const pdf = Buffer.from('%PDF-1.4 atestado');
    const withFile = (await api().post(`/employees/${jose.id}/events/${eventId}/file`).set(h).attach('file', pdf, { filename: 'atestado.pdf', contentType: 'application/pdf' }).expect(201)).body;
    expect(withFile.events[0].file).toMatchObject({ name: 'atestado.pdf', mimeType: 'application/pdf' });
    await api().post(`/employees/${jose.id}/events/${eventId}/file`).set(h).attach('file', Buffer.from('x'), { filename: 'a.txt', contentType: 'text/plain' }).expect(400);
    const file = await api().get(`/employees/${jose.id}/events/${eventId}/file`).set(h).expect(200);
    expect(file.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.from(file.body).toString()).toBe('%PDF-1.4 atestado');
    await api().get(`/employees/${jose.id}/events/${eventId}/file`).set(auth(company.id, BASE)).expect(403);
  });

  it('férias: período aberto pela admissão, programadas contam, e a lista de quem precisa programar', async () => {
    // regra pura: admitido há 1 ano e 2 meses → período aberto, prazo em 10 meses
    const today = '2026-12-08';
    expect(vacationOf({ contractType: 'clt', admissionDate: '2025-10-08', terminationDate: null }, [], today)).toEqual({
      open: { acquiredOn: '2026-10-08', deadline: '2027-10-07', taken: 0, left: 30 }, nextAcquisition: '2027-10-08',
    });
    // 20 dias lançados dentro do prazo: faltam 10; PJ e quem não completou 12 meses
    expect(vacationOf({ contractType: 'clt', admissionDate: '2025-10-08', terminationDate: null }, [{ startDate: '2027-01-05', endDate: '2027-01-24' }], today)!.open).toMatchObject({ taken: 20, left: 10 });
    expect(vacationOf({ contractType: 'pj', admissionDate: '2020-01-01', terminationDate: null }, [], today)).toBeNull();
    expect(vacationOf({ contractType: 'clt', admissionDate: '2026-06-01', terminationDate: null }, [], today)).toEqual({ open: null, nextAcquisition: '2027-06-01' });
    expect(addYears('2024-02-29', 1)).toBe('2025-02-28');

    const { db, company, jose, ana } = await cenario();
    // José: o prazo vence em 30 dias; Ana: em 200 dias
    const admitted = (deadlineIn: number) => new Date(`${addYears(day(deadlineIn + 1), -2)}T00:00:00Z`);
    await db.hr_Employee.update({ where: { id: jose.id }, data: { admissionDate: admitted(30) } });
    await db.hr_Employee.update({ where: { id: ana.id }, data: { admissionDate: admitted(200) } });
    const due = (await api().get('/employees/vacation-due?days=60').set(auth(company.id, ESCALA)).expect(200)).body;
    expect(due.rows.map((row: any) => [row.name, row.left])).toEqual([['José', 30]]);
    // programar 30 dias tira o José da lista
    await api().post(`/employees/${jose.id}/events`).set(auth(company.id)).send({ type: 'ferias', startDate: day(5), endDate: day(34) }).expect(201);
    expect((await api().get('/employees/vacation-due?days=60').set(auth(company.id, ESCALA)).expect(200)).body.rows).toEqual([]);
    const ficha = (await api().get(`/employees/${ana.id}`).set(auth(company.id)).expect(200)).body;
    expect(ficha.vacation.open).toMatchObject({ left: 30 });
  });

  it('feriados: nacionais calculados, cadastro da empresa e o mapa recebe os dias', async () => {
    // Páscoa de 2026: 5 de abril
    const y2026 = nationalHolidays(2026);
    expect(y2026.find((item) => item.name === 'Sexta-feira Santa')!.date).toBe('2026-04-03');
    expect(y2026.filter((item) => item.name === 'Carnaval').map((item) => [item.date, item.kind])).toEqual([['2026-02-16', 'facultativo'], ['2026-02-17', 'facultativo']]);
    expect(y2026.find((item) => item.name === 'Corpus Christi')!.date).toBe('2026-06-04');
    expect(y2026.some((item) => item.date === '2026-11-20' && item.kind === 'nacional')).toBe(true);
    expect(nationalHolidays(2023).some((item) => item.name === 'Consciência Negra')).toBe(false);

    const { company } = await cenario();
    const h = auth(company.id);
    await api().post('/employees/holidays').set(h).send({ name: 'Recesso de fim de ano', kind: 'recesso', startDate: '2026-12-24', endDate: '2027-01-02' }).expect(201);
    await api().post('/employees/holidays').set(h).send({ name: 'x', startDate: '2026-06-24' }).expect(400);
    await api().post('/employees/holidays').set(auth(company.id, ESCALA)).send({ name: 'São João', startDate: '2026-06-24' }).expect(403);
    const list = (await api().get('/employees/holidays?from=2026-12-20&to=2027-01-05').set(auth(company.id, ESCALA)).expect(200)).body;
    expect(list.own).toHaveLength(1);
    // 24/12 a 02/01 = 10 dias de recesso + Natal e Confraternização (nacionais)
    expect(list.days.filter((item: any) => item.kind === 'recesso')).toHaveLength(10);
    expect(list.days.filter((item: any) => item.kind === 'nacional').map((item: any) => item.date)).toEqual(['2026-12-25', '2027-01-01']);
    const timeline = (await api().get('/employees/allocation?from=2026-12-28&to=2026-12-29').set(auth(company.id, ESCALA)).expect(200)).body;
    expect(timeline.holidays.map((item: any) => [item.date, item.name])).toEqual([['2026-12-28', 'Recesso de fim de ano'], ['2026-12-29', 'Recesso de fim de ano']]);
    await api().delete(`/employees/holidays/${list.own[0].id}`).set(h).expect(200);
    expect((await api().get('/employees/holidays?from=2026-12-20&to=2027-01-05').set(h).expect(200)).body.own).toEqual([]);
  });
});
