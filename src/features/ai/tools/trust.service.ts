import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { ToolCatalogService } from './tool-catalog.service';
import { trustEligible } from './trust';

const dayStartBr = () => new Date(`${new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10)}T03:00:00.000Z`);

/**
 * Regras de confiança gradual (tela "Confiança" dos bots, com update_bots) e o
 * extrato do que os bots fizeram sozinhos hoje (Sua sala, no escritório).
 */
@Injectable()
export class TrustService {
  constructor(private readonly prisma: PrismaService, private readonly catalog: ToolCatalogService) {}

  private title(tool: string) {
    return this.catalog.get(tool)?.title ?? tool;
  }

  async list(companyId: number) {
    const [rules, bots] = await Promise.all([
      this.prisma.ai_TrustRule.findMany({ where: { companyId, inactiveAt: null }, orderBy: { id: 'desc' } }),
      this.prisma.ai_Bot.findMany({ where: { companyId, inactiveAt: null }, select: { id: true, persona: true, name: true, avatar: true, key: true } }),
    ]);
    const byId = new Map(bots.map((bot) => [bot.id, bot]));
    const today = rules.length
      ? await this.prisma.ai_ToolCall.groupBy({ by: ['trustRuleId'], where: { companyId, autoApproved: true, trustRuleId: { in: rules.map((r) => r.id) }, createdAt: { gte: dayStartBr() } }, _count: { _all: true } })
      : [];
    const used = new Map(today.map((row) => [row.trustRuleId, row._count._all]));
    return rules
      .filter((rule) => byId.has(rule.botId))
      .map((rule) => {
        const bot = byId.get(rule.botId)!;
        return {
          id: rule.id, botId: rule.botId, persona: bot.persona ?? bot.name, avatar: bot.avatar ?? bot.key, tool: rule.tool, title: this.title(rule.tool),
          maxAmount: rule.maxAmount === null ? null : Number(rule.maxAmount), maxPerDay: rule.maxPerDay, usedToday: used.get(rule.id) ?? 0, createdAt: rule.createdAt,
          // regra antiga de uma ação que entrou na lista bloqueada: não vale mais
          blocked: !trustEligible(this.catalog.get(rule.tool)),
        };
      });
  }

  /** Por bot, as ações que podem virar regra (sensíveis da lista dele, fora da lista bloqueada). */
  async options(companyId: number) {
    const bots = await this.prisma.ai_Bot.findMany({ where: { companyId, inactiveAt: null, active: true }, orderBy: { id: 'asc' } });
    return bots
      .map((bot) => ({
        botId: bot.id, persona: bot.persona ?? bot.name, avatar: bot.avatar ?? bot.key,
        tools: ((bot.tools as string[]) ?? []).filter((name) => trustEligible(this.catalog.get(name))).map((name) => ({ name, title: this.title(name) })),
      }))
      .filter((bot) => bot.tools.length);
  }

  async create(actor: { userId: number; companyId: number }, body: Record<string, unknown>) {
    const botId = Number(body?.botId);
    const tool = String(body?.tool ?? '');
    const bot = await this.prisma.ai_Bot.findFirst({ where: { id: botId, companyId: actor.companyId, inactiveAt: null } });
    if (!bot) throw new NotFoundException('Bot não encontrado');
    if (!((bot.tools as string[]) ?? []).includes(tool)) throw new BadRequestException('Esta ação não é deste bot');
    if (!trustEligible(this.catalog.get(tool))) throw new BadRequestException('Esta ação sempre pede a sua confirmação (fala com cliente, mexe em dinheiro, publica ou emite documento)');
    const amount = body?.maxAmount === null || body?.maxAmount === undefined || body?.maxAmount === '' ? null : Number(body.maxAmount);
    if (amount !== null && (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000)) throw new BadRequestException('Valor máximo inválido');
    const perDay = body?.maxPerDay === null || body?.maxPerDay === undefined || body?.maxPerDay === '' ? null : Number(body.maxPerDay);
    if (perDay !== null && (!Number.isInteger(perDay) || perDay < 1 || perDay > 500)) throw new BadRequestException('Limite por dia inválido (1 a 500)');
    // uma regra por bot e ação: a nova substitui a anterior
    await this.prisma.ai_TrustRule.updateMany({ where: { companyId: actor.companyId, botId, tool, inactiveAt: null }, data: { inactiveAt: new Date() } });
    const rule = await this.prisma.ai_TrustRule.create({ data: { companyId: actor.companyId, botId, tool, mode: 'auto', maxAmount: amount, maxPerDay: perDay, createdById: actor.userId } });
    return { id: rule.id };
  }

  async remove(companyId: number, id: number) {
    const done = await this.prisma.ai_TrustRule.updateMany({ where: { id, companyId, inactiveAt: null }, data: { inactiveAt: new Date() } });
    if (!done.count) throw new NotFoundException('Regra não encontrada');
    return { ok: true };
  }

  /** O que os bots fizeram sozinhos hoje, a seu pedido (extrato da Sua sala). */
  async today(actor: { userId: number; companyId: number }) {
    const rows = await this.prisma.ai_ToolCall.findMany({
      where: { companyId: actor.companyId, userId: actor.userId, autoApproved: true, createdAt: { gte: dayStartBr() } },
      orderBy: { id: 'desc' }, take: 50, select: { id: true, createdAt: true, botId: true, tool: true, outputSummary: true },
    });
    return rows.map((row) => ({ id: row.id, at: row.createdAt, botId: row.botId, tool: row.tool, title: this.title(row.tool), summary: (row.outputSummary ?? '').replace(/^\[sozinho\]\s*/, '') }));
  }
}
