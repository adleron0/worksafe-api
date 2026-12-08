import { ForbiddenException, Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { recordIncident } from '../engine/incidents';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import type { ChatToolDef } from '../providers/provider.types';
import { READ_TOOLS } from './read.tools';
import { ToolDeps } from './tool.deps';
import { ActionResult, ToolContext, ToolDefinition, ToolRefusal } from './tool.types';
import { WRITE_TOOLS } from './write.tools';
import { IMAGE_TOOLS } from './image.tools';
import { INSTAGRAM_TOOLS } from './instagram.tools';
import { FINANCE_TOOLS } from './finance.tools';
import { SCHEDULE_TOOLS } from './schedule.tools';
import { STATEMENT_TOOLS } from './statement.tools';
import { TEAM_TOOLS } from './team.tools';
import { MEMORY_TOOLS } from './memory.tools';
import { RDO_TOOLS } from './rdo.tools';
import { TRAINING_TOOLS } from './training.tools';
import { HR_TOOLS } from './hr.tools';
import { STOCK_TOOLS } from './stock.tools';
import { TRAINING_EXTRA_TOOLS } from './training-extra.tools';
import { WORKS_TOOLS } from './works.tools';
import { NFSE_TOOLS } from './nfse.tools';
import { TAX_TOOLS } from './tax.tools';
import { CHAT_MCP_TOOLS, CHAT_TOOLS } from './chat.tools';
import { WEB_TOOLS } from './web.tools';
import { CONVERSAS_TOOLS, PUBLIC_TOOLS } from './public.tools';
import { currentPermissions } from './current-permissions';
import { AiEventsService } from '../engine/ai-events.service';
import { TRUST_SUGGEST_AFTER, trustEligible } from './trust';

/** Início do dia no horário de Brasília (o limite por dia da confiança). */
const dayStartBr = () => new Date(`${new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10)}T03:00:00.000Z`);

/** Resultado de uma chamada, como volta para o modelo. */
export interface ToolOutcome {
  status: 'ok' | 'refused' | 'denied' | 'error' | 'pending';
  /** O que vai para o modelo (JSON em texto, já resumido). */
  content: string;
  isError: boolean;
  /** Para a tela: ação pendente criada. */
  pendingActionId?: number;
  toolCallId: number;
}

const MAX_RESULT_CHARS = 14000;
const PENDING_MINUTES = 30;

/** Campos que nunca vão para o modelo, em qualquer ferramenta. */
const SENSITIVE_KEYS = /^(cpf|rg|password|senha|sellerConfig|bankAccount|token|apiKey|pix(Number)?|cnh)$/i;

function mask(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => mask(item, depth + 1));
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      out[key] = SENSITIVE_KEYS.test(key) ? '***' : mask(item, depth + 1);
    }
    return out;
  }
  if (typeof value === 'bigint') return Number(value);
  return value;
}

function compact(value: unknown): string {
  const json = JSON.stringify(mask(value));
  if (json.length <= MAX_RESULT_CHARS) return json;
  return `${json.slice(0, MAX_RESULT_CHARS)}… [resultado cortado: peça um filtro mais específico]`;
}

/**
 * Catálogo único de ferramentas: serve à área de Bots e ao MCP. Aqui ficam as
 * três garantias que valem para qualquer cliente: permissão da pessoa,
 * auditoria de toda chamada e ação sensível só com confirmação.
 */
@Injectable()
export class ToolCatalogService {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(private readonly prisma: PrismaService, private readonly deps: ToolDeps, private readonly events: AiEventsService) {
    for (const tool of [...READ_TOOLS, ...WRITE_TOOLS, ...IMAGE_TOOLS, ...INSTAGRAM_TOOLS, ...FINANCE_TOOLS, ...STATEMENT_TOOLS, ...SCHEDULE_TOOLS, ...RDO_TOOLS, ...TRAINING_TOOLS, ...HR_TOOLS, ...STOCK_TOOLS, ...TRAINING_EXTRA_TOOLS, ...WORKS_TOOLS, ...NFSE_TOOLS, ...TAX_TOOLS, ...WEB_TOOLS, ...TEAM_TOOLS, ...MEMORY_TOOLS, ...CHAT_TOOLS, ...CHAT_MCP_TOOLS, ...PUBLIC_TOOLS]) this.tools.set(tool.name, tool);
  }

