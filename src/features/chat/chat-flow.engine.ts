import { normalizeText } from './chat.settings';

/**
 * Motor da trilha de entrada (plano 02, peça 2). Funções puras: recebem o
 * desenho da trilha (caixinhas ligadas), o estado da conversa e o que o
 * cliente escreveu, e devolvem o que responder, o estado novo e, quando a
 * trilha acaba, para onde a conversa vai. O mesmo motor roda no atendimento
 * de verdade e no simulador da tela.
 *
 * Regras de bom senso:
 * - uma resposta automática por mensagem do cliente (os textos seguidos saem juntos);
 * - "menu" volta ao começo, "0" chama uma pessoa (vai para a recepção);
 * - na 2ª resposta não entendida (configurável) a conversa vai para uma pessoa;
 * - a IA só entra com texto livre e sempre confirma antes de encaminhar.
 */

export type NodeType = 'message' | 'menu' | 'question' | 'condition' | 'ai' | 'sector' | 'bot' | 'end';
export const NODE_TYPES: NodeType[] = ['message', 'menu', 'question', 'condition', 'ai', 'sector', 'bot', 'end'];
export const VALIDATIONS = ['texto', 'nome', 'cpf_cnpj', 'email', 'numero', 'cidade'] as const;
export const CONDITIONS = ['horario', 'cliente', 'os_aberta', 'proposta_aberta'] as const;
export type Validation = (typeof VALIDATIONS)[number];
export type ConditionRule = (typeof CONDITIONS)[number];

export interface FlowOption { id: string; label: string; keywords?: string; description?: string; next?: string | null }
export interface FlowHours { dias: number[]; inicio: string; fim: string }
export interface FlowNode {
  id: string;
  type: NodeType;
  /** mensagem, pergunta, menu: o texto; enviar ao setor / bot / encerrar: texto opcional para o cliente */
  text?: string;
  next?: string | null;
  /** menu e IA */
  options?: FlowOption[];
  /** menu: texto livre passa pela IA (que confirma) */
  ai?: boolean;
  /** pergunta */
  field?: string;
  validate?: Validation;
  /** condição */
  rule?: ConditionRule;
  hours?: FlowHours;
  yes?: string | null;
  no?: string | null;
  /** enviar ao setor / bot do setor */
  sectorId?: number | null;
}
export interface FlowSettings {
  /** para onde vai o que a trilha não resolver ("0", tentativas, tempo); null = setor do número */
  fallbackSectorId: number | null;
  /** quanto tempo a trilha espera a resposta do cliente */
  timeoutMin: number;
  /** cliente que volta depois de quantas horas passa pela trilha de novo */
  reentryHours: number;
  /** "Continuar com fulano?" para quem falou com alguém nos últimos N dias (0 = desligado) */
  continueDays: number;
  /** respostas não entendidas antes de passar para uma pessoa */
  maxAttempts: number;
  /** texto do "0" no menu */
  humanLabel: string;
}
export interface FlowDoc { start: string; nodes: Record<string, FlowNode>; settings: FlowSettings }

export interface FlowState {
  nodeId: string;
  waiting: null | 'menu' | 'question' | 'confirm' | 'continue' | 'ai';
  attempts: number;
  data: Record<string, string>;
  /** opção que a IA entendeu e espera confirmação */
  pending?: { option: number; via: 'ia' } | null;
  /** caixinhas por onde passou e o que escolheu (métricas e nota para a equipe) */
  path: { node: string; choice?: string; via?: string }[];
}

export interface Interactive {
  kind: 'buttons' | 'list';
  body: string;
  button?: string;
  rows: { id: string; title: string; description?: string }[];
}

export interface Finish {
  kind: 'sector' | 'recepcao' | 'bot' | 'end' | 'continue';
  sectorId: number | null;
  via: string;
  /** linha cinza para a equipe ("Escolheu 4 — Financeiro no menu") */
  note: string;
}

export interface StepOut { texts: string[]; interactive: Interactive | null; state: FlowState; finish: Finish | null }

