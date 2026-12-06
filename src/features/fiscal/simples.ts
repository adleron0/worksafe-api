/**
 * Simples Nacional, Anexo III (serviços), pela LC 123/2006 com a redação da
 * LC 155/2016 (vale desde 2018). Funções puras: alíquota efetiva pelo RBT12,
 * repartição dos tributos de cada faixa e a parte do ISS.
 *
 * - Alíquota efetiva = (RBT12 × alíquota nominal − parcela a deduzir) ÷ RBT12.
 * - Cada tributo leva o seu % da alíquota efetiva (tabela de repartição).
 * - 5ª faixa: quando a efetiva passa de 14,92537% (= 5% ÷ 33,5%), o ISS fica em
 *   5% e o excedente vai para os tributos federais pelos % de redistribuição.
 * - 6ª faixa (acima do sublimite de R$ 3,6 milhões): o ISS sai do DAS.
 * - ISS retido pelo cliente: a receita entra no DAS sem a parte do ISS. A nota
 *   informa o % de ISS efetivo do mês anterior ao da prestação (art. 21, §4º, I);
 *   sem % na nota, o cliente retém 5% (inciso V).
 *
 * Fonte das tabelas: Anexo III da LC 123 (conferido em 06/12/2026). A partir
 * de 2027 a LC 214/2025 troca PIS/COFINS por CBS na repartição: o total e o ISS
 * continuam comparáveis; a divisão dos federais, não.
 */

export const SIMPLES_TRIBUTES = ['irpj', 'csll', 'cofins', 'pis', 'cpp', 'iss'] as const;
export type SimplesTribute = (typeof SIMPLES_TRIBUTES)[number];
export const TRIBUTE_LABEL: Record<SimplesTribute, string> = { irpj: 'IRPJ', csll: 'CSLL', cofins: 'COFINS', pis: 'PIS', cpp: 'CPP (INSS)', iss: 'ISS' };

export interface SimplesBracket {
  faixa: number;
  limit: number; // receita bruta em 12 meses até
  rate: number; // alíquota nominal (fração)
  deduction: number; // parcela a deduzir (R$)
  split: Record<SimplesTribute, number>; // % da alíquota efetiva
}

export const ANEXO_III: SimplesBracket[] = [
  { faixa: 1, limit: 180000, rate: 0.06, deduction: 0, split: { irpj: 4, csll: 3.5, cofins: 12.82, pis: 2.78, cpp: 43.4, iss: 33.5 } },
  { faixa: 2, limit: 360000, rate: 0.112, deduction: 9360, split: { irpj: 4, csll: 3.5, cofins: 14.05, pis: 3.05, cpp: 43.4, iss: 32 } },
  { faixa: 3, limit: 720000, rate: 0.135, deduction: 17640, split: { irpj: 4, csll: 3.5, cofins: 13.64, pis: 2.96, cpp: 43.4, iss: 32.5 } },
  { faixa: 4, limit: 1800000, rate: 0.16, deduction: 35640, split: { irpj: 4, csll: 3.5, cofins: 13.64, pis: 2.96, cpp: 43.4, iss: 32.5 } },
  { faixa: 5, limit: 3600000, rate: 0.21, deduction: 125640, split: { irpj: 4, csll: 3.5, cofins: 12.82, pis: 2.78, cpp: 43.4, iss: 33.5 } },
  { faixa: 6, limit: 4800000, rate: 0.33, deduction: 648000, split: { irpj: 35, csll: 15, cofins: 16.03, pis: 3.47, cpp: 30.5, iss: 0 } },
];

/** 5ª faixa: acima desta alíquota efetiva o ISS passaria de 5%. */
export const ISS_CAP_EFFECTIVE = 0.05 / 0.335;
/** 5ª faixa: como o excedente do ISS se divide entre os federais (% do excedente). */
export const ISS_EXCESS_SPLIT: Record<Exclude<SimplesTribute, 'iss'>, number> = { irpj: 6.02, csll: 5.26, cofins: 19.28, pis: 4.18, cpp: 65.26 };
export const SIMPLES_LIMIT = 4800000;
export const ISS_SUBLIMIT = 3600000;

