import { Prisma, ServiceOrderStatus } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { entityScope } from 'src/features/company-entity/entity-scope';
import { DocumentIssue, documentIssues } from './document.queries';
import { HolidayDay, UNAVAILABLE_TYPES, eventLabel, nationalHolidaysBetween, shownLabel } from './absence';

/**
 * Alocação: onde cada funcionário está escalado e quando está indisponível.
 *
 * Nada é gravado para isso. A alocação sai da equipe da OS (com as datas da
 * obra, ou o período da pessoa dentro dela) e a indisponibilidade sai do
 * histórico do funcionário (férias, afastamento, suspensão).
 */
type Db = PrismaService | Prisma.TransactionClient;
/** A parte do dia: a mesma divisão do RDO. */
export type Shift = 'integral' | 'manha' | 'tarde' | 'noite';
export const SHIFTS: Array<{ id: Shift; name: string }> = [{ id: 'integral', name: 'Dia inteiro' }, { id: 'manha', name: 'Manhã' }, { id: 'tarde', name: 'Tarde' }, { id: 'noite', name: 'Noite' }];
export const shiftOf = (value: unknown): Shift => (SHIFTS.some((shift) => shift.id === value) ? (value as Shift) : 'integral');
/** Duas partes do dia se cruzam: dia inteiro cruza com qualquer uma; manhã só com manhã, e assim por diante. */
export const shiftsClash = (a: Shift, b: Shift) => a === 'integral' || b === 'integral' || a === b;

export interface TeamEntry { name: string; role: string; userId?: number | null; employeeId?: number | null; professionalId?: number | null; from?: string | null; to?: string | null; shift?: string | null }
export interface AllocationSpan {
  employeeId: number; orderId: number; number: string; title: string; status: ServiceOrderStatus; role: string;
  /** null = a obra ainda não tem data marcada */
  start: string | null; end: string | null; shift: Shift;
  /** Obra de um CNPJ do grupo que o usuário não vê: conta como ocupado, sem número nem título. */
  hidden?: boolean;
}
/** Atividade fora de OS (aula, treinamento, atividade no CT...) de uma pessoa. */
export interface ActivitySpan {
  employeeId: number; activityId: number; typeId: number; typeName: string; color: string; occupies: boolean; location: string | null; placeId: number | null; notes: string | null;
  start: string; end: string; shift: Shift;
}
/** Turma presencial em que o funcionário dá aula (instrutor) ou participa (aluno): sai do cadastro de turmas, pelo CPF. */
export interface ClassSpan {
  employeeId: number; classId: number; className: string; courseName: string | null; role: 'instrutor' | 'aluno'; location: string | null;
  /** Turma fechada de um cliente (in company): acontece no cliente. */
  customerId: number | null;
  start: string; end: string; shift: Shift;
  /** Turma de um CNPJ do grupo que o usuário não vê: conta como ocupado, sem nome. */
  hidden?: boolean;
}
export interface UnavailableSpan {
  /** Id do registro no histórico (a tela abre para editar quem pode lançar). */
  eventId: number; employeeId: number; type: string; subtype: string | null;
  /** Nome completo (para quem vê ocorrências); cada tela aplica `shownLabel` para quem não vê. */
  label: string; start: string; end: string | null;
  /** Ainda não começou (férias programadas, por exemplo). */
  planned: boolean;
}

const iso = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null);
const asDate = (value: string) => new Date(`${value}T00:00:00.000Z`);
export const allocationToday = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
const later = (a: string, b: string) => (a > b ? a : b);
/** Dois períodos se cruzam? Fim em branco = sem data para acabar. */
export const overlaps = (aStart: string, aEnd: string | null, bStart: string, bEnd: string | null) => aStart <= (bEnd ?? '9999-12-31') && bStart <= (aEnd ?? '9999-12-31');

type OrderRow = { id: number; number: string; title: string; status: ServiceOrderStatus; team: Prisma.JsonValue; plannedStart: Date | null; plannedEnd: Date | null; startedAt: Date | null; finishedAt: Date | null; entityId?: number | null };