export interface StepCtx {
  /** IA: escolhe uma opção pelo texto livre (null = sem IA ou não entendeu) */
  classify?: (text: string, options: { label: string; description?: string; keywords?: string }[]) => Promise<{ index: number; confidence: number } | null>;
  /** condições: cliente cadastrado, OS ou proposta aberta (horário o motor resolve) */
  check?: (rule: ConditionRule) => Promise<boolean>;
  now?: Date;
  /** simulador: dentro/fora do horário escolhido na tela */
  insideHours?: boolean;
  vars: { nome: string; primeiro_nome: string; empresa: string };
  /** WhatsApp oficial: o menu vai como lista/botões */
  interactive?: boolean;
  /** quem atendeu por último (para "Continuar com fulano?") */
  previous?: { userId: number; userName: string; sectorId: number | null; sectorName: string | null } | null;
  /** nomes dos setores (para as notas) */
  sectorName?: (id: number | null | undefined) => string | null;
}

export const DEFAULT_SETTINGS: FlowSettings = { fallbackSectorId: null, timeoutMin: 30, reentryHours: 12, continueDays: 7, maxAttempts: 2, humanLabel: 'Falar com uma pessoa' };

const MAX_STEPS = 25;
const NUMBER_WORDS: Record<string, number> = { zero: 0, um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9 };
const YES = /^(1|sim|s|isso|isso mesmo|certo|correto|exato|ok|okay|pode ser|positivo|confirmo|yes|uhum|aham|claro|👍)$/;
const NO = /^(2|nao|n|negativo|errado|outro|outro assunto|ver as opcoes|opcoes|ver opcoes|no)$/;
const HUMAN = /^(0|atendente|humano|pessoa|falar com (uma )?pessoa|falar com (um )?atendente|quero falar com (uma )?pessoa|quero (um )?atendente)$/;
const RESTART = /^(menu|inicio|voltar|recomecar|comecar de novo)$/;

const clean = (text: string) => normalizeText(text).replace(/[*_~.,!?;:()"']+/g, ' ').replace(/\s+/g, ' ').trim();

/** "1", "1️⃣", "um", "opção 1", "1 - orçamento" → 1. */
export function numberOf(text: string): number | null {
  const t = clean(text.replace(/⃣|️/g, ''));
  const m = t.match(/^(?:opcao|op|numero|n)?\s*(\d{1,2})(?:\s|$|-)/) ?? t.match(/^(\d{1,2})$/);
  if (m) return Number(m[1]);
  const w = t.match(/^(?:opcao\s+)?([a-z]+)$/);
  if (w && w[1] in NUMBER_WORDS) return NUMBER_WORDS[w[1]];
  return null;
}

/** Distância de edição pequena (aceita "finaceiro", "treinamneto"). */
function near(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 2) return false;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return dp[a.length][b.length] <= (a.length >= 8 ? 2 : 1);
}

const STOP = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'a', 'o', 'as', 'os', 'em', 'no', 'na', 'com', 'para', 'por', 'um', 'uma', 'sobre', 'meu', 'minha', 'quero', 'preciso', 'gostaria', 'falar']);
const termsOf = (option: FlowOption) => {
  const fromLabel = clean(option.label).split(' ').filter((w) => w.length > 3 && !STOP.has(w));
  const extra = String(option.keywords ?? '').split(/[,;\n]/).map((k) => clean(k)).filter(Boolean);
  return { words: fromLabel, phrases: extra };
};

/**
 * Qual opção do menu a resposta escolhe (índice), ou null. Número, o texto
 * da opção (também cortado, como o WhatsApp oficial devolve), palavras-chave
 * e sinônimos, sem acento e com pequenos erros de digitação.
 */
export function matchOption(text: string, options: FlowOption[]): number | null {
  const n = numberOf(text);
  if (n !== null) return n >= 1 && n <= options.length ? n - 1 : null;
  const t = clean(text);
  if (!t) return null;
  for (let i = 0; i < options.length; i++) {
    // a lista/botões do WhatsApp oficial devolvem o título cortado em 24/20 caracteres
    const label = clean(options[i].label);
    if (label && (t === label || t === clean(options[i].label.slice(0, 24)) || t === clean(options[i].label.slice(0, 20)))) return i;
  }
  const said = t.split(' ');
  const scores = options.map((option) => {
    const { words, phrases } = termsOf(option);
    let points = 0;
    for (const phrase of phrases) {
      if (!phrase) continue;
      if (phrase.includes(' ') ? ` ${t} `.includes(` ${phrase} `) : said.some((w) => w === phrase || (phrase.length > 4 && near(w, phrase)))) points += 2;
    }
    for (const word of words) if (said.some((w) => w === word || (word.length > 4 && near(w, word)))) points += 1;
    return points;
  });
  const best = Math.max(...scores);
  if (best <= 0) return null;
  const tops = scores.filter((s) => s === best).length;
  // empate entre opções: não adivinha (a IA ou o "não entendi" resolvem)
  return tops === 1 && text.length <= 160 ? scores.indexOf(best) : null;
}