  all(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  allowed(tool: ToolDefinition, permissions: string[]): boolean {
    return tool.permissions.every((permission) => permissions.includes(permission))
      && (!tool.anyPermissions?.length || tool.anyPermissions.some((permission) => permissions.includes(permission)));
  }

  /** As ferramentas que a pessoa pode usar, dentro de uma lista (a do bot). O modelo nem vê as outras. */
  visible(names: string[] | null, permissions: string[], origin?: ToolContext['origin']): ToolDefinition[] {
    // sem lista = MCP: as ferramentas só da área de Bots ficam de fora
    const list = names ? names.map((name) => this.tools.get(name)).filter((tool): tool is ToolDefinition => !!tool) : this.all().filter((tool) => !tool.botsOnly);
    // atendimento de cliente de fora: só a lista fechada, seja qual for a lista do bot
    return list.filter((tool) => (origin !== 'conversas' || CONVERSAS_TOOLS.includes(tool.name)) && this.allowed(tool, permissions));
  }

  definitions(tools: ToolDefinition[]): ChatToolDef[] {
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.risk !== 'sensitive' ? tool.description
        : tool.autoMode ? `${tool.description} [Conforme a configuração da empresa, sai direto (modo automático) ou vira um cartão de confirmação: o resultado diz qual.]`
          : `${tool.description} [Ação com confirmação: a ferramenta só prepara; a pessoa confirma no cartão.]`,
      inputSchema: tool.inputSchema,
    }));
  }

  /** Executa uma chamada do modelo, com auditoria. Nunca lança: o erro volta como resultado. */
  async call(ctx: ToolContext, name: string, input: Record<string, unknown>, allowedNames: string[] | null): Promise<ToolOutcome> {
    const started = Date.now();
    const tool = this.tools.get(name);
    const safeInput = (input && typeof input === 'object' ? input : {}) as Record<string, any>;
    const audit = async (status: ToolOutcome['status'], summary: string) =>
      this.prisma.ai_ToolCall.create({
        data: {
          companyId: ctx.companyId, userId: ctx.userId, origin: ctx.origin, botId: ctx.botId ?? null, runId: ctx.runId ?? null, mcpTokenId: ctx.mcpTokenId ?? null,
          tool: name.slice(0, 80), input: mask(safeInput) as Prisma.InputJsonValue, outputSummary: summary.slice(0, 1000), status, durationMs: Date.now() - started,
        },
      });
    // por trás dos panos: o que deu errado vai para a fila do time técnico (Ai_Incident)
    const incident = (kind: 'tool_error' | 'tool_refused' | 'tool_denied' | 'tool_unknown', message: string, extra: Record<string, unknown> = {}) =>
      recordIncident(this.prisma, {
        companyId: ctx.companyId, userId: ctx.userId, botId: ctx.botId ?? null, runId: ctx.runId ?? null, conversationId: ctx.conversationId ?? null,
        origin: ctx.origin, kind, tool: name, message, details: { input: mask(safeInput), ...extra },
      });

    if (!tool || (allowedNames && !allowedNames.includes(name)) || (ctx.origin === 'conversas' && !CONVERSAS_TOOLS.includes(name))) {
      const row = await audit('denied', 'Ferramenta fora da lista deste bot');
      await incident('tool_unknown', tool ? 'Ferramenta fora da lista deste bot ou desta origem' : 'Ferramenta que não existe no catálogo');
      return { status: 'denied', content: JSON.stringify({ erro: `A ferramenta "${name}" não existe para este bot.` }), isError: true, toolCallId: row.id };
    }
    if (!this.allowed(tool, ctx.permissions)) {
      const missing = `Sem permissão: ${[...tool.permissions, ...(tool.anyPermissions?.length ? [`uma de ${tool.anyPermissions.join('/')}`] : [])].join(', ')}`;
      const row = await audit('denied', missing);
      await incident('tool_denied', missing);
      return { status: 'denied', content: JSON.stringify({ erro: 'A pessoa não tem permissão para isso. Diga que ela precisa pedir a permissão ao administrador.' }), isError: true, toolCallId: row.id };
    }

    try {
      if (tool.risk === 'sensitive') {
        const prepared = await tool.prepare!(ctx, safeInput, this.deps);
        if (tool.autoMode && prepared.auto) {
          // modo automático configurado pela empresa: executa já, sem cartão
          const result = await tool.execute!(ctx, prepared.payload as Record<string, any>, this.deps);
          const content = compact({ situacao: 'feito_automaticamente', resumo: prepared.summary, resultado: result.message, link: result.link ?? null, dados: result.data ?? null });
          const row = await audit('ok', `[automático] ${prepared.summary} → ${result.message}`);
          return { status: 'ok', content, isError: false, toolCallId: row.id };
        }
        // confiança gradual: a empresa deixou este bot fazer isto sozinho, dentro do limite
        const trusted = await this.trusted(ctx, tool, prepared);
        if (trusted) return trusted;
        const row = await audit('pending', prepared.summary);
        const pending = await this.prisma.ai_PendingAction.create({
          data: {
            companyId: ctx.companyId, userId: ctx.userId, toolCallId: row.id, conversationId: ctx.conversationId ?? null, tool: tool.name,
            payload: prepared.payload as Prisma.InputJsonValue, summary: prepared.summary.slice(0, 1000), details: (prepared.details ?? []) as Prisma.InputJsonValue,
            // tarefa agendada roda sem ninguém olhando: a confirmação vale 24 horas
            expiresAt: new Date(Date.now() + (ctx.origin === 'schedule' ? 24 * 60 : PENDING_MINUTES) * 60000),
          },
        });
        this.events.emit({ type: 'action', companyId: ctx.companyId, userId: ctx.userId, botId: ctx.botId ?? null, id: pending.id, phase: 'created' });
        return {
          status: 'pending', isError: false, toolCallId: row.id, pendingActionId: pending.id,
          content: JSON.stringify({
            situacao: 'aguardando_confirmacao', acaoPendenteId: pending.id, resumo: prepared.summary,
            instrucao: ctx.origin === 'mcp'
              ? 'Nada foi feito ainda. Diga à pessoa para confirmar em Bots → Ações pendentes, no sistema WorkSafe (vale por 30 minutos).'
              : 'Nada foi feito ainda. A pessoa vê um cartão com Confirmar/Cancelar logo abaixo da sua resposta: diga isso em uma frase e não afirme que a ação foi feita.',
          }),
        };
      }
      const result = await tool.run!(ctx, safeInput, this.deps);
      const content = compact(result);
      const row = await audit('ok', content.slice(0, 300));
      return { status: 'ok', content, isError: false, toolCallId: row.id };
    } catch (error) {
      if (error instanceof ToolRefusal) {
        const row = await audit('refused', error.message);
        await incident('tool_refused', error.message);
        return { status: 'refused', content: JSON.stringify({ recusado: error.message }), isError: true, toolCallId: row.id };
      }
      console.error(`[ai] ferramenta ${name} falhou`, error);
      const row = await audit('error', String((error as Error)?.message ?? error));
      await incident('tool_error', String((error as Error)?.message ?? error), { stack: String((error as Error)?.stack ?? '').slice(0, 1500) });
      return { status: 'error', content: JSON.stringify({ erro: 'Falha interna ao executar. Não tente de novo; avise a pessoa.' }), isError: true, toolCallId: row.id };
    }
  }

  // ---------------------------------------------------------------- ações pendentes

  async pending(ctx: { userId: number; companyId: number; permissions?: string[] }, conversationId?: number) {
    const rows = await this.prisma.ai_PendingAction.findMany({
      where: { companyId: ctx.companyId, userId: ctx.userId, ...(conversationId ? { conversationId } : { confirmedAt: null, cancelledAt: null, expiresAt: { gt: new Date() } }) },
      orderBy: { id: 'desc' }, take: 50,
      include: { toolCall: { select: { botId: true } } },
    });
    const suggest = ctx.permissions?.includes('update_bots') ? await this.trustSuggestions(ctx.companyId, rows) : new Set<string>();
    // botId: quem preparou (o escritório põe o papel na mão do bot certo)
    return rows.map((row) => {
      const botId = row.toolCall?.botId ?? null;
      return { ...this.presentPending(row), botId, trustSuggest: suggest.has(`${botId}:${row.tool}`) };
    });
  }

  // ---------------------------------------------------------------- confiança gradual

  /**
   * Regra de confiança que libera esta chamada, se houver: só para bot (não
   * MCP), nunca no atendimento de cliente, só ferramenta elegível, dentro do
   * valor (sem valor informado, pergunta) e do limite do dia.
   */
  private async ruleFor(ctx: ToolContext, tool: ToolDefinition, prepared: { amount?: number }) {
    if (!ctx.botId || ctx.origin === 'conversas' || ctx.origin === 'mcp' || ctx.delegated || !trustEligible(tool)) return null;
    const rule = await this.prisma.ai_TrustRule.findFirst({ where: { companyId: ctx.companyId, botId: ctx.botId, tool: tool.name, mode: 'auto', inactiveAt: null }, orderBy: { id: 'desc' } });
    if (!rule) return null;
    if (rule.maxAmount !== null) {
      if (typeof prepared.amount !== 'number' || !Number.isFinite(prepared.amount) || prepared.amount > Number(rule.maxAmount)) return null;
    }
    if (rule.maxPerDay !== null) {
      const today = await this.prisma.ai_ToolCall.count({ where: { companyId: ctx.companyId, trustRuleId: rule.id, autoApproved: true, createdAt: { gte: dayStartBr() } } });
      if (today >= rule.maxPerDay) return null;
    }
    return rule;
  }

  /** Executa sozinho pela regra, relendo as permissões do banco (como o clique). Sem regra que valha: null (vira cartão). */
  private async trusted(ctx: ToolContext, tool: ToolDefinition, prepared: { summary: string; payload: Record<string, unknown>; amount?: number }): Promise<ToolOutcome | null> {
    const rule = await this.ruleFor(ctx, tool, prepared);
    if (!rule) return null;
    const permissions = await currentPermissions(this.prisma, ctx.userId, ctx.companyId);
    if (!permissions || !this.allowed(tool, permissions)) return null;
    const started = Date.now();
    const result = await tool.execute!({ ...ctx, permissions }, prepared.payload as Record<string, any>, this.deps);
    const row = await this.prisma.ai_ToolCall.create({
      data: {
        companyId: ctx.companyId, userId: ctx.userId, origin: ctx.origin, botId: ctx.botId ?? null, runId: ctx.runId ?? null,
        tool: tool.name, input: mask(prepared.payload) as Prisma.InputJsonValue, outputSummary: `[sozinho] ${prepared.summary} → ${result.message}`.slice(0, 1000),
        status: 'ok', durationMs: Date.now() - started, autoApproved: true, trustRuleId: rule.id,
      },
    });
    this.events.emit({ type: 'action', companyId: ctx.companyId, userId: ctx.userId, botId: ctx.botId ?? null, id: null, phase: 'auto', summary: prepared.summary.slice(0, 200) });
    return {
      status: 'ok', isError: false, toolCallId: row.id,
      content: compact({ situacao: 'feito_sozinho_por_confianca', resumo: prepared.summary, resultado: result.message, link: result.link ?? null, dados: result.data ?? null, instrucao: 'A empresa deixou você fazer isto sozinho. Diga em uma frase o que foi feito.' }),
    };
  }

  /**
   * "Deixar fazer sozinho?": ferramenta elegível, sem regra ativa, cujas últimas
   * TRUST_SUGGEST_AFTER decisões (da empresa, com este bot) foram todas
   * confirmações que deram certo.
   */
  private async trustSuggestions(companyId: number, rows: { tool: string; toolCall: { botId: number | null } | null }[]) {
    const out = new Set<string>();
    const pairs = new Map<string, { tool: string; botId: number }>();
    for (const row of rows) {
      const botId = row.toolCall?.botId;
      if (botId && trustEligible(this.tools.get(row.tool))) pairs.set(`${botId}:${row.tool}`, { tool: row.tool, botId });
    }
    for (const [key, { tool, botId }] of pairs) {
      const rule = await this.prisma.ai_TrustRule.findFirst({ where: { companyId, botId, tool, inactiveAt: null }, select: { id: true } });
      if (rule) continue;
      const decided = await this.prisma.ai_PendingAction.findMany({
        where: { companyId, tool, toolCall: { botId }, OR: [{ confirmedAt: { not: null } }, { cancelledAt: { not: null } }] },
        orderBy: { id: 'desc' }, take: TRUST_SUGGEST_AFTER, select: { confirmedAt: true, cancelledAt: true, error: true },
      });
      if (decided.length === TRUST_SUGGEST_AFTER && decided.every((d) => d.confirmedAt && !d.cancelledAt && !d.error)) out.add(key);
    }
    return out;
  }

  presentPending(row: { id: number; tool: string; summary: string; details: Prisma.JsonValue; expiresAt: Date; confirmedAt: Date | null; cancelledAt: Date | null; result: Prisma.JsonValue; error: string | null; conversationId: number | null; createdAt: Date }) {
    const now = new Date();
    const status = row.confirmedAt ? (row.error ? 'falhou' : 'confirmada') : row.cancelledAt ? 'cancelada' : row.expiresAt <= now ? 'expirada' : 'pendente';
    return {
      id: row.id, tool: row.tool, title: this.tools.get(row.tool)?.title ?? row.tool, summary: row.summary, details: row.details ?? [], status,
      expiresAt: row.expiresAt, result: row.result ?? null, error: row.error, conversationId: row.conversationId, createdAt: row.createdAt,
    };
  }

  /**
   * O clique da pessoa. Confere dono, validade e a permissão ATUAL — relida do
   * banco, não do JWT (que guarda as do login): permissão retirada vale na
   * hora. Executa e registra. O modelo não tem rota para isto.
   */
  async confirm(actor: { userId: number; companyId: number; permissions?: string[] }, id: number): Promise<{ action: ReturnType<ToolCatalogService['presentPending']>; result: ActionResult | null }> {
    const row = await this.prisma.ai_PendingAction.findFirst({ where: { id, companyId: actor.companyId, userId: actor.userId } });
    if (!row) throw new NotFoundException('Ação não encontrada');
    if (row.confirmedAt || row.cancelledAt) throw new ConflictException('Esta ação já foi resolvida');
    if (row.expiresAt <= new Date()) throw new ConflictException('A ação expirou: peça de novo ao bot');
    const tool = this.tools.get(row.tool);
    if (!tool?.execute) throw new NotFoundException('Ação desconhecida');
    const permissions = await currentPermissions(this.prisma, actor.userId, actor.companyId);
    if (!permissions) throw new ForbiddenException('Seu usuário não está mais ativo');
    const ctx = { userId: actor.userId, companyId: actor.companyId, permissions };
    if (!this.allowed(tool, ctx.permissions)) throw new ForbiddenException('Você não tem mais permissão para esta ação');
    // marca antes de executar: dois cliques não executam duas vezes
    const claimed = await this.prisma.ai_PendingAction.updateMany({ where: { id, confirmedAt: null, cancelledAt: null }, data: { confirmedAt: new Date() } });
    if (!claimed.count) throw new ConflictException('Esta ação já foi resolvida');
    const toolCall = await this.prisma.ai_ToolCall.findUnique({ where: { id: row.toolCallId } });
    const toolCtx: ToolContext = { userId: ctx.userId, companyId: ctx.companyId, permissions: ctx.permissions, origin: (toolCall?.origin as ToolContext['origin']) ?? 'bots', botId: toolCall?.botId, conversationId: row.conversationId };
    const started = Date.now();
    try {
      const result = await tool.execute(toolCtx, row.payload as Record<string, any>, this.deps);
      const updated = await this.prisma.ai_PendingAction.update({ where: { id }, data: { result: mask(result) as Prisma.InputJsonValue } });
      this.events.emit({ type: 'action', companyId: ctx.companyId, userId: ctx.userId, botId: toolCall?.botId ?? null, id, phase: 'decided', decision: 'confirmed' });
      await this.prisma.ai_ToolCall.create({ data: { companyId: ctx.companyId, userId: ctx.userId, origin: toolCtx.origin, botId: toolCall?.botId ?? null, tool: row.tool, input: { confirmacao: id } as Prisma.InputJsonValue, outputSummary: result.message.slice(0, 1000), status: 'ok', durationMs: Date.now() - started } });
      return { action: this.presentPending(updated), result };
    } catch (error) {
      const message = error instanceof ToolRefusal ? error.message : 'Falha ao executar a ação';
      if (!(error instanceof ToolRefusal)) console.error(`[ai] confirmação ${id} falhou`, error);
      await recordIncident(this.prisma, {
        companyId: ctx.companyId, userId: ctx.userId, botId: toolCall?.botId ?? null, runId: toolCall?.runId ?? null, conversationId: row.conversationId, origin: toolCtx.origin,
        kind: 'confirm_error', tool: row.tool, message: String((error as Error)?.message ?? error),
        details: { pendingActionId: id, refused: error instanceof ToolRefusal, stack: error instanceof ToolRefusal ? undefined : String((error as Error)?.stack ?? '').slice(0, 1500) },
      });
      const updated = await this.prisma.ai_PendingAction.update({ where: { id }, data: { error: message.slice(0, 1000) } });
      this.events.emit({ type: 'action', companyId: ctx.companyId, userId: ctx.userId, botId: toolCall?.botId ?? null, id, phase: 'decided', decision: 'failed' });
      await this.prisma.ai_ToolCall.create({ data: { companyId: ctx.companyId, userId: ctx.userId, origin: toolCtx.origin, botId: toolCall?.botId ?? null, tool: row.tool, input: { confirmacao: id } as Prisma.InputJsonValue, outputSummary: message.slice(0, 1000), status: error instanceof ToolRefusal ? 'refused' : 'error', durationMs: Date.now() - started } });
      return { action: this.presentPending(updated), result: null };
    }
  }

  async cancel(ctx: { userId: number; companyId: number }, id: number) {
    const row = await this.prisma.ai_PendingAction.findFirst({ where: { id, companyId: ctx.companyId, userId: ctx.userId } });
    if (!row) throw new NotFoundException('Ação não encontrada');
    if (row.confirmedAt || row.cancelledAt) throw new ConflictException('Esta ação já foi resolvida');
    const updated = await this.prisma.ai_PendingAction.update({ where: { id }, data: { cancelledAt: new Date() }, include: { toolCall: { select: { botId: true } } } });
    this.events.emit({ type: 'action', companyId: ctx.companyId, userId: ctx.userId, botId: updated.toolCall?.botId ?? null, id, phase: 'decided', decision: 'cancelled' });
    return this.presentPending(updated);
  }
}
