import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as nock from 'nock';
import * as sharp from 'sharp';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Estoque e Compras com fotos (06/12/2026): galeria do item (até 6, a primeira
 * é a capa em photoUrl), a foto antiga entrando na galeria, a capa no pedido
 * de compra e a foto do recebimento como anexo.
 */
describe('Estoque e Compras com fotos (e2e)', () => {
  const ALL = [
    'list_itens_estoque', 'create_itens_estoque', 'update_itens_estoque', 'custos_estoque',
    'list_pedidos_de_compra', 'create_pedidos_de_compra', 'update_pedidos_de_compra', 'approve_pedidos_de_compra',
  ];
  let jwt: JwtService;
  let userId = 0;
  let png: Buffer;

  beforeAll(async () => {
    jwt = (await bootTestApp()).get(JwtService);
    png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#149E5E' } }).png().toBuffer();
  });
  afterAll(async () => { nock.cleanAll(); await shutdownTestApp(); });
  beforeEach(async () => {
    await resetDb(); await flushCache();
    // o S3 responde ao PUT de qualquer chave do bucket de teste
    nock.cleanAll();
    nock(/bucket-de-teste\.s3\..*amazonaws\.com/).persist().put(/.*/).reply(200, '', { ETag: '"etag-teste"' });
  });

  const auth = (companyId: number, permissions: string[] = ALL) => {
    const payload = { sub: userId, companyId, permissions, profile: 'admin' };
    return { Authorization: `Bearer ${jwt.sign({ data: encryptPayload(payload) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` };
  };
  const api = () => request(httpServer());
  async function cenario() {
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    const supplier = await testDb().financial_Supplier.create({ data: { companyId: company.id, name: 'Vertical Pro' } });
    await api().get('/stock/locations').set(auth(company.id)).expect(200);
    return { company, supplier };
  }
  const item = async (companyId: number, body: Record<string, unknown>) => (await api().post('/stock/items').set(auth(companyId)).send(body).expect(201)).body;
  const sendPhoto = (companyId: number, itemId: number, name = 'foto.png', permissions = ALL) =>
    api().post(`/stock/items/${itemId}/photos`).set(auth(companyId, permissions)).attach('image', png, { filename: name, contentType: 'image/png' });

  it('galeria: envia, a primeira vira capa, reordena, remove e limita a 6', async () => {
    const { company } = await cenario();
    const cinto = await item(company.id, { name: 'Cinto paraquedista 5 pontos', minQuantity: 10 });

    let photos = (await sendPhoto(company.id, cinto.id, 'frente.png').expect(201)).body;
    expect(photos).toHaveLength(1);
    expect(photos[0].url).toMatch(/^https:\/\/bucket-de-teste\.s3\.us-east-1\.amazonaws\.com\/stock-items\/\d+_frente\.(png|jpg)$/);
    photos = (await sendPhoto(company.id, cinto.id, 'costas.png').expect(201)).body;
    expect(photos).toHaveLength(2);

    let detail = (await api().get(`/stock/items/${cinto.id}`).set(auth(company.id)).expect(200)).body;
    expect(detail.photos.map((p: any) => p.id)).toEqual(photos.map((p: any) => p.id));
    expect(detail.photoUrl).toBe(photos[0].url);

    // a segunda passa para a frente e vira a capa
    const reordered = (await api().put(`/stock/items/${cinto.id}/photos/order`).set(auth(company.id)).send({ ids: [photos[1].id, photos[0].id] }).expect(200)).body;
    expect(reordered.map((p: any) => p.id)).toEqual([photos[1].id, photos[0].id]);
    detail = (await api().get(`/stock/items/${cinto.id}`).set(auth(company.id)).expect(200)).body;
    expect(detail.photoUrl).toBe(photos[1].url);
    const list = (await api().get('/stock/items').set(auth(company.id)).expect(200)).body;
    expect(list.rows.find((r: any) => r.id === cinto.id)).toMatchObject({ photoCount: 2, photoUrl: photos[1].url });

    // remover a capa promove a próxima
    const left = (await api().delete(`/stock/items/${cinto.id}/photos/${photos[1].id}`).set(auth(company.id)).expect(200)).body;
    expect(left.map((p: any) => p.id)).toEqual([photos[0].id]);
    expect((await api().get(`/stock/items/${cinto.id}`).set(auth(company.id))).body.photoUrl).toBe(photos[0].url);

    for (let i = 0; i < 5; i++) await sendPhoto(company.id, cinto.id, `f${i}.png`).expect(201);
    await sendPhoto(company.id, cinto.id, 'setima.png').expect(400);
    expect(await testDb().stock_ItemPhoto.count({ where: { itemId: cinto.id } })).toBe(6);

    // sem permissão de alterar o item, não envia; arquivo que não é imagem não entra
    await sendPhoto(company.id, cinto.id, 'x.png', ['list_itens_estoque']).expect(403);
    const other = await item(company.id, { name: 'Talabarte duplo em Y' });
    await api().post(`/stock/items/${other.id}/photos`).set(auth(company.id)).attach('image', Buffer.from('%PDF-1.4'), { filename: 'nota.pdf', contentType: 'application/pdf' }).expect(400);
  });

  it('a foto antiga (só em photoUrl) entra na galeria como a primeira; outra empresa não mexe', async () => {
    const { company } = await cenario();
    const old = await item(company.id, { name: 'Capacete classe B', photoUrl: 'https://bucket-de-teste.s3.us-east-1.amazonaws.com/antiga.jpg' });
    let detail = (await api().get(`/stock/items/${old.id}`).set(auth(company.id)).expect(200)).body;
    expect(detail.photos).toEqual([{ id: 0, url: 'https://bucket-de-teste.s3.us-east-1.amazonaws.com/antiga.jpg' }]);

    const photos = (await sendPhoto(company.id, old.id).expect(201)).body;
    expect(photos).toHaveLength(2);
    expect(photos[0].url).toBe('https://bucket-de-teste.s3.us-east-1.amazonaws.com/antiga.jpg');
    detail = (await api().get(`/stock/items/${old.id}`).set(auth(company.id)).expect(200)).body;
    expect(detail.photoUrl).toBe(photos[0].url);

    const intruder = await makeCompany();
    await sendPhoto(intruder.id, old.id).expect(404);
    await api().delete(`/stock/items/${old.id}/photos/${photos[0].id}`).set(auth(intruder.id)).expect(404);
    await api().put(`/stock/items/${old.id}/photos/order`).set(auth(intruder.id)).send({ ids: [photos[1].id] }).expect(404);
    expect(await testDb().stock_ItemPhoto.count({ where: { itemId: old.id } })).toBe(2);
  });

  it('pedido de compra mostra a capa dos itens e guarda a foto do recebimento', async () => {
    const { company, supplier } = await cenario();
    const mosquetao = await item(company.id, { name: 'Mosquetão de aço oval', minQuantity: 40 });
    const photos = (await sendPhoto(company.id, mosquetao.id).expect(201)).body;

    const options = (await api().get('/stock/items/options').set(auth(company.id)).expect(200)).body;
    expect(options.find((o: any) => o.id === mosquetao.id)).toMatchObject({ photoUrl: photos[0].url, minQuantity: 40 });

    const pdc = (await api().post('/purchase-orders').set(auth(company.id)).send({
      title: 'Mosquetões para a OS', group: 'material', supplierId: supplier.id,
      items: [{ description: 'Mosquetão de aço oval', unit: 'un', quantity: 40, unitPrice: 38.5, itemId: mosquetao.id }, { description: 'Frete', quantity: 1, unitPrice: 30 }],
    }).expect(201)).body;
    expect(pdc.items[0]).toMatchObject({ itemId: mosquetao.id, photoUrl: photos[0].url, code: mosquetao.code });
    expect(pdc.items[1].photoUrl).toBeUndefined();

    const list = (await api().get('/purchase-orders').set(auth(company.id)).expect(200)).body;
    expect(list.rows[0]).toMatchObject({ itemCount: 2, thumbs: [photos[0].url], partial: false });

    // editar o pedido com as linhas que vieram (com foto e código) não grava esses campos
    await api().put(`/purchase-orders/${pdc.id}`).set(auth(company.id)).send({ items: pdc.items }).expect(200);
    const raw = await testDb().purchase_Order.findUnique({ where: { id: pdc.id } });
    expect((raw!.items as any[])[0].photoUrl).toBeUndefined();

    const attached = (await api().post(`/purchase-orders/${pdc.id}/attachments`).set(auth(company.id)).field('kind', 'foto')
      .attach('file', png, { filename: 'chegou.png', contentType: 'image/png' }).expect(201)).body;
    expect(attached.attachments).toEqual([expect.objectContaining({ kind: 'foto', name: 'chegou.png' })]);
  });
});