/** {nome}, {primeiro_nome}, {empresa} e as respostas guardadas ({cnpj}, {cidade}…). */
export function fill(text: string, ctx: StepCtx, data: Record<string, string> = {}) {
  return String(text ?? '').replace(/\{([a-z_]+)\}/gi, (whole, key: string) => {
    const k = key.toLowerCase();
    if (k in ctx.vars) return (ctx.vars as Record<string, string>)[k] || '';
    if (k in data) return data[k];
    return whole;
  }).replace(/,\s*!/g, '!').replace(/\s+([!?.,])/g, '$1').trim();
}

/** O menu em texto numerado (WhatsApp não oficial e Instagram). */
export function menuText(node: FlowNode, settings: FlowSettings, ctx: StepCtx, data: Record<string, string>) {
  const lines = (node.options ?? []).map((o, i) => `${i + 1}  ${o.label}`);
  return `${fill(node.text ?? '', ctx, data)}\n\n${lines.join('\n')}\n\n0  ${settings.humanLabel}`.trim();
}

function menuInteractive(node: FlowNode, settings: FlowSettings, ctx: StepCtx, data: Record<string, string>): Interactive {
  const rows: { id: string; title: string; description?: string }[] = [...(node.options ?? []).map((o, i) => ({ id: `opt:${i + 1}`, title: o.label, description: o.description })), { id: 'opt:0', title: settings.humanLabel }];
  const buttons = rows.length <= 3 && rows.every((r) => r.title.length <= 20);
  return {
    kind: buttons ? 'buttons' : 'list',
    body: fill(node.text ?? '', ctx, data) || 'Escolha uma opção',
    button: buttons ? undefined : 'Ver opções',
    rows: rows.slice(0, 10).map((r) => ({ id: r.id, title: r.title.slice(0, buttons ? 20 : 24), ...(r.description && !buttons ? { description: r.description.slice(0, 72) } : {}) })),
  };
}

function yesNo(body: string, yes: string, no: string): Interactive {
  return { kind: 'buttons', body, rows: [{ id: 'opt:1', title: yes.slice(0, 20) }, { id: 'opt:2', title: no.slice(0, 20) }] };
}

/** Dentro do horário (fuso de São Paulo)? */
export function insideHours(hours: FlowHours | undefined, now = new Date()) {
  if (!hours) return true;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now).map((p) => [p.type, p.value]));
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  const minutes = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  const [hi, mi] = String(hours.inicio ?? '08:00').split(':').map(Number);
  const [hf, mf] = String(hours.fim ?? '18:00').split(':').map(Number);
  const start = hi * 60 + mi;
  const end = hf * 60 + mf;
  const inside = start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  return (hours.dias ?? []).includes(day) && inside;
}

/** Confere a resposta de uma pergunta; devolve o valor limpo ou null. */
export function validateAnswer(kind: Validation | undefined, text: string): string | null {
  const t = String(text ?? '').trim();
  if (!t) return null;
  switch (kind) {
    case 'cpf_cnpj': {
      const d = t.replace(/\D/g, '');
      return d.length === 11 || d.length === 14 ? d : null;
    }
    case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t) ? t.toLowerCase() : null;
    case 'numero': return /^\d+([.,]\d+)?$/.test(t.replace(/\s/g, '')) ? t.replace(/\s/g, '') : null;
    case 'nome': return t.length >= 2 && t.length <= 120 && /[a-zà-ú]/i.test(t) ? t.replace(/\s+/g, ' ') : null;
    case 'cidade': return t.length >= 2 && t.length <= 80 && /[a-zà-ú]/i.test(t) ? t.replace(/\s+/g, ' ') : null;
    default: return t.slice(0, 500);
  }
}

