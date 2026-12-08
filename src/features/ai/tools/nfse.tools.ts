import { createHash } from 'crypto';
import { brl, positiveInt, text } from './actors';
import { ToolContext, ToolDefinition, ToolRefusal } from './tool.types';
import type { ToolDeps } from './tool.deps';

/** Impressão do rascunho mostrado no cartão (tomador, valores, serviço, ambiente, descrição). */
const invoiceFingerprint = (inv: any) => createHash('sha256').update(JSON.stringify([inv?.taker?.document ?? null, inv?.taker?.name ?? null, Number(inv?.grossValue ?? 0), Number(inv?.netValue ?? 0), inv?.service?.nationalCode ?? null, inv?.environment ?? null, inv?.description ?? null])).digest('hex');

/**
 * Notas fiscais de serviço (NFS-e Nacional) pelo assistente: consultar, ver o
 * que falta notar, simular, preparar rascunho e — com confirmação no cartão —
 * emitir, cancelar e reenviar. As ferramentas chamam as rotas da área fiscal
 * (as mesmas da tela), com as permissões da pessoa. Emitir nota nunca sai
 * sozinho: nem no modo automático.
 */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const int = (description: string) => ({ type: 'integer', description });
const num = (description: string) => ({ type: 'number', description });
const ids = (description: string) => ({ type: 'array', items: { type: 'integer' }, description });

const VIEW = ['view_nfse'];
const EMIT = ['emitir_nfse'];
const CANCEL = ['cancelar_nfse'];
const STATUS = ['rascunho', 'emitindo', 'autorizada', 'rejeitada', 'cancelada', 'substituida'];
const api = (deps: ToolDeps) => deps.api;
const link = (id: number) => `/financeiro/notas/${id}`;

/** O que a nota cobre: uma origem do sistema (parcela, boletim, OL, contrato, inscrições) ou avulsa. */
const NOTE_INPUT = {
  origem: str('De onde a nota nasce: parcela, boletim (medição de obra), locacao (OL do contrato), contrato (inteiro, saldo ou valor livre), inscricoes (turma aberta paga) ou avulsa', { enum: ['parcela', 'boletim', 'locacao', 'contrato', 'inscricoes', 'avulsa'] }),
  contratoId: int('Contrato (parcela, boletim, locação ou contrato)'),
  parcelaIds: ids('Parcelas do contrato (origem parcela)'),
  boletimId: int('Boletim de medição de obra (origem boletim)'),
  olId: int('Ordem de locação do contrato (origem locacao)'),
  modo: str('Nota do contrato: total, saldo ou livre', { enum: ['total', 'saldo', 'livre'] }),
  inscricaoIds: ids('Inscrições pagas de turma aberta (origem inscricoes): uma pessoa física ou várias da mesma empresa'),
  clienteId: int('Cliente tomador (avulsa)'),
  empresaId: int('CNPJ do grupo que emite (empresas_do_grupo). Vazio = o da origem (contrato, turma) ou o padrão'),
  servicoFiscalId: int('Serviço fiscal (avulsa; nas outras origens vem sugerido)'),
  valor: num('Valor do serviço (avulsa ou contrato em valor livre)'),
  descricao: str('Discriminação do serviço (opcional: vem sugerida)'),
  competencia: str('Competência (AAAA-MM-DD; padrão hoje)'),
  vencimento: str('Vencimento da conta a receber (AAAA-MM-DD; vazio = regra da origem; na avulsa, padrão 30 dias)'),
  issRetido: { type: 'boolean', description: 'ISS retido pelo cliente (avulsa)' },
  retencoes: obj({ inss: num('INSS %'), ir: num('IR %'), csll: num('CSLL %'), pis: num('PIS %'), cofins: num('COFINS %') }),
};

