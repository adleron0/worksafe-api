import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Profissionais pelo RH (fase 1 do plano 05): o mesmo cadastro da base de
 * cálculo, aberto a quem tem as permissões de Profissionais sem as do Comercial.
 */
describe('Profissionais pelo RH (e2e)', () => {
  const PROF = ['list_profissionais', 'create_profissionais', 'update_profissionais', 'inactive_profissionais', 'activate_profissionais'];
  let jwt: JwtService;
  let userId = 0;

  beforeAll(async () => {
    const app = await bootTestApp();
    jwt = app.get(JwtService);
  });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number, permissions: string[]) => {
    const payload = { sub: userId, companyId, permissions, profile: 'admin' };
    return { Authorization: `Bearer ${jwt.sign({ data: encryptPayload(payload) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` };
  };
  const api = () => request(httpServer());

  async function cenario() {
    const db = testDb();
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    return { db, company };
  }

  it('RH sem Comercial cadastra, altera, lista com quantos exercem e inativa', async () => {
    const { db, company } = await cenario();
    const rh = auth(company.id, [...PROF, 'list_funcionarios', 'create_funcionarios']);

    const created = (await api().post('/commercial-professionals').set(rh).send({ name: '  Alpinista   N2 ', salary: 4200.456, notes: 'Com NR-35' }).expect(201)).body;
    expect(created).toMatchObject({ name: 'Alpinista N2' });
    await api().post('/commercial-professionals').set(rh).send({ name: 'alpinista n2', salary: 1 }).expect(409);
    await api().put(`/commercial-professionals/${created.id}`).set(rh).send({ salary: 4500 }).expect(200);

    await api().post('/employees').set(rh).send({ name: 'José da Silva', contractType: 'clt', roles: [created.id] }).expect(201);
    const gone = await db.hr_Employee.create({ data: { companyId: company.id, name: 'Saiu', contractType: 'clt', terminationDate: new Date('2020-01-01') } });
    await db.hr_EmployeeRole.create({ data: { employeeId: gone.id, professionalId: created.id, isPrimary: true } });

    const list = (await api().get('/employees/professionals').set(rh).expect(200)).body;
    // quem já foi desligado não conta
    expect(list).toEqual([{ id: created.id, name: 'Alpinista N2', salary: 4500, notes: 'Com NR-35', employees: 1 }]);
    expect(list[0]).not.toHaveProperty('hourCost');

    await api().patch(`/commercial-professionals/inactive/${created.id}`).set(rh).expect((res) => expect(res.status).toBeLessThan(300));
    expect((await api().get('/employees/professionals').set(rh).expect(200)).body).toEqual([]);
  });

  it('Comercial continua podendo; sem nenhuma das duas, recusa', async () => {
    const { company } = await cenario();
    const comercial = auth(company.id, ['list_comercial', 'create_comercial']);
    await api().post('/commercial-professionals').set(comercial).send({ name: 'Soldador', salary: 3800 }).expect(201);
    expect((await api().get('/employees/professionals').set(comercial).expect(200)).body).toHaveLength(1);

    const nada = auth(company.id, ['list_funcionarios']);
    await api().post('/commercial-professionals').set(nada).send({ name: 'Pintor', salary: 3000 }).expect(403);
    await api().get('/employees/professionals').set(nada).expect(403);
    // só ver não deixa criar
    await api().post('/commercial-professionals').set(auth(company.id, ['list_profissionais'])).send({ name: 'Pintor', salary: 3000 }).expect(403);
  });
});