const HINT: Record<string, string> = {
  cpf_cnpj: 'Mande só os números do CPF (11) ou do CNPJ (14).',
  email: 'Mande um e-mail válido (ex.: nome@empresa.com.br).',
  numero: 'Mande só o número.',
  nome: 'Mande o nome, por favor.',
  cidade: 'Mande o nome da cidade, por favor.',
  texto: 'Pode escrever a resposta, por favor?',
};

// ---------------------------------------------------------------- execução

function freshState(doc: FlowDoc): FlowState {
  return { nodeId: doc.start, waiting: null, attempts: 0, data: {}, pending: null, path: [] };
}

interface Acc { texts: string[]; interactive: Interactive | null; state: FlowState; finish: Finish | null }

const sectorLabel = (ctx: StepCtx, id: number | null | undefined) => (id ? ctx.sectorName?.(id) ?? 'o setor' : 'a recepção');

function toHuman(doc: FlowDoc, acc: Acc, ctx: StepCtx, via: 'zero' | 'tentativas', extra?: string) {
  const sectorId = doc.settings.fallbackSectorId ?? null;
  acc.texts.push(via === 'zero' ? 'Certo! Já vou te passar para uma pessoa da equipe. Um instante.' : 'Vou te passar para uma pessoa da equipe, que continua por aqui. Um instante.');
  acc.finish = { kind: 'recepcao', sectorId, via, note: `${extra ?? (via === 'zero' ? 'Pediu para falar com uma pessoa' : `Não entendeu a trilha ${doc.settings.maxAttempts} vezes`)}: foi para ${sectorLabel(ctx, sectorId)}` };
  acc.interactive = null;
}

/** Segue as caixinhas a partir de `nodeId` até uma que espera o cliente (ou o fim). */
async function advance(doc: FlowDoc, acc: Acc, nodeId: string | null | undefined, ctx: StepCtx, via?: string) {
  let id = nodeId;
  for (let steps = 0; steps < MAX_STEPS; steps++) {
    const node = id ? doc.nodes[id] : undefined;
    if (!node) {
      // caixinha sem saída: vai para uma pessoa (nunca fica preso no robô)
      const sectorId = doc.settings.fallbackSectorId ?? null;
      acc.finish = { kind: 'recepcao', sectorId, via: via ?? 'menu', note: `A trilha terminou sem destino: foi para ${sectorLabel(ctx, sectorId)}` };
      return;
    }
    acc.state.nodeId = node.id;
    acc.state.attempts = 0;
    switch (node.type) {
      case 'message':
        if (node.text?.trim()) acc.texts.push(fill(node.text, ctx, acc.state.data));
        id = node.next;
        continue;
      case 'condition': {
        let ok: boolean;
        if (node.rule === 'horario') ok = ctx.insideHours ?? insideHours(node.hours, ctx.now ?? new Date());
        else ok = ctx.check ? await ctx.check(node.rule ?? 'cliente') : false;
        acc.state.path.push({ node: node.id, choice: ok ? 'sim' : 'nao' });
        id = ok ? node.yes : node.no;
        via = via ?? 'condicao';
        continue;
      }
      case 'menu':
        acc.state.waiting = 'menu';
        acc.texts.push(menuText(node, doc.settings, ctx, acc.state.data));
        acc.interactive = ctx.interactive ? menuInteractive(node, doc.settings, ctx, acc.state.data) : null;
        return;
      case 'question':
        acc.state.waiting = 'question';
        acc.texts.push(fill(node.text ?? '', ctx, acc.state.data) || 'Pode me dizer, por favor?');
        acc.interactive = null;
        return;
      case 'ai':
        acc.state.waiting = 'ai';
        acc.texts.push(fill(node.text ?? '', ctx, acc.state.data) || 'Me conta em poucas palavras o que você precisa.');
        acc.interactive = null;
        return;
      case 'sector':
      case 'bot': {
        if (node.text?.trim()) acc.texts.push(fill(node.text, ctx, acc.state.data));
        acc.interactive = null;
        const how = via ?? 'menu';
        const last = [...acc.state.path].reverse().find((p) => p.choice && p.node !== node.id);
        const said = how === 'ia' ? `A IA entendeu: ${last?.choice ?? 'assunto'} (o cliente confirmou)` : last?.choice ? `Escolheu "${last.choice}"` : 'Passou pela trilha';
        acc.finish = { kind: node.type, sectorId: node.sectorId ?? null, via: how, note: `${said}: foi para ${sectorLabel(ctx, node.sectorId)}${node.type === 'bot' ? ' (bot do setor)' : ''}` };
        return;
      }
      case 'end':
        if (node.text?.trim()) acc.texts.push(fill(node.text, ctx, acc.state.data));
        acc.interactive = null;
        acc.finish = { kind: 'end', sectorId: null, via: via ?? 'menu', note: 'A trilha encerrou a conversa' };
        return;
    }
  }
  const sectorId = doc.settings.fallbackSectorId ?? null;
  acc.finish = { kind: 'recepcao', sectorId, via: via ?? 'menu', note: `A trilha deu voltas demais: foi para ${sectorLabel(ctx, sectorId)}` };
}

