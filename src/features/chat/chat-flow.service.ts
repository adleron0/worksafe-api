import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Chat_Channel, Chat_FlowSession, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ChatActor } from './chat-channels.service';
import { ChatBotService } from './chat-bot.service';
import { ChatClassifierService } from './chat-classifier.service';
import { ChatEventsService } from './chat-events.service';
import { ChatQueueService } from './chat-queue.service';
import { ChatSectorsService } from './chat-sectors.service';
import { ChatTicketsService } from './chat-tickets.service';
import { chatHooks } from './chat.hooks';
import {
  ConditionRule, FlowDoc, FlowState, Finish, StepCtx, StepOut, defaultDoc, inputFlow, problemsOf, sanitizeDoc, sectorsOf, startFlow,
} from './chat-flow.engine';

type Json = Record<string, any>;
interface SessionState extends FlowState { fresh?: boolean; fromMessageId?: number; reentry?: boolean }

const VIA_LABEL: Record<string, string> = { menu: 'menu', ia: 'IA', continuar: 'continuar', zero: 'pediu pessoa', tentativas: 'não entendeu', tempo: 'sem resposta', condicao: 'condição' };

/**
 * Trilhas de entrada (plano 02, fases B e D): cadastro (rascunho e versão
 * publicada), simulador e a execução quando o cliente escreve. A ordem passa
 * a ser: trilha → setor → bot do setor ou pessoa. Enquanto a conversa está na
 * trilha ela não tem setor (só a visão geral vê) e nenhum atendimento aberto.
 */
