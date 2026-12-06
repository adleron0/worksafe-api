import type { ToolDefinition } from './tool.types';

/**
 * Confiança gradual: ações que NUNCA saem sozinhas, nem com regra. Tudo o que
 * fala com cliente ou fora da empresa, mexe em dinheiro já lançado, publica,
 * emite documento fiscal ou mexe em permissões. A regra só vale para as outras
 * sensíveis (rascunhos internos, registros do dia a dia).
 */
export const TRUST_BLOCKED = new Set<string>([
  // fiscal
  'emitir_nota_fiscal', 'cancelar_nota_fiscal', 'reenviar_nota_fiscal', 'registrar_nota_emitida_fora', 'excluir_rascunho_nota',
  // marcar retenção como informada esconde o alerta de imposto pago em dobro
  'marcar_retencoes_informadas',
  // cliente e fora da empresa
  'enviar_proposta', 'conversas_enviar_mensagem', 'informar_pedido_do_cliente', 'reenviar_certificado', 'emitir_certificados', 'cancelar_inscricao',
  'instagram_agendar_post', 'instagram_cancelar_post', 'instagram_ocultar_comentario', 'instagram_responder_comentario', 'instagram_responder_mensagem',
  // dinheiro
  'fin_dar_baixa', 'fin_estornar_baixa', 'fin_excluir_lancamentos', 'fin_transferir_entre_contas', 'fin_lancar_extrato',
  // publicar
  'publicar_post_blog', 'publicar_turma',
]);

/** Pode virar regra de confiança? Sensível, sem modo automático próprio e fora da lista bloqueada. */
export function trustEligible(tool: ToolDefinition | undefined): boolean {
  if (!tool || tool.risk !== 'sensitive' || tool.autoMode) return false;
  if (TRUST_BLOCKED.has(tool.name)) return false;
  // qualquer coisa de permissão, exclusão, publicação ou envio fica de fora por nome também
  return !/permiss|excluir|apagar|publicar|enviar|emitir|estornar|baixa/.test(tool.name);
}

/** Quantas aprovações seguidas, sem cancelar, para o cartão sugerir a regra. */
export const TRUST_SUGGEST_AFTER = 5;