/**
 * Começo da trilha. Com `firstText` (a 1ª mensagem do cliente), a IA tenta
 * entender o assunto já de cara quando o 1º menu aceita IA; se o cliente falou
 * com alguém há pouco, oferece continuar com essa pessoa.
 */
export async function startFlow(doc: FlowDoc, ctx: StepCtx, firstText = ''): Promise<StepOut> {
  const acc: Acc = { texts: [], interactive: null, state: freshState(doc), finish: null };
  const prev = ctx.previous;
  if (prev && doc.settings.continueDays > 0) {
    acc.state.waiting = 'continue';
    const who = prev.userName.split(' ')[0];
    const body = fill(`Olá, {primeiro_nome}! Quer continuar com ${who}${prev.sectorName ? ` (${prev.sectorName})` : ''}?`, ctx);
    acc.texts.push(`${body}\n\n1  Sim\n2  Outro assunto`);
    acc.interactive = ctx.interactive ? yesNo(body, 'Sim', 'Outro assunto') : null;
    return acc;
  }
  await advance(doc, acc, doc.start, ctx);
  // "IA primeiro": a 1ª mensagem já explica o assunto (texto livre, não é só "oi")
  const node = doc.nodes[acc.state.nodeId];
  if (acc.state.waiting === 'menu' && node?.ai && ctx.classify && isFreeText(firstText)) {
    const direct = matchOption(firstText, node.options ?? []);
    const guess = direct !== null && numberOf(firstText) === null ? { index: direct, confidence: 0.8 } : await ctx.classify(firstText, node.options ?? []).catch(() => null);
    if (guess && guess.confidence >= 0.6 && node.options?.[guess.index]) return confirmOut(acc, node, guess.index, ctx, acc.texts.slice(0, -1));
  }
  return acc;
}

/** "oi", "bom dia", "boa tarde, tudo bem?" não contam como assunto. */
function isFreeText(text: string) {
  const t = clean(text);
  if (!t || numberOf(t) !== null) return false;
  if (/^(oi+|ola|opa|e ai|eai|bom dia|boa tarde|boa noite|tudo bem|tudo bom|oi tudo bem|ola tudo bem|ola bom dia|oi bom dia|oi boa tarde|oi boa noite|alo|hello|hi)( tudo (bem|bom))?$/.test(t)) return false;
  return t.split(' ').length >= 3;
}

function confirmOut(acc: Acc, node: FlowNode, index: number, ctx: StepCtx, before: string[] = acc.texts): StepOut {
  const option = node.options![index];
  acc.state.waiting = 'confirm';
  acc.state.pending = { option: index, via: 'ia' };
  const body = fill(`Entendi que é sobre *${option.label}*, certo?`, ctx);
  acc.texts = [...before, `${body}\n\n1  Sim\n2  Ver as opções`];
  acc.interactive = ctx.interactive ? yesNo(body, 'Sim', 'Ver as opções') : null;
  return acc;
}