/** Rótulos de obra e turma de outro CNPJ do grupo (o usuário limitado não vê o que é, só que a pessoa está ocupada). */
export const HIDDEN_ORDER = 'Obra de outro CNPJ do grupo';
export const HIDDEN_CLASS = 'Turma de outro CNPJ do grupo';

/**
 * A pessoa trabalha para todos os CNPJs do grupo, então a disponibilidade dela
 * precisa olhar as obras e turmas de todos. Lê sem a trava de CNPJ e marca o que
 * o usuário não pode ver, para esconder o detalhe.
 */
function hiddenFor(allowed: number[] | null) {
  return (entityId: number | null | undefined) => !!allowed && !(entityId != null && allowed.includes(entityId));
}

/** O período de uma obra para o mapa: datas reais quando já começou; previstas antes disso. */
export function orderPeriod(order: Pick<OrderRow, 'status' | 'plannedStart' | 'plannedEnd' | 'startedAt' | 'finishedAt'>, today: string): { start: string | null; end: string | null } {
  const start = iso(order.startedAt) ?? iso(order.plannedStart);
  if (!start) return { start: null, end: null };
  const finished = iso(order.finishedAt);
  if (finished) return { start, end: later(finished, start) };
  const planned = iso(order.plannedEnd);
  // em execução e passou do previsto: a pessoa continua lá até a obra ser concluída
  if (order.status === 'em_execucao') return { start, end: later(planned ?? today, today) };
  return { start, end: planned ? later(planned, start) : start };
}

/** As alocações que saem da equipe de cada OS (só quem está ligado ao cadastro). */
export function spansOf(orders: OrderRow[], today: string, isHidden: (entityId: number | null | undefined) => boolean = () => false): AllocationSpan[] {
  const out: AllocationSpan[] = [];
  for (const order of orders) {
    const period = orderPeriod(order, today);
    const hidden = isHidden(order.entityId);
    for (const member of ((order.team as unknown as TeamEntry[]) ?? [])) {
      if (!member?.employeeId) continue;
      // período da pessoa dentro da obra, quando informado; senão a obra inteira
      const start = member.from ?? period.start;
      const end = member.to ?? period.end ?? start;
      out.push({
        employeeId: member.employeeId, orderId: order.id, number: hidden ? HIDDEN_ORDER : order.number, title: hidden ? '' : order.title, status: order.status, role: member.role,
        start: start ?? null, end: start ? end ?? start : null, shift: shiftOf(member.shift), ...(hidden ? { hidden: true } : {}),
      });
    }
  }
  return out;
}

const ACTIVE_ORDER: Prisma.Service_OrderWhereInput = { inactiveAt: null, status: { not: 'cancelada' }, team: { not: Prisma.DbNull } };

const digits = (value: string | null | undefined) => String(value ?? '').replace(/\D/g, '');
/** A data no horário de Brasília de um instante gravado com hora (as turmas guardam data e hora). */
const brDate = (value: Date) => new Date(value.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);
/** Turma sem fim à vista (inscrição contínua) não é alocação: só entram as que têm começo e fim em até dois meses. */
const MAX_CLASS_DAYS = 62;
/** Tetos das leituras da escala (com ordem e corte por data, para o corte nunca ser arbitrário). */
const ORDER_LIMIT = 3000;
const CLASS_LIMIT = 2000;
const REPORT_LIMIT = 10000;
const warnLimit = (what: string, from: string, to: string) => console.warn(`[alocação] ${what} de ${from} a ${to} chegaram ao teto de leitura; a escala pode estar incompleta`);

/**
 * As turmas viram alocação sem ninguém lançar: o instrutor da turma e o aluno com
 * inscrição confirmada são ligados ao funcionário pelo CPF. Mudou a data da turma,
 * mudou a alocação.
 */
