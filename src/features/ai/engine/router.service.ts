import { BadRequestException, Injectable } from '@nestjs/common';
import { Ai_Bot } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { BotActor, BotService } from '../bots/bot.service';
import { ProviderRegistry } from '../providers/provider.registry';
import { UsageService } from './usage.service';

/**
 * Barra de pedidos do escritório: para qual bot vai a frase?
 *
 * Primeiro por palavras (áreas dos bots padrão e nome/cargo/descrição dos
 * criados). Se ficar em dúvida, pergunta ao modelo econômico, sempre escolhendo
 * só entre os bots que a pessoa pode usar. Sem chave, sem teto ou se o modelo
 * falhar, fica com o melhor palpite das palavras (a tela mostra "→ Fulano" e
 * deixa trocar antes de enviar).
 */

const KEYWORDS: Record<string, string[]> = {
  gestao: ['resumo', 'dashboard', 'painel', 'meta', 'metas', 'indicador', 'indicadores', 'desempenho', 'visao geral', 'semana', 'mes', 'relatorio geral', 'equipe', 'empresa'],
  comercial: ['proposta', 'propostas', 'cliente', 'clientes', 'orcamento', 'orcamentos', 'negociacao', 'venda', 'vendas', 'lead', 'leads', 'contrato', 'contratos', 'comercial', 'desconto', 'cotacao', 'conversa', 'whatsapp'],
  financeiro: ['financeiro', 'pagar', 'receber', 'conta', 'contas', 'boleto', 'despesa', 'despesas', 'receita', 'caixa', 'fluxo', 'dre', 'extrato', 'banco', 'faturar', 'faturamento', 'cobranca', 'pagamento', 'lancamento'],
  fiscal: ['nota fiscal', 'notas fiscais', 'nfs', 'nfse', 'nfs-e', 'nota', 'notas', 'fiscal', 'imposto', 'impostos', 'iss', 'retencao', 'retencoes', 'contador', 'certificado digital', 'danfse', 'tomador', 'cancelar nota', 'nota recebida', 'notas recebidas', 'guia de imposto', 'guias de imposto', 'pgdas', 'pgdas-d', 'rbt12', 'simples nacional', 'retido', 'retida'],
  rh: ['funcionario', 'funcionarios', 'colaborador', 'colaboradores', 'ferias', 'ausencia', 'falta', 'atestado', 'admissao', 'demissao', 'documento', 'documentos', 'aso', 'epi', 'epis', 'rh', 'dp', 'folha', 'contratacao'],
  operacao: ['os', 'ordem de servico', 'obra', 'obras', 'rdo', 'diario', 'esteira', 'servico', 'servicos', 'campo', 'medicao', 'cronograma', 'locacao', 'locacoes', 'avanco', 'equipe da obra'],
  suprimentos: ['estoque', 'compra', 'compras', 'pedido de compra', 'fornecedor', 'fornecedores', 'material', 'materiais', 'item', 'itens', 'repor', 'reposicao', 'almoxarifado', 'equipamento', 'equipamentos', 'inspecao', 'movimentacao', 'cotar', 'pesquisar preco', 'preco na internet', 'na internet', 'loja', 'lojas'],
  treinamentos: ['turma', 'turmas', 'curso', 'cursos', 'aluno', 'alunos', 'inscricao', 'inscricoes', 'inscrever', 'certificado', 'certificados', 'treinamento', 'treinamentos', 'instrutor', 'instrutores', 'presenca', 'prova', 'nr', 'nr-35', 'nr-33', 'nr-10'],
  marketing: ['post', 'posts', 'blog', 'instagram', 'artigo', 'artigos', 'divulgacao', 'divulgar', 'marketing', 'legenda', 'arte', 'site', 'seo', 'campanha', 'rede social', 'redes sociais'],
};

const norm = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const words = (value: string) => norm(value).split(/[^a-z0-9-]+/).filter((w) => w.length > 2);

export interface RouteResult { botId: number; key: string; persona: string; confidence: number; reason: string; via: 'palavras' | 'modelo' | 'padrao' }