/** O cliente respondeu: segue a trilha a partir de onde ela está esperando. */
export async function inputFlow(doc: FlowDoc, state: FlowState, text: string, ctx: StepCtx): Promise<StepOut> {
  const acc: Acc = { texts: [], interactive: null, state: { ...state, data: { ...(state.data ?? {}) }, path: [...(state.path ?? [])] }, finish: null };
  const t = clean(text);
  if (RESTART.test(t)) {
    acc.state = freshState(doc);
    acc.state.path = [...(state.path ?? []), { node: state.nodeId, choice: 'menu' }];
    await advance(doc, acc, doc.start, ctx);
    return acc;
  }
  const node = doc.nodes[state.nodeId];
  if (state.waiting !== 'question' && HUMAN.test(t)) {
    acc.state.path.push({ node: state.nodeId, choice: '0' });
    toHuman(doc, acc, ctx, 'zero');
    return acc;
  }
  const retry = async (again: () => void | Promise<void>) => {
    acc.state.attempts = (state.attempts ?? 0) + 1;
    if (acc.state.attempts >= Math.max(1, doc.settings.maxAttempts)) {
      toHuman(doc, acc, ctx, 'tentativas');
      return;
    }
    await again();
  };

  switch (state.waiting) {
    case 'continue': {
      const prev = ctx.previous;
      if (YES.test(t) && prev) {
        acc.state.path.push({ node: 'continuar', choice: 'sim' });
        acc.texts.push(`Combinado! ${prev.userName.split(' ')[0]} continua com você por aqui.`);
        acc.finish = { kind: 'continue', sectorId: prev.sectorId, via: 'continuar', note: `Quis continuar com ${prev.userName}` };
        return acc;
      }
      acc.state.path.push({ node: 'continuar', choice: 'nao' });
      acc.state.waiting = null;
      await advance(doc, acc, doc.start, ctx);
      return acc;
    }
    case 'confirm': {
      const pending = state.pending;
      const option = pending && node?.options?.[pending.option];
      if (option && YES.test(t)) {
        acc.state.pending = null;
        acc.state.path.push({ node: node!.id, choice: option.label, via: 'ia' });
        await advance(doc, acc, option.next, ctx, 'ia');
        return acc;
      }
      acc.state.pending = null;
      acc.state.waiting = 'menu';
      if (node && NO.test(t)) {
        acc.texts.push(menuText(node, doc.settings, ctx, acc.state.data));
        acc.interactive = ctx.interactive ? menuInteractive(node, doc.settings, ctx, acc.state.data) : null;
        return acc;
      }
      // respondeu outra coisa: trata como resposta do menu
      return inputFlow(doc, { ...acc.state, waiting: 'menu' }, text, ctx);
    }
    case 'menu': {
      if (!node?.options?.length) {
        toHuman(doc, acc, ctx, 'tentativas');
        return acc;
      }
      const index = matchOption(text, node.options);
      if (index !== null) {
        const option = node.options[index];
        acc.state.path.push({ node: node.id, choice: option.label, via: 'menu' });
        await advance(doc, acc, option.next, ctx, 'menu');
        return acc;
      }
      if (node.ai && ctx.classify && numberOf(text) === null && clean(text).length >= 3) {
        const guess = await ctx.classify(text, node.options).catch(() => null);
        if (guess && guess.confidence >= 0.6 && node.options[guess.index]) return confirmOut(acc, node, guess.index, ctx);
      }
      await retry(() => {
        acc.texts.push(`Não entendi. Responda com o número da opção.\n\n${menuText(node, doc.settings, ctx, acc.state.data)}`);
        acc.interactive = ctx.interactive ? menuInteractive(node, doc.settings, ctx, acc.state.data) : null;
      });
      return acc;
    }
    case 'question': {
      if (!node) break;
      if (HUMAN.test(t) && t === '0') {
        toHuman(doc, acc, ctx, 'zero');
        return acc;
      }
      const value = validateAnswer(node.validate, text);
      if (value !== null) {
        if (node.field) acc.state.data[node.field] = value;
        acc.state.path.push({ node: node.id });
        await advance(doc, acc, node.next, ctx);
        return acc;
      }
      await retry(() => {
        acc.texts.push(HINT[node.validate ?? 'texto'] ?? HINT.texto);
      });
      return acc;
    }
    case 'ai': {
      if (!node?.options?.length) break;
      const direct = matchOption(text, node.options);
      const guess = direct !== null ? { index: direct, confidence: 0.9 } : ctx.classify ? await ctx.classify(text, node.options).catch(() => null) : null;
      if (guess && guess.confidence >= 0.6 && node.options[guess.index]) {
        const option = node.options[guess.index];
        acc.state.path.push({ node: node.id, choice: option.label, via: 'ia' });
        await advance(doc, acc, option.next, ctx, direct !== null ? 'menu' : 'ia');
        return acc;
      }
      await retry(() => {
        acc.texts.push('Não consegui entender. Pode explicar de outro jeito, em poucas palavras?');
      });
      return acc;
    }
  }
  // estado perdido (trilha mudou): recomeça
  acc.state = freshState(doc);
  await advance(doc, acc, doc.start, ctx);
  return acc;
}

