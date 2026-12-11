/**
 * Conferência do extrato lido pelo assistente contra o próprio PDF.
 *
 * O modelo lê o PDF e manda as linhas; o sistema não confia nelas. Daqui sai,
 * sem IA, o que o texto do PDF garante:
 *
 * - o resumo do banco: saldo anterior, total de créditos, total de débitos e
 *   saldo final (Santander: "Saldo de Conta Corrente em 30/09", "Total de
 *   Créditos"…; outros bancos: "Saldo anterior", "Saldo final");
 * - os movimentos por dia: cada linha que começa com data (dd/mm) abre o dia,
 *   e todo valor em formato brasileiro até a próxima data é daquele dia
 *   (inclusive o saldo do dia, que só serve de folga, nunca de prova).
 *
 * Cada linha do rascunho precisa existir no texto com a mesma data e o mesmo
 * valor (cada ocorrência do PDF vale para uma linha só). A soma das linhas
 * precisa bater com os totais do resumo. Saldo inicial e final zerados (conta
 * com resgate automático, que zera todo dia) não provam nada: aí só os totais
 * de crédito e débito valem.
 */

export interface PdfSummary {
  opening: number | null;
  closing: number | null;
  credits: number | null;
  debits: number | null;
}

export interface PdfStatement {
  summary: PdfSummary;
  /** dia (MM-DD) + centavos → quantas vezes o valor aparece naquele dia */
  tokens: Map<string, number>;
  /** quantos valores foram lidos nos dias (movimentos + saldos do dia) */
  values: number;
}

export interface PdfLineInput { date: string; amount: number }

const MONEY = '(?:\\d{1,3}(?:\\.\\d{3})+|\\d+),\\d{2}';
const SIGNED = `(-\\s?)?(?:R\\$\\s*)?(${MONEY})(\\s?-)?`;
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const money = (text: string) => Number(text.replace(/\./g, '').replace(',', '.'));
const cents = (value: number) => Math.round(Math.abs(value) * 100);
const key = (monthDay: string, value: number) => `${monthDay}|${cents(value)}`;

function signed(match: RegExpExecArray | RegExpMatchArray | null, offset = 1): number | null {
  if (!match) return null;
  const value = money(match[offset + 1]);
  return match[offset] || match[offset + 2] ? -value : value;
}

/** Resumo do banco: os números que o modelo não pode inventar. */
export function parseSummary(text: string): PdfSummary {
  const flat = text.replace(/\r/g, '');
  const totalOf = (label: string) => {
    const match = new RegExp(`Total\\s+de\\s+${label}[^\\d\\n]*?(${MONEY})`, 'i').exec(flat);
    return match ? money(match[1]) : null;
  };
  const credits = totalOf('Cr[ée]ditos');
  const debits = totalOf('D[ée]bitos');

  // Santander: "(=) Saldo de Conta Corrente em 30/09 0,00" (início) e "… em 31/10 0,00" (fim)
  const balances = [...flat.matchAll(new RegExp(`Saldo\\s+de\\s+Conta\\s+Corrente\\s+em\\s+\\d{2}\\/\\d{2}(?:\\/\\d{2,4})?\\s+${SIGNED}`, 'gi'))];
  // linhas "SALDO EM 30/09 0,00" do próprio movimento
  const dayBalances = [...flat.matchAll(new RegExp(`SALDO\\s+EM\\s+\\d{2}\\/\\d{2}(?:\\/\\d{2,4})?\\s+${SIGNED}`, 'gi'))];
  const pick = (list: RegExpMatchArray[]) => (list.length >= 2 ? { opening: signed(list[0]), closing: signed(list[list.length - 1]) } : null);
  const fromLists = pick(balances) ?? pick(dayBalances);
  const opening = fromLists?.opening ?? signed(new RegExp(`Saldo\\s+anterior[^\\d\\n-]*?${SIGNED}`, 'i').exec(flat));
  const closing = fromLists?.closing ?? signed(new RegExp(`Saldo\\s+(?:final|atual)[^\\d\\n-]*?${SIGNED}`, 'i').exec(flat));
  return { opening, closing, credits, debits };
}

/** Movimentos do texto, agrupados pelo dia em que aparecem. */
export function parseStatementText(text: string): PdfStatement {
  const flat = text.replace(/\r/g, '');
  let lines = flat.split('\n');
  // Só a movimentação da conta: entre o primeiro e o último "SALDO EM dd/mm" (o resto do PDF tem
  // investimentos, tarifas do pacote e propaganda, com datas e valores que não são movimento)
  const marks = lines.map((line, index) => (/^\s*SALDO\s+EM\s+\d{2}\/\d{2}/i.test(line) ? index : -1)).filter((index) => index >= 0);
  if (marks.length >= 2) lines = lines.slice(marks[0], marks[marks.length - 1] + 1);

  const tokens = new Map<string, number>();
  let day: string | null = null;
  let values = 0;
  for (const line of lines) {
    const date = /^\s*(\d{2})\/(\d{2})(?:\/\d{2,4})?(?=\s|$)/.exec(line);
    if (date && Number(date[2]) >= 1 && Number(date[2]) <= 12 && Number(date[1]) >= 1 && Number(date[1]) <= 31) day = `${date[2]}-${date[1]}`;
    if (!day || /^\s*SALDO\s+EM\b/i.test(line)) continue;
    for (const match of line.matchAll(new RegExp(MONEY, 'g'))) {
      const value = money(match[0]);
      if (!value) continue;
      const k = key(day, value);
      tokens.set(k, (tokens.get(k) ?? 0) + 1);
      values++;
    }
  }
  return { summary: parseSummary(flat), tokens, values };
}

/**
 * Procura cada linha no texto pela data e pelo valor. Cada ocorrência do PDF
 * serve a uma linha só: a mesma tarifa mandada duas vezes, quando o PDF tem
 * uma, deixa a segunda de fora.
 */
export function matchLines(pdf: PdfStatement, lines: PdfLineInput[]): boolean[] {
  const left = new Map(pdf.tokens);
  return lines.map((line) => {
    const k = key(line.date.slice(5, 10), line.amount);
    const n = left.get(k) ?? 0;
    if (n <= 0) return false;
    left.set(k, n - 1);
    return true;
  });
}

export const sumLines = (lines: PdfLineInput[]) => ({
  credits: r2(lines.filter((line) => line.amount > 0).reduce((total, line) => total + line.amount, 0)),
  debits: r2(lines.filter((line) => line.amount < 0).reduce((total, line) => total - line.amount, 0)),
});

export const sameMoney = (a: number | null | undefined, b: number | null | undefined) => a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(r2(a) - r2(b)) < 0.01;
