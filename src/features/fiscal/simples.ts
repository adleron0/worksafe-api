/**
 * Simples Nacional, Anexo III (serviços). Funções puras: alíquota efetiva pelo
 * RBT12, repartição dos tributos de cada faixa e a parte do ISS.
 *
 * - Alíquota efetiva = (RBT12 × alíquota nominal − parcela a deduzir) ÷ RBT12.
 * - Cada tributo leva o seu % da alíquota efetiva (tabela de repartição).
 * - 5ª faixa: quando a efetiva passa de 14,92537% (= 5% ÷ 33,5%), o ISS fica em
 *   5% e o excedente vai para os outros tributos pelos % de redistribuição.
 * - 6ª faixa (acima do sublimite de R$ 3,6 milhões): o ISS sai do DAS.
 * - ISS retido pelo cliente: a receita entra no DAS sem a parte do ISS. A nota
 *   informa o % de ISS efetivo do mês anterior ao da prestação (art. 21, §4º, I);
 *   sem % na nota, o cliente retém 5% (inciso V).
 *
 * Tabelas (conferidas em 07/12/2026):
 * - até 12/2026: Anexo III da LC 123 com a redação da LC 155/2016 (IRPJ, CSLL,
 *   COFINS, PIS, CPP, ISS);
 * - 2027 e 2028: Anexo III da LC 123 substituído pelo Anexo XX da LC 214/2025
 *   (art. 519, redação da LC 227/2026, vigência pelo art. 544, III) e repetido no
 *   Anexo III da Res. CGSN 140 pela Res. CGSN 196/2026 (DOU 24/11/2026). A CBS
 *   entra no lugar de PIS/COFINS e o IBS aparece com 0,17% a 0,19% da efetiva;
 *   a alíquota nominal da 6ª faixa passa a 32,90%.
 * - 2029 em diante ainda não está aqui (a tabela muda todo ano até 2033).
 *
 * IBS/CBS fora do DAS (LC 123, art. 13, §§ 9º e 10, incluídos pela LC 214): a
 * opção é por semestre e as parcelas de IBS e CBS "não serão cobradas pelo
 * regime único". A conta abaixo tira essas duas parcelas do DAS e deixa o resto
 * igual (leitura do §9º; a fórmula exata do PGDAS-D não foi publicada).
 */

export const SIMPLES_TRIBUTES = ['irpj', 'csll', 'cofins', 'pis', 'cbs', 'ibs', 'cpp', 'iss'] as const;
export type SimplesTribute = (typeof SIMPLES_TRIBUTES)[number];
export const TRIBUTE_LABEL: Record<SimplesTribute, string> = { irpj: 'IRPJ', csll: 'CSLL', cofins: 'COFINS', pis: 'PIS', cbs: 'CBS', ibs: 'IBS', cpp: 'CPP (INSS)', iss: 'ISS' };
/** Os dois tributos da reforma, que podem sair do DAS por opção semestral. */
export const IBS_CBS: SimplesTribute[] = ['cbs', 'ibs'];

export interface SimplesBracket {
  faixa: number;
  limit: number; // receita bruta em 12 meses até
  rate: number; // alíquota nominal (fração)
  deduction: number; // parcela a deduzir (R$)
  split: Partial<Record<SimplesTribute, number>>; // % da alíquota efetiva
}

export interface AnnexTable {
  key: 'lc155' | 'lc214-2027';
  label: string;
  from: string; // AAAA-MM
  to: string | null;
  tributes: SimplesTribute[];
  brackets: SimplesBracket[];
  // 5ª faixa: como o excedente do ISS acima de 5% se divide (% do excedente)
  issExcessSplit: Partial<Record<SimplesTribute, number>>;
}

