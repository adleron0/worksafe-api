import { createHash } from 'crypto';
import { brl, isDate, positiveInt, text } from './actors';

/** Impressão do que o cartão mostrou: se o rascunho mudar depois (nova sugestão), o clique não lança outra coisa. */
const fingerprint = (draft: any) => createHash('sha256').update(JSON.stringify(((draft?.items ?? []) as any[]).map((item) => [item.line ?? item.fitId ?? null, item.amount ?? null, item.proposed ?? null]))).digest('hex');
import { ToolDefinition, ToolRefusal } from './tool.types';

/**
 * Extratos pelo assistente: ele lê o PDF (ou o Claude do dono lê, pelo MCP),
 * manda as linhas, o sistema confere a soma e guarda um rascunho. A
 * classificação é sugerida linha a linha e o lançamento passa pela mesma
 * conciliação do OFX, com uma confirmação só no cartão.
 */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const int = (description: string) => ({ type: 'integer', description });
const num = (description: string) => ({ type: 'number', description });
const date = (description: string) => ({ type: 'string', description: `${description} (AAAA-MM-DD)` });

const ACTION_LABEL: Record<string, string> = { baixar: 'dar baixa em conta já lançada', vincular: 'só marcar como conciliada', criar: 'criar lançamento novo', transferir: 'transferência entre contas', ignorar: 'ignorar' };
const draftLink = (id: number) => `/financeiro/conciliacao?rascunho=${id}`;
const PARTY_LABEL: Record<string, string> = { supplier: 'fornecedor', customer: 'cliente', employee: 'funcionário' };
const TAX: Record<string, string> = { iss: 'ISS', inss: 'INSS', ir: 'IR', pis: 'PIS', cofins: 'COFINS', csll: 'CSLL' };

/** O par encontrado, em uma frase: várias contas, juros/desconto e retenção ficam explícitos. */
function candidateText(c: any) {
  const kind = c.type === 'payable' ? 'conta a pagar' : 'conta a receber';
  const head = c.ids?.length > 1 ? `${c.ids.length} ${kind === 'conta a pagar' ? 'contas a pagar' : 'contas a receber'} #${c.ids.join(', #')} (${c.label})` : `${kind} #${c.id} "${c.label}"`;
  const who = c.who ? ` de ${c.who}` : '';
  const extra = c.adjustment ? (c.adjustment > 0 ? `, pago com ${brl(c.adjustment)} de juros/multa` : `, pago com ${brl(-c.adjustment)} de desconto`)
    : c.retentions?.length ? `, recebido com retenção de ${c.retentions.map((r: any) => `${TAX[r.tax] ?? r.tax} ${brl(r.value)}`).join(' + ')}` : '';
  return `${head}${who} ${brl(c.value)}${extra}${c.mode === 'vincular' ? ' (já baixada, só marca)' : ''}`;
}

/** A conferência com o PDF, em poucas palavras para o modelo. */
function pdfText(draft: any) {
  const pdf = draft.pdf;
  if (!pdf) return null;
  return {
    situacao: pdf.status, travaOLancamento: pdf.blocks, motivos: pdf.reasons,
    ...(pdf.source === 'pdf' ? {
      arquivo: pdf.fileName, linhasAchadasNoPdf: pdf.found, linhasQueNaoEstaoNoPdf: pdf.missing,
      resumoDoPdf: pdf.summary ? { saldoAnterior: pdf.summary.opening, totalDeCreditos: pdf.summary.credits, totalDeDebitos: pdf.summary.debits, saldoFinal: pdf.summary.closing } : null,
      somaDasLinhas: pdf.group ? { creditos: pdf.group.credits, debitos: pdf.group.debits, rascunhos: pdf.group.draftIds } : null,
      naoAchadas: (pdf.missingLines ?? []).slice(0, 15).map((l: any) => ({ linha: l.line, data: l.date, valor: l.amount, historico: l.memo })),
    } : {}),
  };
}

/** O PDF anexado na conversa com o bot (o mais recente, ou o do nome informado). */
async function attachedPdf(ctx: any, deps: any, fileName?: string) {
  if (!ctx.conversationId) return null;
  const messages = await deps.prisma.ai_Message.findMany({ where: { conversationId: ctx.conversationId, role: 'user', conversation: { companyId: ctx.companyId } }, orderBy: { id: 'desc' }, take: 40, select: { content: true } });
  const pdfs = (messages as any[]).flatMap((m) => (((m.content ?? {}) as any).attachments ?? []) as Array<{ name: string; mediaType: string; key: string }>)
    .filter((a) => a.mediaType === 'application/pdf' && String(a.key).startsWith(`ai/${ctx.companyId}/${ctx.conversationId}/`));
  if (!pdfs.length) return null;
  const wanted = String(fileName ?? '').toLowerCase();
  return (wanted ? pdfs.find((a) => wanted.includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(wanted)) : null) ?? pdfs[0];
}