// ---------------------------------------------------------------- desenho

let seq = 0;
export const nodeId = (prefix = 'n') => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`.slice(0, 40);

/** Trilha nova: boas-vindas com um menu dos setores (até 5) e o "0" para uma pessoa. */
export function defaultDoc(sectors: { id: number; name: string; key: string }[], fallbackSectorId: number | null): FlowDoc {
  const LABELS: Record<string, string> = { comercial: 'Orçamento e propostas', servicos: 'Obras e serviços em andamento', operacao: 'Obras e serviços em andamento', treinamentos: 'Cursos e treinamentos (NR-35, NR-10…)', financeiro: 'Boletos, notas e pagamentos' };
  const KEYWORDS: Record<string, string> = {
    comercial: 'orcamento, proposta, preco, valor, cotacao, contratar, linha de vida',
    servicos: 'obra, servico, equipe, andamento, visita, os, ordem de servico',
    operacao: 'obra, servico, equipe, andamento, visita, os',
    treinamentos: 'curso, treinamento, certificado, turma, nr-35, nr35, nr-10, nr10, nr-33, aula, inscricao',
    financeiro: 'boleto, nota, nota fiscal, pagamento, pagar, cobranca, financeiro, segunda via, fatura',
  };
  const picked = sectors.filter((s) => s.key !== 'geral' && s.id !== fallbackSectorId).slice(0, 4);
  const nodes: Record<string, FlowNode> = {};
  const options: FlowOption[] = picked.map((s, i) => {
    const target = `s${i + 1}`;
    nodes[target] = { id: target, type: 'sector', sectorId: s.id, text: `Certo! Vou te passar para ${s.name}. Já já alguém continua por aqui.` };
    return { id: `o${i + 1}`, label: LABELS[s.key] ?? s.name, keywords: KEYWORDS[s.key] ?? '', next: target };
  });
  if (fallbackSectorId) {
    nodes.outro = { id: 'outro', type: 'sector', sectorId: fallbackSectorId, text: 'Certo! Já vou te passar para uma pessoa da equipe.' };
    options.push({ id: 'o_outro', label: 'Outro assunto', keywords: 'outro, outra coisa, duvida', next: 'outro' });
  }
  nodes.inicio = { id: 'inicio', type: 'menu', text: 'Olá, {primeiro_nome}! 👋 Aqui é a {empresa}.\nSobre o que você quer falar?', options, ai: true };
  return { start: 'inicio', nodes, settings: { ...DEFAULT_SETTINGS, fallbackSectorId } };
}

const str = (value: unknown, max: number) => String(value ?? '').slice(0, max);
const idOk = (value: unknown) => /^[A-Za-z0-9_-]{1,40}$/.test(String(value ?? ''));
const int = (value: unknown, fallback: number, min: number, max: number) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const hhmm = (value: unknown, fallback: string) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value ?? '')) ? String(value) : fallback);

/** Limpa o que veio da tela (tamanhos, tipos) sem exigir que esteja completo. */
export function sanitizeDoc(raw: unknown): FlowDoc {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const nodes: Record<string, FlowNode> = {};
  const list = src.nodes && typeof src.nodes === 'object' ? Object.values(src.nodes as Record<string, any>) : [];
  for (const n of list.slice(0, 120)) {
    if (!n || !idOk(n.id) || !NODE_TYPES.includes(n.type)) continue;
    const node: FlowNode = { id: String(n.id), type: n.type };
    const ref = (value: unknown) => (idOk(value) ? String(value) : null);
    if (n.text !== undefined) node.text = str(n.text, 1000);
    if (['message', 'question'].includes(n.type)) node.next = ref(n.next);
    if (n.type === 'menu' || n.type === 'ai') {
      node.options = (Array.isArray(n.options) ? n.options : []).slice(0, 9).map((o: any, i: number) => ({
        id: idOk(o?.id) ? String(o.id) : `o${i + 1}`, label: str(o?.label, 60).trim(), keywords: str(o?.keywords, 300), description: str(o?.description, 72) || undefined, next: ref(o?.next),
      }));
      if (n.type === 'menu') node.ai = n.ai === true;
    }
    if (n.type === 'question') {
      node.field = str(n.field, 30).replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'resposta';
      node.validate = VALIDATIONS.includes(n.validate) ? n.validate : 'texto';
    }
    if (n.type === 'condition') {
      node.rule = CONDITIONS.includes(n.rule) ? n.rule : 'horario';
      node.yes = ref(n.yes);
      node.no = ref(n.no);
      if (node.rule === 'horario') {
        const h = n.hours ?? {};
        node.hours = { dias: Array.isArray(h.dias) ? [...new Set<number>(h.dias.map(Number).filter((d: number) => d >= 0 && d <= 6))].sort() : [1, 2, 3, 4, 5], inicio: hhmm(h.inicio, '08:00'), fim: hhmm(h.fim, '18:00') };
      }
    }
    if (n.type === 'sector' || n.type === 'bot') node.sectorId = Number(n.sectorId) || null;
    nodes[node.id] = node;
  }
  const s = src.settings ?? {};
  const settings: FlowSettings = {
    fallbackSectorId: Number(s.fallbackSectorId) || null,
    timeoutMin: int(s.timeoutMin, DEFAULT_SETTINGS.timeoutMin, 5, 24 * 60),
    reentryHours: int(s.reentryHours, DEFAULT_SETTINGS.reentryHours, 0, 24 * 30),
    continueDays: int(s.continueDays, DEFAULT_SETTINGS.continueDays, 0, 90),
    maxAttempts: int(s.maxAttempts, DEFAULT_SETTINGS.maxAttempts, 1, 5),
    humanLabel: str(s.humanLabel, 24).trim() || DEFAULT_SETTINGS.humanLabel,
  };
  const start = idOk(src.start) && nodes[String(src.start)] ? String(src.start) : Object.keys(nodes)[0] ?? 'inicio';
  return { start, nodes, settings };
}

/** Problemas que impedem publicar (a tela mostra a lista). */
export function problemsOf(doc: FlowDoc, sectorIds: number[]): string[] {
  const out: string[] = [];
  if (!doc.nodes[doc.start]) out.push('A trilha não tem começo.');
  const exists = (id: string | null | undefined) => !!id && !!doc.nodes[id];
  const label = (n: FlowNode) => (n.type === 'menu' ? `o menu "${(n.text ?? '').split('\n')[0].slice(0, 40)}"` : n.type === 'question' ? `a pergunta "${(n.text ?? '').slice(0, 40)}"` : `uma caixinha (${n.type})`);
  for (const node of Object.values(doc.nodes)) {
    if ((node.type === 'menu' || node.type === 'ai')) {
      if (!node.options?.length) out.push(`${label(node)} não tem opções.`);
      node.options?.forEach((o, i) => {
        if (!o.label) out.push(`A opção ${i + 1} de ${label(node)} está sem texto.`);
        if (!exists(o.next)) out.push(`A opção "${o.label || i + 1}" de ${label(node)} não leva a lugar nenhum.`);
      });
    }
    if ((node.type === 'message' || node.type === 'question') && !exists(node.next)) out.push(`Depois de ${label(node)} não há próximo passo.`);
    if ((node.type === 'menu' || node.type === 'question') && !node.text?.trim()) out.push(`${label(node)} está sem texto.`);
    if (node.type === 'condition' && (!exists(node.yes) || !exists(node.no))) out.push('Uma condição está sem os dois caminhos (sim e não).');
    if ((node.type === 'sector' || node.type === 'bot') && (!node.sectorId || !sectorIds.includes(node.sectorId))) out.push('Uma saída para setor está sem setor (ou o setor foi removido).');
  }
  if (doc.settings.fallbackSectorId && !sectorIds.includes(doc.settings.fallbackSectorId)) out.push('O setor de "quando a trilha não resolver" foi removido.');
  return [...new Set(out)];
}

/** Setores usados pela trilha (para não remover um setor em uso). */
export function sectorsOf(doc: FlowDoc | null | undefined): number[] {
  if (!doc) return [];
  const ids = Object.values(doc.nodes ?? {}).map((n) => n.sectorId).filter((id): id is number => !!id);
  if (doc.settings?.fallbackSectorId) ids.push(doc.settings.fallbackSectorId);
  return [...new Set(ids)];
}
