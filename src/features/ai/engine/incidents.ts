import { Prisma, PrismaClient } from '@prisma/client';

export type IncidentKind =
  | 'tool_error' // a ferramenta quebrou (exceção)
  | 'tool_refused' // regra de negócio recusou
  | 'tool_denied' // sem permissão
  | 'tool_unknown' // o modelo chamou ferramenta que não existe para o bot
  | 'confirm_error' // a ação confirmada no cartão falhou
  | 'fake_action' // o modelo falou que fez/preparou algo sem chamar a ferramenta
  | 'invented_link' // link que nenhuma ferramenta devolveu (removido do texto)
  | 'run_error' // a execução inteira quebrou
  | 'max_turns' // parou por passos demais
  | 'model_refusal'; // o modelo se recusou a responder

export interface IncidentInput {
  companyId: number;
  userId?: number | null;
  botId?: number | null;
  runId?: number | null;
  conversationId?: number | null;
  origin: string;
  kind: IncidentKind;
  tool?: string | null;
  model?: string | null;
  message: string;
  details?: Record<string, unknown> | null;
}

/**
 * Registra uma ocorrência de bot por trás dos panos: nada aparece para quem
 * usa, e uma falha aqui nunca atrapalha a resposta. É a fila do time técnico
 * (tabela Ai_Incident, consultada direto no banco).
 */
export async function recordIncident(prisma: Pick<PrismaClient, 'ai_Incident'>, input: IncidentInput): Promise<void> {
  try {
    await prisma.ai_Incident.create({
      data: {
        companyId: input.companyId, userId: input.userId ?? null, botId: input.botId ?? null, runId: input.runId ?? null, conversationId: input.conversationId ?? null,
        origin: input.origin.slice(0, 12), kind: input.kind, tool: input.tool?.slice(0, 80) ?? null, model: input.model?.slice(0, 80) ?? null,
        message: (input.message || '—').slice(0, 2000),
        details: input.details ? (JSON.parse(JSON.stringify(input.details)) as Prisma.InputJsonValue) : undefined,
      },
    });
  } catch (error) {
    console.error('[ai] não consegui registrar a ocorrência', error);
  }
}
