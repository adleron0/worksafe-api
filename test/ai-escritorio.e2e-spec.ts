import './setup/env'; // precisa ser o primeiro import

import { JwtService } from '@nestjs/jwt';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as request from 'supertest';
import { encryptPayload } from 'src/utils/crypto';
import { FakeProvider } from 'src/features/ai/providers/fake.provider';
import { ToolCatalogService } from 'src/features/ai/tools/tool-catalog.service';
import { TRUST_BLOCKED, trustEligible } from 'src/features/ai/tools/trust';
import { CacheService } from 'src/common/cache/cache.service';
import { areaOf } from 'src/features/ai/engine/presence.service';
import { bootTestApp, httpServer, shutdownTestApp, flushCache } from './setup/app';
import { resetDb, testDb, setUserPermissions } from './setup/db';
import { makeCompany, makeCourse, makeCourseClass, makeSeller } from './setup/factories';

/**
 * Escritório virtual dos bots: tempo real (SSE), ajustar ação, barra de
 * pedidos (roteador), colegas online, clientes na recepção e confiança gradual.
 */
describe('Escritório virtual dos bots (e2e)', () => {
  let catalog: ToolCatalogService;
  let jwt: JwtService;
  let cache: CacheService;
  const ALL = ['usar_bots', 'agendar_bots', 'usar_bot_treinamentos', 'usar_bot_marketing', 'usar_bot_gestao', 'list_classes', 'create_classes', 'update_classes', 'view_auditoria_bots', 'update_bots'];
  let userId = 0;

  beforeAll(async () => {
    process.env.AI_DEFAULT_PROVIDER = 'fake';
    process.env.AI_MODEL_FAST = 'fake';
    process.env.AI_MODEL_STRONG = 'fake';
    const app = await bootTestApp();
    catalog = app.get(ToolCatalogService, { strict: false });
    cache = app.get(CacheService, { strict: false });
    jwt = app.get(JwtService);
  });
  afterAll(async () => { await shutdownTestApp(); });
  beforeEach(async () => { await resetDb(); await flushCache(); });

  const auth = (companyId: number, permissions: string[] = ALL, sub = userId) => {
    const payload = { sub, companyId, permissions, profile: 'admin' };
    return { Authorization: `Bearer ${jwt.sign({ data: encryptPayload(payload) }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '5m' })}` };
  };
  const api = () => request(httpServer());

  async function cenario() {
    const company = await makeCompany();
    userId = (await makeSeller(company.id, { name: 'Ana Gestora' })).id;
    const course = await makeCourse(company.id);
    const inicio = new Date(Date.now() + 10 * 86400000);
    const turma = await makeCourseClass(company.id, course.id, { name: 'NR-35 Dezembro', initialDate: inicio, finalDate: new Date(inicio.getTime() + 86400000), maxSubscriptions: 12, unlimitedSubscriptions: false, openClass: false, active: true });
    return { company, turma, db: testDb() };
  }
  async function botOf(companyId: number, key: string, permissions = ALL) {
    const bots = (await api().get('/ai/bots').set(auth(companyId, permissions)).expect(200)).body;
    return bots.find((bot: any) => bot.key === key);
  }
  async function waitRun(companyId: number, runId: number) {
    for (let i = 0; i < 100; i++) {
      const run = (await api().get(`/ai/runs/${runId}`).set(auth(companyId)).expect(200)).body;
      if (run.status !== 'running') return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('execução não terminou');
  }

  /** Abre o fluxo de eventos e junta o que chegar. */
  function listen(ticket: string) {
    const port = (httpServer().address() as AddressInfo).port;
    const events: any[] = [];
    let status = 0;
    let buffer = '';
    const req = http.get({ host: '127.0.0.1', port, path: `/ai/stream?ticket=${ticket}` }, (res) => {
      status = res.statusCode ?? 0;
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
    return { events, status: () => status, close: () => req.destroy() };
  }
  const waitFor = async (check: () => boolean, ms = 4000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('tempo esgotado esperando o evento');
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const ai = (stream: ReturnType<typeof listen>) => stream.events.filter((e) => e.name === 'ai').map((e) => e.data);

  // ---------------------------------------------------------------- tempo real

  it('tempo real: passo só para quem pediu, ocupado para quem usa o bot, nada para quem não usa; ação só para o dono', async () => {
    const { company, turma } = await cenario();
    const colega = (await makeSeller(company.id, { name: 'Bia' })).id;
    const semBot = (await makeSeller(company.id, { name: 'Caio' })).id;
    const bot = await botOf(company.id, 'treinamentos');

    await api().post('/ai/stream/ticket').expect(401);
    await api().post('/ai/stream/ticket').set(auth(company.id, ['list_classes'])).expect(403);
    const mine = (await api().post('/ai/stream/ticket').set(auth(company.id)).expect(200)).body.ticket;
    const theirs = (await api().post('/ai/stream/ticket').set(auth(company.id, ['usar_bots', 'usar_bot_treinamentos'], colega)).expect(200)).body.ticket;
    const nobody = (await api().post('/ai/stream/ticket').set(auth(company.id, ['usar_bots', 'usar_bot_marketing'], semBot)).expect(200)).body.ticket;
    const me = listen(mine);
    const them = listen(theirs);
    const out = listen(nobody);
    await waitFor(() => [me, them, out].every((s) => s.events.some((e) => e.name === 'ready')));
    // ticket de uso único
    const again = listen(mine);
    await waitFor(() => again.status() !== 0);
    expect(again.status()).toBe(401);
    again.close();

    const conversation = (await api().post(`/ai/bots/${bot.id}/conversations`).set(auth(company.id)).expect(201)).body;
    FakeProvider.script([() => ({ toolCalls: [{ name: 'publicar_turma', input: { turmaId: turma.id } }] }), () => ({ text: 'Preparei.' })]);
    const { runId } = (await api().post(`/ai/conversations/${conversation.id}/messages`).set(auth(company.id)).send({ text: 'publica a turma' }).expect(201)).body;
    await waitRun(company.id, runId);
    await waitFor(() => ai(me).some((e) => e.type === 'run' && e.phase === 'finished') && ai(them).some((e) => e.phase === 'finished'));

    const myRun = ai(me).filter((e) => e.type === 'run');
    expect(myRun.map((e) => e.phase)).toEqual(['started', 'step', 'finished']);
    expect(myRun[1]).toMatchObject({ botId: bot.id, runId, mine: true, tool: 'publicar_turma', label: expect.any(String), colleague: null });
    expect(myRun[2]).toMatchObject({ status: 'done' });
    const action = ai(me).find((e) => e.type === 'action');
    expect(action).toMatchObject({ phase: 'created', botId: bot.id, id: expect.any(Number) });

    // o colega vê que o bot está ocupado (e com que ferramenta, para andar até o arquivo), mas não o texto
    const theirRun = ai(them).filter((e) => e.type === 'run');
    expect(theirRun.map((e) => e.phase)).toEqual(['started', 'step', 'finished']);
    expect(theirRun[1]).toMatchObject({ mine: false, tool: 'publicar_turma' });
    expect(theirRun[1]).not.toHaveProperty('label');
    expect(theirRun[2]).not.toHaveProperty('status');
    expect(ai(them).some((e) => e.type === 'action')).toBe(false);
    // sem a permissão do bot: nada
    await new Promise((r) => setTimeout(r, 150));
    expect(ai(out)).toHaveLength(0);

    // decidir avisa só o dono
    await api().post(`/ai/actions/${action.id}/cancel`).set(auth(company.id)).expect(200);
    await waitFor(() => ai(me).some((e) => e.type === 'action' && e.phase === 'decided'));
    expect(ai(me).find((e) => e.phase === 'decided')).toMatchObject({ id: action.id, decision: 'cancelled' });
    [me, them, out].forEach((s) => s.close());
  });

  // ---------------------------------------------------------------- ajustar

  it('ajustar: cancela a ação, manda o ajuste na mesma conversa e o bot refaz', async () => {
    const { company, turma, db } = await cenario();
    const bot = await botOf(company.id, 'treinamentos');
    const conversation = (await api().post(`/ai/bots/${bot.id}/conversations`).set(auth(company.id)).expect(201)).body;
    FakeProvider.script([
      () => ({ toolCalls: [{ name: 'publicar_turma', input: { turmaId: turma.id } }] }), () => ({ text: 'Preparei.' }),
      (req) => ({ text: req.messages.some((m: any) => m.role === 'user' && String(m.text ?? '').includes('Ajuste na ação')) ? 'Refazendo com o ajuste.' : 'sem ajuste' }),
    ]);
    const { runId } = (await api().post(`/ai/conversations/${conversation.id}/messages`).set(auth(company.id)).send({ text: 'publica' }).expect(201)).body;
    await waitRun(company.id, runId);
    const [action] = (await api().get('/ai/actions').set(auth(company.id)).expect(200)).body;

    await api().post(`/ai/actions/${action.id}/adjust`).set(auth(company.id)).send({ texto: '' }).expect(400);
    const other = await makeSeller(company.id);
    await api().post(`/ai/actions/${action.id}/adjust`).set(auth(company.id, ALL, other.id)).send({ texto: 'muda' }).expect(404);
    const out = (await api().post(`/ai/actions/${action.id}/adjust`).set(auth(company.id)).send({ texto: 'Publique só na semana que vem' }).expect(200)).body;
    expect(out.conversationId).toBe(conversation.id);
    await waitRun(company.id, out.runId);
    expect(await db.ai_PendingAction.findUniqueOrThrow({ where: { id: action.id } })).toMatchObject({ cancelledAt: expect.any(Date) });
    const last = await db.ai_Message.findFirstOrThrow({ where: { conversationId: conversation.id, role: 'assistant' }, orderBy: { id: 'desc' } });
    expect((last.content as any).text).toBe('Refazendo com o ajuste.');
    const asked = await db.ai_Message.findFirstOrThrow({ where: { conversationId: conversation.id, role: 'user', runId: out.runId } });
    expect((asked.content as any).page).toMatchObject({ label: 'Escritório', path: '/bots/escritorio' });
    // já resolvida
    await api().post(`/ai/actions/${action.id}/adjust`).set(auth(company.id)).send({ texto: 'de novo' }).expect(409);
  });

  // ---------------------------------------------------------------- roteador

  it('barra de pedidos: palavras escolhem o bot, só entre os liberados; em dúvida pergunta ao modelo', async () => {
    const { company } = await cenario();
    const route = (texto: string, perms = ALL) => api().post('/ai/route').set(auth(company.id, perms)).send({ texto });

    expect((await route('inscrever um aluno na turma de NR-35').expect(200)).body).toMatchObject({ key: 'treinamentos', persona: 'Lia', via: 'palavras' });
    expect((await route('escreve um post para o blog e o instagram').expect(200)).body).toMatchObject({ key: 'marketing', via: 'palavras' });
    // chamou pelo nome
    expect((await route('Otávio, me ajuda com uma coisa').expect(200)).body.key).not.toBe('financeiro'); // Otávio (financeiro) não está liberado
    expect((await route('Lia, me ajuda com uma coisa').expect(200)).body).toMatchObject({ key: 'treinamentos' });

    // nada claro: o modelo escolhe (só chaves liberadas valem)
    FakeProvider.script([() => ({ text: 'marketing | pediu divulgação' })]);
    expect((await route('preciso de uma ajuda rápida').expect(200)).body).toMatchObject({ key: 'marketing', via: 'modelo', reason: 'pediu divulgação' });
    expect(FakeProvider.requests[0].system).not.toContain('financeiro:');
    FakeProvider.script([() => ({ text: 'financeiro | contas' })]);
    expect((await route('preciso de uma ajuda rápida').expect(200)).body).toMatchObject({ key: 'gestao', via: 'padrao' });

    await route('').expect(400);
    await route('oi', ['list_classes']).expect(403);
  });

  // ---------------------------------------------------------------- presença

  it('presença: só a área (sem ids), some depois de 90 s, invisível e CNPJ', async () => {
    const { company, db } = await cenario();
    expect(areaOf('/comercial/propostas/42/editar?aba=itens')).toBe('/comercial/propostas/editar');
    expect(areaOf('/financeiro/receber/9f1c2b7e-1d2a-4f00-9b3a-1234567890ab')).toBe('/financeiro/receber');
    expect(areaOf('https://x.com/a')).toBeNull();

    const bia = await makeSeller(company.id, { name: 'Bia Souza' });
    const caio = await makeSeller(company.id, { name: 'Caio Lima' });
    await api().post('/ai/presence').set(auth(company.id, [], bia.id)).send({ path: '/comercial/propostas/42' }).expect(200);
    await api().post('/ai/presence').set(auth(company.id, [], caio.id)).send({ path: '/financeiro/pagar' }).expect(200);
    await api().post('/ai/presence').set(auth(company.id)).send({ path: '/bots/escritorio' }).expect(200);

    let list = (await api().get('/ai/presence').set(auth(company.id)).expect(200)).body;
    expect(list.people).toEqual([
      expect.objectContaining({ userId: bia.id, name: 'Bia', initials: 'BS', path: '/comercial/propostas', color: expect.stringMatching(/^#/) }),
      expect.objectContaining({ userId: caio.id, name: 'Caio', initials: 'CL', path: '/financeiro/pagar' }),
    ]);
    expect(JSON.stringify(list)).not.toContain('42');
    await api().get('/ai/presence').set(auth(company.id, ['list_classes'])).expect(403);

    // invisível: some e não volta com o próximo aviso
    await api().put('/ai/presence/visibility').set(auth(company.id, [], caio.id)).send({ hidden: true }).expect(200);
    await api().post('/ai/presence').set(auth(company.id, [], caio.id)).send({ path: '/financeiro/pagar' }).expect(200);
    list = (await api().get('/ai/presence').set(auth(company.id)).expect(200)).body;
    expect(list.people.map((p: any) => p.userId)).toEqual([bia.id]);
    expect((await api().get('/ai/presence').set(auth(company.id, ['usar_bots'], caio.id)).expect(200)).body.me.hidden).toBe(true);

    // usuário limitado a um CNPJ: só colegas desse CNPJ (ou de todos)
    const [a, b] = await Promise.all([
      db.company_Entity.create({ data: { companyId: company.id, cnpj: '11111111000191', corporateName: 'A', tradeName: 'A' } }),
      db.company_Entity.create({ data: { companyId: company.id, cnpj: '22222222000191', corporateName: 'B', tradeName: 'B' } }),
    ]);
    const dani = await makeSeller(company.id, { name: 'Dani', entityIds: [b.id] });
    await api().post('/ai/presence').set(auth(company.id, [], dani.id)).send({ path: '/rh' }).expect(200);
    await db.user.update({ where: { id: userId }, data: { entityIds: [a.id] } });
    list = (await api().get('/ai/presence').set(auth(company.id)).expect(200)).body;
    expect(list.people.map((p: any) => p.userId)).toEqual([bia.id]); // Bia vê todos; Dani é só do B

    // 90 s sem aviso: some
    const key = `presence:${company.id}`;
    await cache.client().hset(key, String(bia.id), JSON.stringify({ path: '/comercial', at: Date.now() - 91_000 }));
    list = (await api().get('/ai/presence').set(auth(company.id)).expect(200)).body;
    expect(list.people).toEqual([]);
  });

  // ---------------------------------------------------------------- recepção

  it('recepção: só quem espera resposta, primeiro nome e só nas conversas que a pessoa vê', async () => {
    const { company, db } = await cenario();
    const sector = await db.chat_Sector.create({ data: { companyId: company.id, key: 'comercial', name: 'Comercial' } });
    const channel = await db.chat_Channel.create({ data: { companyId: company.id, name: 'Comercial', sectorId: sector.id } });
    const other = await db.chat_Channel.create({ data: { companyId: company.id, name: 'Outro' } });
    const conv = async (ch: number, name: string, extra: Record<string, unknown>, hidden = false) => {
      const contact = await db.chat_Contact.create({ data: { companyId: company.id, channelId: ch, externalId: `${name}@s.whatsapp.net`, name, hidden } });
      return db.chat_Conversation.create({ data: { companyId: company.id, channelId: ch, contactId: contact.id, lastMessageAt: new Date(), sectorId: ch === channel.id ? sector.id : null, ...extra } });
    };
    const waiting = await conv(channel.id, 'Carlos Alberto Souza', { lastDirection: 'in', status: 'aberta' });
    await conv(channel.id, 'Respondido', { lastDirection: 'out', status: 'aberta' });
    await conv(channel.id, 'Resolvido', { lastDirection: 'in', status: 'resolvida' });
    await conv(channel.id, 'Oculto', { lastDirection: 'in' }, true);
    await conv(other.id, 'Marta Lima', { lastDirection: 'in', status: 'aguardando' });

    const all = (await api().get('/chat/visitors').set(auth(company.id, ['todas_conversas'])).expect(200)).body;
    expect(all.total).toBe(2);
    expect(all.visitors.map((v: any) => v.name).sort()).toEqual(['Carlos', 'Marta']);
    expect(JSON.stringify(all)).not.toContain('Souza');
    // só da equipe do setor Comercial (fila sem dono)
    await db.chat_SectorMember.create({ data: { sectorId: sector.id, userId } });
    const mine = (await api().get('/chat/visitors').set(auth(company.id, ['view_conversas'])).expect(200)).body;
    expect(mine.visitors.map((v: any) => v.conversationId)).toEqual([waiting.id]);
    await api().get('/chat/visitors').set(auth(company.id, ['usar_bots'])).expect(403);
  });

  // ---------------------------------------------------------------- confiança gradual

  it('confiança: lista bloqueada, regra faz sozinho dentro do limite do dia, sem valor pergunta, sugestão e auditoria', async () => {
    const { company, db } = await cenario();
    await setUserPermissions(userId, ALL);
    const gestao = await botOf(company.id, 'gestao');
    const ctx = { userId, companyId: company.id, permissions: ALL, origin: 'bots' as const, botId: gestao.id };
    const agendar = (nome: string) => catalog.call(ctx, 'agendar_tarefa', { nome, oQueFazer: 'Mande o resumo do dia para mim.', quando: 'diario', hora: '08:00' }, null);

    // lista bloqueada no código
    for (const name of ['emitir_nota_fiscal', 'enviar_proposta', 'fin_dar_baixa', 'fin_excluir_lancamentos', 'publicar_post_blog', 'publicar_turma', 'conversas_enviar_mensagem']) {
      expect(TRUST_BLOCKED.has(name)).toBe(true);
      expect(trustEligible(catalog.get(name))).toBe(false);
    }
    expect(trustEligible(catalog.get('agendar_tarefa'))).toBe(true);
    const treino = await botOf(company.id, 'treinamentos');
    await api().post('/ai/trust').set(auth(company.id)).send({ botId: treino.id, tool: 'publicar_turma' }).expect(400);
    await api().post('/ai/trust').set(auth(company.id)).send({ botId: gestao.id, tool: 'listar_turmas' }).expect(400);
    await api().post('/ai/trust').set(auth(company.id, ['usar_bots'])).send({ botId: gestao.id, tool: 'agendar_tarefa' }).expect(403);
    const options = (await api().get('/ai/trust/options').set(auth(company.id)).expect(200)).body;
    expect(options.find((o: any) => o.botId === gestao.id).tools.map((t: any) => t.name)).toContain('agendar_tarefa');
    expect(JSON.stringify(options)).not.toContain('publicar_turma');

    // sugestão: 5 aprovações seguidas sem cancelar
    for (let i = 0; i < 5; i++) {
      const out = await agendar(`Tarefa ${i}`);
      expect(out.status).toBe('pending');
      await api().post(`/ai/actions/${out.pendingActionId}/confirm`).set(auth(company.id)).expect(200);
    }
    const sixth = await agendar('Tarefa 5');
    let pending = (await api().get('/ai/actions').set(auth(company.id)).expect(200)).body;
    expect(pending.find((a: any) => a.id === sixth.pendingActionId)).toMatchObject({ trustSuggest: true, botId: gestao.id });
    // quem não pode configurar bots não recebe a sugestão
    pending = (await api().get('/ai/actions').set(auth(company.id, ['usar_bots', 'usar_bot_gestao'])).expect(200)).body;
    expect(pending.find((a: any) => a.id === sixth.pendingActionId).trustSuggest).toBe(false);

    // regra: até 2 por dia
    const rule = (await api().post('/ai/trust').set(auth(company.id)).send({ botId: gestao.id, tool: 'agendar_tarefa', maxPerDay: 2 }).expect(201)).body;
    const auto1 = await agendar('Sozinha 1');
    expect(auto1.status).toBe('ok');
    expect(JSON.parse(auto1.content).situacao).toBe('feito_sozinho_por_confianca');
    expect(await db.ai_Schedule.count({ where: { name: 'Sozinha 1' } })).toBe(1);
    expect((await agendar('Sozinha 2')).status).toBe('ok');
    expect((await agendar('Sozinha 3')).status).toBe('pending'); // passou do limite do dia
    // sem a sugestão quando já há regra
    pending = (await api().get('/ai/actions').set(auth(company.id)).expect(200)).body;
    expect(pending.every((a: any) => !a.trustSuggest)).toBe(true);

    // pelo MCP ou no atendimento de cliente, nunca sozinho
    expect((await catalog.call({ ...ctx, origin: 'mcp', botId: null }, 'agendar_tarefa', { nome: 'MCP', oQueFazer: 'Mande o resumo do dia.', quando: 'diario', assistente: 'gestao' }, null)).status).toBe('pending');

    // permissão retirada no banco: volta a pedir (relê, como o clique)
    await api().put(`/ai/trust/${rule.id}`).set(auth(company.id)).expect(404); // não existe edição: cria de novo
    await api().post('/ai/trust').set(auth(company.id)).send({ botId: gestao.id, tool: 'agendar_tarefa', maxPerDay: 10 }).expect(201);
    await setUserPermissions(userId, ALL.filter((p) => p !== 'agendar_bots'));
    expect((await agendar('Sem permissão')).status).toBe('pending');
    await setUserPermissions(userId, ALL);

    // valor máximo e ação sem valor: pergunta
    await api().post('/ai/trust').set(auth(company.id)).send({ botId: gestao.id, tool: 'agendar_tarefa', maxAmount: 100 }).expect(201);
    expect((await agendar('Sem valor')).status).toBe('pending');

    // lista, extrato do dia e auditoria
    const rules = (await api().get('/ai/trust').set(auth(company.id)).expect(200)).body;
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ botId: gestao.id, tool: 'agendar_tarefa', maxAmount: 100, maxPerDay: null, blocked: false });
    const today = (await api().get('/ai/trust/today').set(auth(company.id)).expect(200)).body;
    expect(today).toHaveLength(2);
    expect(today[0].summary).toContain('Sozinha 2');
    const audit = (await api().get('/ai/audit').set(auth(company.id)).query({ tool: 'agendar_tarefa', status: 'ok' }).expect(200)).body;
    expect(audit.rows.filter((r: any) => r.autoApproved)).toHaveLength(2);

    // desligar com um clique
    await api().delete(`/ai/trust/${rules[0].id}`).set(auth(company.id)).expect(200);
    expect((await api().get('/ai/trust').set(auth(company.id)).expect(200)).body).toEqual([]);
    await api().delete(`/ai/trust/${rules[0].id}`).set(auth(company.id)).expect(404);
  });
});