export async function classSpans(prisma: Db, companyId: number, from: string, to: string, allowed: number[] | null = entityScope.allowed()): Promise<ClassSpan[]> {
  const isHidden = hiddenFor(allowed);
  const employees = await prisma.hr_Employee.findMany({ where: { companyId, inactiveAt: null, cpf: { not: null } }, select: { id: true, cpf: true } });
  if (!employees.length) return [];
  const employeeOfCpf = new Map(employees.map((employee) => [employee.cpf as string, employee.id]));
  // o Prisma só consulta quando aguardado: o await precisa ficar dentro da caixa sem trava
  const classes = await entityScope.run(null, async () => await prisma.courseClass.findMany({
    where: {
      companyId, inactiveAt: null, active: true,
      // um dia de folga de cada lado, por causa da hora: o corte certo é feito depois, pela data de Brasília
      initialDate: { lte: new Date(asDate(to).getTime() + 2 * 86400000) }, finalDate: { gte: new Date(asDate(from).getTime() - 86400000) },
    },
    select: {
      id: true, name: true, entityId: true, customerId: true, initialDate: true, finalDate: true, address: true, city: true, state: true, course: { select: { name: true } },
      instructors: { where: { active: true, inactiveAt: null }, select: { instructor: { select: { cpf: true, active: true, inactiveAt: true } } } },
      subscriptions: { where: { subscribeStatus: 'confirmed', inactiveAt: null }, select: { cpf: true } },
    },
    orderBy: [{ initialDate: 'asc' }, { id: 'asc' }], take: CLASS_LIMIT,
  }));
  if (classes.length === CLASS_LIMIT) warnLimit('turmas', from, to);
  const out: ClassSpan[] = [];
  for (const row of classes) {
    if (!row.initialDate || !row.finalDate) continue;
    const start = brDate(row.initialDate);
    const end = later(brDate(row.finalDate), start);
    if (!overlaps(start, end, from, to)) continue;
    if ((asDate(end).getTime() - asDate(start).getTime()) / 86400000 > MAX_CLASS_DAYS) continue;
    const hidden = isHidden(row.entityId);
    const location = hidden ? null : [row.address, [row.city, row.state].filter(Boolean).join('/')].filter(Boolean).join(' · ') || null;
    const base = {
      classId: row.id, className: hidden ? HIDDEN_CLASS : row.name, courseName: hidden ? null : row.course?.name ?? null, customerId: hidden ? null : row.customerId ?? null,
      location, start, end, shift: 'integral' as Shift, ...(hidden ? { hidden: true } : {}),
    };
    const teaching = new Set<number>();
    for (const link of row.instructors) {
      const employeeId = link.instructor.active && !link.instructor.inactiveAt ? employeeOfCpf.get(digits(link.instructor.cpf)) : undefined;
      if (employeeId && !teaching.has(employeeId)) { teaching.add(employeeId); out.push({ ...base, employeeId, role: 'instrutor' }); }
    }
    const attending = new Set<number>();
    for (const subscription of row.subscriptions) {
      const employeeId = employeeOfCpf.get(digits(subscription.cpf));
      // quem dá a aula não aparece também como aluno da mesma turma
      if (employeeId && !teaching.has(employeeId) && !attending.has(employeeId)) { attending.add(employeeId); out.push({ ...base, employeeId, role: 'aluno' }); }
    }
  }
  return out;
}

