import type { Ai_SocialMessage } from '@prisma/client';

/**
 * Ganchos sem dependência de módulo: o Instagram (módulo de IA) avisa a caixa
 * de entrada a cada mensagem do Direct gravada, sem um módulo importar o outro.
 * As Conversas registram a função quando sobem.
 */
export const chatHooks: {
  instagramMessage: ((row: Ai_SocialMessage) => void) | null;
  /** mensagem nova do cliente / resposta de uma pessoa: o bot da conversa decide (registrado pelo ChatBotService) */
  botInbound: ((conversationId: number, messageId: number) => void) | null;
  botHumanReply: ((conversationId: number) => void) | null;
  /** áudio baixado: a transcrição decide se roda (registrado pelo ChatTranscribeService) */
  audioReady?: ((messageId: number) => void) | null;
  /** cliente escreveu no Direct: trilha → fila do setor → bot (registrado pelo ChatFlowService) */
  afterInbound?: ((conversationId: number, messageId: number, opts: { reopened: boolean; resolvedAt: Date | null }) => Promise<void>) | null;
  /** o bot passou a conversa para um setor: distribuição e avisos da fila (registrado pelo ChatFlowService) */
  sectorEntered?: ((conversationId: number) => unknown) | null;
} = { instagramMessage: null, botInbound: null, botHumanReply: null, audioReady: null, afterInbound: null, sectorEntered: null };
