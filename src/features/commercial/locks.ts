import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/**
 * Trava a linha da venda até o fim da transação e devolve a situação lida
 * já com a trava. Tudo que mexe no dinheiro de uma venda (faturar, desfazer,
 * caução, cancelar, criar turma) passa por aqui, então duas operações na mesma
 * venda nunca se cruzam. Chamar de novo na mesma transação não trava duas vezes.
 */
export async function lockContract(tx: Tx, id: number): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ status: string }>>`SELECT status::text AS status FROM "Commercial_Contract" WHERE id = ${id} FOR UPDATE`;
  if (!rows.length) throw new NotFoundException('Venda não encontrada');
  return rows[0].status;
}

export const PROPOSAL_CHANGED = 'A proposta mudou enquanto você mexia nela (outra pessoa, outra aba ou o próprio cliente). Atualize a tela e confira antes de tentar de novo.';

/**
 * Muda a proposta só se ela ainda estiver numa das situações esperadas (e,
 * se informado, sem ter sido salva depois de `updatedAt`). Sem isso, quem leu
 * a proposta antes do cliente aceitar podia gravar por cima do aceite.
 */
export async function claimProposal(
  tx: Tx, id: number, from: readonly string[], data: Prisma.Commercial_ProposalUncheckedUpdateManyInput, updatedAt?: Date, evenArchived = false,
): Promise<void> {
  const where: Prisma.Commercial_ProposalWhereInput = { id, ...(evenArchived ? {} : { inactiveAt: null }), status: { in: from as Prisma.EnumCommercialProposalStatusFilter['in'] } };
  if (updatedAt) where.updatedAt = updatedAt;
  const changed = await tx.commercial_Proposal.updateMany({ where, data });
  if (!changed.count) throw new ConflictException(PROPOSAL_CHANGED);
}
