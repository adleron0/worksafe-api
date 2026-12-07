import { dirname, join } from 'path';

/**
 * Extrato do PGDAS-D (o "Extrato do Simples Nacional" que a Receita gera junto
 * com o DAS): leitura determinística do faturamento dos meses anteriores, sem
 * IA. O texto sai do PDF pelo pdf.js e os números saem da seção
 * "Receitas Brutas Anteriores":
 *
 *   2.2) Receitas Brutas Anteriores (R$)
 *   2.2.1) Mercado Interno   → pares MM/AAAA e valor (em linhas ou em grade)
 *   2.2.2) Mercado Externo   → idem
 *   2.3) Folha de Salários Anteriores (R$)   ← para aqui
 *
 * O faturamento do mês é interno + externo. Meses e valores são pareados na
 * ordem em que aparecem: a mesma quantidade dos dois lados ou nada é salvo.
 */

export interface PgdasMonth { month: string; internal: number; external: number; total: number }

export interface PgdasResult {
  cnpj: string | null; // só dígitos (o primeiro CNPJ do documento: o do contribuinte)
  pa: string | null; // período de apuração AAAA-MM
  months: PgdasMonth[];
  // receita do próprio PA, quando a linha "Receita Bruta do PA (RPA)" traz interno + externo = total
  rpa: { month: string; total: number; label: string } | null;
  // RBT12 impresso (mercado interno) e se bate com a soma dos 12 meses lidos
  rbt12: { printed: number; sum: number | null; matches: boolean | null } | null;
  errors: string[];
}

const MONEY = /\d{1,3}(?:\.\d{3})*,\d{2}/;
const TOKEN = /(\b\d{2}\/\d{4}\b)|(\d{1,3}(?:\.\d{3})*,\d{2})/g;
const money = (text: string) => Number(text.replace(/\./g, '').replace(',', '.'));
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const shift = (month: string, delta: number) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
};

/** Texto do PDF linha a linha (itens da mesma altura juntos, da esquerda para a direita). */
export async function pdfText(buffer: Buffer): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const standardFontDataUrl = join(dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts') + '/';
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), disableFontFace: true, isEvalSupported: false, useSystemFonts: false, standardFontDataUrl, verbosity: 0 }).promise;
  const pages: string[] = [];
  try {
    for (let i = 1; i <= Math.min(doc.numPages, 30); i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const rows = new Map<number, Array<{ x: number; s: string }>>();
      for (const item of content.items as Array<{ str?: string; transform?: number[] }>) {
        if (!item.str || !item.transform) continue;
        const y = Math.round(item.transform[5] / 2) * 2; // tolera 1 pt de diferença na mesma linha
        const row = rows.get(y) ?? [];
        row.push({ x: item.transform[4], s: item.str });
        rows.set(y, row);
      }
      const lines = [...rows.entries()].sort((a, b) => b[0] - a[0]).map(([, items]) => items.sort((a, b) => a.x - b.x).map((it) => it.s).join(' ').replace(/\s+/g, ' ').trim());
      pages.push(lines.filter(Boolean).join('\n'));
    }
  } finally {
    await doc.destroy().catch(() => undefined);
  }
  return pages.join('\n');
}

/** Pareia meses e valores de um trecho, na ordem. Nulo quando a quantidade não bate. */
function pairs(segment: string): Array<{ month: string; value: number }> | null {
  const months: string[] = [];
  const values: number[] = [];
  for (const m of segment.matchAll(TOKEN)) {
    if (m[1]) {
      const [mm, yyyy] = m[1].split('/');
      if (Number(mm) >= 1 && Number(mm) <= 12) months.push(`${yyyy}-${mm}`);
    } else if (m[2]) values.push(money(m[2]));
  }
  if (months.length !== values.length) return null;
  return months.map((month, i) => ({ month, value: r2(values[i]) }));
}

