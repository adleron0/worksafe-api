import { pisCofinsOf } from './dps.builder';
import { round2, toNumber } from './fiscal.utils';

/**
 * Contas da nota: base, ISS, retenções e líquido. Função pura, usada na prévia
 * da tela, na gravação do rascunho e na montagem da DPS (os mesmos números nos
 * três lugares).
 */

export const FEDERAL_TAXES = ['inss', 'ir', 'csll', 'pis', 'cofins'] as const;
export type FederalTax = (typeof FEDERAL_TAXES)[number];
export const FEDERAL_LABEL: Record<FederalTax, string> = { inss: 'INSS', ir: 'IR', csll: 'CSLL', pis: 'PIS', cofins: 'COFINS' };

/**
 * Fatos geradores criados pela reforma (códigos 99.02 a 99.05: locação de bens
 * móveis, locação e cessão de imóveis, condomínios): o ISS não incide (Súmula
 * Vinculante 31 do STF para a locação de bens móveis), então a nota vai com
 * tribISSQN = 4, sem ISS retido e sem alíquota. Só IBS/CBS.
 */
export const isNonIssCode = (nationalCode: string) => /^99(0[2-5])\d{2}$/.test(String(nationalCode ?? '').padStart(6, '0'));
export const isRentalCode = (nationalCode: string) => /^9904\d{2}$/.test(String(nationalCode ?? '').padStart(6, '0'));

/**
 * Itens da LC 116 em que o ISS é devido no LOCAL DA PRESTAÇÃO (art. 3º, incisos
 * que apontam o local da obra, do imóvel, do evento etc.), no formato "IISS"
 * (item + subitem). Fora daqui, vale a regra geral: o município do prestador.
 */
const ISS_AT_PLACE = new Set([
  '0305', '0702', '0704', '0705', '0709', '0710', '0711', '0712', '0716', '0717', '0719',
  '1101', '1102', '1104',
  '1201', '1202', '1203', '1204', '1205', '1206', '1207', '1208', '1209', '1210', '1211', '1212', '1213', '1214', '1215', '1216', '1217',
  '1601', '1602', '1710', '2001', '2002', '2003', '2201',
]);
/** Itens em que o ISS é devido no município do ESTABELECIMENTO DO TOMADOR (cessão de mão de obra, 17.05). */
const ISS_AT_TAKER = new Set(['1705']);

/**
 * Município (IBGE) onde o ISS é devido, pela LC 116 art. 3º: local da prestação
 * (obra, imóvel...), estabelecimento do tomador (17.05) ou, na regra geral, o do
 * prestador. Sem o dado de que precisa, cai no local da prestação e, por último,
 * no prestador.
 */
export function issIncidenceIbge(nationalCode: string, place: { placeIbge?: string | null; takerIbge?: string | null; emitterIbge: string }): string {
  const item = String(nationalCode ?? '').padStart(6, '0').slice(0, 4);
  if (ISS_AT_TAKER.has(item)) return place.takerIbge || place.placeIbge || place.emitterIbge;
  if (ISS_AT_PLACE.has(item)) return place.placeIbge || place.emitterIbge;
  return place.emitterIbge;
}

/**
 * O código de tributação municipal (cTribMun) é da lista do município do
 * prestador: só vai na nota quando o ISS é devido lá. Ex.: o 501 de Recife na
 * obra (07.02) em Recife; obra em outra cidade vai sem ele.
 */
export function municipalCodeFor(municipalCode: string | null | undefined, nationalCode: string, place: { placeIbge?: string | null; takerIbge?: string | null; emitterIbge: string }): string | null {
  if (!municipalCode) return null;
  return issIncidenceIbge(nationalCode, place) === place.emitterIbge ? municipalCode : null;
}

/** Padrões gravados no serviço fiscal: a nota nova já nasce com eles. */
export interface ServiceDefaults {
  issWithheld?: boolean;
  retentions?: Partial<Record<FederalTax, number>>; // alíquotas em %
  notes?: string | null;
}

export function serviceDefaultsOf(value: unknown): ServiceDefaults {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const out: ServiceDefaults = {};
  if (raw.issWithheld !== undefined) out.issWithheld = !!raw.issWithheld;
  const r = (raw.retentions && typeof raw.retentions === 'object' ? raw.retentions : {}) as Record<string, unknown>;
  const retentions: Partial<Record<FederalTax, number>> = {};
  for (const tax of FEDERAL_TAXES) {
    const n = toNumber(r[tax]);
    if (n > 0) retentions[tax] = Math.min(100, round2(n));
  }
  if (Object.keys(retentions).length) out.retentions = retentions;
  const notes = typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 2000) : '';
  if (notes) out.notes = notes;
  return out;
}

