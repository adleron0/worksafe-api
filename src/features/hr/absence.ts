/**
 * Ausências do funcionário: os tipos que deixam a pessoa indisponível, quem pode
 * ver o nome de cada um, a estimativa das férias pela data de admissão e os
 * feriados nacionais (calculados, sem cadastro).
 *
 * Tudo aqui é regra pura (sem banco), para valer igual na ficha, no mapa, na
 * lista de ausências, na escala da OS e nos bots.
 */

export interface AbsenceType {
  id: string; name: string;
  /** Deixa a pessoa indisponível no período (aparece no mapa e na escala). */
  period: boolean;
  /** Precisa dizer até quando. */
  endRequired: boolean;
  /** Sem fim informado, vale só o primeiro dia (falta de um dia). */
  oneDayDefault?: boolean;
  /** Quem não vê ocorrências enxerga só "Indisponível" (saúde, disciplina). */
  private: boolean;
  /** O motivo é obrigatório. */
  reasonRequired?: boolean;
}

/** O que alguém lança no histórico, na ordem em que a tela oferece. */
export const EVENT_TYPES: AbsenceType[] = [
  { id: 'ferias', name: 'Férias', period: true, endRequired: true, private: false },
  { id: 'atestado', name: 'Atestado médico', period: true, endRequired: true, private: true },
  { id: 'licenca', name: 'Licença', period: true, endRequired: true, private: false },
  { id: 'folga', name: 'Folga / compensação', period: true, endRequired: false, oneDayDefault: true, private: false },
  { id: 'falta', name: 'Falta', period: true, endRequired: false, oneDayDefault: true, private: true },
  { id: 'afastamento', name: 'Afastamento', period: true, endRequired: false, private: true },
  { id: 'suspensao', name: 'Suspensão', period: true, endRequired: true, private: true, reasonRequired: true },
  { id: 'advertencia', name: 'Advertência', period: false, endRequired: false, private: true, reasonRequired: true },
  { id: 'desligamento', name: 'Desligamento', period: false, endRequired: false, private: true, reasonRequired: true },
];
export const ABSENCE_TYPES = EVENT_TYPES.filter((type) => type.period);
export const UNAVAILABLE_TYPES = ABSENCE_TYPES.map((type) => type.id);
export const typeOf = (id: string | null | undefined) => EVENT_TYPES.find((type) => type.id === id);
/** Férias, licença e folga aparecem pelo nome para todos; o resto, só para quem vê ocorrências. */
export const isPublicType = (id: string) => typeOf(id)?.private === false;

/**
 * Licenças da CLT e da Constituição, com a duração sugerida (a tela preenche o
 * fim e a pessoa pode mudar). Dias corridos a partir do primeiro dia.
 */
export const LICENSE_SUBTYPES: Array<{ id: string; name: string; days: number | null; basis: string | null }> = [
  { id: 'maternidade', name: 'Maternidade', days: 120, basis: 'CF, art. 7º, XVIII' },
  { id: 'paternidade', name: 'Paternidade', days: 5, basis: 'ADCT, art. 10, § 1º' },
  { id: 'casamento', name: 'Casamento', days: 3, basis: 'CLT, art. 473, II' },
  { id: 'luto', name: 'Luto', days: 2, basis: 'CLT, art. 473, I' },
  { id: 'doacao_sangue', name: 'Doação de sangue', days: 1, basis: 'CLT, art. 473, IV' },
  { id: 'outra', name: 'Outra', days: null, basis: null },
];
export const subtypeName = (id: string | null | undefined) => LICENSE_SUBTYPES.find((item) => item.id === id)?.name ?? null;

/** Nome do registro para quem vê tudo: "Licença-maternidade", "Atestado médico"... */
export function eventLabel(type: string, subtype?: string | null) {
  if (type === 'mudanca_funcao') return 'Mudança de função';
  const base = typeOf(type)?.name ?? type;
  const sub = type === 'licenca' ? subtypeName(subtype) : null;
  return sub && subtype !== 'outra' ? `${base}-${sub.toLowerCase()}` : base;
}

/** O que cada um vê: o nome para quem vê ocorrências (ou nos tipos abertos); "Indisponível" no resto. */
export function shownLabel(type: string, subtype: string | null | undefined, seesOccurrences: boolean) {
  if (seesOccurrences) return eventLabel(type, subtype);
  return isPublicType(type) ? (typeOf(type)?.name ?? type) : 'Indisponível';
}

// ------------------------------------------------------------------ datas

