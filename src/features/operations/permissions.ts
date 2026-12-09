/**
 * Permissões de valores e de gestão das Obras (os-planejamento/03, parte 2).
 *
 * - `view_custos_obras`: custos e resultado em R$ (orçado da OS, mão de obra do
 *   RDO, compras com preço, custo do estoque, Resultado das Obras com valores).
 *   Substitui, dentro de Obras, a `view_custos_comercial`, que fica só para as
 *   margens das propostas.
 * - `view_resultado_obras`: o Resultado das Obras só em %, sem nenhum R$.
 * - `concluir_ordens_de_servico`: concluir (libera faturamento), encerrar
 *   (congela o resultado) e reabrir.
 * - `conferir_rdo`: devolver RDO para correção e reabrir RDO de outra pessoa.
 */
export const ORDER_COSTS_PERMISSION = 'view_custos_obras';
export const ORDER_RESULT_PERMISSION = 'view_resultado_obras';
export const CLOSE_ORDERS_PERMISSION = 'concluir_ordens_de_servico';
export const REVIEW_RDO_PERMISSION = 'conferir_rdo';
/** Valor de venda da OS (tela, folha "com valores" e o PDF do pedido do cliente). */
export const VALUES_PERMISSION = 'view_valores_os';