/** Lê o texto do extrato. */
export function parsePgdas(text: string): PgdasResult {
  const errors: string[] = [];
  const flat = text.replace(/\r/g, '');
  const cnpjMatch = flat.match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
  const cnpj = cnpjMatch ? cnpjMatch[0].replace(/\D/g, '') : null;
  let pa: string | null = null;
  const paMatch = flat.match(/Per[ií]odo\s+de\s+Apura[çc][ãa]o(?:\s*\(PA\))?\s*:?\s*(?:\d{2}\/)?(\d{2})\/(\d{4})/i);
  if (paMatch) pa = `${paMatch[2]}-${paMatch[1]}`;

  const start = flat.search(/Receitas\s+Brutas\s+Anteriores/i);
  if (start < 0) {
    return { cnpj, pa, months: [], rpa: null, rbt12: null, errors: ['Não achei a seção "Receitas Brutas Anteriores": este PDF não parece o extrato do PGDAS-D (Extrato do Simples Nacional).'] };
  }
  const rest = flat.slice(start);
  const stop = rest.search(/Folha\s+de\s+Sal[áa]rios/i);
  const section = stop > 0 ? rest.slice(0, stop) : rest;
  // tira o título (o "(R$)" não tem número, mas o "2.2)" da numeração também não casa com MM/AAAA)
  const body = section.replace(/^[^\n]*\n?/, '');
  const iInt = body.search(/Mercado\s+Interno/i);
  const iExt = body.search(/Mercado\s+Externo/i);
  const segments: Array<{ kind: 'internal' | 'external'; text: string }> = [];
  if (iInt < 0 && iExt < 0) segments.push({ kind: 'internal', text: body });
  else {
    if (iInt >= 0) segments.push({ kind: 'internal', text: body.slice(iInt, iExt > iInt ? iExt : undefined).replace(/Mercado\s+Interno/i, '') });
    if (iExt >= 0) segments.push({ kind: 'external', text: body.slice(iExt, iInt > iExt ? iInt : undefined).replace(/Mercado\s+Externo/i, '') });
  }
  const byMonth = new Map<string, PgdasMonth>();
  for (const seg of segments) {
    const list = pairs(seg.text);
    if (!list) {
      errors.push(`No mercado ${seg.kind === 'internal' ? 'interno' : 'externo'}, a quantidade de meses não bate com a de valores: não salvei nada para não errar o mês.`);
      continue;
    }
    for (const { month, value } of list) {
      const row = byMonth.get(month) ?? { month, internal: 0, external: 0, total: 0 };
      row[seg.kind] = r2(row[seg.kind] + value);
      row.total = r2(row.internal + row.external);
      byMonth.set(month, row);
    }
  }
  const months = errors.length ? [] : [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
  if (!errors.length && !months.length) errors.push('A seção "Receitas Brutas Anteriores" veio sem nenhum mês.');

  // receita do PA: só quando a linha traz interno, externo e total que fecham a conta
  let rpa: PgdasResult['rpa'] = null;
  const rpaLine = flat.match(/Receita\s+Bruta\s+do\s+PA\s*\(RPA\)[^\n]*(?:\n[^\n]*)?/i);
  if (pa && rpaLine) {
    const nums = [...rpaLine[0].matchAll(new RegExp(MONEY, 'g'))].map((m) => money(m[0]));
    if (nums.length >= 3 && Math.abs(nums[0] + nums[1] - nums[2]) < 0.01) {
      rpa = { month: pa, total: r2(nums[2]), label: /Caixa/i.test(rpaLine[0]) ? 'caixa' : 'competência' };
    }
  }

  // conferência: o RBT12 impresso (mercado interno) contra a soma dos 12 meses anteriores ao PA
  let rbt12: PgdasResult['rbt12'] = null;
  const rbtLine = flat.match(/\(RBT12\)[^\n]*(?:\n[^\n]*)?/);
  const rbtNum = rbtLine?.[0].match(MONEY);
  if (rbtNum) {
    const printed = money(rbtNum[0]);
    let sum: number | null = null;
    if (pa) {
      const wanted = Array.from({ length: 12 }, (_, i) => shift(pa!, i - 12));
      const found = wanted.map((m) => byMonth.get(m));
      if (found.every(Boolean)) sum = r2(found.reduce((s, r) => s + r!.internal, 0));
    }
    rbt12 = { printed: r2(printed), sum, matches: sum === null ? null : Math.abs(sum - printed) < 0.01 };
  }
  return { cnpj, pa, months, rpa, rbt12, errors };
}