export const ANEXO_III_LC155: AnnexTable = {
  key: 'lc155', label: 'Anexo III da LC 123 (redação da LC 155/2016)', from: '2018-01', to: '2026-12',
  tributes: ['irpj', 'csll', 'cofins', 'pis', 'cpp', 'iss'],
  brackets: [
    { faixa: 1, limit: 180000, rate: 0.06, deduction: 0, split: { irpj: 4, csll: 3.5, cofins: 12.82, pis: 2.78, cpp: 43.4, iss: 33.5 } },
    { faixa: 2, limit: 360000, rate: 0.112, deduction: 9360, split: { irpj: 4, csll: 3.5, cofins: 14.05, pis: 3.05, cpp: 43.4, iss: 32 } },
    { faixa: 3, limit: 720000, rate: 0.135, deduction: 17640, split: { irpj: 4, csll: 3.5, cofins: 13.64, pis: 2.96, cpp: 43.4, iss: 32.5 } },
    { faixa: 4, limit: 1800000, rate: 0.16, deduction: 35640, split: { irpj: 4, csll: 3.5, cofins: 13.64, pis: 2.96, cpp: 43.4, iss: 32.5 } },
    { faixa: 5, limit: 3600000, rate: 0.21, deduction: 125640, split: { irpj: 4, csll: 3.5, cofins: 12.82, pis: 2.78, cpp: 43.4, iss: 33.5 } },
    { faixa: 6, limit: 4800000, rate: 0.33, deduction: 648000, split: { irpj: 35, csll: 15, cofins: 16.03, pis: 3.47, cpp: 30.5, iss: 0 } },
  ],
  issExcessSplit: { irpj: 6.02, csll: 5.26, cofins: 19.28, pis: 4.18, cpp: 65.26 },
};

export const ANEXO_III_2027: AnnexTable = {
  key: 'lc214-2027', label: 'Anexo III da LC 123 para 2027 e 2028 (Anexo XX da LC 214/2025; Res. CGSN 196/2026)', from: '2027-01', to: '2028-12',
  tributes: ['irpj', 'csll', 'cbs', 'cpp', 'iss', 'ibs'],
  brackets: [
    { faixa: 1, limit: 180000, rate: 0.06, deduction: 0, split: { irpj: 4, csll: 3.5, cbs: 15.43, cpp: 43.4, iss: 33.5, ibs: 0.17 } },
    { faixa: 2, limit: 360000, rate: 0.112, deduction: 9360, split: { irpj: 4, csll: 3.5, cbs: 16.91, cpp: 43.4, iss: 32, ibs: 0.19 } },
    { faixa: 3, limit: 720000, rate: 0.135, deduction: 17640, split: { irpj: 4, csll: 3.5, cbs: 16.41, cpp: 43.4, iss: 32.5, ibs: 0.19 } },
    { faixa: 4, limit: 1800000, rate: 0.16, deduction: 35640, split: { irpj: 4, csll: 3.5, cbs: 16.41, cpp: 43.4, iss: 32.5, ibs: 0.19 } },
    { faixa: 5, limit: 3600000, rate: 0.21, deduction: 125640, split: { irpj: 4, csll: 3.5, cbs: 15.43, cpp: 43.4, iss: 33.5, ibs: 0.17 } },
    { faixa: 6, limit: 4800000, rate: 0.329, deduction: 648000, split: { irpj: 35.09, csll: 15.04, cbs: 19.29, cpp: 30.58, iss: 0, ibs: 0 } },
  ],
  issExcessSplit: { irpj: 6.02, csll: 5.26, cbs: 23.2, cpp: 65.26, ibs: 0.26 },
};

/** Tabela do Anexo III que vale na competência (AAAA-MM). Nula a partir de 2029 (ainda não carregada). */
export function annexFor(month: string): AnnexTable | null {
  if (month >= '2029-01') return null;
  return month >= ANEXO_III_2027.from ? ANEXO_III_2027 : ANEXO_III_LC155;
}

/** Compatibilidade: a tabela atual (até 2026). */
export const ANEXO_III = ANEXO_III_LC155.brackets;

/** 5ª faixa: acima desta alíquota efetiva o ISS passaria de 5%. */
export const ISS_CAP_EFFECTIVE = 0.05 / 0.335;
export const SIMPLES_LIMIT = 4800000;
export const ISS_SUBLIMIT = 3600000;

export interface SimplesRates {
  rbt12: number;
  table: AnnexTable['key'];
  tributes: SimplesTribute[];
  faixa: number;
  nominal: number; // fração
  deduction: number;
  effective: number; // alíquota efetiva total (fração)
  issEffective: number; // parte do ISS na efetiva (fração da receita)
  byTribute: Partial<Record<SimplesTribute, number>>; // fração da receita de cada tributo
  issCapped: boolean; // 5ª faixa com o ISS limitado a 5%
  issOutside: boolean; // acima do sublimite: ISS fora do DAS
  outOfSimples: boolean; // acima de R$ 4,8 milhões
}

const r6 = (n: number) => Math.round(n * 1e8) / 1e8;