@Injectable()
export class RouterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bots: BotService,
    private readonly providers: ProviderRegistry,
    private readonly usage: UsageService,
  ) {}

  /** Pontos de cada bot pela frase (palavras inteiras e expressões). */
  static score(text: string, bot: Pick<Ai_Bot, 'key' | 'persona' | 'name' | 'role' | 'description'>): { points: number; hits: string[] } {
    const phrase = ` ${norm(text).replace(/[^a-z0-9- ]+/g, ' ').replace(/\s+/g, ' ')} `;
    const list = KEYWORDS[bot.key] ?? [...new Set(words(`${bot.role ?? ''} ${bot.description ?? ''}`))];
    const hits: string[] = [];
    for (const keyword of list) if (phrase.includes(` ${norm(keyword)} `)) hits.push(keyword);
    // chamou pelo nome ("Rafael, ...") vale mais que qualquer palavra
    const names = [bot.persona, bot.name].filter(Boolean).map((n) => norm(String(n)).split(' ')[0]);
    const named = names.some((n) => n.length > 2 && phrase.includes(` ${n} `));
    return { points: hits.length + (named ? 5 : 0), hits: named ? [`nome ${bot.persona ?? bot.name}`, ...hits] : hits };
  }

  async route(actor: BotActor, rawText: unknown): Promise<RouteResult> {
    const text = String(rawText ?? '').trim().slice(0, 1000);
    if (!text) throw new BadRequestException('Escreva o pedido');
    const allowed = (await this.bots.listFor(actor)) as Array<{ id: number; key: string; persona: string | null; name: string; role: string | null; description: string | null }>;
    if (!allowed.length) throw new BadRequestException('Nenhum bot liberado para você');
    const ranked = allowed
      .map((bot) => ({ bot, ...RouterService.score(text, bot) }))
      .sort((a, b) => b.points - a.points);
    const [top, second] = ranked;
    const persona = (bot: (typeof allowed)[number]) => bot.persona ?? bot.name;
    const confidence = top.points === 0 ? 0 : second && second.points === top.points ? 0.4 : Math.min(0.95, 0.55 + 0.15 * (top.points - (second?.points ?? 0)));
    if (confidence >= 0.6) return { botId: top.bot.id, key: top.bot.key, persona: persona(top.bot), confidence, reason: `Palavras: ${top.hits.slice(0, 3).join(', ')}`, via: 'palavras' };

    const byModel = await this.askModel(actor, text, allowed).catch(() => null);
    if (byModel) {
      const bot = allowed.find((b) => b.key === byModel.key)!;
      return { botId: bot.id, key: bot.key, persona: persona(bot), confidence: 0.7, reason: byModel.reason || 'Escolhido pelo modelo', via: 'modelo' };
    }
    if (top.points > 0) return { botId: top.bot.id, key: top.bot.key, persona: persona(top.bot), confidence, reason: `Palavras: ${top.hits.slice(0, 3).join(', ')}`, via: 'palavras' };
    // nada indica: a gestão (visão geral) ou o primeiro liberado
    const fallback = allowed.find((b) => b.key === 'gestao') ?? allowed[0];
    return { botId: fallback.id, key: fallback.key, persona: persona(fallback), confidence: 0.2, reason: 'Sem pista clara: vai para quem tem a visão geral', via: 'padrao' };
  }

  /** O modelo econômico escolhe uma chave da lista (resposta só com a chave). */
  private async askModel(actor: BotActor, text: string, allowed: Array<{ id: number; key: string; persona: string | null; name: string; role: string | null; description: string | null }>) {
    if (await this.usage.overBudget(actor.companyId, null)) return null;
    const base = await this.prisma.ai_Bot.findFirst({ where: { companyId: actor.companyId, key: 'gestao', inactiveAt: null } }) ?? await this.prisma.ai_Bot.findFirst({ where: { companyId: actor.companyId, id: allowed[0].id } });
    if (!base) return null;
    const settings = await this.usage.settingsOf(actor.companyId);
    const targets = [
      base.economyProvider && base.economyModel ? { provider: base.economyProvider, model: base.economyModel } : null,
      settings?.economyProvider && settings.economyModel ? { provider: settings.economyProvider, model: settings.economyModel } : null,
      { provider: base.provider, model: base.model },
    ].filter((t): t is { provider: string; model: string } => !!t);
    const target = targets.find((t) => this.providers.get(t.provider)?.available());
    if (!target) return null;
    const provider = this.providers.get(target.provider)!;
    const list = allowed.map((b) => `- ${b.key}: ${b.persona ?? b.name}${b.role ? `, ${b.role}` : ''}${b.description ? ` — ${b.description}` : ''}`).join('\n');
    const response = await provider.chat({
      model: target.model, tools: [], maxOutputTokens: 60,
      system: `Você distribui pedidos para a equipe de assistentes de uma empresa de segurança do trabalho. Responda SÓ com a chave do assistente mais indicado, seguida de " | " e um motivo de até 8 palavras. Chaves possíveis:\n${list}`,
      messages: [{ role: 'user', text }],
    });
    await this.usage.record(actor.companyId, target.provider, target.model, response.usage, this.providers.cost(target.provider, target.model, response.usage));
    const [rawKey, reason] = String(response.text ?? '').split('|').map((part) => part.trim());
    const key = norm(rawKey ?? '').replace(/[^a-z0-9_]/g, '');
    if (!allowed.some((b) => b.key === key)) return null;
    return { key, reason: (reason ?? '').slice(0, 80) };
  }
}