/** Corpo da nota a partir da entrada do assistente (origem sugerida pela API, ou avulsa). */
async function noteBody(ctx: ToolContext, input: Record<string, any>, deps: ToolDeps): Promise<Record<string, unknown>> {
  const origem = String(input.origem ?? 'avulsa');
  const query: Record<string, unknown> | null =
    origem === 'parcela' ? { kind: 'installments', contractId: input.contratoId, installmentIds: (input.parcelaIds ?? []).join(',') }
      : origem === 'boletim' ? { kind: 'measurement', contractId: input.contratoId, measurementId: input.boletimId }
        : origem === 'locacao' ? { kind: 'rental', contractId: input.contratoId, rentalId: input.olId }
          : origem === 'contrato' ? { kind: 'contract', contractId: input.contratoId, mode: input.modo ?? 'saldo' }
            : origem === 'inscricoes' ? { kind: 'subscriptions', subscriptionIds: (input.inscricaoIds ?? []).join(',') }
              : null;
  const retentions = input.retencoes ? Object.fromEntries(Object.entries(input.retencoes).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, { rate: v }])) : undefined;
  if (query) {
    if (origem !== 'inscricoes' && !positiveInt(input.contratoId)) throw new ToolRefusal('Informe o contrato');
    const suggested = (await api(deps).call(ctx, 'GET', 'fiscal/invoices/from-origin', { query })) as Record<string, any>;
    return {
      ...suggested,
      // local da prestação: a cidade da obra (OS) ou do cliente que a origem sugeriu
      ...(suggested.place?.city && suggested.place?.uf ? { placeCity: suggested.place.city, placeUf: suggested.place.uf } : {}),
      ...(positiveInt(input.empresaId) ? { entityId: Number(input.empresaId) } : {}),
      ...(input.descricao ? { description: text(input.descricao, 2000) } : {}),
      ...(input.competencia ? { competence: input.competencia } : {}),
      ...(origem === 'contrato' && input.modo === 'livre' && input.valor ? { grossValue: Number(input.valor), origin: { ...suggested.origin, mode: 'livre' } } : {}),
      ...(input.vencimento ? { receivable: { dueDate: input.vencimento } } : {}),
      ...(retentions ? { retentions } : {}),
    };
  }
  if (!positiveInt(input.clienteId)) throw new ToolRefusal('Na nota avulsa, informe o cliente (buscar_clientes)');
  if (!(Number(input.valor) > 0)) throw new ToolRefusal('Informe o valor do serviço');
  // sem serviço informado, vale o serviço fiscal padrão da empresa
  let serviceCodeId = positiveInt(input.servicoFiscalId);
  if (!serviceCodeId) {
    const services = (await api(deps).call(ctx, 'GET', 'fiscal/service-codes', { query: positiveInt(input.empresaId) ? { entityId: input.empresaId } : {} })) as Array<{ id: number; isDefault: boolean }>;
    // a lista já vem só com os serviços que o CNPJ emite: o padrão, senão o primeiro
    serviceCodeId = (services.find((sv) => sv.isDefault) ?? services[0])?.id ?? null;
    if (!serviceCodeId) throw new ToolRefusal('Nenhum serviço fiscal cadastrado para este CNPJ: cadastre em Fiscal → Serviços fiscais');
  }
  return {
    takerKind: 'cliente', customerId: Number(input.clienteId), serviceCodeId,
    ...(positiveInt(input.empresaId) ? { entityId: Number(input.empresaId) } : {}),
    grossValue: Number(input.valor), description: input.descricao ? text(input.descricao, 2000) : '', competence: input.competencia,
    issWithheld: !!input.issRetido, retentions: retentions ?? {},
    receivable: { create: true, dueDate: input.vencimento || new Date(Date.now() + 27 * 86400000).toISOString().slice(0, 10) },
  };
}

/** Resumo legível da prévia (cartão e resposta ao modelo). */
function previewLines(preview: any): { label: string; value: string }[] {
  const c = preview.calc ?? {};
  const out = [
    ...(preview.emitter?.tradeName ? [{ label: 'Emitente', value: `${preview.emitter.tradeName} (${preview.emitter.cnpj})` }] : []),
    { label: 'Tomador', value: `${preview.taker?.name ?? '—'} (${preview.taker?.document ?? 'sem documento'})` },
    { label: 'Valor', value: brl(c.gross ?? 0) },
  ];
  if (c.issWithheld && c.issValue) out.push({ label: 'ISS retido', value: brl(c.issValue) });
  for (const [tax, line] of Object.entries(c.federal ?? {}) as Array<[string, any]>) if (line?.value > 0) out.push({ label: `${tax.toUpperCase()} retido`, value: brl(line.value) });
  out.push({ label: 'Líquido', value: brl(c.net ?? 0) });
  out.push({ label: 'Competência', value: String(preview.competence ?? '').split('-').reverse().join('/') });
  if (preview.origin?.label) out.push({ label: 'Origem', value: preview.origin.label });
  out.push({ label: 'Ambiente', value: preview.environment === 'producao' ? 'Produção (vale de verdade)' : 'Testes (sem valor fiscal)' });
  return out;
}

const slimInvoice = (inv: any) => ({
  emitente: inv.entity?.tradeName ?? null,
  id: inv.id, numero: inv.number, situacao: inv.status, ambiente: inv.environment, emitidaFora: inv.provider === 'externa',
  tomador: inv.taker?.name, documento: inv.taker?.document, servico: inv.service?.name, competencia: inv.competence,
  valor: inv.grossValue, liquido: inv.netValue, emitidaEm: inv.issuedAt, origem: inv.origin?.label ?? null, link: link(inv.id),
});