/**
 * Alíquotas do Anexo III para um RBT12, pela tabela da competência (padrão: a
 * de até 2026). Nulo quando não há receita para calcular (RBT12 zero) ou não há
 * tabela para o ano.
 */
export function simplesRates(rbt12: number, month = '2026-12'): SimplesRates | null {
  if (!(rbt12 > 0)) return null;
  const table = annexFor(month);
  if (!table) return null;
  const bracket = table.brackets.find((b) => rbt12 <= b.limit) ?? table.brackets[table.brackets.length - 1];
  const effective = (rbt12 * bracket.rate - bracket.deduction) / rbt12;
  const byTribute: Partial<Record<SimplesTribute, number>> = Object.fromEntries(table.tributes.map((t) => [t, (effective * (bracket.split[t] ?? 0)) / 100]));
  let issCapped = false;
  if (bracket.faixa === 5 && effective > ISS_CAP_EFFECTIVE) {
    const excess = effective - 0.05;
    // na 5ª faixa acima do teto, cada outro tributo = (efetiva − 5%) × % de redistribuição; o ISS fica em 5%
    byTribute.iss = 0.05;
    for (const t of table.tributes) if (t !== 'iss') byTribute[t] = (excess * (table.issExcessSplit[t] ?? 0)) / 100;
    issCapped = true;
  }
  return {
    rbt12, table: table.key, tributes: table.tributes, faixa: bracket.faixa, nominal: bracket.rate, deduction: bracket.deduction, effective: r6(effective), issEffective: r6(byTribute.iss ?? 0),
    byTribute: Object.fromEntries(table.tributes.map((t) => [t, r6(byTribute[t] ?? 0)])),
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
  byTribute: Partial<Record<SimplesTribute, number>>; // o que vai no DAS
  // IBS/CBS fora do DAS (regime regular escolhido no semestre): as parcelas que saíram da guia
  ibsCbsOutside: boolean;
  outsideDas: Partial<Record<SimplesTribute, number>>;
}

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * DAS esperado do mês: receita × efetiva, sem a parte do ISS na receita com ISS
 * retido. Com `ibsCbsOutside`, as parcelas de CBS e IBS saem da guia (são
 * apuradas no regime regular).
 */
export function expectedDas(rates: SimplesRates, revenue: number, issWithheldRevenue: number, opts: { ibsCbsOutside?: boolean } = {}): DasExpectation {
  const withheld = Math.min(Math.max(0, issWithheldRevenue), revenue);
  const outside = !!opts.ibsCbsOutside;
  const amount = (t: SimplesTribute) => round2(t === 'iss' ? (rates.issOutside ? 0 : (rates.byTribute.iss ?? 0) * (revenue - withheld)) : (rates.byTribute[t] ?? 0) * revenue);
  const inDas = rates.tributes.filter((t) => !(outside && IBS_CBS.includes(t)));
  const byTribute = Object.fromEntries(inDas.map((t) => [t, amount(t)])) as Partial<Record<SimplesTribute, number>>;
  const outsideDas = outside ? Object.fromEntries(rates.tributes.filter((t) => IBS_CBS.includes(t)).map((t) => [t, amount(t)])) : {};
  const total = round2(inDas.reduce((s, t) => s + (byTribute[t] ?? 0), 0));
  const issFull = rates.issOutside ? 0 : round2((rates.byTribute.iss ?? 0) * revenue);
  const totalIfNotDeclared = round2(total - (byTribute.iss ?? 0) + issFull);
  return { revenue: round2(revenue), issWithheldRevenue: round2(withheld), total, totalIfNotDeclared, overpayIfNotDeclared: round2(totalIfNotDeclared - total), byTribute, ibsCbsOutside: outside, outsideDas };
}

/**
 * Retenção de PIS/COFINS na fonte acaba em 01/01/2027: a LC 214 revoga a COFINS
 * e o PIS (art. 542, XVIII e XXI) e reescreve o art. 30 da Lei 10.833 só com a
 * CSLL (art. 509). IR e CSLL continuam.
 */
export const PIS_COFINS_RETENTION_END = '2027-01-01';
export const pisCofinsRetentionEnded = (competence: string | null | undefined) => String(competence ?? '').slice(0, 10) >= PIS_COFINS_RETENTION_END;

/** Semestre da competência: "AAAA-1" (jan a jun) ou "AAAA-2" (jul a dez). */
export const semesterOf = (month: string) => `${month.slice(0, 4)}-${Number(month.slice(5, 7)) <= 6 ? 1 : 2}`;