/** Retenção informada: alíquota em % sobre a base e/ou valor (valor vale mais, exceto PIS/COFINS, que vão por alíquota). */
export type RetentionField = { rate?: number | null; value?: number | null };

export interface CalcInput {
  gross: number;
  discount?: number;
  issRate?: number | null;
  issWithheld?: boolean;
  retentions?: Partial<Record<FederalTax, RetentionField>>;
}

export interface CalcLine { tax: FederalTax | 'iss'; rate: number | null; value: number }

export interface CalcResult {
  gross: number;
  discount: number;
  base: number;
  issRate: number | null;
  issValue: number;
  issWithheld: boolean;
  federal: Record<FederalTax, CalcLine>;
  federalTotal: number;
  retainedTotal: number; // o que o cliente desconta do pagamento
  net: number;
  lines: CalcLine[]; // retenções com valor (para o financeiro)
  errors: string[];
}

export function calcInvoice(input: CalcInput): CalcResult {
  const errors: string[] = [];
  const gross = round2(toNumber(input.gross));
  const discount = round2(toNumber(input.discount));
  const base = round2(gross - discount);
  if (gross <= 0) errors.push('Informe o valor do serviço.');
  if (discount < 0 || (discount > 0 && discount >= gross)) errors.push('O desconto precisa ser menor que o valor do serviço.');

  const issRate = input.issRate === null || input.issRate === undefined || (input.issRate as unknown) === '' ? null : round2(toNumber(input.issRate));
  if (issRate !== null && (issRate < 0 || issRate > 5)) errors.push('A alíquota do ISS vai de 0 a 5%.');
  const issValue = issRate ? round2((base * issRate) / 100) : 0;
  const issWithheld = !!input.issWithheld;
  if (issWithheld && !issRate) errors.push('Com ISS retido pelo cliente, informe a alíquota do ISS.');

  const r = input.retentions ?? {};
  const pc = pisCofinsOf(base, { pisRate: toNumber(r.pis?.rate), cofinsRate: toNumber(r.cofins?.rate) });
  const lineOf = (tax: FederalTax): CalcLine => {
    const field = r[tax] ?? {};
    const rate = field.rate === null || field.rate === undefined || (field.rate as unknown) === '' ? null : round2(toNumber(field.rate));
    if (tax === 'pis') return { tax, rate, value: pc?.pis ?? 0 };
    if (tax === 'cofins') return { tax, rate, value: pc?.cofins ?? 0 };
    const typed = field.value === null || field.value === undefined || (field.value as unknown) === '' ? null : round2(toNumber(field.value));
    const value = typed !== null ? typed : rate ? round2((base * rate) / 100) : 0;
    return { tax, rate: typed !== null && rate === null ? (base ? round2((typed / base) * 100) : null) : rate, value };
  };
  const federal = Object.fromEntries(FEDERAL_TAXES.map((t) => [t, lineOf(t)])) as Record<FederalTax, CalcLine>;
  for (const t of FEDERAL_TAXES) if (federal[t].value < 0) errors.push(`A retenção de ${FEDERAL_LABEL[t]} não pode ser negativa.`);
  const federalTotal = round2(FEDERAL_TAXES.reduce((s, t) => s + federal[t].value, 0));
  const retainedTotal = round2(federalTotal + (issWithheld ? issValue : 0));
  // E0428: o valor do serviço cobre descontos e retenções
  if (gross > 0 && discount + retainedTotal >= gross) errors.push('Descontos e retenções somados chegam ao valor do serviço.');
  const net = round2(base - retainedTotal);
  const lines: CalcLine[] = [
    ...(issWithheld && issValue > 0 ? [{ tax: 'iss' as const, rate: issRate, value: issValue }] : []),
    ...FEDERAL_TAXES.map((t) => federal[t]).filter((l) => l.value > 0),
  ];
  return { gross, discount, base, issRate, issValue, issWithheld, federal, federalTotal, retainedTotal, net, lines, errors };
}

/** Troca as variáveis {chave} do modelo de discriminação. Variável sem valor some. */
export function fillTemplate(template: string, vars: Record<string, string | number | null | undefined>): string {
  return String(template ?? '')
    .replace(/\{(\w+)\}/g, (_, key: string) => {
      const value = vars[key];
      return value === null || value === undefined ? '' : String(value);
    })
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

export const brl = (value: number) => round2(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