const asDate = (value: string) => new Date(`${value}T00:00:00.000Z`);
const isoOf = (value: Date) => value.toISOString().slice(0, 10);
export const addDays = (value: string, days: number) => isoOf(new Date(asDate(value).getTime() + days * 86400000));
/** Mesmo dia e mês, `years` anos depois (29/02 cai em 28/02 no ano que não é bissexto). */
export function addYears(value: string, years: number) {
  const [y, m, d] = value.split('-').map(Number);
  const target = new Date(Date.UTC(y + years, m - 1, d));
  if (target.getUTCMonth() !== m - 1) target.setUTCDate(0);
  return isoOf(target);
}
export const daysBetween = (start: string, end: string) => Math.round((asDate(end).getTime() - asDate(start).getTime()) / 86400000) + 1;

// ------------------------------------------------------------------ férias

export interface VacationInfo {
  /** Período aquisitivo que está aberto para gozo (já completou 12 meses e ainda não venceu o prazo). */
  open: { acquiredOn: string; deadline: string; taken: number; left: number } | null;
  /** Quando completa o próximo período (ou o primeiro). */
  nextAcquisition: string;
}

/**
 * Estimativa das férias pela admissão (CLT, arts. 130 e 134): a cada 12 meses
 * a pessoa ganha 30 dias, que precisam ser tirados nos 12 meses seguintes.
 *
 * Conta só o período aberto agora, com as férias lançadas no sistema que
 * começam dentro do prazo dele (as programadas também contam). Períodos mais
 * antigos ficam de fora: o sistema não sabe o que foi tirado antes de existir.
 * Não desconta faltas (art. 130) nem abono: é um aviso para programar, não folha.
 */
export function vacationOf(
  employee: { contractType: string; admissionDate: string | null; terminationDate: string | null },
  vacations: Array<{ startDate: string; endDate: string | null }>,
  today: string,
): VacationInfo | null {
  if (employee.contractType !== 'clt' || !employee.admissionDate) return null;
  if (employee.terminationDate && employee.terminationDate <= today) return null;
  const admission = employee.admissionDate;
  let k = 1;
  while (addYears(admission, k + 1) <= today) k++;
  const acquiredOn = addYears(admission, k);
  if (acquiredOn > today) return { open: null, nextAcquisition: acquiredOn };
  const deadline = addDays(addYears(admission, k + 1), -1);
  const taken = vacations
    .filter((item) => item.endDate && item.startDate >= acquiredOn && item.startDate <= deadline)
    .reduce((sum, item) => sum + daysBetween(item.startDate, item.endDate!), 0);
  return { open: { acquiredOn, deadline, taken, left: Math.max(0, 30 - taken) }, nextAcquisition: addYears(admission, k + 1) };
}

// ------------------------------------------------------------------ feriados

export interface HolidayDay { date: string; name: string; kind: 'nacional' | 'facultativo' | 'municipal' | 'estadual' | 'recesso' | 'outro'; id?: number }

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher). */
function easter(year: number) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Feriados nacionais (Leis 662/1949, 6.802/1980, 10.607/2002 e 14.759/2023) e
 * a Sexta-feira Santa; Carnaval e Corpus Christi entram como ponto facultativo.
 */
export function nationalHolidays(year: number): HolidayDay[] {
  const fixed: Array<[string, string]> = [
    ['01-01', 'Confraternização Universal'], ['04-21', 'Tiradentes'], ['05-01', 'Dia do Trabalho'], ['09-07', 'Independência do Brasil'],
    ['10-12', 'Nossa Senhora Aparecida'], ['11-02', 'Finados'], ['11-15', 'Proclamação da República'], ['12-25', 'Natal'],
  ];
  const out: HolidayDay[] = fixed.map(([md, name]) => ({ date: `${year}-${md}`, name, kind: 'nacional' as const }));
  // Dia Nacional de Zumbi e da Consciência Negra: feriado nacional desde 2024 (Lei 14.759/2023)
  if (year >= 2024) out.push({ date: `${year}-11-20`, name: 'Consciência Negra', kind: 'nacional' });
  const sunday = easter(year);
  out.push({ date: addDays(sunday, -2), name: 'Sexta-feira Santa', kind: 'nacional' });
  out.push({ date: addDays(sunday, -48), name: 'Carnaval', kind: 'facultativo' });
  out.push({ date: addDays(sunday, -47), name: 'Carnaval', kind: 'facultativo' });
  out.push({ date: addDays(sunday, 60), name: 'Corpus Christi', kind: 'facultativo' });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Feriados nacionais que caem numa janela de datas. */
export function nationalHolidaysBetween(from: string, to: string): HolidayDay[] {
  const out: HolidayDay[] = [];
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) out.push(...nationalHolidays(year).filter((day) => day.date >= from && day.date <= to));
  return out;
}