export interface SimplesRates {
  rbt12: number;
  faixa: number;
  nominal: number; // fração
  deduction: number;
  effective: number; // alíquota efetiva total (fração)
  issEffective: number; // parte do ISS na efetiva (fração da receita)
  byTribute: Record<SimplesTribute, number>; // fração da receita de cada tributo
  issCapped: boolean; // 5ª faixa com o ISS limitado a 5%
  issOutside: boolean; // acima do sublimite: ISS fora do DAS
  outOfSimples: boolean; // acima de R$ 4,8 milhões
}

const r6 = (n: number) => Math.round(n * 1e8) / 1e8;

/** Alíquotas do Anexo III para um RBT12. Nulo quando não há receita para calcular (RBT12 zero). */
export function simplesRates(rbt12: number): SimplesRates | null {
  if (!(rbt12 > 0)) return null;
  const bracket = ANEXO_III.find((b) => rbt12 <= b.limit) ?? ANEXO_III[ANEXO_III.length - 1];
  const effective = (rbt12 * bracket.rate - bracket.deduction) / rbt12;
  const byTribute = Object.fromEntries(SIMPLES_TRIBUTES.map((t) => [t, (effective * bracket.split[t]) / 100])) as Record<SimplesTribute, number>;
  let issCapped = false;
  if (bracket.faixa === 5 && effective > ISS_CAP_EFFECTIVE) {
    const excess = byTribute.iss - 0.05;
    byTribute.iss = 0.05;
    for (const t of Object.keys(ISS_EXCESS_SPLIT) as Array<keyof typeof ISS_EXCESS_SPLIT>) byTribute[t] += (excess * ISS_EXCESS_SPLIT[t]) / 100;
    issCapped = true;
  }
  return {
    rbt12, faixa: bracket.faixa, nominal: bracket.rate, deduction: bracket.deduction, effective: r6(effective), issEffective: r6(byTribute.iss),
    byTribute: Object.fromEntries(SIMPLES_TRIBUTES.map((t) => [t, r6(byTribute[t])])) as Record<SimplesTribute, number>,
    issCapped, issOutside: rbt12 > ISS_SUBLIMIT, outOfSimples: rbt12 > SIMPLES_LIMIT,
  };
}

/** Em % com 2 casas (para mostrar e comparar com a alíquota da nota). */
export const pct = (fraction: number) => Math.round(fraction * 10000) / 100;

/**
 * % do ISS a informar na nota com ISS retido (art. 21, §4º, I): o ISS efetivo do
 * mês anterior (o teto de 5% da 5ª faixa já está na conta). Nulo sem base ou
 * acima do sublimite (ISS fora do Simples: alíquota do município).
 */
export function issRetentionRate(ratesPrevMonth: SimplesRates | null): number | null {
  if (!ratesPrevMonth || ratesPrevMonth.issOutside) return null;
  return pct(ratesPrevMonth.issEffective);
}

export interface DasExpectation {
  revenue: number;
  issWithheldRevenue: number;
  total: number; // DAS com as retenções de ISS declaradas
  totalIfNotDeclared: number; // DAS se a retenção de ISS não foi informada (paga em dobro)
  overpayIfNotDeclared: number;
  byTribute: Record<SimplesTribute, number>;
}

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** DAS esperado do mês: receita × efetiva, sem a parte do ISS na receita com ISS retido. */
export function expectedDas(rates: SimplesRates, revenue: number, issWithheldRevenue: number): DasExpectation {
  const withheld = Math.min(Math.max(0, issWithheldRevenue), revenue);
  const byTribute = Object.fromEntries(SIMPLES_TRIBUTES.map((t) => [t, round2(t === 'iss' ? (rates.issOutside ? 0 : rates.byTribute.iss * (revenue - withheld)) : rates.byTribute[t] * revenue)])) as Record<SimplesTribute, number>;
  const total = round2(SIMPLES_TRIBUTES.reduce((s, t) => s + byTribute[t], 0));
  const issFull = rates.issOutside ? 0 : round2(rates.byTribute.iss * revenue);
  const totalIfNotDeclared = round2(total - byTribute.iss + issFull);
  return { revenue: round2(revenue), issWithheldRevenue: round2(withheld), total, totalIfNotDeclared, overpayIfNotDeclared: round2(totalIfNotDeclared - total), byTribute };
}