/** Alocações e indisponibilidades que tocam uma janela de datas. */
export async function allocationWindow(prisma: Db, companyId: number, from: string, to: string, today = allocationToday()) {
  const allowed = entityScope.allowed();
  const [orders, events, activities, classes] = await Promise.all([
    // todas as obras do grupo, sem a trava de CNPJ: quem está numa obra de outro CNPJ não está livre
    entityScope.run(null, async () => await prisma.service_Order.findMany({
      where: {
        companyId, ...ACTIVE_ORDER,
        AND: [
          // começa até o fim da janela (ou ainda sem data)
          { OR: [{ plannedStart: null, startedAt: null }, { plannedStart: { lte: asDate(to) } }, { startedAt: { lte: asDate(to) } }] },
          // e não terminou antes da janela: concluída antes do início fica de fora
          { OR: [{ finishedAt: null }, { finishedAt: { gte: asDate(from) } }] },
        ],
      },
      select: { id: true, number: true, title: true, status: true, team: true, plannedStart: true, plannedEnd: true, startedAt: true, finishedAt: true, entityId: true },
      // as mais recentes primeiro: se um dia o teto for atingido, saem as mais antigas
      orderBy: [{ id: 'desc' }], take: ORDER_LIMIT,
    })),
    prisma.hr_EmployeeEvent.findMany({
      where: { companyId, inactiveAt: null, type: { in: UNAVAILABLE_TYPES }, startDate: { lte: asDate(to) }, OR: [{ endDate: null }, { endDate: { gte: asDate(from) } }] },
      select: { id: true, employeeId: true, type: true, subtype: true, startDate: true, endDate: true },
    }),
    prisma.hr_Activity.findMany({
      where: { companyId, inactiveAt: null, startDate: { lte: asDate(to) }, endDate: { gte: asDate(from) } },
      include: { type: true, employees: { select: { employeeId: true } } }, orderBy: [{ startDate: 'asc' }, { id: 'asc' }], take: 5000,
    }),
    classSpans(prisma, companyId, from, to, allowed),
  ]);
  if (orders.length === ORDER_LIMIT) warnLimit('obras', from, to);
  // a leitura vem das mais recentes para as mais antigas (por causa do teto); a resposta volta na ordem das OS
  const all = spansOf([...orders].sort((a, b) => a.id - b.id), today, hiddenFor(allowed));
  return {
    spans: all.filter((span) => span.start && overlaps(span.start, span.end, from, to)),
    undated: all.filter((span) => !span.start),
    activities: activities.flatMap((activity) => activity.employees.map((member): ActivitySpan => ({
      employeeId: member.employeeId, activityId: activity.id, typeId: activity.typeId, typeName: activity.type.name, color: activity.type.color, occupies: activity.type.occupies,
      location: activity.location, placeId: activity.placeId, notes: activity.notes, start: iso(activity.startDate)!, end: iso(activity.endDate)!, shift: shiftOf(activity.shift),
    }))),
    classes,
    unavailable: events.map((event): UnavailableSpan => ({
      eventId: event.id, employeeId: event.employeeId, type: event.type, subtype: event.subtype, label: eventLabel(event.type, event.subtype),
      start: iso(event.startDate)!, end: iso(event.endDate), planned: iso(event.startDate)! > today,
    })),
  };
}

export interface TeamOption {
  id: number; name: string; userId: number | null; roles: Array<{ id: number; name: string; isPrimary: boolean }>;
  /** Outras obras em que a pessoa está escalada no período. */
  busy: Array<{ orderId: number; number: string; title: string; start: string | null; end: string | null; shift: Shift; hidden?: boolean }>;
  /** Atividades fora de OS que ocupam a pessoa no período. */
  activities: Array<{ activityId: number; typeName: string; start: string; end: string; shift: Shift }>;
  /** Férias, afastamento ou suspensão no período (sem o motivo). */
  unavailable: Array<{ label: string; start: string; end: string | null }>;
  documents: DocumentIssue[];
  free: boolean;
}

/**
 * Quem pode ser escalado numa obra, com o que importa para decidir: livre no
 * período, em outra obra, de férias, e pendências de documento até o fim da obra.
 * Nada bloqueia; a tela avisa.
 */
