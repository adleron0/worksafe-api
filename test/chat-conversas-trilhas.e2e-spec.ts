import './setup/env'; // precisa ser o primeiro import

import { createHmac } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import * as nock from 'nock';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { BotService } from 'src/features/ai/bots/bot.service';
import { ChatBotService } from 'src/features/chat/chat-bot.service';
import { ChatClassifierService } from 'src/features/chat/chat-classifier.service';
import { ChatFlowService } from 'src/features/chat/chat-flow.service';
import { ChatQueueService } from 'src/features/chat/chat-queue.service';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb } from './setup/db';
import { makeCompany, makeSeller } from './setup/factories';

/**
 * Conversas — plano 02, fases B a F: trilha de entrada (menu, IA com
 * confirmação, "continuar com fulano?", tempo de espera), fila com
 * distribuição (rodízio, teto, ausente, posição, horário do setor, pegar a
 * próxima), bot do setor, supervisão com alertas e métricas, e o WhatsApp
 * oficial com menu em lista e modelos aprovados.
 */
describe('Conversas: trilhas, fila e supervisão (e2e)', () => {
  const ADMIN = ['view_conversas', 'todas_conversas', 'responder_conversas', 'canais_conversas'];
  const TEAM = ['view_conversas', 'responder_conversas'];
  const EVO = 'http://evolution.test';
  const GRAPH = 'https://graph.facebook.com/v21.0';
  let jwt: JwtService;
  let flows: ChatFlowService;
  let queue: ChatQueueService;
  let bots: ChatBotService;
  let botDefaults: BotService;
  let adminId = 0;
  let out = 0;

  beforeAll(async () => {
    process.env.EVOLUTION_URL = EVO;
    process.env.EVOLUTION_API_KEY = 'chave-global';
    process.env.CHAT_WEBHOOK_BASE = 'http://api.interna:3000';
    const app = await bootTestApp();
    jwt = app.get(JwtService);
    flows = app.get(ChatFlowService, { strict: false });
    queue = app.get(ChatQueueService, { strict: false });
    bots = app.get(ChatBotService, { strict: false });
    botDefaults = app.get(BotService, { strict: false });
    bots.delayMs = 0;
    flows.delayMs = 0;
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
    // o bot não age nestes testes (só a trilha e a fila)
    jest.spyOn(ChatBotService.prototype, 'onInbound').mockImplementation(() => undefined);
    nock(EVO).persist().post(/\/message\/sendText\/.*/).reply(201, () => ({ key: { id: `OUT${++out}` } }));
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
  let inSeq = 0;
  const says = async (channel: { id: number; secret: string }, phone: string, text: string) => {
    await hook(channel.id, channel.secret, {
      event: 'messages.upsert',
      data: { key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false, id: `IN${++inSeq}-${phone}` }, pushName: 'Carlos Cliente', message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) },
    }).expect(200);
    await flows.idle();
  };
  const convOf = async (phone: string) => {
    const contact = await testDb().chat_Contact.findFirstOrThrow({ where: { phone: { endsWith: phone.slice(-8) } }, orderBy: { id: 'desc' } });
    return testDb().chat_Conversation.findFirstOrThrow({ where: { contactId: contact.id } });
  };
  const outs = async (conversationId: number) => (await testDb().chat_Message.findMany({ where: { conversationId, direction: 'out' }, orderBy: { id: 'asc' } }));
  const notes = async (conversationId: number) => (await testDb().chat_Message.findMany({ where: { conversationId, direction: 'note' }, orderBy: { id: 'asc' } })).map((m) => m.text);

  async function conectado(companyId: number, sectorId: number, name = 'WhatsApp Geral') {
    const created = await api().post('/chat/channels').set(auth(companyId)).send({ name, sectorId }).expect(201);
    const id = created.body.id;
    let secret = '';
    nock(EVO).get(/\/instance\/connectionState\/.*/).reply(404, { response: { message: ['not found'] } });
    nock(EVO).post('/instance/create', (body) => { secret = body.webhook.headers['x-ws-chat-secret']; return true; }).reply(201, { instance: { state: 'connecting' } });
    nock(EVO).get(/\/instance\/connect\/.*/).reply(200, { base64: 'data:image/png;base64,QR', code: '2@x', pairingCode: null });
    await api().post(`/chat/channels/${id}/connect`).set(auth(companyId)).send({ acceptTerms: true }).expect(200);
    await hook(id, secret, { event: 'connection.update', data: { state: 'open', wuid: `55119000000${id}@s.whatsapp.net`, profileName: 'WorkSafe' } }).expect(200);
    return { id, secret };
  }

  /** Financeiro (Ana e Beto atendem, Rita é responsável), Comercial (Caio) e Recepção (Rafa). */
  async function cenario() {
    const company = await makeCompany();
    adminId = (await makeSeller(company.id, { name: 'Gestora' })).id;
    const [ana, beto, rita, caio, rafa] = await Promise.all(['Ana Souza', 'Beto Lima', 'Rita Alves', 'Caio Melo', 'Rafa Rocha'].map((name) => makeSeller(company.id, { name })));
    const sectors = (await api().get('/chat/sectors').set(auth(company.id)).expect(200)).body as { id: number; key: string; name: string }[];
    const financeiro = sectors.find((s) => s.key === 'financeiro')!;
    const comercial = sectors.find((s) => s.key === 'comercial')!;
    await api().patch(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).send({ members: [{ userId: ana.id }, { userId: beto.id }, { userId: rita.id, role: 'responsavel' }] }).expect(200);
    await api().patch(`/chat/sectors/${comercial.id}`).set(auth(company.id)).send({ members: [{ userId: caio.id }] }).expect(200);
    const recepcao = (await api().post('/chat/sectors').set(auth(company.id)).send({ name: 'Recepção', members: [{ userId: rafa.id, role: 'responsavel' }] }).expect(201)).body;
    return { company, db: testDb(), ana, beto, rita, caio, rafa, financeiro, comercial, recepcao };
  }

  /** Trilha padrão publicada e ligada ao número. */
  async function comTrilha(companyId: number, channelId: number, settings: Record<string, unknown> = {}) {
    const flow = (await api().post('/chat/flows').set(auth(companyId)).send({ name: 'Atendimento geral' }).expect(201)).body;
    if (Object.keys(settings).length) await api().patch(`/chat/flows/${flow.id}`).set(auth(companyId)).send({ draft: { ...flow.draft, settings: { ...flow.draft.settings, ...settings } } }).expect(200);
    await api().post(`/chat/flows/${flow.id}/publish`).set(auth(companyId)).expect(200);
    await api().put(`/chat/channels/${channelId}`).set(auth(companyId)).send({ entry: 'trilha', flowId: flow.id }).expect(200);
    return flow;
  }

  const online = async (companyId: number, userId: number, available = true) => {
    await api().put('/chat/presence').set(auth(companyId, TEAM, userId)).send({ available }).expect(200);
  };

  it('cadastro da trilha: menu dos setores, rascunho × publicada, problemas, simulador e setor em uso', async () => {
    const { company, recepcao, financeiro } = await cenario();
    const channel = await conectado(company.id, recepcao.id);
    await api().post('/chat/flows').set(auth(company.id, TEAM)).send({}).expect(403);
    const flow = (await api().post('/chat/flows').set(auth(company.id)).send({ name: 'Atendimento geral' }).expect(201)).body;
    expect(flow.draft.nodes.inicio.options.map((o: { label: string }) => o.label)).toEqual(['Orçamento e propostas', 'Obras e serviços em andamento', 'Cursos e treinamentos (NR-35, NR-10…)', 'Boletos, notas e pagamentos', 'Outro assunto']);
    expect(flow.draft.settings).toMatchObject({ fallbackSectorId: recepcao.id, timeoutMin: 30, reentryHours: 12, maxAttempts: 2 });
    expect(flow.problems).toEqual([]);

    // número só usa trilha publicada
    await api().put(`/chat/channels/${channel.id}`).set(auth(company.id)).send({ entry: 'trilha', flowId: flow.id }).expect(400);
    const broken = { ...flow.draft, nodes: { ...flow.draft.nodes, inicio: { ...flow.draft.nodes.inicio, options: [{ id: 'x', label: 'Sem destino', next: null }] } } };
    await api().patch(`/chat/flows/${flow.id}`).set(auth(company.id)).send({ draft: broken }).expect(200);
    const refused = await api().post(`/chat/flows/${flow.id}/publish`).set(auth(company.id)).expect(400);
    expect(refused.body.problems[0]).toMatch(/não leva a lugar nenhum/);
    await api().patch(`/chat/flows/${flow.id}`).set(auth(company.id)).send({ draft: flow.draft }).expect(200);
    const published = (await api().post(`/chat/flows/${flow.id}/publish`).set(auth(company.id)).expect(200)).body;
    expect(published).toMatchObject({ version: 1, changed: false });

    // simulador: digita como o cliente, sem WhatsApp
    const s1 = (await api().post(`/chat/flows/${flow.id}/simulate`).set(auth(company.id)).send({ text: 'oi' }).expect(200)).body;
    expect(s1.texts[0]).toMatch(/Sobre o que você quer falar\?\n\n1  Orçamento e propostas/);
    expect(s1.texts[0]).toMatch(/0  Falar com uma pessoa$/);
    const s2 = (await api().post(`/chat/flows/${flow.id}/simulate`).set(auth(company.id)).send({ state: s1.state, text: '4️⃣' }).expect(200)).body;
    expect(s2.finish).toMatchObject({ kind: 'sector', sectorName: 'Financeiro', via: 'menu' });
    const s3 = (await api().post(`/chat/flows/${flow.id}/simulate`).set(auth(company.id)).send({ state: s1.state, text: 'quero a segunda via do boleto' }).expect(200)).body;
    expect(s3.finish).toMatchObject({ sectorName: 'Financeiro' }); // palavra-chave "boleto"
    const list = (await api().post(`/chat/flows/${flow.id}/simulate`).set(auth(company.id)).send({ text: 'oi', interactive: true }).expect(200)).body;
    expect(list.interactive).toMatchObject({ kind: 'list' });
    expect(list.interactive.rows).toHaveLength(6);

    await api().put(`/chat/channels/${channel.id}`).set(auth(company.id)).send({ entry: 'trilha', flowId: flow.id }).expect(200);
    expect((await api().delete(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).expect(400)).body.message).toMatch(/trilha "Atendimento geral"/);
    expect((await api().delete(`/chat/flows/${flow.id}`).set(auth(company.id)).expect(400)).body.message).toMatch(/Algum número usa/);
    const listed = (await api().get('/chat/flows').set(auth(company.id)).expect(200)).body;
    expect(listed[0]).toMatchObject({ name: 'Atendimento geral', version: 1, channels: [{ id: channel.id }] });
  });

  it('trilha no WhatsApp: menu na conversa nova, só a visão geral vê, escolha leva à fila do setor com protocolo', async () => {
    const { company, db, ana, financeiro, recepcao } = await cenario();
    const channel = await conectado(company.id, recepcao.id);
    await comTrilha(company.id, channel.id);
    await says(channel, '5511912345678', 'oi');
    let conv = await convOf('5511912345678');
    expect(conv).toMatchObject({ sectorId: null, ticketId: null, assignedUserId: null });
    const menu = await outs(conv.id);
    expect(menu).toHaveLength(1);
    expect(menu[0]).toMatchObject({ origin: 'trilha', status: 'sent' });
    expect(menu[0].text).toMatch(/^Olá, Carlos! 👋/);
    expect(menu[0].text).toMatch(/4  Boletos, notas e pagamentos/);

    // na trilha: a equipe não vê; a visão geral vê (aba Todas e filtro "Na trilha")
    expect((await api().get('/chat/conversations?box=todas').set(auth(company.id, TEAM, ana.id)).expect(200)).body.items).toHaveLength(0);
    const trilha = (await api().get('/chat/conversations?box=trilha').set(auth(company.id)).expect(200)).body;
    expect(trilha.items.map((i: { id: number }) => i.id)).toEqual([conv.id]);
    const detail = (await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id)).expect(200)).body;
    expect(detail.trail).toMatchObject({ flow: 'Atendimento geral' });

    await says(channel, '5511912345678', 'opção 4');
    conv = await convOf('5511912345678');
    expect(conv.sectorId).toBe(financeiro.id);
    const ticket = await db.chat_Ticket.findUniqueOrThrow({ where: { id: conv.ticketId! } });
    expect(ticket).toMatchObject({ sectorId: financeiro.id, status: 'fila', origin: 'entrada', via: 'menu' });
    expect(await notes(conv.id)).toContain('Escolheu "Boletos, notas e pagamentos": foi para Financeiro');
    const after = await outs(conv.id);
    expect(after).toHaveLength(2);
    expect(after[1].text).toBe('Certo! Vou te passar para Financeiro. Já já alguém continua por aqui.');
    expect((await api().get('/chat/conversations?box=fila').set(auth(company.id, TEAM, ana.id)).expect(200)).body.items.map((i: { id: number }) => i.id)).toEqual([conv.id]);
    expect(await db.chat_FlowSession.findFirst({ where: { conversationId: conv.id } })).toMatchObject({ status: 'concluida', outcome: 'sector', via: 'menu', sectorId: financeiro.id });

    // conversa aberta no setor: a trilha não se mete mais
    await says(channel, '5511912345678', 'alguém aí?');
    expect(await outs(conv.id)).toHaveLength(2);
  });

  it('ninguém fica preso no robô: 2 respostas sem sentido, "0", "menu" e sem resposta vão para a recepção', async () => {
    const { company, db, recepcao } = await cenario();
    const channel = await conectado(company.id, recepcao.id);
    await comTrilha(company.id, channel.id);

    await says(channel, '5511911110001', 'oi');
    await says(channel, '5511911110001', 'banana');
    const a = await convOf('5511911110001');
    expect((await outs(a.id))[1].text).toMatch(/^Não entendi\. Responda com o número da opção\./);
    await says(channel, '5511911110001', 'xyz');
    const a2 = await convOf('5511911110001');
    expect(a2.sectorId).toBe(recepcao.id);
    expect(await notes(a.id)).toContain('Não entendeu a trilha 2 vezes: foi para Recepção');

    await says(channel, '5511911110002', 'olá');
    await says(channel, '5511911110002', 'menu');
    const b = await convOf('5511911110002');
    expect(await outs(b.id)).toHaveLength(2);
    await says(channel, '5511911110002', '0');
    expect((await convOf('5511911110002')).sectorId).toBe(recepcao.id);
    expect((await db.chat_Ticket.findFirstOrThrow({ where: { conversationId: b.id } })).via).toBe('zero');

    await says(channel, '5511911110003', 'bom dia');
    const c = await convOf('5511911110003');
    expect(await flows.expire(new Date(Date.now() + 31 * 60000))).toBe(1);
    expect((await convOf('5511911110003')).sectorId).toBe(recepcao.id);
    expect(await outs(c.id)).toHaveLength(1); // sem outra mensagem automática
    expect(await notes(c.id)).toContain('Sem resposta na trilha por 30 min: foi para a fila de Recepção');
    expect(await db.chat_FlowSession.findFirst({ where: { conversationId: c.id } })).toMatchObject({ status: 'expirada', via: 'tempo' });
  });

  it('IA na porta: texto livre é classificado e confirmado; quem volta logo vai direto; quem volta depois pode continuar com a mesma pessoa', async () => {
    const { company, db, ana, financeiro, recepcao } = await cenario();
    const channel = await conectado(company.id, recepcao.id);
    await comTrilha(company.id, channel.id);
    const classify = jest.spyOn(ChatClassifierService.prototype, 'classify').mockResolvedValue({ index: 3, confidence: 0.9 });

    await says(channel, '5511922220001', 'Bom dia, queria resolver aquela conta de março que ficou pendente');
    expect(classify).toHaveBeenCalledTimes(1);
    let conv = await convOf('5511922220001');
    const ask = await outs(conv.id);
    expect(ask).toHaveLength(1);
    expect(ask[0].text).toBe('Entendi que é sobre *Boletos, notas e pagamentos*, certo?\n\n1  Sim\n2  Ver as opções');
    await says(channel, '5511922220001', 'isso');
    conv = await convOf('5511922220001');
    expect(conv.sectorId).toBe(financeiro.id);
    expect((await db.chat_Ticket.findUniqueOrThrow({ where: { id: conv.ticketId! } })).via).toBe('ia');
    expect((await notes(conv.id)).some((n) => n.startsWith('A IA entendeu: Boletos, notas e pagamentos (o cliente confirmou)'))).toBe(true);

    // Ana atende e resolve; o cliente volta logo: direto para o Financeiro, sem trilha
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id)).send({ assignedUserId: ana.id }).expect(200);
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id)).send({ status: 'resolvida' }).expect(200);
    const before = (await outs(conv.id)).length;
    await says(channel, '5511922220001', 'esqueci de perguntar uma coisa');
    conv = await convOf('5511922220001');
    expect(await outs(conv.id)).toHaveLength(before);
    expect(await db.chat_Ticket.findUniqueOrThrow({ where: { id: conv.ticketId! } })).toMatchObject({ origin: 'volta', sectorId: financeiro.id });

    // resolve de novo e volta 13 h depois: "Quer continuar com Ana (Financeiro)?"
    await api().patch(`/chat/conversations/${conv.id}`).set(auth(company.id)).send({ status: 'resolvida' }).expect(200);
    await db.chat_Conversation.update({ where: { id: conv.id }, data: { resolvedAt: new Date(Date.now() - 13 * 3600000) } });
    await says(channel, '5511922220001', 'oi de novo');
    conv = await convOf('5511922220001');
    expect(conv.sectorId).toBeNull();
    expect((await outs(conv.id)).pop()!.text).toBe('Olá, Carlos! Quer continuar com Ana (Financeiro)?\n\n1  Sim\n2  Outro assunto');
    await says(channel, '5511922220001', '1');
    conv = await convOf('5511922220001');
    expect(conv).toMatchObject({ sectorId: financeiro.id, assignedUserId: ana.id });
    expect(await db.chat_Ticket.findUniqueOrThrow({ where: { id: conv.ticketId! } })).toMatchObject({ origin: 'volta', via: 'continuar', status: 'atendendo' });
  });

  it('fila: rodízio entre quem está disponível, teto por atendente, posição na fila, ausente, pegar a próxima e horário do setor', async () => {
    const { company, db, ana, beto, rita, financeiro } = await cenario();
    await api().patch(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).send({ distribution: 'rodizio', maxPerAgent: 2, announcePosition: true, waitGoalMin: 5 }).expect(200);
    const channel = await conectado(company.id, financeiro.id, 'WhatsApp Financeiro');
    await online(company.id, ana.id);
    await online(company.id, beto.id);
    expect((await api().get('/chat/presence').set(auth(company.id, TEAM, ana.id)).expect(200)).body).toEqual({ available: true, online: true });

    const phones = ['5511933330001', '5511933330002', '5511933330003', '5511933330004', '5511933330005'];
    for (const phone of phones) await says(channel, phone, 'Bom dia, preciso da segunda via');
    const owners = [];
    for (const phone of phones) owners.push((await convOf(phone)).assignedUserId);
    expect(owners).toEqual([ana.id, beto.id, ana.id, beto.id, null]); // a 5ª espera: os dois no teto de 2
    const first = await convOf(phones[0]);
    expect(await notes(first.id)).toContain('Distribuída para Ana Souza (rodízio)');
    expect((await db.chat_Ticket.findUniqueOrThrow({ where: { id: first.ticketId! } })).distributed).toBe('rodizio');
    const waiting = await convOf(phones[4]);
    expect((await outs(waiting.id)).map((m) => m.text)).toEqual(['Você é o 1º da fila de Financeiro. Já já alguém te atende por aqui.']);

    // Beto fica ausente; Ana resolve uma: a que esperava vai para Ana
    await online(company.id, beto.id, false);
    await api().patch(`/chat/conversations/${first.id}`).set(auth(company.id, TEAM, ana.id)).send({ status: 'resolvida' }).expect(200);
    expect((await convOf(phones[4])).assignedUserId).toBe(ana.id);

    // ninguém disponível: a responsável pega a próxima da fila
    await online(company.id, ana.id, false);
    await says(channel, '5511933330006', 'Olá');
    const sixth = await convOf('5511933330006');
    expect(sixth.assignedUserId).toBeNull();
    const taken = (await api().post('/chat/queue/next').set(auth(company.id, TEAM, rita.id)).expect(200)).body;
    expect(taken).toEqual({ id: sixth.id });
    expect((await convOf('5511933330006')).assignedUserId).toBe(rita.id);
    expect(await notes(sixth.id)).toContain('Pegou da fila');
    expect((await api().post('/chat/queue/next').set(auth(company.id, TEAM, rita.id)).expect(200)).body).toEqual({ id: null });

    // fora do horário do setor: a mensagem do setor (uma vez), sem distribuir
    await api().patch(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).send({ hours: { enabled: true, dias: [], inicio: '08:00', fim: '17:00', mensagemFora: 'O Financeiro atende de seg. a sex., das 8 h às 17 h. Sua mensagem já está na fila.' } }).expect(200);
    await online(company.id, ana.id);
    await says(channel, '5511933330007', 'Oi, tudo bem?');
    const late = await convOf('5511933330007');
    expect(late.assignedUserId).toBeNull();
    expect((await outs(late.id)).map((m) => m.text)).toEqual(['O Financeiro atende de seg. a sex., das 8 h às 17 h. Sua mensagem já está na fila.']);
    expect((await outs(late.id))[0].origin).toBe('auto');
    await says(channel, '5511933330007', 'Alô?');
    expect(await outs(late.id)).toHaveLength(1);
    const saved = (await api().get(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).expect(200)).body;
    expect(saved).toMatchObject({ distribution: 'rodizio', maxPerAgent: 2, announcePosition: true, waitGoalMin: 5, hours: { enabled: true, dias: [] } });
  });

  it('menos ocupado e bot do setor depois da triagem', async () => {
    const { company, db, ana, beto, financeiro, comercial } = await cenario();
    await api().patch(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).send({ distribution: 'menos_ocupado' }).expect(200);
    const channel = await conectado(company.id, financeiro.id, 'WhatsApp Financeiro');
    await online(company.id, ana.id);
    await says(channel, '5511944440001', 'Bom dia');
    await says(channel, '5511944440002', 'Bom dia');
    await online(company.id, beto.id);
    await says(channel, '5511944440003', 'Bom dia');
    expect((await convOf('5511944440003')).assignedUserId).toBe(beto.id); // Ana já tem 2

    await botDefaults.ensureDefaults(company.id);
    const bot = await db.ai_Bot.findFirstOrThrow({ where: { companyId: company.id, key: 'comercial' } });
    await api().patch(`/chat/sectors/${comercial.id}`).set(auth(company.id)).send({ botMode: 'atende' }).expect(400);
    await api().patch(`/chat/sectors/${comercial.id}`).set(auth(company.id)).send({ botId: bot.id, botMode: 'atende', botOutOfHours: true }).expect(200);
    const conv = await db.chat_Conversation.update({ where: { id: (await convOf('5511944440001')).id }, data: { sectorId: comercial.id, assignedUserId: null } });
    const loaded = await db.chat_Conversation.findUniqueOrThrow({ where: { id: conv.id }, include: { channel: true, contact: true } });
    expect(await (bots as any).modeOf(loaded)).toEqual({ mode: 'atende', botId: bot.id });
    await api().patch(`/chat/sectors/${comercial.id}`).set(auth(company.id)).send({ botMode: 'sugere' }).expect(200);
    expect(await (bots as any).modeOf(loaded)).toEqual({ mode: 'sugere', botId: bot.id });
  });

  it('supervisão: espera por setor, quem está disponível, alertas da meta (uma vez) e métricas da trilha', async () => {
    const { company, db, ana, rita, caio, financeiro, recepcao } = await cenario();
    await api().patch(`/chat/sectors/${financeiro.id}`).set(auth(company.id)).send({ waitGoalMin: 5, replyGoalMin: 10 }).expect(200);
    const channel = await conectado(company.id, recepcao.id);
    await comTrilha(company.id, channel.id);
    await online(company.id, ana.id);
    await says(channel, '5511955550001', 'oi');
    await says(channel, '5511955550001', '4');
    await says(channel, '5511955550002', 'oi');
    await says(channel, '5511955550002', '0');
    const conv = await convOf('5511955550001');
    await db.chat_Ticket.update({ where: { id: conv.ticketId! }, data: { startedAt: new Date(Date.now() - 12 * 60000) } });

    const panel = (await api().get('/chat/supervision').set(auth(company.id)).expect(200)).body;
    const fin = panel.sectors.find((s: { id: number }) => s.id === financeiro.id);
    expect(fin).toMatchObject({ waiting: 1, over: 1, available: 1, waitGoalMin: 5 });
    expect(fin.oldestMin).toBeGreaterThanOrEqual(12);
    expect(fin.team.find((m: { userId: number }) => m.userId === ana.id)).toMatchObject({ available: true, online: true, open: 0 });
    expect(panel.alerts[0]).toMatchObject({ conversationId: conv.id, name: 'Carlos', sector: 'Financeiro' });

    // a responsável vê só o setor dela; quem não é responsável nem tem visão geral, nada
    const mine = (await api().get('/chat/supervision').set(auth(company.id, TEAM, rita.id)).expect(200)).body;
    expect(mine.sectors.map((s: { id: number }) => s.id)).toEqual([financeiro.id]);
    await api().get('/chat/supervision').set(auth(company.id, TEAM, caio.id)).expect(403);

    expect(await queue.waitAlerts()).toBe(1);
    expect((await db.chat_Ticket.findUniqueOrThrow({ where: { id: conv.ticketId! } })).alertedAt).not.toBeNull();
    expect(await queue.waitAlerts()).toBe(0);

    const metrics = (await api().get('/chat/supervision/metrics?days=7').set(auth(company.id)).expect(200)).body;
    expect(metrics.sectors.find((s: { id: number }) => s.id === financeiro.id)).toMatchObject({ total: 1, waitGoalMin: 5 });
    expect(metrics.trail[0]).toMatchObject({ name: 'Atendimento geral', total: 2, ended: 2, alone: 1, alonePct: 50, toPerson: 1 });
    expect(metrics.trail[0].choices).toEqual([{ label: 'Boletos, notas e pagamentos', count: 1 }]);
  });

  it('WhatsApp oficial: o menu vai como lista, a resposta da lista vale, e modelo aprovado retoma depois das 24 h', async () => {
    const { company, db, financeiro, recepcao } = await cenario();
    const created = await api().post('/chat/channels').set(auth(company.id)).send({ name: 'WhatsApp Oficial', sectorId: recepcao.id }).expect(201);
    const id = created.body.id;
    const creds = { phoneNumberId: '1234567890', wabaId: '999', token: 'EAAG-token-permanente-de-teste', appSecret: 'segredo-do-app-oficial' };
    nock(GRAPH).get('/1234567890').query(true).reply(200, { display_phone_number: '+55 11 4000-1234', verified_name: 'WorkSafe Brasil' });
    await api().post(`/chat/channels/${id}/cloud`).set(auth(company.id)).send(creds).expect(200);
    await comTrilha(company.id, id);
    const post = async (msg: Record<string, unknown>) => {
      const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '999', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '1234567890' }, contacts: [{ wa_id: '5511912345678', profile: { name: 'Ana Compradora' } }], messages: [msg] } }] }] });
      await api().post(`/chat/webhook/cloud/${id}`).set('Content-Type', 'application/json').set('x-hub-signature-256', `sha256=${createHmac('sha256', creds.appSecret).update(raw).digest('hex')}`).send(raw).expect(200);
      await flows.idle();
    };
    const sent: any[] = [];
    nock(GRAPH).persist().post('/1234567890/messages', (body) => { sent.push(body); return true; }).reply(200, () => ({ messages: [{ id: `wamid.OUT${++out}` }] }));

    await post({ from: '5511912345678', id: 'wamid.IN1', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'oi' } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'interactive', interactive: { type: 'list', action: { button: 'Ver opções' } } });
    expect(sent[0].interactive.body.text).toMatch(/^Olá, Ana! 👋/);
    expect(sent[0].interactive.action.sections[0].rows.map((r: { title: string }) => r.title)).toEqual(['Orçamento e propostas', 'Obras e serviços em anda', 'Cursos e treinamentos (N', 'Boletos, notas e pagamen', 'Outro assunto', 'Falar com uma pessoa']);
    const conv = await convOf('5511912345678');
    expect((await outs(conv.id))[0].text).toMatch(/1  Orçamento e propostas/); // na caixa fica o texto numerado

    await post({ from: '5511912345678', id: 'wamid.IN2', timestamp: String(Math.floor(Date.now() / 1000)), type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'opt:4', title: 'Boletos, notas e pagamen' } } });
    expect((await convOf('5511912345678')).sectorId).toBe(financeiro.id);

    // modelos aprovados (só os aprovados aparecem)
    nock(GRAPH).get('/999/message_templates').query(true).reply(200, { data: [
      { name: 'retomar_conversa', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Olá {{1}}, podemos continuar o seu atendimento?' }] },
      { name: 'promocao', language: 'pt_BR', status: 'PENDING', category: 'MARKETING', components: [{ type: 'BODY', text: 'Oferta' }] },
    ] });
    const templates = (await api().get(`/chat/channels/${id}/templates`).set(auth(company.id)).expect(200)).body.templates;
    expect(templates).toEqual([expect.objectContaining({ name: 'retomar_conversa', params: 1, body: 'Olá {{1}}, podemos continuar o seu atendimento?' })]);

    // passaram 24 h: texto livre falha, o modelo sai
    await db.chat_Message.updateMany({ where: { conversationId: conv.id, direction: 'in' }, data: { sentAt: new Date(Date.now() - 25 * 3600000) } });
    const detail = (await api().get(`/chat/conversations/${conv.id}`).set(auth(company.id)).expect(200)).body;
    expect(new Date(detail.replyUntil).getTime()).toBeLessThan(Date.now());
    nock(GRAPH).get('/999/message_templates').query(true).reply(200, { data: [{ name: 'retomar_conversa', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Olá {{1}}, podemos continuar o seu atendimento?' }] }] });
    await api().post(`/chat/conversations/${conv.id}/template`).set(auth(company.id)).send({ name: 'retomar_conversa', language: 'pt_BR', params: [] }).expect(400);
    nock(GRAPH).get('/999/message_templates').query(true).reply(200, { data: [{ name: 'retomar_conversa', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Olá {{1}}, podemos continuar o seu atendimento?' }] }] });
    const msg = (await api().post(`/chat/conversations/${conv.id}/template`).set(auth(company.id)).send({ name: 'retomar_conversa', language: 'pt_BR', params: ['Ana'] }).expect(200)).body;
    expect(msg).toMatchObject({ type: 'template', text: 'Olá Ana, podemos continuar o seu atendimento?', status: 'sent' });
    expect(sent.pop()).toMatchObject({ type: 'template', template: { name: 'retomar_conversa', language: { code: 'pt_BR' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }] } });

    // número não oficial não tem modelo
    const evo = await conectado(company.id, recepcao.id, 'WhatsApp QR');
    await says(evo, '5511977770001', 'oi');
    const other = await convOf('5511977770001');
    await api().post(`/chat/conversations/${other.id}/template`).set(auth(company.id)).send({ name: 'x', language: 'pt_BR' }).expect(400);
  });
});