export const NFSE_TOOLS: ToolDefinition[] = [
  {
    name: 'notas_fiscais',
    title: 'Consultando notas fiscais',
    description: 'Lista as notas fiscais de serviço (NFS-e): número, situação (rascunho, enviando, autorizada, rejeitada, cancelada, substituída), tomador, valor, líquido e competência, com os totais das autorizadas.',
    inputSchema: obj({
      situacao: str('Situação', { enum: STATUS }), busca: str('Tomador, CPF/CNPJ, número ou descrição'),
      competenciaDe: str('Competência a partir de (AAAA-MM-DD)'), competenciaAte: str('Competência até (AAAA-MM-DD)'), clienteId: int('Cliente'),
      empresaId: int('Só as notas deste CNPJ do grupo (empresas_do_grupo)'),
    }),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const res = (await api(deps).call(ctx, 'GET', 'fiscal/invoices', { query: { status: input.situacao, q: input.busca, from: input.competenciaDe, to: input.competenciaAte, customerId: input.clienteId, entityId: input.empresaId, limit: 30 } })) as any;
      return { total: res.total, resumo: res.summary, notas: (res.data ?? []).map(slimInvoice) };
    },
  },
  {
    name: 'ver_nota_fiscal',
    title: 'Abrindo a nota fiscal',
    description: 'Detalhe de uma nota fiscal: tomador, serviço, valores e retenções, chave de acesso, mensagens de rejeição, contas a receber ligadas e o histórico.',
    inputSchema: obj({ id: int('Id da nota') }, ['id']),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.id);
      if (!id) throw new ToolRefusal('Informe a nota');
      const inv = (await api(deps).call(ctx, 'GET', `fiscal/invoices/${id}`)) as any;
      return {
        ...slimInvoice(inv), descricao: inv.description, issRetido: inv.issWithheld, iss: inv.issValue, retencoesFederais: inv.federalRetentions,
        chave: inv.accessKey, mensagens: inv.messages, motivoCancelamento: inv.cancelReason,
        contasAReceber: (inv.receivables ?? []).map((r: any) => ({ id: r.id, valor: r.netValue ?? r.value, situacao: r.status, vencimento: r.dueDate })),
        historico: (inv.events ?? []).map((e: any) => ({ quando: e.createdAt, o_que: e.kind })),
      };
    },
  },
  {
    name: 'notas_a_emitir',
    title: 'Vendo as notas a emitir',
    description: 'O que está pronto para ter nota fiscal: inscrições pagas de turma aberta sem nota e parcelas/boletins liberados no A faturar ainda sem nota. Use antes de sugerir emissões.',
    inputSchema: obj({}),
    permissions: VIEW, risk: 'read',
    run: async (ctx, _input, deps) => {
      const training = (await api(deps).call(ctx, 'GET', 'fiscal/training/pending')) as any[];
      let billing: unknown[] | string = 'sem permissão para ver o A faturar';
      if (ctx.permissions.includes('list_financeiro')) {
        try {
          const queue = (await api(deps).call(ctx, 'GET', 'commercial/contracts/billing')) as any;
          const rows = ((queue?.rows ?? []) as any[]).filter((r) => r.stage === 'liberada' && !r.record);
          billing = rows.slice(0, 40).map((r) => ({
            contrato: r.contractNumber, cliente: r.customer?.name ?? null, valor: r.value, vencimentoSugerido: r.suggestedDue ?? null,
            oQue: r.source === 'parcela' ? `parcela ${r.number}/${r.total}${r.description ? ` · ${r.description}` : ''}` : r.description,
            // como pedir a nota desta linha nas ferramentas de nota
            comoEmitir: r.source === 'parcela' ? { origem: 'parcela', contratoId: r.contractId, parcelaIds: [r.id] }
              : r.source === 'obra' ? { origem: 'boletim', contratoId: r.contractId, boletimId: r.measurementId }
                : r.rental?.id ? { origem: 'locacao', contratoId: r.contractId, olId: r.rental.id } : null,
          }));
        } catch {
          billing = 'não consegui ler o A faturar agora';
        }
      }
      return {
        inscricoesPagasSemNota: training.filter((t) => !t.invoice).map((t) => ({ inscricaoId: t.subscriptionId, aluno: t.name, empresa: t.customer?.name ?? null, turma: [t.courseName, t.className].filter(Boolean).join(' · '), valor: t.value, pagoEm: t.paidAt })),
        rascunhosDeInscricao: training.filter((t) => t.invoice).map((t) => ({ inscricaoId: t.subscriptionId, aluno: t.name, notaId: t.invoice.id, situacao: t.invoice.status })),
        aFaturarSemNota: billing,
        dica: 'Parcela: origem parcela com contratoId e parcelaIds. Boletim: origem boletim. Inscrições da mesma empresa vão numa nota só.',
      };
    },
  },
  {
    name: 'saldo_notas_contrato',
    title: 'Vendo as notas do contrato',
    description: 'Notas fiscais de um contrato e o saldo a notar (valor do contrato menos as notas autorizadas), com as notas do contrato que ainda têm saldo para cobrar parcelas.',
    inputSchema: obj({ contratoId: int('Contrato') }, ['contratoId']),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.contratoId);
      if (!id) throw new ToolRefusal('Informe o contrato');
      return api(deps).call(ctx, 'GET', `fiscal/contracts/${id}/summary`);
    },
  },
  {
    name: 'simular_nota_fiscal',
    title: 'Simulando a nota fiscal',
    description: 'Mostra como a nota sairia, sem gravar nada: tomador, valor, retenções, líquido, discriminação, o que impede emitir (erros) e avisos. Serve para parcela, boletim, locação, contrato, inscrições ou nota avulsa.',
    inputSchema: obj(NOTE_INPUT, ['origem']),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const body = await noteBody(ctx, input, deps);
      const preview = (await api(deps).call(ctx, 'POST', 'fiscal/invoices/preview', { body })) as any;
      return { podeEmitir: preview.canEmit, resumo: previewLines(preview), descricao: preview.description, erros: preview.errors, avisos: preview.warnings };
    },
  },
  {
    name: 'rascunho_nota_fiscal',
    title: 'Preparando o rascunho da nota',
    description: 'Cria a nota fiscal como RASCUNHO (não emite) para a pessoa revisar na tela. Bom para preparar as notas do mês. Mesma entrada da simulação.',
    inputSchema: obj(NOTE_INPUT, ['origem']),
    permissions: EMIT, risk: 'draft',
    run: async (ctx, input, deps) => {
      const body = await noteBody(ctx, input, deps);
      const inv = (await api(deps).call(ctx, 'POST', 'fiscal/invoices', { body })) as any;
      return { ...slimInvoice(inv), mensagem: 'Rascunho criado. A pessoa revisa e emite na tela (ou peça emitir_nota_fiscal com o rascunhoId).' };
    },
  },
  {
    name: 'emitir_nota_fiscal',
    title: 'Preparando a emissão da nota',
    description: 'Prepara a emissão de uma NFS-e (de uma origem, avulsa ou de um rascunho já criado). O cartão mostra tomador, valor, retenções, líquido e o ambiente; a nota só é emitida quando a pessoa confirma. Erros de cadastro aparecem antes, sem cartão.',
    inputSchema: obj({ rascunhoId: int('Rascunho ou nota rejeitada já existente (em vez da origem)'), ...NOTE_INPUT }),
    permissions: EMIT, risk: 'sensitive',
    prepare: async (ctx, input, deps) => {
      const draftId = positiveInt(input.rascunhoId);
      if (draftId) {
        const inv = (await api(deps).call(ctx, 'GET', `fiscal/invoices/${draftId}`)) as any;
        if (!['rascunho', 'rejeitada'].includes(inv.status)) throw new ToolRefusal(`A nota ${draftId} está ${inv.status}: só rascunho ou rejeitada pode ser emitida`);
        return {
          summary: `Emitir a NFS-e de ${inv.taker?.name ?? 'tomador'} no valor de ${brl(inv.grossValue)}?`,
          details: [
            { label: 'Tomador', value: `${inv.taker?.name} (${inv.taker?.document})` }, { label: 'Valor', value: brl(inv.grossValue) },
            { label: 'Líquido', value: brl(inv.netValue) }, { label: 'Serviço', value: inv.service?.name ?? inv.service?.nationalCode ?? '—' },
            { label: 'Ambiente', value: inv.environment === 'producao' ? 'Produção (vale de verdade)' : 'Testes (sem valor fiscal)' },
          ],
          payload: { draftId, fingerprint: invoiceFingerprint(inv) },
        };
      }
      if (!input.origem) throw new ToolRefusal('Informe a origem da nota ou o rascunhoId');
      const body = await noteBody(ctx, input, deps);
      const preview = (await api(deps).call(ctx, 'POST', 'fiscal/invoices/preview', { body })) as any;
      if (!preview.canEmit) throw new ToolRefusal(`Ainda não dá para emitir: ${preview.errors.join(' ')}`);
      const details = previewLines(preview);
      if (preview.warnings?.length) details.push({ label: 'Avisos', value: preview.warnings.join(' ') });
      // nunca automático: emitir nota fiscal sempre passa pela confirmação humana
      return { summary: `Emitir a NFS-e de ${preview.taker?.name} no valor de ${brl(preview.calc?.gross ?? 0)}?`, details, payload: { body: { ...body, description: preview.description } }, auto: false };
    },
    execute: async (ctx, payload, deps) => {
      if (payload.draftId && payload.fingerprint) {
        // o rascunho pode ter sido editado entre o cartão e o clique: emite só o que a pessoa viu
        const current = (await api(deps).call(ctx, 'GET', `fiscal/invoices/${payload.draftId}`)) as any;
        if (invoiceFingerprint(current) !== payload.fingerprint) throw new ToolRefusal('O rascunho da nota mudou depois do cartão: peça um cartão novo para conferir antes de emitir.');
      }
      const inv = (payload.draftId
        ? await api(deps).call(ctx, 'POST', `fiscal/invoices/${payload.draftId}/emit`)
        : await api(deps).call(ctx, 'POST', 'fiscal/invoices', { body: { ...payload.body, emit: true } })) as any;
      const ok = inv.status === 'autorizada';
      return {
        message: ok ? `NFS-e nº ${inv.number} autorizada${inv.environment === 'restrita' ? ' (ambiente de testes)' : ''}.` : inv.status === 'rejeitada' ? `A nota foi rejeitada: ${(inv.messages ?? []).map((m: any) => m.message).join(' ')}` : 'Nota enviada, sem resposta ainda: confira na ficha.',
        link: link(inv.id), data: slimInvoice(inv),
      };
    },
  },
  {
    name: 'cancelar_nota_fiscal',
    title: 'Preparando o cancelamento da nota',
    description: 'Prepara o cancelamento de uma NFS-e autorizada (com motivo). O cartão diz o que acontece com a cobrança (parcela volta para a faturar; inscrição paga continua paga). Só cancela quando a pessoa confirma. Nota com conta já recebida não cancela: substitua.',
    inputSchema: obj({ id: int('Id da nota'), motivo: str('Motivo (pelo menos 15 letras)'), codigo: str('1 erro na emissão, 2 serviço não prestado, 9 outros', { enum: ['1', '2', '9'] }) }, ['id', 'motivo']),
    permissions: CANCEL, risk: 'sensitive',
    prepare: async (ctx, input, deps) => {
      const id = positiveInt(input.id);
      if (!id) throw new ToolRefusal('Informe a nota');
      const reason = text(input.motivo, 255);
      if (reason.length < 15) throw new ToolRefusal('Explique o motivo do cancelamento (pelo menos 15 letras)');
      const inv = (await api(deps).call(ctx, 'GET', `fiscal/invoices/${id}`)) as any;
      if (inv.status !== 'autorizada') throw new ToolRefusal(`A nota está ${inv.status}: só nota autorizada pode ser cancelada`);
      const kind = inv.origin?.kind;
      const effect = kind === 'installments' || kind === 'measurement' || kind === 'rental' ? 'o faturamento é desfeito (volta para a faturar)'
        : kind === 'subscriptions' ? 'o pagamento da inscrição continua; só a nota sai dele'
          : (inv.receivables ?? []).length ? 'a conta a receber em aberto é cancelada' : 'não há cobrança ligada';
      return {
        summary: `Cancelar a NFS-e nº ${inv.number} de ${inv.taker?.name} (${brl(inv.grossValue)})? Não dá para desfazer; ${effect}.`,
        details: [{ label: 'Motivo', value: reason }, { label: 'Efeito', value: effect }, { label: 'Ambiente', value: inv.environment === 'producao' ? 'Produção' : 'Testes' }],
        payload: { id, reason, reasonCode: Number(input.codigo ?? 9) },
      };
    },
    execute: async (ctx, payload, deps) => {
      const inv = (await api(deps).call(ctx, 'POST', `fiscal/invoices/${payload.id}/cancel`, { body: { reason: payload.reason, reasonCode: payload.reasonCode } })) as any;
      return { message: `NFS-e nº ${inv.number} cancelada.`, link: link(inv.id) };
    },
  },
  {
    name: 'rascunho_substituicao_nota',
    title: 'Preparando a nota substituta',
    description: 'Cria o rascunho da nota que vai SUBSTITUIR uma nota autorizada (para corrigir dados quando a conta já foi recebida). A pessoa corrige e emite na tela; ao emitir, a nota antiga fica substituída.',
    inputSchema: obj({ id: int('Id da nota autorizada') }, ['id']),
    permissions: [...CANCEL, ...EMIT], risk: 'draft',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.id);
      if (!id) throw new ToolRefusal('Informe a nota');
      const draft = (await api(deps).call(ctx, 'POST', `fiscal/invoices/${id}/replace`)) as any;
      return { ...slimInvoice(draft), mensagem: 'Rascunho da substituta criado: corrija na tela e emita.' };
    },
  },
  {
    name: 'reenviar_nota_fiscal',
    title: 'Preparando o envio da nota',
    description: 'Prepara o envio do PDF e do XML de uma nota autorizada por e-mail (ao contato fiscal do tomador ou ao e-mail informado). Só envia quando a pessoa confirma.',
    inputSchema: obj({ id: int('Id da nota'), para: str('E-mail(s) separados por vírgula (vazio = contato fiscal da nota)') }, ['id']),
    permissions: EMIT, risk: 'sensitive',
    prepare: async (ctx, input, deps) => {
      const id = positiveInt(input.id);
      if (!id) throw new ToolRefusal('Informe a nota');
      const inv = (await api(deps).call(ctx, 'GET', `fiscal/invoices/${id}`)) as any;
      if (inv.status !== 'autorizada') throw new ToolRefusal('Só nota autorizada pode ser enviada');
      const to = text(input.para, 500) || inv.taker?.email;
      if (!to) throw new ToolRefusal('O tomador não tem e-mail: informe para quem enviar');
      return { summary: `Enviar a NFS-e nº ${inv.number} para ${to}?`, details: [{ label: 'Tomador', value: inv.taker?.name ?? '—' }, { label: 'Anexos', value: 'PDF (DANFSe) e XML' }], payload: { id, to } };
    },
    execute: async (ctx, payload, deps) => {
      await api(deps).call(ctx, 'POST', `fiscal/invoices/${payload.id}/send`, { body: { to: payload.to } });
      return { message: `Nota enviada para ${payload.to}.`, link: link(payload.id) };
    },
  },
  // ------------------------------------------------------------ situação e cadastros

  {
    name: 'situacao_fiscal',
    title: 'Vendo a situação fiscal',
    description: 'Como está a área fiscal de cada CNPJ do grupo: ambiente (Testes ou Produção), certificado digital (se tem e quantos dias faltam para vencer), se já pode emitir e o que falta configurar. Use antes de emitir ou quando algo der erro de configuração.',
    inputSchema: obj({}),
    permissions: VIEW, risk: 'read',
    run: async (ctx, _input, deps) => {
      const rows = (await api(deps).call(ctx, 'GET', 'fiscal/settings/overview')) as any[];
      return {
        cnpjs: rows.map((r) => ({
          empresaId: r.entityId, nome: r.tradeName, cnpj: r.cnpj,
          ambiente: r.environment === 'producao' ? 'Produção (notas valem de verdade)' : 'Testes (sem valor fiscal)',
          certificado: !r.hasCertificate ? 'não enviado' : r.certificateDaysLeft == null ? 'enviado' : r.certificateDaysLeft < 0 ? 'VENCIDO' : `vence em ${r.certificateDaysLeft} dia(s)`,
          prontoParaEmitir: r.ready, falta: r.pending,
        })),
        configurar: '/financeiro/fiscal',
      };
    },
  },
  {
    name: 'servicos_fiscais',
    title: 'Vendo os serviços fiscais',
    description: 'Serviços fiscais cadastrados (código de tributação nacional, alíquota do ISS, retenções padrão e qual é o padrão). Use para escolher o servicoFiscalId de uma nota avulsa. Com empresaId, só os que aquele CNPJ emite.',
    inputSchema: obj({ empresaId: int('CNPJ do grupo (empresas_do_grupo)') }),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const rows = (await api(deps).call(ctx, 'GET', 'fiscal/service-codes', { query: positiveInt(input.empresaId) ? { entityId: input.empresaId } : {} })) as any[];
      return rows.map((r) => ({
        servicoFiscalId: r.id, nome: r.name, codigoNacional: r.nationalCode, descricaoDoCodigo: r.nationalLabel, padrao: r.isDefault,
        aliquotaIss: r.issRate ?? 'a do município', locacao: !!r.rental, retencoesPadrao: r.defaults?.retentions ?? null, issRetidoPadrao: !!r.defaults?.issWithheld,
      }));
    },
  },
  {
    name: 'conferir_nota_fiscal',
    title: 'Conferindo a nota no ambiente nacional',
    description: 'Consulta no ambiente nacional uma nota que ficou "enviando" (sem resposta) ou rejeitada por falha de comunicação: se foi autorizada, completa número e chave; se não chegou lá, volta para rascunho para enviar de novo. Não emite nada novo.',
    inputSchema: obj({ id: int('Id da nota') }, ['id']),
    permissions: EMIT, risk: 'draft',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.id);
      if (!id) throw new ToolRefusal('Informe a nota');
      const inv = (await api(deps).call(ctx, 'POST', `fiscal/invoices/${id}/check`)) as any;
      return { ...slimInvoice(inv), mensagens: inv.messages ?? [] };
    },
  },
  {
    name: 'excluir_rascunho_nota',
    title: 'Preparando a exclusão do rascunho',
    description: 'Prepara a exclusão de um rascunho de nota (ou de nota rejeitada) que não vai mais ser emitido. Nota autorizada não se exclui: cancele ou substitua. Só exclui quando a pessoa confirma.',
    inputSchema: obj({ id: int('Id do rascunho') }, ['id']),
    permissions: EMIT, risk: 'sensitive',
    prepare: async (ctx, input, deps) => {
      const id = positiveInt(input.id);
      if (!id) throw new ToolRefusal('Informe o rascunho');
      const inv = (await api(deps).call(ctx, 'GET', `fiscal/invoices/${id}`)) as any;
      if (!['rascunho', 'rejeitada'].includes(inv.status)) throw new ToolRefusal(`A nota está ${inv.status}: só rascunho ou rejeitada pode ser excluída`);
      return {
        summary: `Excluir o rascunho de nota de ${inv.taker?.name ?? 'tomador'} (${brl(inv.grossValue)})?`,
        details: [{ label: 'Tomador', value: inv.taker?.name ?? '—' }, { label: 'Valor', value: brl(inv.grossValue) }, ...(inv.origin?.label ? [{ label: 'Origem', value: `${inv.origin.label} (volta a ficar sem nota)` }] : [])],
        payload: { id },
      };
    },
    execute: async (ctx, payload, deps) => {
      await api(deps).call(ctx, 'DELETE', `fiscal/invoices/${payload.id}`);
      return { message: 'Rascunho de nota excluído.', link: '/financeiro/notas' };
    },
  },
  {
    name: 'registrar_nota_emitida_fora',
    title: 'Preparando o registro da nota emitida fora',
    description: 'Registra uma nota que já foi emitida FORA do sistema (portal nacional, sistema antigo): número, data e, se houver, a chave de acesso. Entra nas notas, no saldo do contrato e gera a conta a receber; se for de parcela ou boletim, fatura a origem. Não manda nada ao ambiente nacional. Precisa da confirmação no cartão.',
    inputSchema: obj({
      numero: str('Número da nota'), emitidaEm: str('Data de emissão (AAAA-MM-DD; padrão hoje)'),
      chave: str('Chave de acesso (50 dígitos), se tiver'), url: str('Link da nota no portal, se tiver'),
      ...NOTE_INPUT,
    }, ['numero', 'origem']),
    permissions: EMIT, risk: 'sensitive',
    prepare: async (ctx, input, deps) => {
      const number = text(input.numero, 20);
      if (!number) throw new ToolRefusal('Informe o número da nota');
      const body = await noteBody(ctx, input, deps);
      const preview = (await api(deps).call(ctx, 'POST', 'fiscal/invoices/preview', { body })) as any;
      const details = previewLines(preview).filter((line) => line.label !== 'Ambiente');
      details.unshift({ label: 'Número', value: number });
      if (input.emitidaEm) details.push({ label: 'Emitida em', value: String(input.emitidaEm).split('-').reverse().join('/') });
      return {
        summary: `Registrar a nota nº ${number} de ${preview.taker?.name ?? 'tomador'} (${brl(preview.calc?.gross ?? 0)}), emitida fora do sistema?`,
        details,
        payload: { body: { ...body, description: preview.description, number, issuedAt: input.emitidaEm || undefined, accessKey: input.chave || undefined, externalUrl: input.url || undefined } },
      };
    },
    execute: async (ctx, payload, deps) => {
      const inv = (await api(deps).call(ctx, 'POST', 'fiscal/invoices/external', { body: payload.body })) as any;
      return { message: `Nota nº ${inv.number} registrada.`, link: link(inv.id), data: slimInvoice(inv) };
    },
  },

  // ------------------------------------------------------------ notas recebidas (serviços que a empresa tomou)

  {
    name: 'notas_recebidas',
    title: 'Consultando notas recebidas',
    description: 'Notas fiscais de serviço que fornecedores emitiram CONTRA a empresa (baixadas do ambiente nacional): emitente, número, valor, líquido, retenções e a situação (nova = ainda não tratada, lancada = virou conta a pagar, ignorada, cancelada). Diz também quando foi a última busca.',
    inputSchema: obj({
      situacao: str('Situação', { enum: ['nova', 'lancada', 'ignorada', 'cancelada'] }), busca: str('Emitente, CNPJ ou número'),
      empresaId: int('Só as tomadas por este CNPJ do grupo'),
    }),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const res = (await api(deps).call(ctx, 'GET', 'fiscal/received', { query: { status: input.situacao, q: input.busca, entityId: input.empresaId } })) as any;
      const rows = (res.data ?? []) as any[];
      return {
        porSituacao: res.byStatus, ultimaBusca: res.syncedAt, total: rows.length,
        notas: rows.slice(0, 40).map((r) => ({
          id: r.id, tomador: r.entity?.tradeName ?? null, emitente: r.issuerName, cnpjEmitente: r.issuerDocument, numero: r.number, emitidaEm: r.issuedAt, competencia: r.competence,
          valor: r.grossValue, liquido: r.netValue, issRetido: r.issWithheld ? r.issValue : 0, situacao: r.status, contaAPagarId: r.payableId,
        })),
        link: '/financeiro/notas/recebidas',
      };
    },
  },
  {
    name: 'buscar_notas_recebidas',
    title: 'Buscando notas recebidas no ambiente nacional',
    description: 'Busca no ambiente nacional as notas novas emitidas contra os CNPJs do grupo (usa o certificado de cada um) e guarda no sistema como "nova". Não lança nada no financeiro. Depois use notas_recebidas.',
    inputSchema: obj({ empresaId: int('Só este CNPJ do grupo (vazio = todos com certificado)') }),
    permissions: VIEW, risk: 'draft',
    run: async (ctx, input, deps) => {
      const res = (await api(deps).call(ctx, 'POST', 'fiscal/received/sync', { body: positiveInt(input.empresaId) ? { entityId: Number(input.empresaId) } : {} })) as any;
      return { novas: res.created, lidas: res.seen, erros: res.errors ?? [], link: '/financeiro/notas/recebidas' };
    },
  },
  {
    name: 'lancar_nota_recebida',
    title: 'Preparando a conta a pagar da nota recebida',
    description: 'Prepara o lançamento de uma nota recebida como conta a pagar: fornecedor (o cadastrado pelo CNPJ ou um novo), valor líquido (padrão; retenções ficam para a guia), vencimento, e opcionalmente conta do plano e centro de custo (fin_plano_de_contas, fin_cadastros). Só lança quando a pessoa confirma.',
    inputSchema: obj({
      id: int('Id da nota recebida (notas_recebidas)'), vencimento: str('Vencimento (AAAA-MM-DD)'), valor: num('Valor a pagar (vazio = líquido da nota)'),
      fornecedorId: int('Fornecedor já cadastrado (vazio = acha pelo CNPJ ou cadastra)'), contaDoPlanoId: int('Conta do plano de contas (despesa)'),
      centroDeCustoId: int('Centro de custo'), formaPagamento: str('Forma de pagamento (pix, boleto, transferencia...)'), descricao: str('Descrição (padrão: NFS-e nº · emitente)'),
    }, ['id', 'vencimento']),
    permissions: ['view_nfse', 'create_financeiro'], risk: 'sensitive',
    prepare: async (ctx, input, deps) => {
      const id = positiveInt(input.id);
      if (!id) throw new ToolRefusal('Informe a nota recebida');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(input.vencimento ?? ''))) throw new ToolRefusal('Informe o vencimento (AAAA-MM-DD)');
      const row = (await api(deps).call(ctx, 'GET', `fiscal/received/${id}`)) as any;
      if (row.status === 'lancada') throw new ToolRefusal('Esta nota já virou conta a pagar');
      if (row.status === 'cancelada') throw new ToolRefusal('Esta nota foi cancelada pelo emitente: não lance');
      const value = Number(input.valor) > 0 ? Number(input.valor) : Number(row.netValue);
      const details = [
        { label: 'Emitente', value: `${row.issuerName} (${row.issuerDocument})` }, { label: 'Nota', value: `nº ${row.number ?? '—'}` },
        { label: 'Valor da nota', value: brl(row.grossValue) }, { label: 'A pagar', value: brl(value) },
        { label: 'Vencimento', value: String(input.vencimento).split('-').reverse().join('/') },
        ...(row.entity?.tradeName ? [{ label: 'Tomador', value: row.entity.tradeName }] : []),
      ];
      if (Number(row.grossValue) !== value) details.push({ label: 'Atenção', value: 'a diferença (retenções) é recolhida na guia' });
      return {
        summary: `Lançar a nota nº ${row.number ?? id} de ${row.issuerName} como conta a pagar de ${brl(value)}?`,
        details,
        payload: {
          id, body: {
            dueDate: input.vencimento, value, supplierId: positiveInt(input.fornecedorId) || undefined, chartAccountId: positiveInt(input.contaDoPlanoId) || undefined,
            costCenterId: positiveInt(input.centroDeCustoId) || undefined, paymentMethod: input.formaPagamento ? text(input.formaPagamento, 30) : undefined,
            description: input.descricao ? text(input.descricao, 255) : undefined,
          },
        },
      };
    },
    execute: async (ctx, payload, deps) => {
      const res = (await api(deps).call(ctx, 'POST', `fiscal/received/${payload.id}/payable`, { body: payload.body })) as any;
      return { message: 'Conta a pagar lançada a partir da nota recebida.', link: "/financeiro/pagar", data: { contaAPagarId: res.payableId } };
    },
  },
  {
    name: 'ignorar_nota_recebida',
    title: 'Marcando a nota recebida',
    description: 'Marca uma nota recebida como ignorada (não vira conta a pagar: já paga por outro caminho, duplicada, não é da empresa) ou desfaz (volta para nova).',
    inputSchema: obj({ id: int('Id da nota recebida'), desfazer: { type: 'boolean', description: 'true = volta para nova' } }, ['id']),
    permissions: VIEW, risk: 'draft',
    run: async (ctx, input, deps) => {
      const id = positiveInt(input.id);
      if (!id) throw new ToolRefusal('Informe a nota recebida');
      await api(deps).call(ctx, 'POST', `fiscal/received/${id}/ignore`, { body: input.desfazer ? { undo: true } : {} });
      return { ok: true, situacao: input.desfazer ? 'nova' : 'ignorada', link: '/financeiro/notas/recebidas' };
    },
  },

  // ------------------------------------------------------------ contador

  {
    name: 'pacote_do_contador',
    title: 'Montando o resumo do mês para o contador',
    description: 'Resumo fiscal de um mês para mandar ao contador: notas emitidas em produção (autorizadas, canceladas, substituídas, com totais) e notas recebidas no mês, por CNPJ. O ZIP com XML e PDF sai na tela de notas (menu ⋯ → Pacote do contador): devolve o link.',
    inputSchema: obj({ mes: str('Mês (AAAA-MM; padrão: o mês passado)'), empresaId: int('Só este CNPJ do grupo') }),
    permissions: VIEW, risk: 'read',
    run: async (ctx, input, deps) => {
      const now = new Date();
      const fallback = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(input.mes ?? '')) ? String(input.mes) : fallback;
      const [y, m] = month.split('-').map(Number);
      const from = `${month}-01`;
      const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
      const entityId = positiveInt(input.empresaId) || undefined;
      const issued = (await api(deps).call(ctx, 'GET', 'fiscal/invoices', { query: { from, to, entityId, environment: 'producao', limit: 1 } })) as any;
      const summary = issued.summary ?? {};
      const count = (status: string) => Number(summary.byStatus?.[status] ?? 0);
      const sum = (rows: any[], field: string) => Math.round(rows.reduce((acc, r) => acc + Number(r[field] ?? 0), 0) * 100) / 100;
      const received = (await api(deps).call(ctx, 'GET', 'fiscal/received', { query: { entityId } })) as any;
      const inMonth = ((received.data ?? []) as any[]).filter((r) => String(r.competence ?? r.issuedAt ?? '').slice(0, 7) === month);
      return {
        mes: month,
        emitidas: {
          autorizadas: count('autorizada'), valorAutorizado: Number(summary.gross ?? 0), liquidoAutorizado: Number(summary.net ?? 0), issAutorizado: Number(summary.iss ?? 0),
          canceladas: count('cancelada'), substituidas: count('substituida'), rascunhosOuRejeitadasNoMes: count('rascunho') + count('rejeitada'),
        },
        recebidas: { quantidade: inMonth.length, valor: sum(inMonth, 'grossValue'), aindaNaoTratadas: inMonth.filter((r) => r.status === 'nova').length },
        baixarZip: '/financeiro/notas (menu ⋯ → Pacote do contador)', link: '/financeiro/notas',
      };
    },
  },
];
