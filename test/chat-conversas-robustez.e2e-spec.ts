import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as nock from 'nock';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { ChatBotService } from 'src/features/chat/chat-bot.service';
import { ChatMediaService } from 'src/features/chat/chat-media.service';
import { ChatSendService } from 'src/features/chat/chat-send.service';
import { phoneKey, phoneVariants } from 'src/features/chat/chat.settings';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Conversas — robustez: eco do envio que chegava antes da resposta (e desligava
 * o bot), nono dígito do celular, contato pelo @lid, envio e mídia que ficavam
 * presos depois de um reinício e o bot que perdia a vez no deploy.
 */
describe('Conversas: robustez (e2e)', () => {
  const PERMS = ['view_conversas', 'todas_conversas', 'responder_conversas', 'canais_conversas'];
  const EVO = 'http://evolution.test';
  let jwt: JwtService;
  let send: ChatSendService;
  let media: ChatMediaService;
  let bots: ChatBotService;
  let userId = 0;

  beforeAll(async () => {
    process.env.EVOLUTION_URL = EVO;
    process.env.EVOLUTION_API_KEY = 'chave-global';
    process.env.CHAT_WEBHOOK_BASE = 'http://api.interna:3000';
    const app = await bootTestApp();
    jwt = app.get(JwtService);
    send = app.get(ChatSendService, { strict: false });
    media = app.get(ChatMediaService, { strict: false });
    bots = app.get(ChatBotService, { strict: false });
    bots.delayMs = 0;
    nock.disableNetConnect();
    nock.enableNetConnect(/127\.0\.0\.1|localhost/);
  });
  afterAll(async () => {
    for (const key of ['EVOLUTION_URL', 'EVOLUTION_API_KEY', 'CHAT_WEBHOOK_BASE']) delete process.env[key];
    nock.cleanAll();
    nock.enableNetConnect();
    await shutdownTestApp();
  });
  beforeEach(async () => {
    await resetDb();
    await flushCache();
  });
  afterEach(() => {
    nock.cleanAll();
    jest.restoreAllMocks();
  });

  const auth = (companyId: number) => {
    const payload = { sub: userId, companyId, permissions: PERMS, profile: 'admin' };
    return { Authorization: `Bearer ${jwt.sign({ data: encryptPayload(payload) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` };
  };
  const api = () => request(httpServer());
  const hook = (channelId: number, secret: string, body: unknown) => api().post(`/chat/webhook/evolution/${channelId}`).set('x-ws-chat-secret', secret).send(body as object);
  const upsert = (key: Record<string, unknown>, text: string, extra: Record<string, unknown> = {}) => ({
    event: 'messages.upsert',
    data: { key: { fromMe: false, ...key }, pushName: 'Carlos Cliente', message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000), ...extra },
  });

  async function conectado(companyId: number) {
    const created = await api().post('/chat/channels').set(auth(companyId)).send({ name: 'WhatsApp Geral', sector: 'geral' }).expect(201);
    const id = created.body.id;
    let secret = '';
    nock(EVO).get(/\/instance\/connectionState\/.*/).reply(404, { response: { message: ['not found'] } });
    nock(EVO).post('/instance/create', (body) => { secret = body.webhook.headers['x-ws-chat-secret']; return true; }).reply(201, { instance: { state: 'connecting' } });
    nock(EVO).get(/\/instance\/connect\/.*/).reply(200, { base64: 'data:image/png;base64,QR', code: '2@x', pairingCode: null });
    await api().post(`/chat/channels/${id}/connect`).set(auth(companyId)).send({ acceptTerms: true }).expect(200);
    await hook(id, secret, { event: 'connection.update', data: { state: 'open', wuid: '5511900000001@s.whatsapp.net', profileName: 'WorkSafe' } }).expect(200);
    return { id, secret };
  }

  async function cenario() {
    const company = await makeCompany();
    userId = (await makeSeller(company.id)).id;
    return { company, db: testDb() };
  }

  it('nono dígito: as duas formas do mesmo celular', () => {
    expect(phoneKey('551188887777')).toBe('5511988887777');
    expect(phoneKey('(11) 98888-7777')).toBe('5511988887777');
    expect(phoneKey('551133334444')).toBe('551133334444'); // fixo não ganha o 9
    expect(phoneVariants('5511988887777')).toEqual(['5511988887777', '551188887777']);
    expect(phoneVariants('551133334444')).toEqual(['551133334444']);
  });

  it('eco do envio chegando antes da resposta não vira "resposta pelo celular" nem tira o bot da conversa', async () => {
    const { company, db } = await cenario();
    const { id, secret } = await conectado(company.id);
    await hook(id, secret, upsert({ remoteJid: '5511988887777@s.whatsapp.net', id: 'IN1' }, 'Oi')).expect(200);
    const conv = await db.chat_Conversation.findFirstOrThrow();
    await db.chat_Conversation.update({ where: { id: conv.id }, data: { botId: 777 } });
    const contact = await db.chat_Contact.findFirstOrThrow();
    const channel = await db.chat_Channel.findUniqueOrThrow({ where: { id } });

    // o Evolution manda o eco (send.message) e só depois responde ao envio
    nock(EVO).post(/\/message\/sendText\/.*/).reply(async () => {
      await hook(id, secret, { event: 'send.message', data: { key: { remoteJid: '5511988887777@s.whatsapp.net', fromMe: true, id: 'OUT1' }, message: { conversation: 'Já te respondo!' }, messageTimestamp: Math.floor(Date.now() / 1000) } }).expect(200);
      return [201, { key: { id: 'OUT1', remoteJid: '5511988887777@s.whatsapp.net' } }];
    });
    await send.enqueue({ channel, conversationId: conv.id, contact, text: 'Já te respondo!', origin: 'auto' });

    const out = await db.chat_Message.findMany({ where: { direction: 'out' } });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ externalId: 'OUT1', status: 'sent', origin: 'auto' });
    expect(await db.chat_Message.count({ where: { origin: 'phone' } })).toBe(0);
    expect((await db.chat_Conversation.findUniqueOrThrow({ where: { id: conv.id } })).botId).toBe(777);
    expect(await db.chat_Message.count({ where: { direction: 'note' } })).toBe(0);

    // mensagem de verdade pelo celular continua tirando o bot
    await hook(id, secret, { event: 'messages.upsert', data: { key: { remoteJid: '5511988887777@s.whatsapp.net', fromMe: true, id: 'PH1' }, message: { conversation: 'respondi pelo celular' }, messageTimestamp: Math.floor(Date.now() / 1000) } }).expect(200);
    expect((await db.chat_Conversation.findUniqueOrThrow({ where: { id: conv.id } })).botId).toBeNull();
  });

  it('nono dígito: WhatsApp sem o 9 vincula o cliente cadastrado com o 9 e a conversa iniciada pela tela é a mesma', async () => {
    const { company, db } = await cenario();
    const rank = await db.dOM_Ranks.create({ data: { name: 'A', companyId: company.id } });
    const state = (await db.dOM_States.findFirst()) ?? (await db.dOM_States.create({ data: { name: 'Pernambuco', uf: 'PE' } }));
    const city = (await db.dOM_Cities.findFirst()) ?? (await db.dOM_Cities.create({ data: { name: 'Recife', stateId: state.id } }));
    const customer = await db.customer.create({ data: { name: 'Construtora Alfa', corporateName: 'Construtora Alfa Ltda', cnpj: '11222333000181', companyId: company.id, rankId: rank.id, phone: '(81) 98888-7777', email: 'a@alfa.local', stateId: state.id, cityId: city.id } });
    const { id, secret } = await conectado(company.id);

    await hook(id, secret, upsert({ remoteJid: '558188887777@s.whatsapp.net', id: 'IN1' }, 'Bom dia')).expect(200);
    const contact = await db.chat_Contact.findFirstOrThrow();
    expect(contact).toMatchObject({ externalId: '558188887777@s.whatsapp.net', phone: '5581988887777', customerId: customer.id });

    // a equipe digita com o 9: cai na mesma conversa, sem contato novo
    const conv = await db.chat_Conversation.findFirstOrThrow();
    const started = await api().post('/chat/conversations').set(auth(company.id)).send({ channelId: id, phone: '81 98888-7777' }).expect(200);
    expect(started.body.id).toBe(conv.id);
    expect(await db.chat_Contact.count()).toBe(1);
    expect((await db.chat_Contact.findFirstOrThrow()).externalId).toBe('558188887777@s.whatsapp.net');
  });

  it('nono dígito: conversa nova digitada com o 9 passa a usar o jid que o WhatsApp devolveu e a resposta cai nela', async () => {
    const { company, db } = await cenario();
    const { id, secret } = await conectado(company.id);
    nock(EVO).post(/\/message\/sendText\/.*/, (body) => body.number === '5531977776666').reply(201, { key: { id: 'OUT1', remoteJid: '553177776666@s.whatsapp.net' } });
    const started = await api().post('/chat/conversations').set(auth(company.id)).send({ channelId: id, phone: '31 97777-6666', text: 'Olá, aqui é da WorkSafe', confirmedNew: true }).expect(200);
    expect(await db.chat_Contact.findFirstOrThrow()).toMatchObject({ externalId: '553177776666@s.whatsapp.net', phone: '5531977776666' });

    await hook(id, secret, upsert({ remoteJid: '553177776666@s.whatsapp.net', id: 'IN1' }, 'Oi, tudo bem')).expect(200);
    expect(await db.chat_Conversation.count()).toBe(1);
    expect((await db.chat_Message.findFirstOrThrow({ where: { externalId: 'IN1' } })).conversationId).toBe(started.body.id);
  });

  it('nono dígito: resposta sem o 9 cai na conversa digitada mesmo se o envio não devolveu o jid', async () => {
    const { company, db } = await cenario();
    const { id, secret } = await conectado(company.id);
    const started = await api().post('/chat/conversations').set(auth(company.id)).send({ channelId: id, phone: '31 97777-6666' }).expect(200);
    await hook(id, secret, upsert({ remoteJid: '553177776666@s.whatsapp.net', id: 'IN1' }, 'Oi')).expect(200);
    expect(await db.chat_Conversation.count()).toBe(1);
    expect((await db.chat_Message.findFirstOrThrow({ where: { externalId: 'IN1' } })).conversationId).toBe(started.body.id);
    expect((await db.chat_Contact.findFirstOrThrow()).externalId).toBe('553177776666@s.whatsapp.net');
  });

  it('@lid: a mesma pessoa pelo telefone e pelo identificador anônimo fica numa conversa só', async () => {
    const { company, db } = await cenario();
    const { id, secret } = await conectado(company.id);
    await hook(id, secret, upsert({ remoteJid: '99887766@lid', remoteJidAlt: '5511988887777@s.whatsapp.net', id: 'IN1' }, 'Oi')).expect(200);
    expect(await db.chat_Contact.findFirstOrThrow()).toMatchObject({ externalId: '5511988887777@s.whatsapp.net', lid: '99887766@lid', phone: '5511988887777' });
    await hook(id, secret, upsert({ remoteJid: '99887766@lid', id: 'IN2' }, 'tudo bem?')).expect(200);
    expect(await db.chat_Contact.count()).toBe(1);
    expect(await db.chat_Conversation.count()).toBe(1);
    expect(await db.chat_Message.count()).toBe(2);

    // e quem chegou só pelo @lid ganha o telefone quando ele aparecer
    await hook(id, secret, upsert({ remoteJid: '11223344@lid', id: 'IN3' }, 'olá')).expect(200);
    await hook(id, secret, upsert({ remoteJid: '11223344@lid', remoteJidAlt: '5521977776666@s.whatsapp.net', id: 'IN4' }, 'sou eu')).expect(200);
    expect(await db.chat_Contact.count()).toBe(2);
    expect(await db.chat_Contact.findFirstOrThrow({ where: { lid: '11223344@lid' } })).toMatchObject({ externalId: '5521977776666@s.whatsapp.net', phone: '5521977776666' });
  });

  it('envio que ficou "enviando" depois de um reinício vira falhou com aviso para conferir', async () => {
    const { company, db } = await cenario();
    const { id, secret } = await conectado(company.id);
    await hook(id, secret, upsert({ remoteJid: '5511988887777@s.whatsapp.net', id: 'IN1' }, 'Oi')).expect(200);
    const conv = await db.chat_Conversation.findFirstOrThrow();
    const old = new Date(Date.now() - 10 * 60000);
    const stuck = await db.chat_Message.create({ data: { companyId: company.id, channelId: id, conversationId: conv.id, direction: 'out', text: 'preso', status: 'sending', origin: 'system', scheduledAt: old, sentAt: old } });
    const recent = await db.chat_Message.create({ data: { companyId: company.id, channelId: id, conversationId: conv.id, direction: 'out', text: 'saindo agora', status: 'sending', origin: 'system', scheduledAt: new Date(), sentAt: old } });
    expect(await send.recoverStuck()).toBe(1);
    expect(await db.chat_Message.findUniqueOrThrow({ where: { id: stuck.id } })).toMatchObject({ status: 'failed', error: expect.stringContaining('Confira no celular') });
    expect((await db.chat_Message.findUniqueOrThrow({ where: { id: recent.id } })).status).toBe('sending');
  });

  it('mídia que ficou "baixando" depois de um reinício tenta de novo e, depois de 3 vezes, mostra o botão de tentar', async () => {
    const { company, db } = await cenario();
    const { id, secret } = await conectado(company.id);
    await hook(id, secret, upsert({ remoteJid: '5511988887777@s.whatsapp.net', id: 'IN1' }, 'Oi')).expect(200);
    const conv = await db.chat_Conversation.findFirstOrThrow();
    const old = new Date(Date.now() - 10 * 60000);
    const raw = { key: { id: 'IMG1', remoteJid: '5511988887777@s.whatsapp.net' }, message: { imageMessage: { mimetype: 'image/jpeg' } } };
    const again = await db.chat_Message.create({ data: { companyId: company.id, channelId: id, conversationId: conv.id, direction: 'in', type: 'image', externalId: 'IMG1', media: { mimetype: 'image/jpeg', state: 'pending', raw }, createdAt: old } });
    const tired = await db.chat_Message.create({ data: { companyId: company.id, channelId: id, conversationId: conv.id, direction: 'in', type: 'image', externalId: 'IMG2', media: { mimetype: 'image/jpeg', state: 'pending', attempts: 3, raw }, createdAt: old } });

    nock(EVO).post(/\/chat\/getBase64FromMediaMessage\/.*/).reply(200, { base64: Buffer.from('foto').toString('base64'), mimetype: 'image/jpeg' });
    expect(await media.recoverPending()).toBe(2);
    await media.idle();
    expect(await db.chat_Message.findUniqueOrThrow({ where: { id: again.id } })).toMatchObject({ media: expect.objectContaining({ state: 'ok', attempts: 1 }) });
    expect(await db.chat_Message.findUniqueOrThrow({ where: { id: tired.id } })).toMatchObject({ media: expect.objectContaining({ state: 'failed' }) });
  });

  it('bot: retoma a mensagem do cliente que ficou sem resposta no reinício, uma vez só', async () => {
    const { company, db } = await cenario();
    const { id, secret } = await conectado(company.id);
    await db.chat_Channel.update({ where: { id }, data: { defaultBotId: 999 } });
    const calls: [number, number][] = [];
    const spy = jest.spyOn(bots, 'onInbound').mockImplementation((conversationId, messageId) => { calls.push([conversationId, messageId]); });
    await hook(id, secret, upsert({ remoteJid: '5511988887777@s.whatsapp.net', id: 'IN1' }, 'Oi, preciso de um orçamento')).expect(200);
    await hook(id, secret, upsert({ remoteJid: '5511977776666@s.whatsapp.net', id: 'IN2' }, 'Bom dia')).expect(200);
    const second = await db.chat_Message.findFirstOrThrow({ where: { externalId: 'IN2' } });
    await db.chat_BotSuggestion.create({ data: { companyId: company.id, channelId: id, conversationId: second.conversationId, botId: 999, forMessageId: second.id, text: 'Bom dia!' } });
    spy.mockClear();
    calls.length = 0;

    const later = new Date(Date.now() + 1000);
    expect(await bots.recoverMissed(15 * 60000, later)).toBe(1);
    const first = await db.chat_Message.findFirstOrThrow({ where: { externalId: 'IN1' } });
    expect(calls).toEqual([[first.conversationId, first.id]]);
    expect(await bots.recoverMissed(15 * 60000, later)).toBe(0); // outra réplica / outro boot não repete
    // mensagens que chegaram depois de subir já passaram pelo caminho normal
    expect(await bots.recoverMissed(15 * 60000, new Date(Date.now() - 60000))).toBe(0);
  });
});