@Injectable()
export class ChatFlowService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatFlowService.name);
  /** espera antes de responder (junta mensagens seguidas); 0 nos testes */
  delayMs = 2500;
  private readonly running = new Set<Promise<unknown>>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sectors: ChatSectorsService,
    private readonly tickets: ChatTicketsService,
    private readonly queue: ChatQueueService,
    private readonly classifier: ChatClassifierService,
    private readonly events: ChatEventsService,
    private readonly bot: ChatBotService,
  ) {}

  onModuleInit() {
    chatHooks.afterInbound = (conversationId, messageId, opts) => this.afterInboundById(conversationId, messageId, opts);
    chatHooks.sectorEntered = (conversationId) => this.track(this.queue.entered(conversationId));
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.sweep().catch((error) => this.logger.warn(`Fila e trilhas: ${error?.message}`)), 60000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    chatHooks.afterInbound = null;
    chatHooks.sectorEntered = null;
  }

  /** A cada minuto: trilhas sem resposta, fila dos setores automáticos e alertas de espera. */
  async sweep() {
    await this.expire();
    await this.queue.distributePending();
    await this.queue.waitAlerts();
  }

  async idle() {
    while (this.running.size) await Promise.allSettled([...this.running]);
    await this.bot.idle();
  }

  private track<T>(work: Promise<T>) {
    const task = work.catch((error) => this.logger.warn(`Trilha: ${(error as Error).message}`)).finally(() => this.running.delete(task));
    this.running.add(task);
    return task;
  }

  // ---------------------------------------------------------------- cadastro

  private canEdit(actor: ChatActor) {
    if (!actor.permissions.includes('canais_conversas')) throw new ForbiddenException('Você não tem permissão para configurar as trilhas.');
  }

  private async load(companyId: number, id: number) {
    const flow = await this.prisma.chat_Flow.findFirst({ where: { id, companyId, inactiveAt: null } });
    if (!flow) throw new NotFoundException('Trilha não encontrada');
    return flow;
  }

  private async sectorIds(companyId: number) {
    return (await this.sectors.options(companyId)).map((s) => s.id);
  }

  async list(actor: ChatActor) {
    const flows = await this.prisma.chat_Flow.findMany({ where: { companyId: actor.companyId, inactiveAt: null }, orderBy: { id: 'asc' } });
    const channels = await this.prisma.chat_Channel.findMany({ where: { companyId: actor.companyId, active: true, entry: 'trilha', flowId: { in: flows.map((f) => f.id) } }, select: { id: true, name: true, flowId: true } });
    const since = new Date(Date.now() - 30 * 86400000);
    const sessions = flows.length ? await this.prisma.chat_FlowSession.groupBy({ by: ['flowId', 'via'], where: { flowId: { in: flows.map((f) => f.id) }, startedAt: { gte: since } }, _count: true }) : [];
    return flows.map((f) => {
      const mine = sessions.filter((s) => s.flowId === f.id);
      const total = mine.reduce((a, s) => a + s._count, 0);
      const alone = mine.filter((s) => ['menu', 'ia', 'continuar', 'condicao'].includes(String(s.via))).reduce((a, s) => a + s._count, 0);
      return {
        id: f.id, name: f.name, version: f.version, publishedAt: f.publishedAt, changed: !f.published || JSON.stringify(f.published) !== JSON.stringify(f.draft),
        channels: channels.filter((c) => c.flowId === f.id).map((c) => ({ id: c.id, name: c.name })),
        last30: { total, alone },
      };
    });
  }

  async get(actor: ChatActor, id: number) {
    const flow = await this.load(actor.companyId, id);
    const draft = sanitizeDoc(flow.draft);
    const channels = await this.prisma.chat_Channel.findMany({ where: { companyId: actor.companyId, active: true, entry: 'trilha', flowId: id }, select: { id: true, name: true } });
    return {
      id: flow.id, name: flow.name, version: flow.version, publishedAt: flow.publishedAt, draft,
      changed: !flow.published || JSON.stringify(flow.published) !== JSON.stringify(flow.draft),
      problems: problemsOf(draft, await this.sectorIds(actor.companyId)), channels,
    };
  }

  async create(actor: ChatActor, body: Json) {
    this.canEdit(actor);
    const name = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Atendimento geral';
    const sectors = await this.sectors.options(actor.companyId);
    const fallback = sectors.find((s) => s.key === 'recepcao') ?? sectors.find((s) => s.key === 'geral') ?? sectors[0];
    const flow = await this.prisma.chat_Flow.create({ data: { companyId: actor.companyId, name, draft: defaultDoc(sectors, fallback?.id ?? null) as any } });
    return this.get(actor, flow.id);
  }

  async update(actor: ChatActor, id: number, body: Json) {
    this.canEdit(actor);
    await this.load(actor.companyId, id);
    const data: Prisma.Chat_FlowUpdateInput = {};
    if (body.name !== undefined) {
      const name = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!name) throw new BadRequestException('Dê um nome para a trilha.');
      data.name = name;
    }
    if (body.draft !== undefined) data.draft = sanitizeDoc(body.draft) as any;
    await this.prisma.chat_Flow.update({ where: { id }, data });
    return this.get(actor, id);
  }

  /** O rascunho vira a versão que os números usam (só sem problemas). */
  async publish(actor: ChatActor, id: number) {
    this.canEdit(actor);
    const flow = await this.load(actor.companyId, id);
    const draft = sanitizeDoc(flow.draft);
    const problems = problemsOf(draft, await this.sectorIds(actor.companyId));
    if (problems.length) throw new BadRequestException({ message: `Antes de publicar: ${problems[0]}`, problems });
    await this.prisma.chat_Flow.update({ where: { id }, data: { draft: draft as any, published: draft as any, version: flow.version + 1, publishedAt: new Date(), publishedByUserId: actor.userId } });
    return this.get(actor, id);
  }

  async remove(actor: ChatActor, id: number) {
    this.canEdit(actor);
    await this.load(actor.companyId, id);
    const used = await this.prisma.chat_Channel.count({ where: { companyId: actor.companyId, active: true, entry: 'trilha', flowId: id } });
    if (used) throw new BadRequestException('Algum número usa esta trilha. Troque a entrada do número antes de remover.');
    await this.prisma.chat_Flow.update({ where: { id }, data: { inactiveAt: new Date() } });
    await this.prisma.chat_FlowSession.updateMany({ where: { flowId: id, status: 'ativa' }, data: { status: 'cancelada', endedAt: new Date() } });
    return { ok: true };
  }

  /** Trilha publicada e ativa da empresa (para o número escolher). */
  async assertPublished(companyId: number, id: unknown) {
    const flow = await this.prisma.chat_Flow.findFirst({ where: { id: Number(id) || 0, companyId, inactiveAt: null } });
    if (!flow) throw new BadRequestException('Trilha não encontrada.');
    if (!flow.published) throw new BadRequestException('Publique a trilha antes de usar num número.');
    return flow;
  }

  /** Setor em uso por alguma trilha (rascunho ou publicada): não pode ser removido. */
  async usesSector(companyId: number, sectorId: number) {
    const flows = await this.prisma.chat_Flow.findMany({ where: { companyId, inactiveAt: null }, select: { name: true, draft: true, published: true } });
    return flows.find((f) => sectorsOf(sanitizeDoc(f.draft)).includes(sectorId) || (f.published && sectorsOf(sanitizeDoc(f.published)).includes(sectorId)))?.name ?? null;
  }

  // ---------------------------------------------------------------- simulador

  /**
   * Testa a trilha na tela, sem WhatsApp e sem gravar nada. `assume` responde
   * as condições (cliente cadastrado, OS/proposta aberta, dentro do horário) e
   * liga o "cliente conhecido". A IA é a de verdade (custa pouco).
   */
  async simulate(actor: ChatActor, id: number, body: Json) {
    const flow = await this.load(actor.companyId, id);
    const doc = sanitizeDoc(body.source === 'published' && flow.published ? flow.published : flow.draft);
    const sectors = await this.sectors.options(actor.companyId);
    const assume = (body.assume ?? {}) as Record<string, boolean>;
    const company = await this.prisma.company.findUnique({ where: { id: actor.companyId }, select: { comercial_name: true } }).catch(() => null);
    const known = assume.conhecido === true;
    const ctx: StepCtx = {
      vars: { nome: 'Carlos Cliente', primeiro_nome: 'Carlos', empresa: company?.comercial_name ?? 'Empresa' },
      classify: (text, options) => this.classifier.classify(actor.companyId, text, options),
      check: async (rule) => assume[rule] === true,
      insideHours: typeof assume.horario === 'boolean' ? assume.horario : undefined,
      interactive: body.interactive === true,
      previous: known ? { userId: actor.userId, userName: 'Júlia', sectorId: sectors[0]?.id ?? null, sectorName: sectors[0]?.name ?? null } : null,
      sectorName: (sid) => sectors.find((s) => s.id === sid)?.name ?? null,
    };
    const state = body.state && typeof body.state === 'object' ? (body.state as FlowState) : null;
    const text = String(body.text ?? '').slice(0, 1000);
    const out = state ? await inputFlow(doc, state, text, ctx) : await startFlow(doc, ctx, text);
    const fallback = doc.settings.fallbackSectorId;
    return {
      texts: out.texts, interactive: out.interactive, state: out.state,
      finish: out.finish ? { ...out.finish, sectorName: sectors.find((s) => s.id === (out.finish!.sectorId ?? fallback))?.name ?? null } : null,
    };
  }

  // ---------------------------------------------------------------- execução

  /** Instagram: chega pelo gancho (o serviço do Instagram não conhece a trilha). */
  private async afterInboundById(conversationId: number, messageId: number, opts: { reopened: boolean; resolvedAt: Date | null }) {
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: conversationId }, include: { channel: true, contact: true } });
    if (!conversation) return;
    await this.afterInbound({ channel: conversation.channel, conversationId, messageId, reopened: opts.reopened, resolvedAt: opts.resolvedAt, optOut: conversation.contact.optOut });
  }

  /**
   * Cliente escreveu (mensagem já gravada). Na ordem: trilha (se o número usa
   * e a conversa está entrando agora) → atendimento na fila do setor
   * (distribuição, posição, horário) → bot. `closedReply` é a mensagem de fora
   * do horário do número (vale quando o setor não tem horário próprio).
   */
  async afterInbound(p: { channel: Chat_Channel; conversationId: number; messageId: number; reopened: boolean; resolvedAt: Date | null; optOut: boolean; closedReply?: () => Promise<void> }) {
    if (!p.optOut && (await this.claim(p))) return;
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: p.conversationId } });
    if (!conversation) return;
    if (p.reopened || !conversation.ticketId) {
      const sectorId = conversation.sectorId ?? p.channel.sectorId ?? (await this.sectors.fallback(conversation.companyId));
      if (sectorId !== conversation.sectorId) await this.prisma.chat_Conversation.update({ where: { id: conversation.id }, data: { sectorId } });
      await this.tickets.open({ ...conversation, sectorId }, p.reopened ? 'volta' : 'entrada', { sectorId, assignedUserId: conversation.assignedUserId });
      if (!p.optOut) await this.queue.entered(conversation.id);
      else await this.queue.entered(conversation.id, { silent: true });
    }
    if (p.optOut) return;
    const sectorHandled = await this.queue.closedReply(conversation.id);
    if (!sectorHandled && p.closedReply) await p.closedReply();
    this.bot.onInbound(conversation.id, p.messageId);
  }

  /** A trilha fica com a mensagem? (sessão ativa, ou conversa entrando por um número com trilha) */
  private async claim(p: { channel: Chat_Channel; conversationId: number; messageId: number; reopened: boolean; resolvedAt: Date | null }) {
    const active = await this.prisma.chat_FlowSession.findFirst({ where: { conversationId: p.conversationId, status: 'ativa' }, orderBy: { id: 'desc' } });
    if (active) {
      this.process(active.id, p.messageId);
      return true;
    }
    if (p.channel.entry !== 'trilha' || !p.channel.flowId) return false;
    const flow = await this.prisma.chat_Flow.findFirst({ where: { id: p.channel.flowId, companyId: p.channel.companyId, inactiveAt: null } });
    if (!flow?.published) return false;
    const doc = sanitizeDoc(flow.published);
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: p.conversationId } });
    if (!conversation) return false;
    let start = false;
    let reentry = false;
    if (p.reopened) {
      // voltou depois de um tempo sem falar: passa pela trilha; voltou logo: volta para o setor de antes
      const since = p.resolvedAt ? Date.now() - p.resolvedAt.getTime() : Infinity;
      start = since >= doc.settings.reentryHours * 3600000;
      reentry = start;
    } else if (!conversation.ticketId && !conversation.assignedUserId) {
      start = true;
    }
    if (!start) return false;
    const state: SessionState = { nodeId: doc.start, waiting: null, attempts: 0, data: {}, path: [], fresh: true, fromMessageId: p.messageId, reentry };
    const session = await this.prisma.chat_FlowSession.create({
      data: { companyId: conversation.companyId, flowId: flow.id, version: flow.version, conversationId: conversation.id, state: state as any, expiresAt: new Date(Date.now() + doc.settings.timeoutMin * 60000) },
    });
    // na trilha: sem setor, sem dono, sem bot e sem atendimento (só a visão geral vê)
    if (conversation.ticketId) await this.tickets.resolve(conversation, null);
    await this.prisma.chat_Conversation.update({ where: { id: conversation.id }, data: { sectorId: null, assignedUserId: null, botId: null, status: 'aberta' } });
    this.events.emit({ companyId: conversation.companyId, kind: 'conversation', channelId: conversation.channelId, conversationId: conversation.id });
    this.process(session.id, p.messageId);
    return true;
  }

  /** Responde a mensagem do cliente pela trilha (depois de juntar as mensagens seguidas). */
  process(sessionId: number, messageId: number) {
    return this.track((async () => {
      if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      const session = await this.prisma.chat_FlowSession.findUnique({ where: { id: sessionId } });
      if (!session || session.status !== 'ativa') return;
      const last = await this.prisma.chat_Message.findFirst({ where: { conversationId: session.conversationId, direction: { in: ['in', 'out'] } }, orderBy: { id: 'desc' }, select: { id: true, direction: true } });
      if (!last || last.id !== messageId || last.direction !== 'in') return; // chegou outra depois: ela responde junto
      await this.waitTranscript(messageId);
      const previous = session.lastInboundId;
      const took = await this.prisma.chat_FlowSession.updateMany({ where: { id: sessionId, status: 'ativa', OR: [{ lastInboundId: null }, { lastInboundId: { lt: messageId } }] }, data: { lastInboundId: messageId } });
      if (!took.count) return;
      await this.step(session, previous, messageId);
    })());
  }

  private async waitTranscript(messageId: number) {
    for (let i = 0; i < (this.delayMs ? 25 : 0); i++) {
      const row = await this.prisma.chat_Message.findUnique({ where: { id: messageId }, select: { type: true, media: true } });
      const media = (row?.media ?? {}) as { state?: string; transcriptState?: string | null };
      if (row?.type !== 'audio' || (media.state !== 'pending' && media.transcriptState !== 'pending')) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  /** O que o cliente disse desde a última resposta (texto ou transcrição do áudio). */
  private async said(conversationId: number, afterId: number | null, fromId: number | undefined, upTo: number) {
    const rows = await this.prisma.chat_Message.findMany({
      where: { conversationId, direction: 'in', id: { lte: upTo, ...(afterId ? { gt: afterId } : fromId ? { gte: fromId } : {}) } },
      orderBy: { id: 'asc' }, take: 10, select: { type: true, text: true, media: true },
    });
    return rows.map((r) => (r.type === 'audio' ? String((r.media as { transcript?: string } | null)?.transcript ?? '') : r.text)).filter(Boolean).join(' ').trim();
  }

  private async context(conversationId: number, companyId: number): Promise<{ ctx: StepCtx; channel: Chat_Channel } | null> {
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: conversationId }, include: { channel: true, contact: true } });
    if (!conversation) return null;
    const sectors = await this.sectors.options(companyId);
    const company = await this.prisma.company.findUnique({ where: { id: companyId }, select: { comercial_name: true } }).catch(() => null);
    const customer = conversation.contact.customerId ? await this.prisma.customer.findUnique({ where: { id: conversation.contact.customerId }, select: { name: true } }).catch(() => null) : null;
    const full = (conversation.contact.name || customer?.name || conversation.contact.pushName || '').replace(/^@/, '').trim();
    const ctx: StepCtx = {
      vars: { nome: full, primeiro_nome: full.split(/\s+/)[0] ?? '', empresa: company?.comercial_name ?? '' },
      classify: (text, options) => this.classifier.classify(companyId, text, options),
      check: (rule) => this.check(rule, conversation.contact.customerId),
      interactive: conversation.channel.provider === 'cloud',
      sectorName: (sid) => sectors.find((s) => s.id === sid)?.name ?? null,
    };
    return { ctx, channel: conversation.channel };
  }

  /** Condições da trilha que dependem do cadastro. */
  private async check(rule: ConditionRule, customerId: number | null) {
    if (!customerId) return false;
    if (rule === 'cliente') return true;
    if (rule === 'os_aberta') return (await this.prisma.service_Order.count({ where: { customerId, status: { in: ['a_liberar', 'a_mobilizar', 'agendada', 'em_execucao'] } } })) > 0;
    if (rule === 'proposta_aberta') return (await this.prisma.commercial_Proposal.count({ where: { customerId, status: { in: ['rascunho', 'enviada', 'visualizada'] } } })) > 0;
    return false;
  }

  /** Quem atendeu o cliente por último, há poucos dias (para "Continuar com fulano?"). */
  private async previousAgent(conversationId: number, days: number) {
    if (!days) return null;
    const ticket = await this.prisma.chat_Ticket.findFirst({
      where: { conversationId, assignedUserId: { not: null }, endedAt: { gte: new Date(Date.now() - days * 86400000) } },
      orderBy: { id: 'desc' },
    });
    if (!ticket?.assignedUserId) return null;
    const user = await this.prisma.user.findFirst({ where: { id: ticket.assignedUserId, active: true, inactiveAt: null }, select: { id: true, name: true } });
    if (!user) return null;
    const sector = ticket.sectorId ? await this.prisma.chat_Sector.findFirst({ where: { id: ticket.sectorId, inactiveAt: null } }) : null;
    return { userId: user.id, userName: user.name, sectorId: sector?.id ?? null, sectorName: sector?.name ?? null };
  }

  private async docOf(session: Chat_FlowSession) {
    const flow = await this.prisma.chat_Flow.findUnique({ where: { id: session.flowId } });
    return flow?.published && !flow.inactiveAt ? sanitizeDoc(flow.published) : null;
  }

  private async step(session: Chat_FlowSession, previousInbound: number | null, messageId: number) {
    const doc = await this.docOf(session);
    const base = await this.context(session.conversationId, session.companyId);
    if (!doc || !base) {
      await this.end(session, 'cancelada');
      return;
    }
    const state = session.state as unknown as SessionState;
    const text = await this.said(session.conversationId, previousInbound, state.fromMessageId, messageId);
    let out: StepOut;
    if (state.fresh) {
      base.ctx.previous = await this.previousAgent(session.conversationId, doc.settings.continueDays);
      out = await startFlow(doc, base.ctx, text);
    } else {
      if (state.waiting === 'continue') base.ctx.previous = await this.previousAgent(session.conversationId, doc.settings.continueDays);
      out = await inputFlow(doc, state, text, base.ctx);
    }
    const next: SessionState = { ...out.state, fresh: false, reentry: state.reentry };
    await this.prisma.chat_FlowSession.update({ where: { id: session.id }, data: { state: next as any, expiresAt: new Date(Date.now() + doc.settings.timeoutMin * 60000) } });
    if (out.finish) {
      await this.finish({ ...session, state: next as any }, doc, out.finish, out.texts, base.ctx.previous?.userId ?? null, messageId);
      return;
    }
    if (out.texts.length) {
      const interactive = out.interactive ? { ...out.interactive, body: [...out.texts.slice(0, -1), out.interactive.body].join('\n\n') } : null;
      await this.queue.sendAuto(session.conversationId, out.texts.join('\n\n'), { origin: 'trilha', interactive });
    }
  }

  /** A trilha acabou: a conversa entra na fila do setor (ou com a pessoa de antes, ou com o bot). */
  private async finish(session: Chat_FlowSession, doc: FlowDoc, finish: Finish, texts: string[], previousUserId: number | null, lastInboundId: number | null, silent = false) {
    const conversation = await this.prisma.chat_Conversation.findUnique({ where: { id: session.conversationId }, include: { channel: true } });
    if (!conversation) return;
    const state = session.state as unknown as SessionState;
    const outcome = finish.kind === 'end' ? 'encerrada' : finish.kind === 'continue' ? 'continuar' : finish.kind;
    const ended = await this.prisma.chat_FlowSession.updateMany({ where: { id: session.id, status: { in: ['ativa', 'expirada'] }, endedAt: null }, data: { status: silent ? 'expirada' : 'concluida', outcome, via: finish.via, endedAt: new Date() } });
    if (!ended.count) return;
    if (finish.kind === 'end') {
      if (texts.length) await this.queue.sendAuto(conversation.id, texts.join('\n\n'), { origin: 'trilha' });
      await this.prisma.chat_Conversation.update({ where: { id: conversation.id }, data: { status: 'resolvida', resolvedAt: new Date(), unread: 0 } });
      await this.note(conversation, finish.note);
      this.events.emit({ companyId: conversation.companyId, kind: 'conversation', channelId: conversation.channelId, conversationId: conversation.id });
      return;
    }
    const sectorId = finish.sectorId ?? doc.settings.fallbackSectorId ?? conversation.channel.sectorId ?? (await this.sectors.fallback(conversation.companyId));
    const sector = sectorId ? await this.prisma.chat_Sector.findFirst({ where: { id: sectorId, inactiveAt: null } }) : null;
    const assignedUserId = finish.kind === 'continue' && previousUserId ? previousUserId : null;
    const botId = finish.kind === 'bot' ? sector?.botId ?? null : null;
    await this.prisma.chat_FlowSession.update({ where: { id: session.id }, data: { sectorId: sector?.id ?? null } });
    await this.prisma.chat_Conversation.update({ where: { id: conversation.id }, data: { sectorId: sector?.id ?? null, assignedUserId, botId, status: 'aberta' } });
    const ticket = await this.tickets.open({ ...conversation, ticketId: null }, state.reentry ? 'volta' : 'entrada', { sectorId: sector?.id ?? null, assignedUserId });
    await this.prisma.chat_Ticket.update({ where: { id: ticket.id }, data: { via: finish.via } });
    await this.note(conversation, finish.note);
    const answers = Object.entries(state.data ?? {});
    if (answers.length) await this.note(conversation, `Respostas na trilha: ${answers.map(([k, v]) => `${k}: ${v}`).join(' · ')}`, 'text');
    await this.queue.entered(conversation.id, { prefix: texts, silent });
    this.events.emit({ companyId: conversation.companyId, kind: 'conversation', channelId: conversation.channelId, conversationId: conversation.id, assignedUserId });
    // bot do setor (ou o bot pedido pela trilha) responde o que o cliente já disse
    if (!silent && lastInboundId) this.bot.onInbound(conversation.id, lastInboundId);
  }

  private async end(session: Chat_FlowSession, status: 'cancelada' | 'expirada') {
    await this.prisma.chat_FlowSession.updateMany({ where: { id: session.id, status: 'ativa' }, data: { status, endedAt: new Date() } });
  }

  /**
   * Trilha sem resposta do cliente: vai para a fila de "quando a trilha não
   * resolver", sem mandar outra mensagem automática.
   */
  async expire(now = new Date()) {
    const stale = await this.prisma.chat_FlowSession.findMany({ where: { status: 'ativa', expiresAt: { lt: now } }, take: 100 });
    let moved = 0;
    for (const session of stale) {
      const claimed = await this.prisma.chat_FlowSession.updateMany({ where: { id: session.id, status: 'ativa' }, data: { status: 'expirada' } });
      if (!claimed.count) continue;
      const doc = await this.docOf(session);
      const fallback = doc?.settings.fallbackSectorId ?? null;
      const name = fallback ? (await this.prisma.chat_Sector.findUnique({ where: { id: fallback } }))?.name : null;
      const minutes = doc?.settings.timeoutMin ?? 30;
      await this.finish(session, doc ?? { start: '', nodes: {}, settings: { fallbackSectorId: null } as any }, { kind: 'recepcao', sectorId: fallback, via: 'tempo', note: `Sem resposta na trilha por ${minutes} min: foi para a fila${name ? ` de ${name}` : ''}` }, [], null, null, true);
      moved++;
    }
    return moved;
  }

  /** Uma pessoa assumiu (respondeu, transferiu): a trilha para. */
  async cancel(conversationId: number) {
    const done = await this.prisma.chat_FlowSession.updateMany({ where: { conversationId, status: 'ativa' }, data: { status: 'cancelada', endedAt: new Date() } });
    return done.count > 0;
  }

  private async note(conversation: { id: number; companyId: number; channelId: number }, text: string, type: 'event' | 'text' = 'event') {
    await this.prisma.chat_Message.create({ data: { companyId: conversation.companyId, channelId: conversation.channelId, conversationId: conversation.id, direction: 'note', type, text: text.slice(0, 2000), status: 'sent', origin: 'system' } });
    this.events.emit({ companyId: conversation.companyId, kind: 'message', channelId: conversation.channelId, conversationId: conversation.id });
  }

  /** Para a ficha: a conversa está na trilha? Em que ponto? */
  async sessionOf(conversationId: number) {
    const session = await this.prisma.chat_FlowSession.findFirst({ where: { conversationId, status: 'ativa' }, orderBy: { id: 'desc' } });
    if (!session) return null;
    const flow = await this.prisma.chat_Flow.findUnique({ where: { id: session.flowId }, select: { name: true } });
    return { id: session.id, flow: flow?.name ?? 'Trilha', startedAt: session.startedAt, expiresAt: session.expiresAt };
  }

  static viaLabel(via: string | null | undefined) {
    return via ? VIA_LABEL[via] ?? via : null;
  }
}