/** Resumo enxuto do rascunho para o modelo: totais, conferência e as linhas que pedem decisão. */
function summarize(draft: any, maxLines = 50, fromLine = 1) {
  const items: any[] = draft.items ?? [];
  const open = items.map((item, index) => ({ item, linha: index + 1 })).filter(({ item, linha }) => linha >= fromLine && (item.status === 'sugerido' || item.status === 'sem_par'));
  const repeated = items.map((item, index) => ({ item, linha: index + 1 })).filter(({ item }) => item.status === 'repetido');
  return {
    rascunhoId: draft.id, situacao: draft.status, conta: draft.bankAccount?.name, periodo: draft.period,
    conferencia: { saldoInicial: draft.check?.opening, entradas: draft.check?.credits, saidas: draft.check?.debits, saldoFinal: draft.check?.closing, diferenca: draft.check?.difference, confere: draft.check?.ok },
    conferenciaComPdf: pdfText(draft),
    podeLancar: draft.canApply,
    saldoDoSistemaNaData: draft.balance?.system,
    totais: { linhas: items.length, jaConciliadas: draft.totals?.reconciled, comPar: draft.totals?.suggested, semPar: draft.totals?.unmatched, possiveisRepeticoes: repeated.length, antesDoSaldoInicial: draft.totals?.beforeStart },
    // o mesmo movimento já entrou por outro extrato (OFX × PDF, releitura): vai como "ignorar" até a pessoa dizer que é outro
    possiveisRepeticoes: repeated.slice(0, 30).map(({ item, linha }) => ({
      linha, data: item.date, valor: item.amount, historico: item.memo,
      jaLancadaComo: item.duplicate ? `${item.duplicate.how}: #${item.duplicate.id} "${item.duplicate.label}"${item.duplicate.who ? ` (${item.duplicate.who})` : ''} ${brl(item.duplicate.value)} em ${item.duplicate.date}` : null,
      proposta: item.proposed?.action ?? 'ignorar',
    })),
    extratosSobrepostos: (draft.overlaps ?? []).map((o: any) => ({ rascunhoId: o.id, periodo: `${o.period.from} a ${o.period.to}`, situacao: o.status, origem: o.source, arquivo: o.fileName })),
    linhasParaDecidir: open.slice(0, maxLines).map(({ item, linha }) => ({
      linha, data: item.date, valor: item.amount, historico: item.memo,
      par: item.candidates?.[0] ? candidateText(item.candidates[0]) : null,
      quemE: item.party ? `${PARTY_LABEL[item.party.kind] ?? item.party.kind} #${item.party.id} ${item.party.name} (${item.party.how})` : null,
      transferencia: item.transfer ? `transferência com ${item.transfer.name} (#${item.transfer.otherBankAccountId}): ${item.transfer.reason}` : null,
      regra: item.rule ? `regra ${item.rule.source === 'manual' ? 'salva' : 'aprendida'} #${item.rule.id} (usada ${item.rule.hits}x)` : null,
      proposta: item.proposed ? {
        acao: item.proposed.action, contaDoPlanoId: item.proposed.chartAccountId, fornecedorId: item.proposed.supplierId, clienteId: item.proposed.customerId,
        funcionarioId: item.proposed.employeeId, lancamentoIds: item.proposed.targetIds, outraContaBancariaId: item.proposed.otherBankAccountId,
      } : null,
    })),
    maisLinhas: Math.max(0, open.length - maxLines),
    link: draftLink(draft.id),
  };
}