export async function teamOptions(prisma: Db, companyId: number, input: { from: string | null; to: string | null; exceptOrderId?: number; seesReason?: boolean; shift?: Shift }): Promise<TeamOption[]> {
  const today = allocationToday();
  const shift = input.shift ?? 'integral';
  const from = input.from ?? today;
  const to = input.to ?? from;
  const employees = await prisma.hr_Employee.findMany({
    where: { companyId, inactiveAt: null, OR: [{ terminationDate: null }, { terminationDate: { gt: asDate(from) } }] },
    orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 2000,
    select: { id: true, name: true, userId: true, roles: { orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }], select: { isPrimary: true, professional: { select: { id: true, name: true } } } } },
  });
  const ids = employees.map((employee) => employee.id);
  const [window, issues] = await Promise.all([allocationWindow(prisma, companyId, from, to, today), documentIssues(prisma, companyId, ids, today, to)]);
  return employees.map((employee) => {
    const busy = window.spans.filter((span) => span.employeeId === employee.id && span.orderId !== input.exceptOrderId).map(({ orderId, number, title, start, end, shift, hidden }) => ({ orderId, number, title, start, end, shift, ...(hidden ? { hidden } : {}) }));
    const activities = [
      ...window.activities.filter((span) => span.employeeId === employee.id && span.occupies).map(({ activityId, typeName, start, end, shift }) => ({ activityId, typeName, start, end, shift })),
      // turmas em que a pessoa dá aula ou é aluna (id negativo: não é uma atividade lançada)
      ...window.classes.filter((span) => span.employeeId === employee.id).map((span) => ({ activityId: -span.classId, typeName: `${span.role === 'instrutor' ? 'Aula' : 'Treinamento'}: ${span.className}`, start: span.start, end: span.end, shift: span.shift })),
    ];
    const unavailable = window.unavailable.filter((span) => span.employeeId === employee.id && overlaps(span.start, span.end, from, to))
      // o tipo (atestado, suspensão, afastamento) só aparece para quem pode ver o histórico; férias, licença e folga todos veem
      .map((span) => ({ label: shownLabel(span.type, span.subtype, !!input.seesReason), start: span.start, end: span.end }));
    return {
      id: employee.id, name: employee.name, userId: employee.userId,
      roles: employee.roles.map((role) => ({ id: role.professional.id, name: role.professional.name, isPrimary: role.isPrimary })),
      // livre = nada que cruze a parte do dia pedida (sem ela, o dia inteiro: qualquer coisa ocupa)
      busy, activities, unavailable, documents: issues.get(employee.id) ?? [],
      free: !unavailable.length && ![...busy, ...activities].some((item) => shiftsClash(item.shift, shift)),
    };
  });
}

/** Dias sem expediente numa janela: feriados nacionais (calculados) e os cadastrados pela empresa. */
export async function holidaysBetween(prisma: Db, companyId: number, from: string, to: string): Promise<HolidayDay[]> {
  const own = await prisma.hr_Holiday.findMany({
    where: { companyId, inactiveAt: null, startDate: { lte: asDate(to) }, endDate: { gte: asDate(from) } }, orderBy: [{ startDate: 'asc' }, { id: 'asc' }], take: 500,
  });
  const out: HolidayDay[] = nationalHolidaysBetween(from, to);
  for (const row of own) {
    // um registro de vários dias (recesso) vira um dia por data dentro da janela
    for (let day = later(iso(row.startDate)!, from); day <= iso(row.endDate)! && day <= to; day = iso(new Date(asDate(day).getTime() + 86400000))!) {
      out.push({ date: day, name: row.name, kind: row.kind as HolidayDay['kind'], id: row.id });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

export interface WorkedDay { employeeId: number; date: string; orderId: number; hours: number }

/** Os dias em que cada funcionário trabalhou de fato, conforme os RDOs lançados na janela. */
export async function workedDays(prisma: Db, companyId: number, from: string, to: string): Promise<WorkedDay[]> {
  const reports = await prisma.service_DailyReport.findMany({
    where: { companyId, inactiveAt: null, date: { gte: asDate(from), lte: asDate(to) } }, select: { orderId: true, date: true, crew: true },
    orderBy: [{ date: 'asc' }, { id: 'asc' }], take: REPORT_LIMIT,
  });
  if (reports.length === REPORT_LIMIT) warnLimit('RDOs', from, to);
  const byKey = new Map<string, WorkedDay>();
  for (const report of reports) for (const member of ((report.crew as unknown as Array<{ employeeId?: number | null; hours?: number; overtime?: number }>) ?? [])) {
    if (!member?.employeeId) continue;
    const date = iso(report.date)!;
    // dois turnos no mesmo dia e na mesma obra somam
    const key = `${member.employeeId}|${date}|${report.orderId}`;
    const row = byKey.get(key) ?? { employeeId: member.employeeId, date, orderId: report.orderId, hours: 0 };
    row.hours = Math.round((row.hours + (Number(member.hours) || 0) + (Number(member.overtime) || 0)) * 100) / 100;
    byKey.set(key, row);
  }
  return [...byKey.values()];
}
