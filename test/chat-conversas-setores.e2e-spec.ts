import './setup/env'; // precisa ser o primeiro import

import * as http from 'http';
import { AddressInfo } from 'net';
import { JwtService } from '@nestjs/jwt';
import * as nock from 'nock';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { ChatBotService } from 'src/features/chat/chat-bot.service';
import { ChatSendService } from 'src/features/chat/chat-send.service';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Conversas — fase A do plano 02: setores com equipe, atendimentos (protocolo)
 * e quem vê o quê: fila só para a equipe do setor, conversa com atendente só
 * para ele e os responsáveis, transferir tira de quem passou adiante.
 */
describe('Conversas: setores e atendimentos (e2e)', () => {
  const ADMIN = ['view_conversas', 'todas_conversas', 'responder_conversas', 'canais_conversas'];
  const TEAM = ['view_conversas', 'responder_conversas'];
  const EVO = 'http://evolution.test';
  let jwt: JwtService;
  let send: ChatSendService;
  let adminId = 0;

  beforeAll(async () => {
    process.env.EVOLUTION_URL = EVO;
    process.env.EVOLUTION_API_KEY = 'chave-global';
    process.env.CHAT_WEBHOOK_BASE = 'http://api.interna:3000';
    const app = await bootTestApp();
    jwt = app.get(JwtService);
    send = app.get(ChatSendService, { strict: false });
    app.get(ChatBotService, { strict: false }).delayMs = 0;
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

  const auth = (companyId: number, permissions: string[] = ADMIN, sub = adminId) => {
    const payload = { sub, companyId, permissions, profile: 'admin' };
    return { Authorization: `Bearer ${jwt.sign({ data: encryptPayload(payload) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` };
  };
  const api = () => request(httpServer());
  const hook = (channelId: number, secret: string, body: unknown) => api().post(`/chat/webhook/evolution/${channelId}`).set('x-ws-chat-secret', secret).send(body as object);
  const inbound = (id: string, phone: string, text: string) => ({
    event: 'messages.upsert',
    data: { key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false, id }, pushName: 'Carlos Cliente', message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) },
  });
  const sendQueue = async () => {
    for (let i = 0; i < 6; i++) {
      await testDb().chat_Channel.updateMany({ data: { nextSendAt: null } });
      await testDb().chat_Message.updateMany({ where: { status: 'queued' }, data: { scheduledAt: new Date(Date.now() - 1000) } });
      await send.tick();
    }
  };

  async function conectado(companyId: number, sectorId: number) {
    const created = await api().post('/chat/channels').set(auth(companyId)).send({ name: 'WhatsApp Geral', sectorId }).expect(201);
    const id = created.body.id;
    let secret = '';
    nock(EVO).get(/\/instance\/connectionState\/.*/).reply(404, { response: { message: ['not found'] } });
    nock(EVO).post('/instance/create', (body) => { secret = body.webhook.headers['x-ws-chat-secret']; return true; }).reply(201, { instance: { state: 'connecting' } });
    nock(EVO).get(/\/instance\/connect\/.*/).reply(200, { base64: 'data:image/png;base64,QR', code: '2@x', pairingCode: null });
    await api().post(`/chat/channels/${id}/connect`).set(auth(companyId)).send({ acceptTerms: true }).expect(200);
    await hook(id, secret, { event: 'connection.update', data: { state: 'open', wuid: '5511900000001@s.whatsapp.net', profileName: 'WorkSafe' } }).expect(200);
    return { id, secret };
  }

  /** Empresa com Financeiro (Ana e Beto atendem, Rita é responsável) e Comercial (Caio). */
  async function cenario() {
    const company = await makeCompany();
    adminId = (await makeSeller(company.id, { name: 'Gestora' })).id;
    const [ana, beto, rita, caio] = await Promise.all(['Ana Souza', 'Beto Lima', 'Rita Alves', 'Caio Melo'].map((name) => makeSeller(company.id, { name })));
    const sectors = (await api().get('/chat/sectors').set(auth(company.id)).expect(200)).body as { id: number; key: string; name: string }[];
    const financeiro = sectors.find((s) => s.key === 'financeiro')!;
    const comercial = sectors.find((s) => s.key === 'comercial')!;
    await api().patch(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).send({ members: [{ userId: ana.id }, { userId: beto.id }, { userId: rita.id, role: 'responsavel' }] }).expect(200);
    await api().patch(`/chat/sectors/${comercial.id}`).set(auth(company.id)).send({ members: [{ userId: caio.id }] }).expect(200);
    return { company, db: testDb(), ana, beto, rita, caio, financeiro, comercial };
  }

  it('cadastro: setores padrão, criar com equipe, nome repetido, permissão, ordem e remover só sem uso', async () => {
    const { company, financeiro } = await cenario();
    const list = (await api().get('/chat/sectors').set(auth(company.id)).expect(200)).body;
    expect(list.map((s: { name: string }) => s.name)).toEqual(['Comercial', 'Serviços', 'Treinamentos', 'Financeiro', 'Operação', 'Geral']);
    expect(list.find((s: { id: number }) => s.id === financeiro.id).members.map((m: { name: string; role: string }) => `${m.name}:${m.role}`)).toEqual(['Ana Souza:atende', 'Beto Lima:atende', 'Rita Alves:responsavel']);

    const helper = await makeSeller(company.id, { name: 'Recepcionista' });
    const recepcao = (await api().post('/chat/sectors').set(auth(company.id)).send({ name: '  Recepção ', color: '#149E5E', members: [{ userId: helper.id, role: 'responsavel' }] }).expect(201)).body;
    expect(recepcao).toMatchObject({ key: 'recepcao', name: 'Recepção', color: '#149E5E', teamSeesAll: false, members: [{ userId: helper.id, role: 'responsavel' }] });
    await api().post('/chat/sectors').set(auth(company.id)).send({ name: 'recepção' }).expect(400);
    await api().post('/chat/sectors').set(auth(company.id, TEAM)).send({ name: 'Outro' }).expect(403);
    const outsider = await makeCompany();
    await api().post('/chat/sectors').set(auth(company.id)).send({ name: 'Outro', members: [{ userId: (await makeSeller(outsider.id)).id }] }).expect(400);

    // a equipe vê a lista (para transferir), mas não muda
    await api().get('/chat/sectors').set(auth(company.id, TEAM)).expect(200);
    await api().patch(`/chat/sectors/${recepcao.id}`).set(auth(company.id, TEAM)).send({ name: 'X' }).expect(403);

    const order = (await api().put('/chat/sectors/order').set(auth(company.id)).send({ ids: [recepcao.id, financeiro.id] }).expect(200)).body;
    expect(order.slice(0, 2).map((s: { name: string }) => s.name)).toEqual(['Recepção', 'Financeiro']);

    // número apontando para o setor: não remove; sem uso, remove e some das listas
    await conectado(company.id, recepcao.id);
    expect((await api().delete(`/chat/sectors/${recepcao.id}`).set(auth(company.id)).expect(400)).body.message).toMatch(/Troque o setor do número/);
    const outro = (await api().post('/chat/sectors').set(auth(company.id)).send({ name: 'Pós-venda' }).expect(201)).body;
    await api().delete(`/chat/sectors/${outro.id}`).set(auth(company.id)).expect(200);
    const meta = (await api().get('/chat/meta').set(auth(company.id)).expect(200)).body;
    expect(meta.sectors.map((s: { name: string }) => s.name)).not.toContain('Pós-venda');
  });

  it('quem vê o quê: fila para a equipe do setor; com atendente só ele, a responsável e a visão geral', async () => {
    const { company, db, ana, beto, rita, caio, financeiro } = await cenario();
    const { id, secret } = await conectado(company.id, financeiro.id);
    await hook(id, secret, inbound('F1', '5511988887777', 'Preciso da segunda via do boleto')).expect(200);
    const conv = await db.chat_Conversation.findFirstOrThrow();
    expect(conv.sectorId).toBe(financeiro.id);
    expect(await db.chat_Ticket.findUniqueOrThrow({ where: { id: conv.ticketId! } })).toMatchObject({ sectorId: financeiro.id, status: 'fila', origin: 'entrada', assignedUserId: null });

    const box = async (userId: number, name: string, perms = TEAM) => (await api().get(`/chat/conversations?box=${name}`).set(auth(company.id, perms, userId)).expect(200)).body;
    // na fila: a equipe do Financeiro vê; o Comercial não
    for (const who of [ana, beto, rita]) expect((await box(who.id, 'fila')).items.map((c: { id: number }) => c.id)).toEqual([conv.id]);
    expect((await box(caio.id, 'fila')).items).toHaveLength(0);
    expect((await box(caio.id, 'abertas')).items).toHaveLength(0);
    await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, caio.id)).expect(404);
    expect((await box(ana.id, 'fila')).counts).toMatchObject({ fila: 1, minhas: 0 });

    // Ana responde: vira dona, conta a 1ª resposta e some para o Beto
    nock(EVO).post(/\/message\/sendText\/.*/).reply(201, { key: { id: 'OUT1' } });
    await api().post(`/chat/conversations/${conv.id}/messages`).set(auth(company.id, TEAM, ana.id)).send({ text: 'Já te mando!' }).expect(200);
    const ticket = await db.chat_Ticket.findUniqueOrThrow({ where: { id: conv.ticketId! } });
    expect(ticket).toMatchObject({ status: 'atendendo', assignedUserId: ana.id, firstReplyAt: expect.any(Date) });
    expect((await box(ana.id, 'minhas')).items).toHaveLength(1);
    expect((await box(ana.id, 'minhas')).counts).toMatchObject({ minhas: 1, fila: 0 });
    await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, beto.id)).expect(404);
    expect((await box(beto.id, 'abertas')).items).toHaveLength(0);
    await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, rita.id)).expect(200);
    await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id, ['view_conversas'], adminId)).expect(404);
    await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id, ['todas_conversas'], adminId)).expect(200);

    // setor com "a equipe toda vê": o Beto passa a ver
    await api().patch(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).send({ teamSeesAll: true }).expect(200);
    await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, beto.id)).expect(200);
  });

  it('transferir: vai para a fila do outro setor, avisa o cliente, deixa nota e quem passou deixa de ver', async () => {
    const { company, db, ana, beto, caio, financeiro, comercial } = await cenario();
    const { id, secret } = await conectado(company.id, financeiro.id);
    await hook(id, secret, inbound('T1', '5511977776666', 'Quero orçamento de linha de vida')).expect(200);
    const conv = await db.chat_Conversation.findFirstOrThrow();
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id)).send({ assignedUserId: 'me' }).expect(200);
    const first = conv.ticketId!;
    expect(await db.chat_Ticket.findUniqueOrThrow({ where: { id: first } })).toMatchObject({ status: 'atendendo', assignedUserId: ana.id });

    // o aviso sai pelo WhatsApp, assinado por quem transferiu
    nock(EVO).post(/\/message\/sendText\/.*/, (body) => /Vou te passar para Comercial/.test(body.text) && /Ana/.test(body.text)).reply(201, { key: { id: 'AV1' } });
    const res = await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id))
      .send({ sectorId: comercial.id, notify: true, note: 'Cliente quer 40 m de linha de vida.' }).expect(200);
    expect(res.body).toEqual({ id: conv.id, gone: true });
    const after = await db.chat_Conversation.findUniqueOrThrow({ where: { id: conv.id } });
    expect(after).toMatchObject({ sectorId: comercial.id, assignedUserId: null });
    expect(await db.chat_Ticket.findUniqueOrThrow({ where: { id: first } })).toMatchObject({ status: 'transferido', endedAt: expect.any(Date), endedByUserId: ana.id });
    expect(await db.chat_Ticket.findUniqueOrThrow({ where: { id: after.ticketId! } })).toMatchObject({ sectorId: comercial.id, status: 'fila', origin: 'transferencia' });
    await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id)).expect(404);

    // aviso ao cliente na fila de envio, assinado por quem transferiu; nota para o colega
    const notice = await db.chat_Message.findFirstOrThrow({ where: { conversationId: conv.id, direction: 'out' } });
    expect(notice).toMatchObject({ text: 'Vou te passar para Comercial. Já já alguém continua o seu atendimento por aqui.', sentByUserId: ana.id });
    const notes = (await db.chat_Message.findMany({ where: { conversationId: conv.id, direction: 'note' }, orderBy: { id: 'asc' } })).map((m) => m.text);
    expect(notes).toEqual(['Assumiu a conversa', 'Transferida para Comercial', 'Cliente quer 40 m de linha de vida.']);

    // Caio vê na fila do Comercial, com o histórico inteiro
    const seen = (await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, caio.id)).expect(200)).body;
    expect(seen).toMatchObject({ sector: { id: comercial.id, name: 'Comercial' }, ticket: { id: after.ticketId, status: 'fila' } });
    expect(seen.messages.some((m: { text: string }) => m.text === 'Quero orçamento de linha de vida')).toBe(true);

    // Caio passa para o Beto sem dizer o setor: vai junto para o Financeiro (o único setor dele)
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, caio.id)).send({ assignedUserId: beto.id }).expect(200);
    expect(await db.chat_Conversation.findUniqueOrThrow({ where: { id: conv.id } })).toMatchObject({ sectorId: financeiro.id, assignedUserId: beto.id });

    // Beto resolve; o cliente volta e cai com ele num atendimento novo
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, beto.id)).send({ status: 'resolvida' }).expect(200);
    const resolved = await db.chat_Conversation.findUniqueOrThrow({ where: { id: conv.id } });
    expect(resolved.ticketId).toBeNull();
    await hook(id, secret, inbound('T2', '5511977776666', 'Oi de novo')).expect(200);
    const back = await db.chat_Conversation.findUniqueOrThrow({ where: { id: conv.id } });
    expect(await db.chat_Ticket.findUniqueOrThrow({ where: { id: back.ticketId! } })).toMatchObject({ origin: 'volta', assignedUserId: beto.id, status: 'atendendo' });

    // por onde passou (mais recente primeiro)
    const history = (await api().get(`/chat/conversations/${conv.id}/tickets`).set(auth(company.id, TEAM, beto.id)).expect(200)).body;
    expect(history.map((t: { sector: string; status: string; user: string | null }) => `${t.sector}:${t.status}:${t.user ?? '-'}`)).toEqual([
      'Financeiro:atendendo:Beto Lima', 'Financeiro:resolvido:Beto Lima', 'Comercial:transferido:-', 'Financeiro:transferido:Ana Souza',
    ]);

    await sendQueue();
    expect((await db.chat_Message.findUniqueOrThrow({ where: { id: notice.id } })).status).toBe('sent');
  });

  it('devolver para a fila e transferir não aceitam setor nem pessoa de fora', async () => {
    const { company, db, ana, financeiro } = await cenario();
    const { id, secret } = await conectado(company.id, financeiro.id);
    await hook(id, secret, inbound('D1', '5511966665555', 'Oi')).expect(200);
    const conv = await db.chat_Conversation.findFirstOrThrow();
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id)).send({ assignedUserId: 'me' }).expect(200);
    const other = await makeCompany();
    const stranger = await makeSeller(other.id);
    const foreign = (await api().get('/chat/sectors').set(auth(other.id)).expect(200)).body[0];
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id)).send({ sectorId: foreign.id }).expect(400);
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id)).send({ assignedUserId: stranger.id }).expect(400);
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id)).send({ sectorId: null }).expect(400);

    // devolver: volta para a fila do mesmo setor, num atendimento novo
    const back = (await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id)).send({ assignedUserId: null }).expect(200)).body;
    expect(back).toMatchObject({ assignedUser: null, sectorId: financeiro.id });
    expect(back.messages.filter((m: { direction: string }) => m.direction === 'note').map((m: { text: string }) => m.text)).toEqual(['Assumiu a conversa', 'Devolveu para a fila']);
    expect(await db.chat_Ticket.count({ where: { conversationId: conv.id } })).toBe(2);
  });

  it('tempo real: a mensagem nova chega só a quem vê a conversa; os outros só sabem que algo mudou', async () => {
    const { company, ana, caio, financeiro } = await cenario();
    const { id, secret } = await conectado(company.id, financeiro.id);
    const ticketOf = async (userId: number) => (await api().post('/chat/stream/ticket').set(auth(company.id, TEAM, userId)).expect(200)).body.ticket;
    const fin = listen(await ticketOf(ana.id));
    const com = listen(await ticketOf(caio.id));
    await waitFor(() => fin.events.some((e) => e.name === 'ready') && com.events.some((e) => e.name === 'ready'));

    await hook(id, secret, inbound('R1', '5511955554444', 'Boleto vencido, e agora?')).expect(200);
    await waitFor(() => fin.events.some((e) => e.name === 'chat'));
    expect(fin.events.find((e) => e.name === 'chat').data).toMatchObject({ kind: 'message', inbound: true, preview: 'Boleto vencido, e agora?' });
    await new Promise((r) => setTimeout(r, 200));
    expect(com.events.filter((e) => e.name === 'chat')).toHaveLength(0);

    // Ana assume: o Caio recebe só o aviso vazio (sem nome nem prévia)
    const conv = await testDb().chat_Conversation.findFirstOrThrow();
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id, TEAM, ana.id)).send({ assignedUserId: 'me' }).expect(200);
    await waitFor(() => com.events.some((e) => e.name === 'chat'));
    expect(com.events.find((e) => e.name === 'chat').data).toMatchObject({ kind: 'conversation', contactName: null, preview: null });
    fin.close();
    com.close();
  });

  function listen(ticket: string) {
    const port = (httpServer().address() as AddressInfo).port;
    const events: any[] = [];
    let buffer = '';
    const req = http.get({ host: '127.0.0.1', port, path: `/chat/stream?ticket=${ticket}` }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let cut: number;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const name = block.match(/^event: (.+)$/m)?.[1];
          const data = block.match(/^data: (.+)$/m)?.[1];
          if (name) events.push({ name, data: data ? JSON.parse(data) : null });
        }
      });
    });
    req.on('error', () => undefined);
    return { events, close: () => req.destroy() };
  }
  async function waitFor(check: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('tempo esgotado esperando o evento');
      await new Promise((r) => setTimeout(r, 25));
    }
  }
});
