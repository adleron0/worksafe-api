import { brl, positiveInt, text } from './actors';
import { ToolDefinition, ToolRefusal } from './tool.types';
import type { ToolDeps } from './tool.deps';

/**
 * Retenções e guias de imposto (Helena, do Fiscal, e o Financeiro): faturamento
 * dos 12 meses (RBT12 do Simples), o que o mês deve pagar, a conferência de uma
 * guia contra as notas e as retenções, o relatório de impostos retidos pelos
 * clientes e a marca "informado na guia". O motivo: o cliente retém o imposto
 * da nota e a guia do mês cobra de novo.
 */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const int = (description: string) => ({ type: 'integer', description });
const num = (description: string) => ({ type: 'number', description });

const VIEW = ['view_nfse'];
const EMIT = ['emitir_nfse'];
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const RETENTION_TAXES = ['iss', 'inss', 'ir', 'pis', 'cofins', 'csll'];
const api = (deps: ToolDeps) => deps.api;
const monthBr = (month: string) => String(month).split('-').reverse().join('/');
const pctBr = (n: number) => `${String(n).replace('.', ',')}%`;
const needMonth = (value: unknown, what = 'o mês') => {
  const month = String(value ?? '');
  if (!MONTH.test(month)) throw new ToolRefusal(`Informe ${what} no formato AAAA-MM`);
  return month;
};
const SOURCE_LABEL: Record<string, string> = { extrato: 'extrato do PGDAS-D', digitado: 'digitado', notas: 'soma das notas', falta: 'FALTA' };
const ORIGIN_LABEL: Record<string, string> = { notas_sistema: 'notas do sistema', emitidas_fora: 'emitidas fora (ambiente nacional)', extrato: 'extrato do PGDAS-D', digitado: 'digitado' };
const semesterBr = (period: string) => `${period.endsWith('1') ? '1º' : '2º'} semestre de ${period.slice(0, 4)}`;
const VERDICT_LABEL: Record<string, string> = {
  ok: 'confere', divergente: 'não confere', retencao_nao_declarada: 'retenção de ISS não declarada (pagaria em dobro)', duplicada: 'imposto cobrado em dobro',
  incompleta: 'faltam dados para fechar a conta', informativa: 'só o que foi retido (o resto depende de folha)',
};

const slimMonths = (rows: any[]) => rows.map((r) => ({
  mes: r.month, faturamento: r.value, comIssRetido: r.issWithheldValue, origem: SOURCE_LABEL[r.source] ?? r.source,
  composicao: (r.origins ?? []).map((o: string) => ORIGIN_LABEL[o] ?? o).join(' + ') || undefined,
  notasDoSistema: r.invoices?.count ? { quantidade: r.invoices.count, valor: r.invoices.value } : undefined,
  emitidasFora: r.elsewhere?.count ? { quantidade: r.elsewhere.count, valor: r.elsewhere.value } : undefined,
  obs: r.saved?.notes ?? undefined,
}));

const slimCheck = (c: any) => ({
  id: c.id, cnpj: c.entity?.tradeName ?? c.entityId, guia: c.kindLabel, competencia: c.month, valorDaGuia: c.guideValue, esperado: c.expectedValue, diferenca: c.difference,
  resultado: VERDICT_LABEL[c.verdict] ?? c.verdict, verdict: c.verdict, resumo: c.summary, contaAPagarId: c.payableId, conferidaEm: c.createdAt, por: c.userName ?? undefined,
});

