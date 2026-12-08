import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { inflateRawSync } from 'zlib';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Filtro de competência nas listas a pagar e a receber: a tela abre no mês
 * atual (accrualFrom = accrualTo = AAAA-MM), e a lista, os cartões, a
 * exportação e a ordenação seguem a competência, não o vencimento.
 */
/** Junta o texto de todos os arquivos do .xlsx (zip), para procurar valores. */
function unzipText(zip: Buffer): string {
  let out = '';
  let at = 0;
  while (at + 30 <= zip.length && zip.readUInt32LE(at) === 0x04034b50) {
    const method = zip.readUInt16LE(at + 8);
    const size = zip.readUInt32LE(at + 18);
    const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
    const data = zip.subarray(start, start + size);
    out += (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    at = start + size;
  }
  return out;
}

describe('Financeiro — competência nas listas (e2e)', () => {
  const ALL = ['list_financeiro', 'create_financeiro', 'update_financeiro', 'inactive_financeiro', 'activate_financeiro'];
  let jwt: JwtService;
  let userId = 0;

  beforeAll(async () => { const app = await bootTestApp(); jwt = app.get(JwtService); });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number) => ({
    Authorization: `Bearer ${jwt.sign({ data: encryptPayload({ sub: userId, companyId, permissions: ALL, profile: 'admin' }) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}`,
  });
  const api = () => request(httpServer());
  const today = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const shiftMonth = (ym: string, n: number) => { const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
  const thisMonth = () => today().slice(0, 7);

  async function cenario() {
    const db = testDb();
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    await db.dOM_Ranks.create({ data: { name: 'A', companyId: company.id } as any }).catch(() => null);
    const rank = await db.dOM_Ranks.findFirst();
    const state = await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } as any });
    const city = await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } as any });
    const customer = await db.customer.create({
      data: { name: 'Indústria Alfa', corporateName: 'Indústria Alfa SA', cnpj: '11222333000181', companyId: company.id, rankId: rank!.id, phone: '8133334444', email: 'fin@alfa.local', stateId: state.id, cityId: city.id } as any,
    });
    return { company, customer };
  }
  const payable = (companyId: number, body: Record<string, any>) => api().post('/financial-payables').set(auth(companyId)).send({ description: 'Conta', value: 100, dueDate: today(), ...body }).expect(201).then((r) => r.body);
  const receivable = (companyId: number, body: Record<string, any>) => api().post('/financial-records').set(auth(companyId)).send({ description: 'Serviço', value: 100, dueDate: today(), ...body }).expect(201).then((r) => r.body);

  it('contas a pagar: lista, cartões e exportação seguem a competência (não o vencimento)', async () => {
    const { company } = await cenario();
    const now = thisMonth();
    const prev = shiftMonth(now, -1);
    // vence hoje, mas é despesa do mês passado (ex.: contador que cobra o mês anterior)
    await payable(company.id, { description: 'Contador de ' + prev, value: 800, accrualDate: prev });
    await payable(company.id, { description: 'Aluguel', value: 2500, accrualDate: now });
    await payable(company.id, { description: 'Internet', value: 120, accrualDate: now });

    const month = (await api().get('/financial/payables').query({ accrualFrom: now, accrualTo: now }).set(auth(company.id)).expect(200)).body;
    expect(month.total).toBe(2);
    expect(month.rows.every((r: any) => r.accrualDate === now)).toBe(true);
    expect(month.summary.dueToday).toEqual({ count: 2, total: 2620 });
    expect(month.summary.open).toEqual({ count: 2, total: 2620 });
    expect(month.summary.all.count).toBe(2);

    const last = (await api().get('/financial/payables').query({ accrualFrom: prev, accrualTo: prev }).set(auth(company.id)).expect(200)).body;
    expect(last.rows.map((r: any) => r.description)).toEqual(['Contador de ' + prev]);
    expect(last.summary.open).toEqual({ count: 1, total: 800 });

    // sem competência: tudo
    const all = (await api().get('/financial/payables').set(auth(company.id)).expect(200)).body;
    expect(all.total).toBe(3);
    expect(all.summary.open.total).toBe(3420);

    // período de dois meses
    const both = (await api().get('/financial/payables').query({ accrualFrom: prev, accrualTo: now }).set(auth(company.id)).expect(200)).body;
    expect(both.total).toBe(3);

    // exportação no mesmo recorte
    const xlsx = await api().get('/financial/payables/export').query({ accrualFrom: prev, accrualTo: prev }).set(auth(company.id)).buffer(true)
      .parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); }).expect(200);
    const text = unzipText(xlsx.body as Buffer);
    expect(text).toContain('Competência');
    expect(text).toContain('Contador de ' + prev);
    expect(text).not.toContain('Aluguel');
  });

  it('contas a receber: lista e cartões seguem a competência; formato inválido é recusado', async () => {
    const { company, customer } = await cenario();
    const now = thisMonth();
    const next = shiftMonth(now, 1);
    await receivable(company.id, { customerId: customer.id, value: 1000, accrualDate: now });
    await receivable(company.id, { customerId: customer.id, value: 4000, accrualDate: next });

    const month = (await api().get('/financial/receivables').query({ accrualFrom: now, accrualTo: now }).set(auth(company.id)).expect(200)).body;
    expect(month.total).toBe(1);
    expect(month.rows[0].accrualDate).toBe(now);
    expect(month.summary.open.count).toBe(1);
    expect(month.summary.open.total).toBe(1000);

    const following = (await api().get('/financial/receivables').query({ accrualFrom: next, accrualTo: next }).set(auth(company.id)).expect(200)).body;
    expect(following.summary.open.total).toBe(4000);

    await api().get('/financial/receivables').query({ accrualFrom: '12/2026' }).set(auth(company.id)).expect(400);
    await api().get('/financial/payables').query({ accrualTo: '2026-13' }).set(auth(company.id)).expect(400);
  });

  it('ordena pela competência nas duas listas', async () => {
    const { company, customer } = await cenario();
    const now = thisMonth();
    const months = [shiftMonth(now, 1), shiftMonth(now, -2), now];
    for (const m of months) {
      await payable(company.id, { description: m, accrualDate: m });
      await receivable(company.id, { customerId: customer.id, description: m, accrualDate: m });
    }
    const sorted = [...months].sort();
    const pay = (await api().get('/financial/payables').query({ order: 'accrualDate:asc' }).set(auth(company.id)).expect(200)).body;
    expect(pay.rows.map((r: any) => r.accrualDate)).toEqual(sorted);
    const rec = (await api().get('/financial/receivables').query({ order: 'accrualDate:desc' }).set(auth(company.id)).expect(200)).body;
    expect(rec.rows.map((r: any) => r.accrualDate)).toEqual([...sorted].reverse());
  });
});