export const STATEMENT_TOOLS: ToolDefinition[] = [
  {
    name: 'fin_situacao_inicial',
    title: 'Vendo como está o financeiro',
    description: 'Ponto de partida para organizar o financeiro: contas bancárias (com saldo inicial e a data dele), até quando cada conta tem extrato conciliado, rascunhos de extrato abertos, lançamentos sem categoria e o tamanho do plano de contas. Use no começo de toda conversa de organização para saber de onde continuar.',
    inputSchema: obj({}),
    permissions: ['list_financeiro'], risk: 'read',
    run: async (ctx, _input, deps) => {
      const companyId = ctx.companyId;
      const [banks, drafts, chart, centers, suppliers, payablesNoCategory, receivablesNoCategory, payablesTotal, receivablesManual] = await Promise.all([
        deps.prisma.financial_BankAccount.findMany({ where: { companyId, inactiveAt: null }, select: { id: true, name: true, type: true, bankName: true, openingBalance: true, openingBalanceDate: true, isDefault: true }, orderBy: { id: 'asc' } }),
        deps.prisma.financial_StatementDraft.findMany({ where: { companyId, status: { in: ['rascunho', 'nao_confere', 'parcial'] } }, select: { id: true, bankAccountId: true, status: true, periodFrom: true, periodTo: true, difference: true }, orderBy: { id: 'desc' }, take: 20 }),
        deps.prisma.financial_ChartAccount.count({ where: { companyId, inactiveAt: null } }),
        deps.prisma.financial_CostCenter.count({ where: { companyId, inactiveAt: null } }),
        deps.prisma.financial_Supplier.count({ where: { companyId, inactiveAt: null } }),
        deps.prisma.financial_Payable.count({ where: { companyId, inactiveAt: null, chartAccountId: null } }),
        deps.prisma.financialRecords.count({ where: { companyId, inactiveAt: null, chartAccountId: null, status: { not: 'cancelled' } } }),
        deps.prisma.financial_Payable.count({ where: { companyId, inactiveAt: null } }),
        deps.prisma.financialRecords.count({ where: { companyId, inactiveAt: null, gateway: 'manual' } }),
      ]);
      const contas = await Promise.all(banks.map(async (bank) => {
        // último dia com linha de extrato conciliada nesta conta
        const [payable, record, lastDraft] = await Promise.all([
          deps.prisma.financial_Payable.findFirst({ where: { companyId, bankAccountId: bank.id, statementRef: { not: null } }, orderBy: { paidAt: 'desc' }, select: { paidAt: true } }),
          deps.prisma.financialRecords.findFirst({ where: { companyId, bankAccountId: bank.id, statementRef: { not: null } }, orderBy: { paidAt: 'desc' }, select: { paidAt: true } }),
          deps.prisma.financial_StatementDraft.findFirst({ where: { companyId, bankAccountId: bank.id, status: 'lancado' }, orderBy: { periodTo: 'desc' }, select: { periodTo: true } }),
        ]);
        const dates = [payable?.paidAt?.toISOString().slice(0, 10), record?.paidAt?.toISOString().slice(0, 10), lastDraft?.periodTo].filter(Boolean).sort() as string[];
        return {
          id: bank.id, nome: bank.name, tipo: bank.type, banco: bank.bankName, padrao: bank.isDefault,
          saldoInicial: Number(bank.openingBalance), dataSaldoInicial: bank.openingBalanceDate?.toISOString().slice(0, 10) ?? null,
          extratoConciliadoAte: dates[dates.length - 1] ?? null,
        };
      }));
      const etapa = !contas.length ? 'cadastrar_contas'
        : contas.some((conta) => !conta.dataSaldoInicial) ? 'definir_saldo_inicial'
          : drafts.length ? 'revisar_rascunhos'
            : contas.some((conta) => !conta.extratoConciliadoAte) ? 'pedir_extratos'
              : payablesNoCategory + receivablesNoCategory > 0 ? 'categorizar' : 'em_dia';
      return {
        etapa, contas,
        rascunhosAbertos: drafts.map((draft) => ({ id: draft.id, contaId: draft.bankAccountId, situacao: draft.status, periodo: `${draft.periodFrom} a ${draft.periodTo}`, diferenca: Number(draft.difference), link: draftLink(draft.id) })),
        semCategoria: { contasAPagar: payablesNoCategory, contasAReceber: receivablesNoCategory },
        lancamentos: { contasAPagar: payablesTotal, contasAReceberManuais: receivablesManual },
        cadastros: { contasDoPlano: chart, centrosDeCusto: centers, fornecedores: suppliers },
        hoje: new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10),
      };
    },
  },
  {
    name: 'fin_ler_extrato',
    title: 'Conferindo o extrato',
    description: 'Registra o extrato bancário que você leu (PDF anexado pela pessoa) como RASCUNHO, sem lançar nada. Mande TODAS as linhas de movimento do período na ordem do extrato, copiadas do PDF (data e valor exatamente como estão; saída com valor negativo, entrada positivo; ignore linhas de saldo do dia), o saldo anterior ao primeiro lançamento e o saldo final. NUNCA complete, estime ou invente linha: o sistema relê o PDF anexado e confere cada linha pela data e pelo valor, e a soma contra o resumo do banco (Total de Créditos e Total de Débitos); linha que não está no PDF ou soma diferente do resumo travam o lançamento. Se a conferência falhar, releia o PDF e mande de novo com substituiRascunhoId. Devolve a conferência, o que já está conciliado, os pares encontrados e as linhas sem par para você sugerir a classificação. Extrato longo: mande em partes de até 200 linhas (por semana ou quinzena), cada parte com o saldo do início e do fim dela; as partes do mesmo PDF somam juntas contra o resumo.',
    inputSchema: obj({
      contaBancariaId: int('Conta bancária do extrato (veja fin_situacao_inicial)'),
      saldoInicial: num('Saldo anterior ao primeiro lançamento do período'),
      saldoFinal: num('Saldo ao fim do período'),
      periodoDe: date('Primeiro dia do período do extrato'),
      periodoAte: date('Último dia do período do extrato'),
      arquivo: str('Nome do arquivo lido'),
      totalCreditos: num('Total de Créditos impresso no resumo do banco (sem sinal), se houver'),
      totalDebitos: num('Total de Débitos impresso no resumo do banco (sem sinal), se houver'),
      substituiRascunhoId: int('Rascunho anterior deste mesmo extrato que deve ser descartado (releitura)'),
      lancamentos: {
        type: 'array', description: 'Linhas de movimento, na ordem do extrato',
        items: obj({ data: date('Data do lançamento'), valor: num('Valor: negativo = saída, positivo = entrada'), historico: str('Histórico como está no extrato') }, ['data', 'valor', 'historico']),
      },
    }, ['contaBancariaId', 'saldoInicial', 'saldoFinal', 'lancamentos']),
    permissions: ['create_financeiro', 'importar_extrato_bots'], risk: 'draft',
    run: async (ctx, input, deps) => {
      const bankAccountId = positiveInt(input.contaBancariaId);
      if (!bankAccountId) throw new ToolRefusal('Informe a conta bancária do extrato');
      const lines = (Array.isArray(input.lancamentos) ? input.lancamentos : []).map((line: any) => ({ date: String(line?.data ?? ''), amount: Number(line?.valor), memo: text(line?.historico, 200) }));
      if (!lines.length) throw new ToolRefusal('Nenhum lançamento lido');
      // o PDF que a pessoa anexou na conversa: o sistema confere as linhas contra ele
      const pdf = await attachedPdf(ctx, deps, input.arquivo ? String(input.arquivo) : undefined);
      const replaced = positiveInt(input.substituiRascunhoId);
      if (replaced) await deps.api.call(ctx, 'PATCH', `financial/statement-drafts/${replaced}/discard`).catch(() => undefined);
      const draft = await deps.api.call(ctx, 'POST', 'financial/statement-drafts', {
        body: {
          bankAccountId, openingBalance: input.saldoInicial, closingBalance: input.saldoFinal, lines,
          periodFrom: isDate(input.periodoDe) ? input.periodoDe : undefined, periodTo: isDate(input.periodoAte) ? input.periodoAte : undefined,
          fileName: input.arquivo ? text(input.arquivo, 200) : (pdf?.name ? text(pdf.name, 200) : undefined), source: ctx.origin === 'mcp' ? 'mcp' : 'pdf', botId: ctx.botId ?? undefined,
          pdfKey: pdf?.key, pdfName: pdf?.name, totalCredits: input.totalCreditos ?? undefined, totalDebits: input.totalDebitos ?? undefined,
        },
      });
      const out = summarize(draft);
      const warn = [
        out.extratosSobrepostos.length ? `Já existe extrato lançado desta conta no mesmo período (${out.extratosSobrepostos.map((o) => o.periodo).join(', ')}): avise a pessoa antes de seguir.` : '',
        out.possiveisRepeticoes.length ? `${out.possiveisRepeticoes.length} linha(s) já entraram por outro extrato e vão como "ignorar"; mostre a lista à pessoa e só mude para criar se ela disser que é outro movimento.` : '',
      ].filter(Boolean).join(' ');
      if (!draft.check?.ok) return { ...out, proximoPasso: `A soma NÃO confere (diferença de ${brl(draft.check?.difference)}). Releia o extrato procurando linha faltando, valor trocado ou sinal errado e mande de novo com substituiRascunhoId=${draft.id}. Se persistir, mostre a diferença à pessoa.` };
      if (draft.pdf?.blocks) {
        const parts = draft.pdf.source === 'pdf' && draft.pdf.values > 0; // linhas todas no PDF, falta a soma bater (outras partes ou linha esquecida)
        return {
          ...out,
          proximoPasso: draft.pdf.missing
            ? `A conferência com o PDF NÃO passou: ${draft.pdf.missing} linha(s) não existem no PDF (veja conferenciaComPdf.naoAchadas). Não invente nem complete linhas: releia o PDF e mande só o que está nele, com data e valor exatos, usando substituiRascunhoId=${draft.id}. Se não conseguir, diga à pessoa que não leu o extrato direito e peça o OFX. Não prepare o lançamento.`
            : parts
              ? `As linhas estão no PDF, mas a soma ainda não bate com o resumo do banco: ${draft.pdf.reasons.join('; ')}. Se faltam partes do extrato, mande as outras partes; senão releia procurando linha faltando. Não prepare o lançamento até bater.`
              : `O lançamento está travado: ${draft.pdf.reasons.join('; ')}. Mostre isso à pessoa; não prepare o lançamento.`,
        };
      }
      return { ...out, proximoPasso: `${warn ? `${warn} ` : ''}${draft.pdf?.status === 'confere' ? 'Todas as linhas estão no PDF e a soma bate com o resumo do banco.' : 'A soma confere.'} Para cada linha sem par: identifique quem pagou ou recebeu (CNPJ, CPF, chave PIX ou nome no histórico) entre fornecedores, clientes e funcionários, sugira a classificação (fin_sugerir_classificacao_extrato), mostre o resumo à pessoa e prepare o lançamento (fin_lancar_extrato).` };
    },
  },
  {
    name: 'fin_sugerir_classificacao_extrato',
    title: 'Classificando o extrato',
    description: 'Guarda no rascunho do extrato o que fazer com cada linha (pelo número da linha devolvido em fin_ler_extrato): criar com conta do plano, centro de custo e fornecedor/cliente; dar baixa numa conta já lançada; transferência entre contas; ou ignorar. Não lança nada. Use os ids do plano de contas (fin_plano_de_contas) e dos cadastros (fin_cadastros); fornecedor novo, cadastre antes.',
    inputSchema: obj({
      rascunhoId: int('Rascunho do extrato'),
      linhas: {
        type: 'array', description: 'Sugestões por linha',
        items: obj({
          linha: int('Número da linha (1 = primeira)'),
          acao: str('O que fazer', { enum: ['criar', 'baixar', 'vincular', 'transferir', 'ignorar'] }),
          contaDoPlanoId: int('Conta do plano de contas (criar)'), centroDeCustoId: int('Centro de custo (criar)'),
          fornecedorId: int('Fornecedor (criar saída)'), clienteId: int('Cliente (criar entrada)'), funcionarioId: int('Funcionário favorecido (criar saída: salário, adiantamento, reembolso)'),
          lancamentoId: int('Conta a pagar/receber já lançada (baixar ou vincular)'),
          lancamentoIds: { type: 'array', items: { type: 'integer' }, description: 'Várias contas do mesmo favorecido quitadas por esta linha (baixar); a soma tem de ser o valor da linha' }, tipoLancamento: str('pagar ou receber (baixar ou vincular)', { enum: ['pagar', 'receber'] }),
          outraContaBancariaId: int('Outra conta da empresa (transferir)'), descricao: str('Descrição do lançamento (criar); padrão: o histórico'),
        }, ['linha', 'acao']),
      },
    }, ['rascunhoId', 'linhas']),
    permissions: ['update_financeiro', 'importar_extrato_bots'], risk: 'draft',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.rascunhoId);
      if (!id) throw new ToolRefusal('Informe o rascunho');
      const items = (Array.isArray(input.linhas) ? input.linhas : []).slice(0, 1500).map((line: any) => ({
        index: Number(line?.linha) - 1, action: line?.acao, chartAccountId: line?.contaDoPlanoId, costCenterId: line?.centroDeCustoId,
        supplierId: line?.fornecedorId, customerId: line?.clienteId, employeeId: line?.funcionarioId, targetId: line?.lancamentoId, targetIds: Array.isArray(line?.lancamentoIds) ? line.lancamentoIds : undefined,
        type: line?.tipoLancamento === 'receber' ? 'receivable' : line?.tipoLancamento === 'pagar' ? 'payable' : undefined,
        otherBankAccountId: line?.outraContaBancariaId, description: line?.descricao ? text(line.descricao, 255) : undefined,
      })).filter((item: any) => item.index >= 0);
      if (!items.length) throw new ToolRefusal('Nenhuma linha');
      const out = await deps.api.call(ctx, 'PUT', `financial/statement-drafts/${id}/suggestions`, { body: { items } });
      return { alteradas: out.changed, ...summarize(out.draft, 30) };
    },
  },
  {
    name: 'fin_ver_rascunho_extrato',
    title: 'Abrindo o rascunho do extrato',
    description: 'Mostra um rascunho de extrato: conferência da soma, totais e as linhas que pedem decisão (com a proposta atual), a partir de uma linha. Use para continuar a classificação quando houver mais linhas que o mostrado.',
    inputSchema: obj({ rascunhoId: int('Rascunho do extrato'), aPartirDaLinha: int('Mostrar a partir desta linha (padrão 1)') }, ['rascunhoId']),
    permissions: ['list_financeiro', 'importar_extrato_bots'], risk: 'read',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.rascunhoId);
      if (!id) throw new ToolRefusal('Informe o rascunho');
      return summarize(await deps.api.call(ctx, 'GET', `financial/statement-drafts/${id}`), 50, positiveInt(input.aPartirDaLinha) ?? 1);
    },
  },
  {
    name: 'fin_lancar_extrato',
    title: 'Preparando o lançamento do extrato',
    description: 'Lança o rascunho do extrato: cada linha vira o que foi sugerido (baixa, lançamento novo já pago/recebido, transferência) pela conciliação, que não lança duas vezes. Só depois de a soma conferir. Precisa da confirmação da pessoa no cartão.',
    inputSchema: obj({ rascunhoId: int('Rascunho do extrato') }, ['rascunhoId']),
    permissions: ['update_financeiro', 'importar_extrato_bots'], risk: 'sensitive',
    prepare: async (ctx, input, deps) => {
      const id = positiveInt(input.rascunhoId);
      if (!id) throw new ToolRefusal('Informe o rascunho');
      const draft = await deps.api.call(ctx, 'GET', `financial/statement-drafts/${id}`);
      if (!draft.check?.ok) throw new ToolRefusal(`A soma do extrato não confere (diferença de ${brl(draft.check?.difference)}): releia antes de lançar`);
      if (draft.status === 'lancado') throw new ToolRefusal('Este extrato já foi lançado');
      if (draft.status === 'descartado') throw new ToolRefusal('Este extrato foi descartado');
      if (draft.pdf?.blocks) throw new ToolRefusal(`A conferência com o PDF não passou, então o extrato não pode ser lançado: ${draft.pdf.reasons.join('; ')}`);
      const actions = new Map<string, { n: number; total: number }>();
      let noCategory = 0;
      for (const item of draft.items as any[]) {
        if (!item.proposed) continue;
        const current = actions.get(item.proposed.action) ?? { n: 0, total: 0 };
        actions.set(item.proposed.action, { n: current.n + 1, total: current.total + item.amount });
        if (item.proposed.action === 'criar' && !item.proposed.chartAccountId) noCategory++;
      }
      const count = [...actions.values()].reduce((sum, value) => sum + (value.n), 0) - (actions.get('ignorar')?.n ?? 0);
      if (!count) throw new ToolRefusal('Nada para lançar: as linhas já estão conciliadas ou ignoradas');
      const details = [
        { label: 'Conta', value: draft.bankAccount?.name ?? '' },
        { label: 'Período', value: `${String(draft.period.from).split('-').reverse().join('/')} a ${String(draft.period.to).split('-').reverse().join('/')}` },
        { label: 'Conferência', value: `${brl(draft.check.opening)} + ${brl(draft.check.credits)} − ${brl(Math.abs(draft.check.debits))} = ${brl(draft.check.closing)} ✓` },
        draft.pdf?.status === 'confere'
          ? { label: 'Conferido com o PDF', value: `${draft.pdf.found} linha(s) achadas no PDF; créditos ${brl(draft.pdf.summary?.credits ?? draft.pdf.group?.credits)} e débitos ${brl(draft.pdf.summary?.debits ?? draft.pdf.group?.debits)} batem com o resumo do banco ✓` }
          : { label: 'Sem PDF', value: 'linhas não conferidas com o PDF (mandadas sem anexo)' },
        ...[...actions.entries()].map(([action, value]) => ({ label: ACTION_LABEL[action] ?? action, value: `${value.n} linha(s), ${brl(value.total)}` })),
      ];
      if (draft.totals?.reconciled) details.push({ label: 'Já conciliadas', value: `${draft.totals.reconciled} (não mexe)` });
      if (noCategory) details.push({ label: 'Atenção', value: `${noCategory} lançamento(s) novo(s) sem categoria` });
      const proposedItems = (draft.items as any[]).filter((item) => item.proposed && item.proposed.action !== 'ignorar');
      const multi = proposedItems.filter((item) => item.proposed.targetIds?.length > 1).length;
      const withRetention = proposedItems.filter((item) => item.proposed.retentions?.length).length;
      const fromRule = proposedItems.filter((item) => item.rule && !item.suggestion && !item.candidates?.length).length;
      if (multi) details.push({ label: 'Várias contas', value: `${multi} linha(s) quitando mais de uma conta` });
      if (withRetention) details.push({ label: 'Retenção', value: `${withRetention} recebimento(s) com imposto retido pelo cliente (a retenção é gravada na conta)` });
      if (fromRule) details.push({ label: 'Regras', value: `${fromRule} linha(s) classificada(s) por regra aprendida` });
      const repeated = (draft.items as any[]).filter((item) => item.status === 'repetido');
      const forced = repeated.filter((item) => item.proposed && item.proposed.action !== 'ignorar').length;
      if (repeated.length) details.push({ label: 'Possível repetição', value: `${repeated.length} linha(s) já lançada(s) por outro extrato${forced ? `; ${forced} vai(ão) ser lançada(s) mesmo assim` : ', ignorada(s)'}` });
      if (draft.overlaps?.length) details.push({ label: 'Período já lançado', value: `outro extrato desta conta cobre ${draft.overlaps.map((o: any) => `${String(o.period.from).split('-').reverse().join('/')} a ${String(o.period.to).split('-').reverse().join('/')}`).join(', ')}` });
      return { summary: `Lançar ${count} linha(s) do extrato de ${draft.bankAccount?.name}?`, details, payload: { id, fingerprint: fingerprint(draft) } };
    },
    execute: async (ctx, payload, deps) => {
      if (payload.fingerprint) {
        const current = await deps.api.call(ctx, 'GET', `financial/statement-drafts/${payload.id}`);
        if (fingerprint(current) !== payload.fingerprint) throw new ToolRefusal('O rascunho do extrato mudou depois do cartão (nova classificação): peça um cartão novo para conferir antes de lançar.');
      }
      const out = await deps.api.call(ctx, 'POST', `financial/statement-drafts/${payload.id}/apply`, { body: {} });
      const errors = (out.errors ?? []) as Array<{ reason: string }>;
      return {
        message: `${out.applied} linha(s) lançada(s)${errors.length ? `; ${errors.length} com problema (${errors.slice(0, 3).map((error) => error.reason).join('; ')})` : ''}${out.remaining ? `; ${out.remaining} ainda em aberto` : ''}.`,
        link: draftLink(payload.id), data: out,
      };
    },
  },
  {
    name: 'fin_fechamento_extrato',
    title: 'Fechando o mês do extrato',
    description: 'Fechamento do período de um extrato já lançado (rascunhoId) ou de uma conta e período: contas a pagar e a receber que venceram no período e não apareceram no extrato (esquecidas, inadimplência), baixas feitas nesta conta que não estão no extrato (conta errada, duplicada ou extrato incompleto) e o saldo do sistema × o do extrato. Use depois de lançar cada mês.',
    inputSchema: obj({ rascunhoId: int('Rascunho do extrato'), contaBancariaId: int('Conta bancária (sem rascunho)'), periodoDe: date('Início (sem rascunho)'), periodoAte: date('Fim (sem rascunho)'), saldoFinal: num('Saldo final do extrato (sem rascunho, opcional)') }),
    permissions: ['list_financeiro'], risk: 'read',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.rascunhoId);
      const out = id
        ? await deps.api.call(ctx, 'GET', `financial/statement-drafts/${id}/closing`)
        : await deps.api.call(ctx, 'GET', 'financial/reconciliation/closing', { query: { bankAccountId: positiveInt(input.contaBancariaId), from: input.periodoDe, to: input.periodoAte, closingBalance: input.saldoFinal } });
      const sum = (list: any[]) => brl(list.reduce((total, row) => total + Number(row.value ?? 0), 0));
      return {
        periodo: out.period, saldo: { sistema: out.balance.system, extrato: out.balance.statement, diferenca: out.balance.difference },
        venceramENaoApareceram: {
          contasAPagar: { total: sum(out.overdue.payables), linhas: out.overdue.payables.slice(0, 30) },
          contasAReceber: { total: sum(out.overdue.receivables), linhas: out.overdue.receivables.slice(0, 30) },
        },
        baixadasForaDoExtrato: {
          contasAPagar: { total: sum(out.notInStatement.payables), linhas: out.notInStatement.payables.slice(0, 30) },
          contasAReceber: { total: sum(out.notInStatement.receivables), linhas: out.notInStatement.receivables.slice(0, 30) },
        },
        proximoPasso: 'Mostre primeiro a diferença de saldo (se houver), depois o que venceu e não apareceu (pergunte se foi pago por outra conta, se foi esquecido ou se o cliente atrasou) e as baixas fora do extrato (pergunte se a conta está certa). Não estorne nem baixe nada sem a pessoa pedir.',
      };
    },
  },
  {
    name: 'fin_regras_extrato',
    title: 'Vendo as regras do extrato',
    description: 'Regras que classificam sozinhas as linhas do extrato: o mesmo histórico (sem números e datas) volta com a mesma conta do plano, centro de custo e favorecido. Nascem quando uma linha é lançada com categoria (a última escolha vale) ou quando são salvas com fin_salvar_regra_extrato.',
    inputSchema: obj({ busca: str('Parte do histórico') }),
    permissions: ['list_financeiro'], risk: 'read',
    run: async (ctx, input, deps) => {
      const rows = await deps.api.call(ctx, 'GET', 'financial/statement-rules', { query: { q: input.busca ? text(input.busca, 60) : undefined } });
      return {
        regras: (rows as any[]).slice(0, 60).map((r) => ({
          id: r.id, historico: r.key, exemplo: r.example, tipo: r.direction === 'out' ? 'saída' : 'entrada', acao: r.action, origem: r.source, usos: r.hits,
          contaDoPlano: r.chartAccount, centroDeCusto: r.costCenter, fornecedor: r.supplier, cliente: r.customer, funcionario: r.employee, outraConta: r.otherBankAccount,
        })),
        total: (rows as any[]).length,
      };
    },
  },
  {
    name: 'fin_salvar_regra_extrato',
    title: 'Salvando regra do extrato',
    description: 'Salva (ou corrige) uma regra do extrato a partir de um histórico de exemplo, quando a pessoa disser como classificar sempre aquele movimento ("tarifa X vai sempre em despesas bancárias"). Ou desliga uma regra com excluirId. Histórico genérico demais (só "PIX RECEBIDO") é recusado.',
    inputSchema: obj({
      historico: str('Histórico de exemplo, como aparece no extrato'), tipo: str('saida ou entrada', { enum: ['saida', 'entrada'] }),
      acao: str('O que fazer com as próximas linhas', { enum: ['criar', 'transferir', 'ignorar'] }),
      contaDoPlanoId: int('Conta do plano'), centroDeCustoId: int('Centro de custo'), fornecedorId: int('Fornecedor'), clienteId: int('Cliente'), funcionarioId: int('Funcionário'),
      outraContaBancariaId: int('Outra conta da empresa (transferir)'), descricao: str('Descrição do lançamento'), excluirId: int('Regra a desligar (só isso)'),
    }),
    permissions: ['update_financeiro', 'importar_extrato_bots'], risk: 'draft',
    run: async (ctx, input, deps) => {
      const remove = positiveInt(input.excluirId);
      if (remove) return deps.api.call(ctx, 'PATCH', `financial/statement-rules/${remove}/inactive`);
      if (!input.historico) throw new ToolRefusal('Informe o histórico de exemplo');
      if (input.tipo !== 'saida' && input.tipo !== 'entrada') throw new ToolRefusal('Diga se é saída ou entrada');
      const rule = await deps.api.call(ctx, 'PUT', 'financial/statement-rules', {
        body: {
          example: text(input.historico, 200), direction: input.tipo === 'saida' ? 'out' : 'in', action: input.acao ?? 'criar',
          chartAccountId: input.contaDoPlanoId, costCenterId: input.centroDeCustoId, supplierId: input.fornecedorId, customerId: input.clienteId,
          employeeId: input.funcionarioId, otherBankAccountId: input.outraContaBancariaId, description: input.descricao ? text(input.descricao, 255) : undefined,
        },
      });
      return { salva: true, regra: rule };
    },
  },
];