export const TAX_TOOLS: ToolDefinition[] = [
  {
    name: 'faturamento_12_meses',
    title: 'Vendo o faturamento dos 12 meses',
    description: 'Faturamento (receita bruta) mês a mês de um CNPJ do grupo, para o Simples Nacional: os 12 meses anteriores ao mês escolhido (RBT12), a faixa, a alíquota efetiva do DAS e o % de ISS que as notas com ISS retido do mês devem informar. Diz de onde veio cada mês: extrato do PGDAS-D, digitado, soma das notas (do sistema + emitidas fora, lidas do ambiente nacional) ou FALTA. Use antes de calcular ou conferir imposto.',
    inputSchema: obj({ empresaId: int('CNPJ do grupo (empresas_do_grupo); vazio = o padrão'), mes: str('Mês de referência (AAAA-MM; padrão: o mês atual)') }),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const res = (await api(deps).call(ctx, 'GET', 'fiscal/revenue', { query: { entityId: positiveInt(input.empresaId) || undefined, month: input.mes || undefined } })) as any;
      return {
        cnpj: `${res.entity.tradeName} (${res.entity.cnpj})`, empresaId: res.entity.id, simples: res.entity.simples, anexo: res.annex, mesDeReferencia: res.month,
        meses: slimMonths(res.months), rbt12: res.rbt12, mesesQueFaltam: res.missing, completo: res.complete,
        aliquotas: res.rates, issDasNotasDoMes: res.issNoteRate === null ? `não dá para calcular (faltam ${res.issNoteRateMissing.map(monthBr).join(', ')})` : pctBr(res.issNoteRate),
        proximoPasso: res.missing.length ? 'Faltam meses: peça o extrato do PGDAS-D em PDF (o mais recente traz os 12 meses anteriores) e leia com ler_extrato_simples; só se a pessoa não tiver, pergunte mês a mês e grave com salvar_faturamento_mensal.' : undefined,
        link: '/financeiro/fiscal/impostos',
      };
    },
  },
  {
    name: 'salvar_faturamento_mensal',
    title: 'Salvando o faturamento',
    description: 'Grava o faturamento (receita bruta) de um ou mais meses de um CNPJ que a PESSOA disse na conversa (origem "digitado"), para o cálculo do Simples: valor do mês e, se souber, quanto dele teve ISS retido pelos clientes. Prefira ler_extrato_simples quando houver o PDF do PGDAS-D. Valor vazio apaga o mês salvo e volta a valer a soma das notas. Nunca invente nem estime valor.',
    inputSchema: obj({
      empresaId: int('CNPJ do grupo (empresas_do_grupo); vazio = o padrão'),
      meses: {
        type: 'array', description: 'Meses a gravar',
        items: obj({ mes: str('AAAA-MM'), faturamento: num('Receita bruta do mês em reais (vazio = apagar o salvo)'), comIssRetido: num('Parte com ISS retido pelos clientes, se souber'), obs: str('De onde veio o número (ex.: PGDAS-D, contador)') }, ['mes']),
      },
    }, ['meses']),
    permissions: EMIT, risk: 'draft',
    run: async (ctx, input, deps) => {
      const list = Array.isArray(input.meses) ? input.meses : [];
      if (!list.length) throw new ToolRefusal('Informe os meses');
      const months = list.map((m: any) => ({ month: needMonth(m.mes), value: m.faturamento ?? null, issWithheldValue: m.comIssRetido ?? null, notes: m.obs ? text(m.obs, 255) : null }));
      const res = (await api(deps).call(ctx, 'PUT', 'fiscal/revenue', { body: { entityId: positiveInt(input.empresaId) || undefined, months, source: 'bot' } })) as any;
      return { ok: true, gravados: months.length, cnpj: res.entity.tradeName, rbt12: res.rbt12, mesesQueFaltam: res.missing, aliquotas: res.rates, link: '/financeiro/fiscal/impostos' };
    },
  },
  {
    name: 'ler_extrato_simples',
    title: 'Lendo o extrato do Simples',
    description: 'Lê o PDF do extrato do PGDAS-D (Extrato do Simples Nacional) que a pessoa anexou nesta conversa e grava de uma vez o faturamento dos meses da seção "Receitas Brutas Anteriores" (mercado interno + externo), com origem "extrato". A leitura dos números é feita pelo sistema, não por você: não transcreva valores. O CNPJ sai do próprio extrato. Devolve os meses gravados, o que mudou e se o RBT12 impresso bate.',
    inputSchema: obj({ empresaId: int('CNPJ do grupo esperado (opcional: o extrato já diz o CNPJ)'), arquivo: str('Nome do PDF, se houver mais de um anexado') }),
    permissions: EMIT, risk: 'draft', botsOnly: true,
    run: async (ctx, input, deps) => {
      if (!ctx.conversationId) throw new ToolRefusal('O extrato precisa vir anexado na conversa com a Helena no sistema (ou enviado na tela Fiscal → Impostos e guias).');
      const conversation = await deps.prisma.ai_Conversation.findFirst({ where: { id: ctx.conversationId, companyId: ctx.companyId }, select: { id: true } });
      if (!conversation) throw new ToolRefusal('Conversa não encontrada');
      const messages = await deps.prisma.ai_Message.findMany({ where: { conversationId: conversation.id, role: 'user' }, orderBy: { id: 'desc' }, take: 30, select: { content: true } });
      const wanted = input.arquivo ? String(input.arquivo).toLowerCase() : '';
      const pdfs = messages.flatMap((m) => (((m.content ?? {}) as any).attachments ?? []) as Array<{ name: string; mediaType: string; key: string }>).filter((a) => a.mediaType === 'application/pdf' && String(a.key).startsWith(`ai/${ctx.companyId}/${conversation.id}/`));
      const file = (wanted ? pdfs.find((a) => a.name.toLowerCase().includes(wanted)) : null) ?? pdfs[0];
      if (!file) throw new ToolRefusal('Não achei PDF anexado nesta conversa. Peça à pessoa para anexar o extrato do PGDAS-D (portal do Simples → PGDAS-D → Consultar extrato).');
      const buffer = await deps.storage.get(file.key);
      const res = (await api(deps).call(ctx, 'POST', 'fiscal/revenue/pgdas', { body: { pdfBase64: buffer.toString('base64'), entityId: positiveInt(input.empresaId) || undefined } })) as any;
      const changed = (res.saved ?? []).filter((m: any) => m.changed === 'mudou');
      return {
        ok: true, arquivo: file.name, cnpj: `${res.entity.tradeName} (${res.entity.cnpj})`, empresaId: res.entity.id, periodoDeApuracao: res.pa ? monthBr(res.pa) : null,
        gravados: (res.saved ?? []).map((m: any) => ({ mes: m.month, faturamento: m.value, antes: m.before, situacao: m.changed })),
        mudaram: changed.length ? changed.map((m: any) => `${monthBr(m.month)}: ${brl(m.before)} → ${brl(m.value)}`) : undefined,
        rbt12Impresso: res.rbt12Check ? { valor: res.rbt12Check.printed, somaDosMeses: res.rbt12Check.sum, bate: res.rbt12Check.matches } : undefined,
        proximoPasso: 'Diga à pessoa quantos meses gravou (e os que mudaram, com o valor antigo e o novo). Se o RBT12 impresso não bater com a soma, avise.',
        link: '/financeiro/fiscal/impostos',
      };
    },
  },
  {
    name: 'perguntas_do_faturamento',
    title: 'Vendo o que falta perguntar',
    description: 'O que falta para o faturamento dos 12 meses e as escolhas do Simples de cada CNPJ (o "!" no seu rosto): meses sem faturamento e, desde 2027, a escolha de IBS/CBS do semestre não informada. Use quando a pessoa abrir a conversa sem assunto ou perguntar o que você precisa.',
    inputSchema: obj({}),
    permissions: VIEW, risk: 'read',
    run: async (ctx, _input, deps) => {
      const rows = (await api(deps).call(ctx, 'GET', 'fiscal/revenue/questions')) as any[];
      return {
        perguntas: rows.map((r) => ({ tipo: r.kind, empresaId: r.entityId, cnpj: r.tradeName, pergunta: r.text, meses: r.months, semestre: r.period })),
        comoPerguntar: rows.length ? 'Uma pergunta por vez, curta. Faltando meses, peça o PDF do extrato do PGDAS-D (ler_extrato_simples). IBS/CBS: dentro do DAS ou fora (regime regular)? Se a pessoa não souber, é com o contador.' : 'Nada pendente.',
        link: '/financeiro/fiscal/impostos',
      };
    },
  },
  {
    name: 'salvar_regime_ibs_cbs',
    title: 'Salvando a escolha de IBS/CBS',
    description: 'Grava, para um CNPJ e um semestre (a partir de 2027), se o IBS e a CBS vão dentro do DAS (das) ou fora, apurados no regime regular (regular). Com "regular", a conferência do DAS espera a guia sem as parcelas de CBS e IBS. Só grave o que a pessoa ou o contador disseram; nunca suponha.',
    inputSchema: obj({
      empresaId: int('CNPJ do grupo (empresas_do_grupo)'),
      semestre: str('AAAA-1 (janeiro a junho) ou AAAA-2 (julho a dezembro); também aceita um mês AAAA-MM'),
      regime: str('das = dentro do DAS; regular = fora do DAS (regime regular)', { enum: ['das', 'regular'] }),
      obs: str('De onde veio a informação (ex.: contador)'),
    }, ['empresaId', 'semestre', 'regime']),
    permissions: EMIT, risk: 'draft',
    run: async (ctx, input, deps) => {
      const res = (await api(deps).call(ctx, 'PUT', 'fiscal/simples-periods', { body: { entityId: positiveInt(input.empresaId) || undefined, period: input.semestre, ibsCbsRegime: input.regime, notes: input.obs ? text(input.obs, 255) : null } })) as any;
      return { ok: true, empresaId: res.entityId, semestre: semesterBr(res.period), escolha: res.ibsCbsRegime === 'regular' ? 'IBS/CBS fora do DAS (regime regular)' : 'IBS/CBS dentro do DAS', link: '/financeiro/fiscal/impostos' };
    },
  },
  {
    name: 'impostos_do_mes',
    title: 'Calculando os impostos do mês',
    description: 'Quanto o mês deve pagar de Simples (DAS) num CNPJ: receita do mês, receita com ISS retido, RBT12, alíquota efetiva, DAS esperado por tributo (já sem o ISS que os clientes retiveram), o % de ISS que as notas do mês deviam informar, retenções federais e os avisos. Não grava nada.',
    inputSchema: obj({ empresaId: int('CNPJ do grupo'), mes: str('Competência (AAAA-MM; padrão: o mês passado)') }),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const res = (await api(deps).call(ctx, 'GET', 'fiscal/tax-month', { query: { entityId: positiveInt(input.empresaId) || undefined, month: input.mes || undefined } })) as any;
      return {
        cnpj: `${res.entity.tradeName} (${res.entity.cnpj})`, competencia: res.month, receita: res.revenue, receitaComIssRetido: res.issWithheldRevenue, origemDaReceita: res.revenueSource,
        rbt12: res.rbt12, mesesQueFaltamNoRbt12: res.rbt12Missing, aliquotas: res.rates,
        dasEsperado: res.das ? { total: res.das.total, porTributo: res.das.byTribute, seARetencaoNaoForDeclarada: res.das.totalIfNotDeclared, pagariaAMais: res.das.overpayIfNotDeclared, ibsCbsForaDoDas: res.das.ibsCbsOutside ? res.das.outsideDas : undefined } : null,
        ibsCbs: res.ibsCbs ? { semestre: semesterBr(res.ibsCbs.semester), escolha: res.ibsCbs.regime ?? 'NÃO INFORMADA (contei dentro do DAS)', dasSeForFora: res.ibsCbs.dasIfRegular?.total } : undefined,
        issDasNotas: res.issNoteRate === null ? 'sem base' : pctBr(res.issNoteRate),
        notas: { quantidade: res.notes.count, valor: res.notes.value, issRetidoPelosClientes: res.notes.issRetained, retencoesFederais: res.notes.federal },
        retencoesNoFinanceiro: res.retentions, avisos: res.warnings,
      };
    },
  },
  {
    name: 'conferir_guia_imposto',
    title: 'Conferindo a guia de imposto',
    description: 'Confere uma guia de imposto (DAS do Simples, ISS do município, INSS/DCTFWeb ou DARF) contra as notas e as retenções da competência e grava a conferência no histórico (guias_conferidas). Passe o que está escrito na guia: tipo, CNPJ, período de apuração, valor total e, no DAS, a composição por tributo. Receita e receita com ISS retido só quando a pessoa ou o PGDAS-D informarem. Devolve o esperado, a diferença e o resultado: ok, divergente, retencao_nao_declarada (o ISS retido foi cobrado de novo), duplicada, incompleta ou informativa.',
    inputSchema: obj({
      tipo: str('Tipo da guia', { enum: ['das', 'iss', 'inss', 'darf'] }),
      empresaId: int('CNPJ do grupo dono da guia (empresas_do_grupo; confira o CNPJ impresso)'),
      competencia: str('Período de apuração (AAAA-MM)'),
      valorTotal: num('Valor total da guia (principal, sem multa e juros)'),
      composicao: obj({ irpj: num('IRPJ'), csll: num('CSLL'), cofins: num('COFINS (até 2026)'), pis: num('PIS (até 2026)'), cbs: num('CBS (desde 2027)'), ibs: num('IBS (desde 2027)'), cpp: num('CPP / INSS patronal'), iss: num('ISS'), inss: num('INSS'), ir: num('IR') }),
      receitaDoMes: num('Receita bruta do mês, se a guia ou o PGDAS-D mostrar (vazio = a do sistema)'),
      receitaComIssRetido: num('Parte da receita com ISS retido, se informada (vazio = a das notas e retenções)'),
      contaAPagarId: int('Conta a pagar da guia, se já lançada'),
      referencia: str('Número do documento da guia, se houver'),
    }, ['tipo', 'competencia', 'valorTotal']),
    permissions: VIEW, risk: 'draft',
    run: async (ctx, input, deps) => {
      const month = needMonth(input.competencia, 'a competência (período de apuração)');
      if (!(Number(input.valorTotal) > 0)) throw new ToolRefusal('Informe o valor total da guia');
      const res = (await api(deps).call(ctx, 'POST', 'fiscal/guide-checks', {
        body: {
          kind: input.tipo, entityId: positiveInt(input.empresaId) || undefined, month, guideValue: Number(input.valorTotal), parts: input.composicao ?? {},
          revenue: input.receitaDoMes ?? null, issWithheldRevenue: input.receitaComIssRetido ?? null, payableId: positiveInt(input.contaAPagarId) || undefined,
          reference: input.referencia ? text(input.referencia, 120) : undefined, botId: ctx.botId ?? undefined,
        },
      })) as any;
      const d = res.details ?? {};
      // o que falta perguntar para a conta fechar: só o que faltou, na hora da guia
      const perguntar = [
        ...(d.revenue === null || d.revenue === undefined ? [`o faturamento de ${monthBr(month)}`] : []),
        ...((d.rbt12Missing ?? []).length ? [`o faturamento de ${(d.rbt12Missing as string[]).map(monthBr).join(', ')} (melhor: o PDF do extrato do PGDAS-D, lido com ler_extrato_simples)`] : []),
        ...(d.ibsCbs && !d.ibsCbs.regime ? [`se o CNPJ escolheu IBS/CBS dentro do DAS ou fora no ${semesterBr(d.ibsCbs.semester)} (grave com salvar_regime_ibs_cbs)`] : []),
      ];
      return {
        ...slimCheck(res),
        perguntarAPessoa: perguntar.length ? perguntar : undefined,
        conta: { receita: d.revenue, receitaComIssRetido: d.issWithheldRevenue, origemDaReceita: d.revenueSource, rbt12: d.rbt12, mesesQueFaltam: d.rbt12Missing, aliquotas: d.rates, dasEsperado: d.das, issDasNotas: d.issNoteRate },
        porTributo: d.comparison, retencoesPendentesDeMarcar: d.retentions?.pending ?? 0, avisos: d.warnings,
        proximoPasso: perguntar.length ? `Pergunte só isto, de forma curta, e confira de novo depois: ${perguntar.join('; ')}.` : res.verdict === 'ok' && (d.retentions?.pending ?? 0) > 0 ? 'ofereça marcar_retencoes_informadas deste mês' : undefined,
        link: '/financeiro/fiscal/impostos',
      };
    },
  },
  {
    name: 'guias_conferidas',
    title: 'Vendo as guias conferidas',
    description: 'Histórico das guias de imposto conferidas (DAS, ISS, INSS, DARF): CNPJ, competência, valor da guia, esperado, diferença e resultado. O Financeiro olha aqui antes de pagar uma guia.',
    inputSchema: obj({ empresaId: int('CNPJ do grupo'), competencia: str('AAAA-MM'), tipo: str('Tipo', { enum: ['das', 'iss', 'inss', 'darf'] }) }),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const rows = (await api(deps).call(ctx, 'GET', 'fiscal/guide-checks', { query: { entityId: positiveInt(input.empresaId) || undefined, month: input.competencia || undefined, kind: input.tipo || undefined, limit: 30 } })) as any[];
      return { total: rows.length, guias: rows.map(slimCheck), link: '/financeiro/fiscal' };
    },
  },
  {
    name: 'retencoes_do_mes',
    title: 'Vendo os impostos retidos pelos clientes',
    description: 'Relatório de impostos retidos pelos clientes (ISS, INSS, IR, PIS, COFINS, CSLL) por mês da nota, no financeiro: totais, quantos ainda não foram marcados como informados na guia, as guias de imposto lançadas no mês e os alertas (cliente reteve e pagou cheio, recebido menor que o líquido, imposto retido e também cobrado na guia).',
    inputSchema: obj({ de: str('Mês inicial (AAAA-MM; padrão: 5 meses antes do final)'), ate: str('Mês final (AAAA-MM; padrão: o atual)'), empresaId: int('Só este CNPJ do grupo') }),
    permissions: ['list_financeiro'], risk: 'read',
    run: async (ctx, input, deps) => {
      const res = (await api(deps).call(ctx, 'GET', 'financial/retentions', { query: { from: input.de || undefined, to: input.ate || undefined, entityId: positiveInt(input.empresaId) || undefined } })) as any;
      return {
        de: res.from, ate: res.to, totalRetido: res.total, porImposto: res.totals,
        meses: (res.months ?? []).filter((m: any) => m.count || m.guides?.length).map((m: any) => ({
          mes: m.month, total: m.total, porImposto: m.totals, retencoes: m.count, naoMarcadasComoInformadas: m.pending,
          guias: (m.guides ?? []).map((g: any) => ({ contaAPagarId: g.id, guia: g.label, valor: g.value, situacao: g.status, vencimento: g.dueDate })),
        })),
        alertas: (res.alerts ?? []).slice(0, 30).map((a: any) => ({ tipo: a.type, gravidade: a.severity, mensagem: a.message, contaAReceberId: a.financialRecordId, contaAPagarId: a.payableId, nota: a.invoiceNumber, cliente: a.customer })),
        link: '/financeiro/retencoes',
      };
    },
  },
  {
    name: 'marcar_retencoes_informadas',
    title: 'Preparando a marca de retenções informadas',
    description: 'Prepara a marca "informado na guia" nas retenções de um mês (todas ou só alguns impostos), depois que a guia do mês foi conferida e descontou o retido. Some o alerta de "retido e pago" no financeiro. desfazer=true tira a marca. Só marca quando a pessoa confirma no cartão.',
    inputSchema: obj({
      mes: str('Mês das notas (AAAA-MM)'), empresaId: int('Só as retenções deste CNPJ do grupo'),
      impostos: { type: 'array', items: { type: 'string', enum: RETENTION_TAXES }, description: 'Impostos (vazio = todos)' },
      desfazer: { type: 'boolean', description: 'true = tirar a marca' },
    }, ['mes']),
    permissions: ['update_financeiro'], risk: 'sensitive',
    prepare: async (ctx, input, deps) => {
      const month = needMonth(input.mes);
      const taxes = Array.isArray(input.impostos) && input.impostos.length ? input.impostos.filter((t: string) => RETENTION_TAXES.includes(t)) : RETENTION_TAXES;
      const entityId = positiveInt(input.empresaId) || undefined;
      const report = (await api(deps).call(ctx, 'GET', 'financial/retentions', { query: { from: month, to: month, entityId } })) as any;
      const rows = ((report.rows ?? []) as any[]).filter((r) => taxes.includes(r.tax) && (input.desfazer ? !!r.declaredAt : !r.declaredAt));
      if (!rows.length) throw new ToolRefusal(input.desfazer ? `Nenhuma retenção de ${monthBr(month)} marcada como informada` : `Nenhuma retenção de ${monthBr(month)} pendente de marcar`);
      const total = Math.round(rows.reduce((s, r) => s + Number(r.value), 0) * 100) / 100;
      const byTax = [...new Set(rows.map((r) => r.label))].join(', ');
      return {
        summary: input.desfazer ? `Tirar a marca "informado na guia" de ${rows.length} retenção(ões) de ${monthBr(month)}?` : `Marcar ${rows.length} retenção(ões) de ${monthBr(month)} (${brl(total)}) como informadas na guia?`,
        details: [{ label: 'Mês', value: monthBr(month) }, { label: 'Impostos', value: byTax }, { label: 'Total retido', value: brl(total) }, ...(input.desfazer ? [] : [{ label: 'Atenção', value: 'só marque se a guia do mês descontou o que os clientes retiveram' }])],
        payload: { month, taxes, entityId: entityId ?? null, undo: !!input.desfazer },
      };
    },
    execute: async (ctx, payload, deps) => {
      const res = (await api(deps).call(ctx, 'POST', 'financial/retentions/declare', { body: { month: payload.month, taxes: payload.taxes, entityId: payload.entityId ?? undefined, undo: payload.undo } })) as any;
      return { message: payload.undo ? `${res.updated} retenção(ões) voltaram a pendentes.` : `${res.updated} retenção(ões) marcadas como informadas na guia.`, link: '/financeiro/retencoes' };
    },
  },
  {
    name: 'informar_retencao_recebimento',
    title: 'Informando a retenção na conta a receber',
    description: 'Informa (ou corrige) os impostos que o cliente reteve numa conta a receber: o líquido acompanha e a retenção entra no relatório, para não ser paga de novo na guia. Use quando o cliente pagou menos que a nota por causa de retenção. Cada imposto com alíquota % ou valor em reais (valor vale mais). Lista vazia apaga as retenções.',
    inputSchema: obj({
      contaAReceberId: int('Id da conta a receber'),
      retencoes: { type: 'array', description: 'Impostos retidos', items: obj({ imposto: str('Imposto', { enum: RETENTION_TAXES }), aliquota: num('Alíquota em %'), valor: num('Valor retido em reais') }, ['imposto']) },
    }, ['contaAReceberId', 'retencoes']),
    permissions: ['update_financeiro'], risk: 'draft',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.contaAReceberId);
      if (!id) throw new ToolRefusal('Informe a conta a receber');
      const retentions = (Array.isArray(input.retencoes) ? input.retencoes : []).map((r: any) => ({ tax: r.imposto, rate: r.aliquota ?? null, value: r.valor ?? null }));
      const res = (await api(deps).call(ctx, 'PUT', `financial/receivables/${id}/retentions`, { body: { retentions } })) as any;
      return { ok: true, contaAReceberId: id, valor: res.value, liquido: res.netValue, retencoes: res.retentions, link: '/financeiro/receber' };
    },
  },
];
