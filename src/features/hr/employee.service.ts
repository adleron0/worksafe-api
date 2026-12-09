import { entityField, entityFilter } from 'src/features/company-entity/entity.field';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Hr_Employee, Hr_EmployeeEvent, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { recordFlowEvent } from 'src/common/flow/flow';
import { HIDDEN_ORDER, SHIFTS, Shift, allocationToday, allocationWindow, holidaysBetween, overlaps, shiftsClash, workedDays } from './allocation';
import { ABSENCE_TYPES, EVENT_TYPES, LICENSE_SUBTYPES, addDays, eventLabel, isPublicType, shownLabel, typeOf, vacationOf } from './absence';
import { PrivateStorageService } from './private-storage.service';
import { DOCUMENT_MAX_BYTES, UploadedDocument } from './document.service';

export { EVENT_TYPES } from './absence';

/**
 * Funcionários: quem trabalha para a empresa, as funções que exerce e o
 * histórico (férias, afastamento, suspensão, advertência, desligamento).
 *
 * A função é a mesma da base de cálculo do Comercial (`Commercial_Professional`),
 * para o custo de mão de obra do RDO casar pelo cadastro. A situação não é
 * gravada: sai do histórico a cada leitura. Dados pessoais e o histórico só
 * saem para quem tem a permissão de cada um.
 */
type Body = Record<string, any>;
export interface EmployeeActor { userId: number; companyId: number; seesPersonal: boolean; seesOccurrences: boolean; writesOccurrences: boolean }
export const PERSONAL_PERMISSION = 'view_dados_pessoais_funcionarios';
export const OCCURRENCES_VIEW_PERMISSION = 'view_ocorrencias_funcionarios';
export const OCCURRENCES_WRITE_PERMISSION = 'update_ocorrencias_funcionarios';

export const CONTRACT_TYPES = [
  { id: 'clt', name: 'CLT' }, { id: 'pj', name: 'PJ' }, { id: 'temporario', name: 'Temporário' }, { id: 'estagio', name: 'Estágio' }, { id: 'terceiro', name: 'Terceiro' },
];
export type EmployeeStatus = 'ativo' | 'ferias' | 'atestado' | 'licenca' | 'folga' | 'falta' | 'afastado' | 'suspenso' | 'desligado';
export const STATUS_LABEL: Record<EmployeeStatus | 'indisponivel', string> = {
  ativo: 'Ativo', ferias: 'De férias', atestado: 'Atestado', licenca: 'De licença', folga: 'De folga', falta: 'Faltou',
  afastado: 'Afastado', suspenso: 'Suspenso', desligado: 'Desligado', indisponivel: 'Indisponível',
};
const STATUS_OF_EVENT: Record<string, EmployeeStatus> = {
  ferias: 'ferias', atestado: 'atestado', licenca: 'licenca', folga: 'folga', falta: 'falta', afastamento: 'afastado', suspensao: 'suspenso',
};
/** Dois registros valendo no mesmo dia: vale o mais forte. */
const STATUS_ORDER: EmployeeStatus[] = ['afastado', 'atestado', 'licenca', 'suspenso', 'ferias', 'folga', 'falta'];
/** Situações que quem não vê ocorrências enxerga só como "Indisponível" (saúde e disciplina). */
const PRIVATE_STATUS = new Set<EmployeeStatus>(['afastado', 'suspenso', 'atestado', 'falta']);
const EVENT_FILE_MIME = /^(application\/pdf|image\/(jpeg|png|webp|heic|heif))$/;
const HOLIDAY_KINDS = [{ id: 'municipal', name: 'Feriado municipal' }, { id: 'estadual', name: 'Feriado estadual' }, { id: 'recesso', name: 'Recesso' }, { id: 'outro', name: 'Outro' }];
const ABSENCE_STATUS_LABEL = { programada: 'Programada', em_andamento: 'Em andamento', encerrada: 'Encerrada' } as const;

const clean = (value: unknown, max = 255) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const text = (value: unknown, max = 1000) => String(value ?? '').trim().slice(0, max);
const blank = (value: unknown) => value === undefined || value === null || value === '';
const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '');
const iso = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null);
const asDate = (value: string) => new Date(`${value}T00:00:00.000Z`);
/** Hoje no horário de Brasília (UTC−3). */
const today = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
function dateOf(value: unknown, label: string): string {
  const raw = /^(\d{4}-\d{2}-\d{2})(T.*)?$/.exec(String(value ?? '').trim())?.[1] ?? '';
  if (!raw || Number.isNaN(asDate(raw).getTime()) || iso(asDate(raw)) !== raw) throw new BadRequestException(`${label}: informe uma data válida`);
  return raw;
}

/** CPF com os dois dígitos verificadores certos. */
export function validCpf(value: string): boolean {
  if (!/^\d{11}$/.test(value) || /^(\d)\1{10}$/.test(value)) return false;
  const digit = (length: number) => {
    let sum = 0;
    for (let index = 0; index < length; index++) sum += Number(value[index]) * (length + 1 - index);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return digit(9) === Number(value[9]) && digit(10) === Number(value[10]);
}

/** A visão em mapa: uma pessoa num grupo (obra, turma, atividade) de um ponto. */
export interface MapPerson { employeeId: number; name: string; role: string | null; shift: string; shiftName: string }
export interface MapGroup { key: string; label: string; detail: string | null; link: string | null; people: MapPerson[] }
export interface MapSite { key: string; kind: 'local' | 'obra' | 'cliente'; placeKind: string | null; name: string; latitude: number; longitude: number; groups: MapGroup[] }

type EventRow = Pick<Hr_EmployeeEvent, 'type' | 'startDate' | 'endDate'>;
/** Situação em um dia: desligado pela data; senão o registro de período que cobre o dia; senão ativo. */
export function statusOn(employee: Pick<Hr_Employee, 'terminationDate'>, events: EventRow[], day: string): { status: EmployeeStatus; until: string | null } {
  const termination = iso(employee.terminationDate);
  if (termination && termination <= day) return { status: 'desligado', until: null };
  const covering = events
    .filter((event) => STATUS_OF_EVENT[event.type] && iso(event.startDate)! <= day && (!event.endDate || iso(event.endDate)! >= day))
    .sort((a, b) => STATUS_ORDER.indexOf(STATUS_OF_EVENT[a.type]) - STATUS_ORDER.indexOf(STATUS_OF_EVENT[b.type]));
  if (!covering.length) return { status: 'ativo', until: null };
  return { status: STATUS_OF_EVENT[covering[0].type], until: iso(covering[0].endDate) };
}

type EmployeeFull = Hr_Employee & { roles: Array<{ professionalId: number; isPrimary: boolean; professional: { id: number; name: string } }>; events: Hr_EmployeeEvent[] };
const INCLUDE = {
  roles: { orderBy: [{ isPrimary: 'desc' as const }, { id: 'asc' as const }], include: { professional: { select: { id: true, name: true } } } },
  events: { where: { inactiveAt: null }, orderBy: [{ startDate: 'desc' as const }, { id: 'desc' as const }] },
};

@Injectable()
export class EmployeeService {
  constructor(private readonly prisma: PrismaService, private readonly storage: PrivateStorageService) {}

  private async byId(actor: EmployeeActor, id: number): Promise<EmployeeFull> {
    const row = await this.prisma.hr_Employee.findFirst({ where: { id, companyId: actor.companyId }, include: INCLUDE });
    if (!row) throw new NotFoundException('Funcionário não encontrado');
    return row;
  }

  // ------------------------------------------------------------------ leitura

  /** Sem a permissão do histórico, atestado, falta, afastamento e suspensão viram só "indisponível". */
  private shownStatus(actor: EmployeeActor, status: EmployeeStatus): EmployeeStatus | 'indisponivel' {
    return !actor.seesOccurrences && PRIVATE_STATUS.has(status) ? 'indisponivel' : status;
  }

  private brief(actor: EmployeeActor, row: EmployeeFull, day: string) {
    const { status, until } = statusOn(row, row.events, day);
    const shown = this.shownStatus(actor, status);
    return {
      id: row.id, name: row.name, registration: row.registration, phone: row.phone, contractType: row.contractType, entityId: row.entityId,
      roles: row.roles.map((role) => ({ id: role.professional.id, name: role.professional.name, isPrimary: role.isPrimary })),
      primaryRole: row.roles.find((role) => role.isPrimary)?.professional.name ?? row.roles[0]?.professional.name ?? null,
      status: shown, statusLabel: STATUS_LABEL[shown], statusUntil: until,
      admissionDate: iso(row.admissionDate), terminationDate: iso(row.terminationDate), hasUser: !!row.userId, inactive: !!row.inactiveAt,
    };
  }

  /**
   * Lista com a situação de hoje. A situação é calculada, então o filtro por
   * ela é feito depois de ler os funcionários da empresa (são dezenas, não milhares).
   */
  async list(actor: EmployeeActor, query: Record<string, string>) {
    const page = Math.max(0, Number(query.page) || 0);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 20));
    const term = clean(query.search, 80);
    const termDigits = digits(term);
    const professionalId = Number(query.professionalId) > 0 ? Number(query.professionalId) : null;
    const where: Prisma.Hr_EmployeeWhereInput = {
      companyId: actor.companyId,
      // inativos (cadastrados por engano) só aparecem quando pedidos
      inactiveAt: query.inactive === 'true' ? { not: null } : null,
      ...(professionalId ? { roles: { some: { professionalId } } } : {}),
      // empregador (CNPJ do grupo)
      ...entityFilter(query.entityId),
      ...(term ? { OR: [
        { name: { contains: term, mode: 'insensitive' } },
        { registration: { contains: term, mode: 'insensitive' } },
        // busca por CPF só para quem pode ver o CPF
        ...(actor.seesPersonal && termDigits.length >= 3 ? [{ cpf: { contains: termDigits } }] : []),
      ] } : {}),
    };
    const all = await this.prisma.hr_Employee.findMany({ where, include: INCLUDE, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 5000 });
    const day = today();
    const rows = all.map((row) => this.brief(actor, row, day));
    const summary: Record<string, number> = {};
    for (const row of rows) summary[row.status] = (summary[row.status] ?? 0) + 1;
    const wanted = clean(query.status, 20);
    // sem filtro, quem já foi desligado fica fora da lista (aparece no filtro "Desligado")
    const filtered = wanted ? rows.filter((row) => row.status === wanted) : rows.filter((row) => row.status !== 'desligado');
    return { total: filtered.length, rows: filtered.slice(page * limit, page * limit + limit), summary };
  }

  private presentEvent(event: Hr_EmployeeEvent, userName: Map<number, string>) {
    return {
      id: event.id, type: event.type, subtype: event.subtype, typeLabel: eventLabel(event.type, event.subtype), startDate: iso(event.startDate)!, endDate: iso(event.endDate), reason: event.reason,
      file: event.fileKey ? { name: event.fileName, mimeType: event.fileMime, size: event.fileSize } : null,
      editable: !!typeOf(event.type)?.period,
      // mudança de função é registrada pelo sistema e não é apagada à mão
      removable: event.type !== 'mudanca_funcao',
      createdBy: event.createdByUserId ? userName.get(event.createdByUserId) ?? null : null, createdAt: event.createdAt,
    };
  }

  private async present(actor: EmployeeActor, row: EmployeeFull) {
    const day = today();
    const userIds = [...new Set([row.userId, ...row.events.map((event) => event.createdByUserId)].filter((id): id is number => !!id))];
    const users = userIds.length ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [];
    const userName = new Map(users.map((user) => [user.id, user.name]));
    const linked = row.userId ? users.find((user) => user.id === row.userId) ?? null : null;
    return {
      ...this.brief(actor, row, day),
      notes: row.notes, user: linked ? { id: linked.id, name: linked.name, email: linked.email } : null,
      // dados pessoais: só com a permissão; sem ela a tela mostra que existem, sem o conteúdo
      canSeePersonal: actor.seesPersonal,
      cpf: actor.seesPersonal ? row.cpf : null, rg: actor.seesPersonal ? row.rg : null, birthDate: actor.seesPersonal ? iso(row.birthDate) : null,
      email: actor.seesPersonal ? row.email : null, emergencyName: actor.seesPersonal ? row.emergencyName : null, emergencyPhone: actor.seesPersonal ? row.emergencyPhone : null,
      // histórico: completo só com a permissão; sem ela, só os períodos em que a pessoa não está disponível
      canSeeOccurrences: actor.seesOccurrences, canWriteOccurrences: actor.writesOccurrences,
      events: actor.seesOccurrences ? row.events.map((event) => this.presentEvent(event, userName)) : [],
      unavailable: row.events
        .filter((event) => STATUS_OF_EVENT[event.type] && (!event.endDate || iso(event.endDate)! >= day))
        .map((event) => ({ startDate: iso(event.startDate)!, endDate: iso(event.endDate), label: shownLabel(event.type, event.subtype, actor.seesOccurrences) }))
        .sort((a, b) => a.startDate.localeCompare(b.startDate)),
      // estimativa das férias pela admissão (só CLT): o período aberto e quanto falta tirar
      vacation: vacationOf(
        { contractType: row.contractType, admissionDate: iso(row.admissionDate), terminationDate: iso(row.terminationDate) },
        row.events.filter((event) => event.type === 'ferias').map((event) => ({ startDate: iso(event.startDate)!, endDate: iso(event.endDate) })), day,
      ),
    };
  }

  async get(actor: EmployeeActor, id: number) {
    return this.present(actor, await this.byId(actor, id));
  }

  /** Profissionais ativos com o salário e quantos funcionários ativos exercem cada função. */
  async professionals(actor: EmployeeActor) {
    const rows = await this.prisma.commercial_Professional.findMany({
      where: { companyId: actor.companyId, inactiveAt: null }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, salary: true, notes: true, _count: { select: { employees: { where: { employee: { inactiveAt: null, OR: [{ terminationDate: null }, { terminationDate: { gt: asDate(today()) } }] } } } } } },
    });
    return rows.map((row) => ({ id: row.id, name: row.name, salary: Number(row.salary), notes: row.notes, employees: row._count.employees }));
  }

  /** O que as telas precisam para montar filtros e formulários. */
  async options(actor: EmployeeActor) {
    const [professionals, users, linked] = await Promise.all([
      this.prisma.commercial_Professional.findMany({ where: { companyId: actor.companyId, inactiveAt: null }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
      this.prisma.user.findMany({ where: { companyId: actor.companyId, inactiveAt: null }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
      this.prisma.hr_Employee.findMany({ where: { companyId: actor.companyId, userId: { not: null } }, select: { id: true, userId: true } }),
    ]);
    const employeeOfUser = new Map(linked.map((row) => [row.userId!, row.id]));
    return {
      professionals, contractTypes: CONTRACT_TYPES, eventTypes: EVENT_TYPES, licenseSubtypes: LICENSE_SUBTYPES,
      statuses: (['ativo', 'ferias', 'licenca', 'folga', ...(actor.seesOccurrences ? ['atestado', 'falta', 'afastado', 'suspenso'] : ['indisponivel']), 'desligado'] as Array<keyof typeof STATUS_LABEL>).map((id) => ({ id, name: STATUS_LABEL[id] })),
      // usuário já ligado a um funcionário leva o id dele, para a tela não oferecer de novo
      users: users.map((user) => ({ id: user.id, name: user.name, employeeId: employeeOfUser.get(user.id) ?? null })),
      canSeePersonal: actor.seesPersonal, canSeeOccurrences: actor.seesOccurrences, canWriteOccurrences: actor.writesOccurrences,
    };
  }

  // ------------------------------------------------------------------ alocação

  /**
   * O mapa de alocação: para cada funcionário, onde está escalado (equipe das OS),
   * os dias em que trabalhou (RDOs) e quando está indisponível (férias, afastamento,
   * suspensão). Nada disso é gravado: sai da OS, do RDO e do histórico.
   */
  async allocation(actor: EmployeeActor, query: Record<string, string>, employeeId?: number) {
    const day = allocationToday();
    const from = blank(query.from) ? day : dateOf(query.from, 'Início');
    const to = blank(query.to) ? iso(new Date(asDate(from).getTime() + 27 * 86400000))! : dateOf(query.to, 'Fim');
    if (to < from) throw new BadRequestException('O fim não pode ser antes do início');
    if ((asDate(to).getTime() - asDate(from).getTime()) / 86400000 > 800) throw new BadRequestException('Período grande demais: até 800 dias');
    const employees = await this.prisma.hr_Employee.findMany({
      // quem saiu antes da janela não aparece; quem saiu no meio dela aparece até a data
      where: { companyId: actor.companyId, inactiveAt: null, ...(employeeId ? { id: employeeId } : {}), OR: [{ terminationDate: null }, { terminationDate: { gte: asDate(from) } }] },
      include: INCLUDE, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 2000,
    });
    if (employeeId && !employees.length) throw new NotFoundException('Funcionário não encontrado');
    const ids = new Set(employees.map((employee) => employee.id));
    const [window, worked, holidays] = await Promise.all([
      allocationWindow(this.prisma, actor.companyId, from, to, day), workedDays(this.prisma, actor.companyId, from, to), holidaysBetween(this.prisma, actor.companyId, from, to),
    ]);
    const orderIds = [...new Set([...window.spans, ...window.undated].map((span) => span.orderId))];
    const orders = orderIds.length ? await this.prisma.service_Order.findMany({ where: { id: { in: orderIds } }, select: { id: true, customerId: true, location: true } }) : [];
    const customers = orders.length ? await this.prisma.customer.findMany({ where: { id: { in: orders.map((order) => order.customerId) } }, select: { id: true, name: true } }) : [];
    const customerName = new Map(customers.map((customer) => [customer.id, customer.name]));
    const orderInfo = new Map(orders.map((order) => [order.id, { customer: customerName.get(order.customerId) ?? null, location: order.location }]));
    const present = (span: (typeof window.spans)[number]) => ({ ...span, customer: orderInfo.get(span.orderId)?.customer ?? null, location: orderInfo.get(span.orderId)?.location ?? null });
    return {
      today: day, from, to,
      employees: employees.map((employee) => ({ ...this.brief(actor, employee, day), terminationDate: iso(employee.terminationDate) })),
      spans: window.spans.filter((span) => ids.has(span.employeeId)).map(present),
      // atividades fora de OS (aula, treinamento, atividade no CT...)
      activities: window.activities.filter((span) => ids.has(span.employeeId)),
      // turmas em que a pessoa dá aula ou é aluna (pelo CPF, sem lançamento)
      classes: window.classes.filter((span) => ids.has(span.employeeId)),
      undated: window.undated.filter((span) => ids.has(span.employeeId)).map(present),
      // o tipo (atestado, afastamento, suspensão) só para quem pode ver o histórico; férias, licença e folga todos veem
      unavailable: window.unavailable.filter((span) => ids.has(span.employeeId)).map((span) => {
        const open = actor.seesOccurrences || isPublicType(span.type);
        return { eventId: open ? span.eventId : null, employeeId: span.employeeId, start: span.start, end: span.end, planned: span.planned, type: open ? span.type : 'indisponivel', label: shownLabel(span.type, span.subtype, actor.seesOccurrences) };
      }),
      worked: worked.filter((row) => ids.has(row.employeeId)),
      // faltas na Escala (dia a dia), para quem quer saber quem não veio
      missed: window.days.filter((day) => day.status === 'falta' && ids.has(day.employeeId)).map((day) => ({ employeeId: day.employeeId, orderId: day.hidden ? null : day.orderId, number: day.hidden ? null : day.number ?? null, date: day.date, shift: day.shift })),
      // feriados nacionais (calculados) e os dias sem expediente cadastrados pela empresa
      holidays,
    };
  }

  /**
   * A alocação de um dia, por lugar: em cada ponto do mapa (obra, cliente, CT,
   * base), quem está lá e fazendo o quê; ao lado, quem está livre, quem está
   * indisponível e o que não tem ponto no mapa.
   *
   * De onde vem o ponto: a OS usa o ponto próprio, o do local da empresa ou o do
   * cliente; a atividade, o do local escolhido; a turma, o do cliente (turma
   * fechada) ou o do centro de treinamento, quando a empresa tem um só.
   */
  async allocationMap(actor: EmployeeActor, query: Record<string, string>) {
    const today = allocationToday();
    const day = blank(query.date) ? today : dateOf(query.date, 'Data');
    const employees = await this.prisma.hr_Employee.findMany({
      where: { companyId: actor.companyId, inactiveAt: null, OR: [{ terminationDate: null }, { terminationDate: { gt: asDate(day) } }] },
      include: INCLUDE, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 2000,
    });
    const employeeOf = new Map(employees.map((employee) => [employee.id, employee]));
    const window = await allocationWindow(this.prisma, actor.companyId, day, day, today);
    const spans = window.spans.filter((span) => employeeOf.has(span.employeeId) && span.start && overlaps(span.start, span.end, day, day));
    const activities = window.activities.filter((span) => employeeOf.has(span.employeeId));
    const classes = window.classes.filter((span) => employeeOf.has(span.employeeId));

    const orderIds = [...new Set(spans.map((span) => span.orderId))];
    const orders = orderIds.length ? await this.prisma.service_Order.findMany({ where: { id: { in: orderIds } }, select: { id: true, number: true, title: true, customerId: true, latitude: true, longitude: true, placeId: true } }) : [];
    const [places, customers] = await Promise.all([
      this.prisma.company_Place.findMany({ where: { companyId: actor.companyId, inactiveAt: null }, orderBy: [{ kind: 'asc' }, { name: 'asc' }] }),
      this.prisma.customer.findMany({ where: { companyId: actor.companyId, inactiveAt: null, latitude: { not: null }, longitude: { not: null } }, select: { id: true, name: true, latitude: true, longitude: true }, orderBy: { name: 'asc' }, take: 5000 }),
    ]);
    const orderCustomers = orders.length ? await this.prisma.customer.findMany({ where: { id: { in: orders.map((order) => order.customerId) } }, select: { id: true, name: true } }) : [];
    const customerName = new Map(orderCustomers.map((customer) => [customer.id, customer.name]));
    const iso = (value: Date | null) => (value ? value.toISOString().slice(0, 10) : null);
    // local em uso no dia: base temporária só conta dentro do período dela
    const inUse = places.filter((place) => (!place.startDate || iso(place.startDate)! <= day) && (!place.endDate || iso(place.endDate)! >= day));
    const placeOf = new Map(places.map((place) => [place.id, place]));
    const customerOf = new Map(customers.map((customer) => [customer.id, customer]));
    const onlyCt = inUse.filter((place) => place.kind === 'ct' && place.latitude !== null && place.longitude !== null);
    const shiftName = (shift: string) => SHIFTS.find((item) => item.id === shift)?.name ?? 'Dia inteiro';

    const sites = new Map<string, MapSite>();
    const noPoint = new Map<string, MapGroup>();
    const personOf = (employeeId: number, role: string | null, shift: string): MapPerson => ({ employeeId, name: employeeOf.get(employeeId)!.name, role, shift, shiftName: shiftName(shift) });
    /** Põe a pessoa num grupo (uma obra, uma turma, uma atividade) de um ponto do mapa; sem ponto, na lista à parte. */
    const put = (point: { latitude: number | null; longitude: number | null } | null | undefined, site: Pick<MapSite, 'kind' | 'placeKind' | 'name'>, group: Omit<MapGroup, 'people'>, person: MapPerson) => {
      if (!point || point.latitude === null || point.longitude === null) {
        const target = noPoint.get(group.key) ?? { ...group, people: [] };
        target.people.push(person);
        noPoint.set(group.key, target);
        return;
      }
      const key = `${point.latitude.toFixed(5)},${point.longitude.toFixed(5)}`;
      const existing = sites.get(key) ?? { key, ...site, latitude: point.latitude, longitude: point.longitude, groups: [] };
      // um local da empresa no mesmo ponto dá o nome ao ponto
      if (site.kind === 'local' && existing.kind !== 'local') Object.assign(existing, site);
      sites.set(key, existing);
      let target = existing.groups.find((item) => item.key === group.key);
      if (!target) { target = { ...group, people: [] }; existing.groups.push(target); }
      target.people.push(person);
    };

    // locais da empresa em uso aparecem sempre, mesmo vazios
    for (const place of inUse) if (place.latitude !== null && place.longitude !== null) {
      const key = `${place.latitude.toFixed(5)},${place.longitude.toFixed(5)}`;
      if (!sites.has(key)) sites.set(key, { key, kind: 'local', placeKind: place.kind, name: place.name, latitude: place.latitude, longitude: place.longitude, groups: [] });
    }
    for (const span of spans) {
      const order = span.hidden ? null : orders.find((item) => item.id === span.orderId);
      if (!order) {
        // obra de um CNPJ que o usuário não vê: a pessoa está ocupada, sem dizer onde
        put(null, { kind: 'obra', placeKind: null, name: HIDDEN_ORDER }, { key: 'os-oculta', label: HIDDEN_ORDER, detail: null, link: null }, personOf(span.employeeId, null, span.shift));
        continue;
      }
      const place = order.placeId ? placeOf.get(order.placeId) : null;
      const customer = customerOf.get(order.customerId);
      const own = order.latitude !== null && order.longitude !== null ? { latitude: order.latitude, longitude: order.longitude } : null;
      const point = own ?? (place && place.latitude !== null ? place : null) ?? customer ?? null;
      const name = customerName.get(order.customerId) ?? order.number;
      put(point, !own && place && place.latitude !== null ? { kind: 'local', placeKind: place.kind, name: place.name } : { kind: 'obra', placeKind: null, name },
        { key: `os${order.id}`, label: order.number, detail: [name, order.title].filter(Boolean).join(' · '), link: `/servicos/ordens-de-servico/${order.id}` }, personOf(span.employeeId, span.role || null, span.shift));
    }
    for (const span of activities) {
      const place = span.placeId ? placeOf.get(span.placeId) : null;
      put(place && place.latitude !== null ? place : null, { kind: 'local', placeKind: place?.kind ?? null, name: place?.name ?? '' },
        { key: `a${span.activityId}`, label: span.typeName, detail: span.location, link: null }, personOf(span.employeeId, null, span.shift));
    }
    for (const span of classes) {
      const customer = span.customerId ? customerOf.get(span.customerId) : null;
      // turma aberta acontece no centro de treinamento: dá para saber qual quando a empresa tem um só
      const ct = !span.hidden && !span.customerId && onlyCt.length === 1 ? onlyCt[0] : null;
      put(customer ?? ct, customer ? { kind: 'cliente', placeKind: null, name: customer.name } : { kind: 'local', placeKind: ct?.kind ?? null, name: ct?.name ?? '' },
        { key: span.hidden ? `c-oculta${span.role}` : `c${span.classId}${span.role}`, label: `${span.role === 'instrutor' ? 'Aula' : 'Treinamento'}: ${span.className}`, detail: span.location, link: span.hidden ? null : `/treinamentos/turmas/${span.classId}` }, personOf(span.employeeId, null, span.shift));
    }

    // quem não está em lugar nenhum: livre, ou indisponível (férias, afastamento, suspensão)
    const occupied = [...spans, ...activities.filter((span) => span.occupies), ...classes];
    const busy = new Set<number>(occupied.map((span) => span.employeeId));
    // ocupado só em parte do dia (manhã numa obra, por exemplo): livre no resto
    const PARTS: Shift[] = ['manha', 'tarde', 'noite'];
    const freeParts = new Map<number, Shift[]>();
    for (const employeeId of busy) {
      const taken = occupied.filter((span) => span.employeeId === employeeId).map((span) => span.shift);
      const open = PARTS.filter((part) => !taken.some((shift) => shiftsClash(shift, part)));
      if (open.length) freeParts.set(employeeId, open);
    }
    const away = new Map<number, string>();
    for (const span of window.unavailable) if (employeeOf.has(span.employeeId) && overlaps(span.start, span.end, day, day)) {
      away.set(span.employeeId, shownLabel(span.type, span.subtype, actor.seesOccurrences));
    }
    const brief = (employee: EmployeeFull) => ({
      id: employee.id, name: employee.name, primaryRole: employee.roles.find((role) => role.isPrimary)?.professional.name ?? employee.roles[0]?.professional.name ?? null,
      roles: employee.roles.map((role) => ({ id: role.professional.id, name: role.professional.name })),
    });
    const withPeople = new Set([...sites.values()].flatMap((site) => site.groups.map(() => site.key)));
    const holidays = await holidaysBetween(this.prisma, actor.companyId, day, day);
    return {
      today, date: day,
      // o dia é feriado ou recesso? (a tela avisa no topo)
      holidays,
      sites: [...sites.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')).map((site) => ({ ...site, groups: [...site.groups].sort((a, b) => a.label.localeCompare(b.label, 'pt-BR')), people: new Set(site.groups.flatMap((group) => group.people.map((person) => person.employeeId))).size })),
      // clientes com ponto e sem ninguém lá hoje: a tela mostra discretos, se pedido
      customers: customers.filter((customer) => !withPeople.has(`${customer.latitude!.toFixed(5)},${customer.longitude!.toFixed(5)}`)).map((customer) => ({ id: customer.id, name: customer.name, latitude: customer.latitude, longitude: customer.longitude })),
      free: employees.filter((employee) => !busy.has(employee.id) && !away.has(employee.id)).map(brief),
      // livres em parte do dia: a parte em que estão livres (Manhã, Tarde, Noite)
      partlyFree: employees.filter((employee) => freeParts.has(employee.id) && !away.has(employee.id)).map((employee) => ({ ...brief(employee), shifts: freeParts.get(employee.id)!.map((part) => SHIFTS.find((item) => item.id === part)!.name) })),
      unavailable: employees.filter((employee) => away.has(employee.id)).map((employee) => ({ ...brief(employee), label: away.get(employee.id)! })),
      noPoint: [...noPoint.values()],
      roles: [...new Map(employees.flatMap((employee) => employee.roles.map((role): [number, string] => [role.professional.id, role.professional.name]))).entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
    };
  }

  // ------------------------------------------------------------------ escrita

  /** Funções: ids do cadastro de Profissionais; uma é a principal (a primeira, se nenhuma for marcada). */
  private async rolesOf(companyId: number, value: unknown, primary: unknown): Promise<Array<{ professionalId: number; isPrimary: boolean }>> {
    if (!Array.isArray(value)) throw new BadRequestException('Funções inválidas');
    const ids = [...new Set(value.map((raw) => Number((raw as Body)?.id ?? raw)).filter((id) => Number.isInteger(id) && id > 0))];
    if (ids.length > 20) throw new BadRequestException('Funções demais para uma pessoa');
    if (ids.length) {
      const found = await this.prisma.commercial_Professional.count({ where: { id: { in: ids }, companyId } });
      if (found !== ids.length) throw new BadRequestException('Função não encontrada no cadastro de profissionais');
    }
    const wanted = Number(primary) > 0 && ids.includes(Number(primary)) ? Number(primary) : ids[0];
    return ids.map((professionalId) => ({ professionalId, isPrimary: professionalId === wanted }));
  }

  private async dataOf(actor: EmployeeActor, body: Body, current: Hr_Employee | null): Promise<Prisma.Hr_EmployeeUncheckedUpdateInput> {
    const data: Prisma.Hr_EmployeeUncheckedUpdateInput = {};
    if ('name' in body || !current) {
      const name = clean(body.name, 160);
      if (name.length < 3) throw new BadRequestException('Informe o nome completo');
      data.name = name;
    }
    for (const [key, max] of [['phone', 30], ['registration', 30]] as const) if (key in body) data[key] = clean(body[key], max) || null;
    if ('notes' in body) data.notes = text(body.notes, 1000) || null;
    // empregador: o CNPJ do grupo que registra a pessoa (pode trabalhar em obra ou turma de outro CNPJ)
    if ('entityId' in body) {
      const entityId = await entityField(this.prisma, actor.companyId, body.entityId, (message) => { throw new BadRequestException(message); }, current?.entityId);
      if (entityId) data.entityId = entityId;
    }
    if ('contractType' in body) {
      if (!CONTRACT_TYPES.some((type) => type.id === body.contractType)) throw new BadRequestException('Tipo de vínculo inválido');
      data.contractType = String(body.contractType);
    }
    if ('admissionDate' in body) {
      const admission = blank(body.admissionDate) ? null : dateOf(body.admissionDate, 'Admissão');
      const termination = iso(current?.terminationDate);
      if (admission && termination && admission > termination) throw new BadRequestException('A admissão não pode ser depois do desligamento');
      data.admissionDate = admission ? asDate(admission) : null;
    }
    if ('userId' in body) {
      if (blank(body.userId)) data.userId = null;
      else {
        const user = await this.prisma.user.findFirst({ where: { id: Number(body.userId), companyId: actor.companyId }, select: { id: true } });
        if (!user) throw new BadRequestException('Usuário não encontrado');
        const taken = await this.prisma.hr_Employee.findFirst({ where: { userId: user.id, ...(current ? { id: { not: current.id } } : {}) }, select: { name: true } });
        if (taken) throw new ConflictException(`Este usuário já está ligado a ${taken.name}`);
        data.userId = user.id;
      }
    }
    // dados pessoais: quem não pode ver também não altera (a tela não os tem para devolver)
    if (actor.seesPersonal) {
      if ('cpf' in body) {
        const cpf = digits(body.cpf);
        if (cpf && !validCpf(cpf)) throw new BadRequestException('CPF inválido');
        if (cpf) {
          const taken = await this.prisma.hr_Employee.findFirst({ where: { companyId: actor.companyId, cpf, ...(current ? { id: { not: current.id } } : {}) }, select: { name: true } });
          if (taken) throw new ConflictException(`Já existe um funcionário com este CPF: ${taken.name}`);
        }
        data.cpf = cpf || null;
      }
      if ('rg' in body) data.rg = clean(body.rg, 30) || null;
      if ('birthDate' in body) {
        const birth = blank(body.birthDate) ? null : dateOf(body.birthDate, 'Nascimento');
        if (birth && birth > today()) throw new BadRequestException('O nascimento não pode ser no futuro');
        data.birthDate = birth ? asDate(birth) : null;
      }
      if ('email' in body) {
        const email = clean(body.email, 160).toLowerCase();
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequestException('E-mail inválido');
        data.email = email || null;
      }
      if ('emergencyName' in body) data.emergencyName = clean(body.emergencyName, 120) || null;
      if ('emergencyPhone' in body) data.emergencyPhone = clean(body.emergencyPhone, 30) || null;
    }
    return data;
  }

  async create(actor: EmployeeActor, body: Body) {
    const data = await this.dataOf(actor, body, null);
    const roles = await this.rolesOf(actor.companyId, body.roles ?? [], body.primaryRoleId);
    const created = await this.prisma.hr_Employee.create({
      data: { ...(data as Prisma.Hr_EmployeeUncheckedCreateInput), companyId: actor.companyId, roles: { create: roles } },
    });
    return this.get(actor, created.id);
  }

  async update(actor: EmployeeActor, id: number, body: Body) {
    const row = await this.byId(actor, id);
    const data = await this.dataOf(actor, body, row);
    const roles = 'roles' in body ? await this.rolesOf(actor.companyId, body.roles, body.primaryRoleId) : null;
    await this.prisma.$transaction(async (tx) => {
      await tx.hr_Employee.update({ where: { id }, data });
      if (!roles) return;
      const before = row.roles.find((role) => role.isPrimary) ?? null;
      const after = roles.find((role) => role.isPrimary) ?? null;
      await tx.hr_EmployeeRole.deleteMany({ where: { employeeId: id } });
      if (roles.length) await tx.hr_EmployeeRole.createMany({ data: roles.map((role) => ({ ...role, employeeId: id })) });
      // trocar a função principal de quem já tinha uma fica no histórico
      if (before && after && before.professionalId !== after.professionalId) {
        const next = await tx.commercial_Professional.findUnique({ where: { id: after.professionalId }, select: { name: true } });
        await tx.hr_EmployeeEvent.create({ data: {
          companyId: row.companyId, employeeId: id, type: 'mudanca_funcao', startDate: asDate(today()),
          reason: `De ${before.professional.name} para ${next?.name ?? 'outra função'}`, createdByUserId: actor.userId || null,
        } });
      }
    });
    return this.get(actor, id);
  }

  /** Inativar é para cadastro feito por engano; quem saiu da empresa é desligado pelo histórico. */
  async setActive(actor: EmployeeActor, id: number, active: boolean) {
    await this.byId(actor, id);
    await this.prisma.hr_Employee.update({ where: { id }, data: { inactiveAt: active ? null : new Date() } });
    return this.get(actor, id);
  }

  // ------------------------------------------------------------------ histórico

  private assertOccurrences(actor: EmployeeActor) {
    if (!actor.writesOccurrences) throw new ForbiddenException('Você não tem permissão para lançar no histórico do funcionário');
  }

  /**
   * Confere um registro do histórico antes de gravar (o mesmo para um funcionário
   * só e para o lançamento em lote). `exceptId`: o próprio registro, na edição.
   */
  private checkEvent(row: EmployeeFull, body: Body, exceptId?: number) {
    const type = typeOf(String(body.type ?? ''));
    if (!type) throw new BadRequestException('Tipo de registro inválido');
    const start = dateOf(body.startDate, type.period ? 'Início' : 'Data');
    let end = type.period && !blank(body.endDate) ? dateOf(body.endDate, 'Fim') : null;
    // falta e folga sem fim: um dia só
    if (type.period && !end && type.oneDayDefault) end = start;
    if (type.endRequired && !end) throw new BadRequestException(`${type.name}: informe até quando`);
    if (end && end < start) throw new BadRequestException('O fim não pode ser antes do início');
    const subtype = type.id === 'licenca' ? String(body.subtype ?? '') : null;
    if (type.id === 'licenca' && !LICENSE_SUBTYPES.some((item) => item.id === subtype)) throw new BadRequestException('Licença: escolha o tipo (maternidade, paternidade, casamento, luto...)');
    const admission = iso(row.admissionDate);
    if (admission && start < admission) throw new BadRequestException(`${row.name} foi admitido(a) em ${admission.split('-').reverse().join('/')}: o registro não pode ser anterior`);
    const reason = text(body.reason, 1000) || null;
    if (type.reasonRequired && !reason) throw new BadRequestException(`${type.name}: informe o motivo`);

    const termination = iso(row.terminationDate);
    if (type.id === 'desligamento') {
      if (termination) throw new ConflictException(`${row.name} já está desligado(a)`);
    } else if (termination && start > termination) {
      throw new BadRequestException(`${row.name} já foi desligado(a) nessa data`);
    }
    if (type.period) {
      // dois períodos do mesmo tipo não se sobrepõem (férias dentro de férias é erro de digitação)
      const clash = row.events.find((event) => event.id !== exceptId && event.type === type.id && iso(event.startDate)! <= (end ?? '9999-12-31') && (!event.endDate || iso(event.endDate)! >= start));
      if (clash) throw new ConflictException(`${row.name} já tem ${type.name.toLowerCase()} lançada nesse período`);
    }
    return { type, start, end, subtype, reason };
  }

  /** Lança férias, atestado, licença, folga, falta, afastamento, suspensão, advertência ou desligamento. */
  async addEvent(actor: EmployeeActor, id: number, body: Body) {
    this.assertOccurrences(actor);
    const row = await this.byId(actor, id);
    const { type, start, end, subtype, reason } = this.checkEvent(row, body);
    await this.prisma.$transaction(async (tx) => {
      await tx.hr_EmployeeEvent.create({ data: {
        companyId: row.companyId, employeeId: id, type: type.id, subtype, startDate: asDate(start), endDate: end ? asDate(end) : null, reason, createdByUserId: actor.userId || null,
      } });
      if (type.id === 'desligamento') await tx.hr_Employee.update({ where: { id }, data: { terminationDate: asDate(start) } });
    });
    return this.get(actor, id);
  }

  /**
   * A mesma ausência para várias pessoas (férias coletivas, recesso). Quem não
   * passa nas regras fica de fora com o motivo; os outros são lançados.
   */
  async addAbsences(actor: EmployeeActor, body: Body) {
    this.assertOccurrences(actor);
    const ids = [...new Set((Array.isArray(body.employeeIds) ? body.employeeIds : []).map(Number).filter((value: number) => value > 0))] as number[];
    if (!ids.length) throw new BadRequestException('Escolha pelo menos uma pessoa');
    if (ids.length > 200) throw new BadRequestException('Pessoas demais de uma vez (até 200)');
    if (!ABSENCE_TYPES.some((type) => type.id === body.type)) throw new BadRequestException('Escolha o tipo de ausência');
    const rows = await this.prisma.hr_Employee.findMany({ where: { id: { in: ids }, companyId: actor.companyId, inactiveAt: null }, include: INCLUDE });
    const created: Array<{ employeeId: number; name: string }> = [];
    const refused: Array<{ employeeId: number; name: string; reason: string }> = rows.length === ids.length ? [] : ids.filter((id) => !rows.some((row) => row.id === id)).map((id) => ({ employeeId: id, name: `#${id}`, reason: 'Funcionário não encontrado' }));
    for (const row of rows) {
      try {
        const { type, start, end, subtype, reason } = this.checkEvent(row, body);
        await this.prisma.hr_EmployeeEvent.create({ data: {
          companyId: row.companyId, employeeId: row.id, type: type.id, subtype, startDate: asDate(start), endDate: end ? asDate(end) : null, reason, createdByUserId: actor.userId || null,
        } });
        created.push({ employeeId: row.id, name: row.name });
      } catch (error) {
        refused.push({ employeeId: row.id, name: row.name, reason: error instanceof Error ? error.message : 'Não foi possível lançar' });
      }
    }
    return { created, refused };
  }

  /** Corrige um período: datas, tipo de licença, motivo. Encerrar um afastamento é só informar o fim. */
  async endEvent(actor: EmployeeActor, id: number, eventId: number, body: Body) {
    this.assertOccurrences(actor);
    const row = await this.byId(actor, id);
    const event = row.events.find((item) => item.id === eventId);
    if (!event) throw new NotFoundException('Registro não encontrado');
    if (!STATUS_OF_EVENT[event.type]) throw new BadRequestException('Este registro não tem período');
    const merged = {
      type: event.type,
      startDate: 'startDate' in body ? body.startDate : iso(event.startDate),
      endDate: 'endDate' in body ? body.endDate : iso(event.endDate),
      subtype: 'subtype' in body ? body.subtype : event.subtype,
      reason: 'reason' in body ? body.reason : event.reason,
    };
    const { start, end, subtype, reason } = this.checkEvent(row, merged, eventId);
    await this.prisma.hr_EmployeeEvent.update({ where: { id: eventId }, data: { startDate: asDate(start), endDate: end ? asDate(end) : null, subtype, reason } });
    return this.get(actor, id);
  }

  /** Anexa um arquivo ao registro (atestado, aviso de férias assinado). Troca o anterior, se houver. */
  async attachEventFile(actor: EmployeeActor, id: number, eventId: number, file: UploadedDocument | undefined) {
    this.assertOccurrences(actor);
    const row = await this.byId(actor, id);
    const event = row.events.find((item) => item.id === eventId);
    if (!event) throw new NotFoundException('Registro não encontrado');
    if (!file?.buffer?.length) throw new BadRequestException('Envie o arquivo');
    if (!EVENT_FILE_MIME.test(file.mimetype)) throw new BadRequestException('O arquivo deve ser PDF ou imagem (JPG, PNG, WEBP, HEIC)');
    if (file.size > DOCUMENT_MAX_BYTES) throw new BadRequestException('O arquivo passa de 10 MB');
    const extension = (file.originalname.match(/\.[a-zA-Z0-9]{1,5}$/)?.[0] ?? '').toLowerCase();
    // a chave não leva nome nem CPF: só ids e um identificador aleatório
    const fileKey = `hr/${row.companyId}/${row.id}/ocorrencias/${randomUUID()}${extension}`;
    await this.storage.put(fileKey, file.buffer, file.mimetype);
    await this.prisma.hr_EmployeeEvent.update({ where: { id: eventId }, data: { fileKey, fileName: clean(file.originalname, 200) || 'anexo', fileMime: file.mimetype, fileSize: file.size } });
    return this.get(actor, id);
  }

  /** O anexo, para ver ou baixar: só para quem vê o histórico. Cada acesso fica registrado. */
  async eventFile(actor: EmployeeActor, id: number, eventId: number) {
    if (!actor.seesOccurrences) throw new ForbiddenException('Você não tem permissão para ver o histórico do funcionário');
    const event = await this.prisma.hr_EmployeeEvent.findFirst({ where: { id: eventId, employeeId: id, companyId: actor.companyId, inactiveAt: null } });
    if (!event?.fileKey) throw new NotFoundException('Anexo não encontrado');
    const body = await this.storage.get(event.fileKey);
    await recordFlowEvent(this.prisma, 'hr_event', { companyId: event.companyId, entityId: eventId, type: 'download', userId: actor.userId });
    return { body, fileName: event.fileName ?? 'anexo', mimeType: event.fileMime ?? 'application/octet-stream' };
  }

  // ------------------------------------------------------------------ ausências (lista)

  /**
   * Todas as ausências (férias, atestado, licença, folga, falta, afastamento,
   * suspensão) numa lista: quem, o quê, de quando a quando e a situação.
   * Atestado, falta, afastamento e suspensão aparecem como "Indisponível" para
   * quem não vê ocorrências, sem motivo nem anexo.
   */
  async absences(actor: EmployeeActor, query: Record<string, string>) {
    const day = today();
    const page = Math.max(0, Number(query.page) || 0);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 20));
    const from = blank(query.from) ? null : dateOf(query.from, 'Início');
    const to = blank(query.to) ? null : dateOf(query.to, 'Fim');
    const visibleTypes = ABSENCE_TYPES.filter((type) => actor.seesOccurrences || !type.private).map((type) => type.id);
    const wanted = String(query.type ?? '').split(',').filter((value) => visibleTypes.includes(value) || (value === 'indisponivel' && !actor.seesOccurrences));
    // quem não vê ocorrências filtra os tipos fechados todos juntos ("Indisponível")
    const types = wanted.flatMap((value) => (value === 'indisponivel' ? ABSENCE_TYPES.filter((type) => type.private).map((type) => type.id) : [value]));
    const status = String(query.status ?? '');
    const term = clean(query.search, 80);
    const employeeId = Number(query.employeeId) > 0 ? Number(query.employeeId) : null;
    const where: Prisma.Hr_EmployeeEventWhereInput = {
      companyId: actor.companyId, inactiveAt: null, type: { in: types.length ? types : ABSENCE_TYPES.map((type) => type.id) },
      employee: { inactiveAt: null, ...(term ? { name: { contains: term, mode: 'insensitive' } } : {}) },
      ...(employeeId ? { employeeId } : {}),
      AND: [
        ...(to ? [{ startDate: { lte: asDate(to) } }] : []),
        ...(from ? [{ OR: [{ endDate: null }, { endDate: { gte: asDate(from) } }] }] : []),
        ...(status === 'programada' ? [{ startDate: { gt: asDate(day) } }] : []),
        ...(status === 'em_andamento' ? [{ startDate: { lte: asDate(day) } }, { OR: [{ endDate: null }, { endDate: { gte: asDate(day) } }] }] : []),
        ...(status === 'encerrada' ? [{ endDate: { lt: asDate(day) } }] : []),
      ],
    };
    const [total, rows] = await Promise.all([
      this.prisma.hr_EmployeeEvent.count({ where }),
      this.prisma.hr_EmployeeEvent.findMany({
        where, orderBy: [{ startDate: 'desc' }, { id: 'desc' }], skip: page * limit, take: limit,
        include: { employee: { select: { id: true, name: true, roles: { where: { isPrimary: true }, select: { professional: { select: { name: true } } } } } } },
      }),
    ]);
    const creatorIds = [...new Set(rows.map((row) => row.createdByUserId).filter((value): value is number => !!value))];
    const creators = creatorIds.length ? await this.prisma.user.findMany({ where: { id: { in: creatorIds } }, select: { id: true, name: true } }) : [];
    const creatorName = new Map(creators.map((user) => [user.id, user.name]));
    // agora: quantos estão fora hoje e quantas ausências começam nos próximos 30 dias
    const current = await this.prisma.hr_EmployeeEvent.findMany({
      where: { companyId: actor.companyId, inactiveAt: null, type: { in: ABSENCE_TYPES.map((type) => type.id) }, employee: { inactiveAt: null }, startDate: { lte: asDate(addDays(day, 30)) }, OR: [{ endDate: null }, { endDate: { gte: asDate(day) } }] },
      select: { employeeId: true, type: true, startDate: true },
    });
    const awayToday = new Set(current.filter((row) => iso(row.startDate)! <= day).map((row) => row.employeeId)).size;
    const upcoming = current.filter((row) => iso(row.startDate)! > day).length;
    return {
      total, today: day, summary: { awayToday, upcoming },
      rows: rows.map((row) => {
        const open = actor.seesOccurrences || isPublicType(row.type);
        const start = iso(row.startDate)!;
        const end = iso(row.endDate);
        const situation = start > day ? 'programada' : end && end < day ? 'encerrada' : 'em_andamento';
        return {
          id: row.id, employeeId: row.employeeId, employeeName: row.employee.name, role: row.employee.roles[0]?.professional.name ?? null,
          type: open ? row.type : 'indisponivel', typeLabel: shownLabel(row.type, row.subtype, actor.seesOccurrences), subtype: open ? row.subtype : null,
          startDate: start, endDate: end, days: end ? Math.round((asDate(end).getTime() - asDate(start).getTime()) / 86400000) + 1 : null,
          status: situation, statusLabel: ABSENCE_STATUS_LABEL[situation],
          reason: actor.seesOccurrences ? row.reason : null, hasFile: actor.seesOccurrences && !!row.fileKey,
          editable: actor.writesOccurrences, createdBy: row.createdByUserId ? creatorName.get(row.createdByUserId) ?? null : null,
        };
      }),
      types: ABSENCE_TYPES.filter((type) => actor.seesOccurrences || !type.private).map((type) => ({ id: type.id, name: type.name }))
        .concat(actor.seesOccurrences ? [] : [{ id: 'indisponivel', name: 'Indisponível' }]),
    };
  }

  /**
   * Quem precisa ter férias programadas: CLT com o período aberto (já completou
   * 12 meses) e dias por tirar, com o prazo dentro de `days` dias (ou vencido).
   * Estimativa pela admissão e pelas férias lançadas, não é folha.
   */
  async vacationDue(actor: EmployeeActor, query: Record<string, string>) {
    const day = today();
    const days = Math.min(365, Math.max(1, Number(query.days) || 60));
    const limit = addDays(day, days);
    const employees = await this.prisma.hr_Employee.findMany({
      where: { companyId: actor.companyId, inactiveAt: null, contractType: 'clt', admissionDate: { not: null }, OR: [{ terminationDate: null }, { terminationDate: { gt: asDate(day) } }] },
      select: { id: true, name: true, contractType: true, admissionDate: true, terminationDate: true, events: { where: { inactiveAt: null, type: 'ferias' }, select: { startDate: true, endDate: true } } },
      orderBy: [{ name: 'asc' }], take: 2000,
    });
    const rows = employees.flatMap((employee) => {
      const info = vacationOf({ contractType: employee.contractType, admissionDate: iso(employee.admissionDate), terminationDate: iso(employee.terminationDate) },
        employee.events.map((event) => ({ startDate: iso(event.startDate)!, endDate: iso(event.endDate) })), day);
      if (!info?.open || info.open.left <= 0 || info.open.deadline > limit) return [];
      return [{ employeeId: employee.id, name: employee.name, ...info.open }];
    });
    return { days, rows: rows.sort((a, b) => a.deadline.localeCompare(b.deadline)) };
  }

  // ------------------------------------------------------------------ feriados e recesso

  /** Os dias sem expediente de um período: nacionais (calculados) e os da empresa. */
  async holidays(actor: EmployeeActor, query: Record<string, string>) {
    const day = today();
    const from = blank(query.from) ? `${day.slice(0, 4)}-01-01` : dateOf(query.from, 'Início');
    const to = blank(query.to) ? `${day.slice(0, 4)}-12-31` : dateOf(query.to, 'Fim');
    if (to < from) throw new BadRequestException('O fim não pode ser antes do início');
    if ((asDate(to).getTime() - asDate(from).getTime()) / 86400000 > 800) throw new BadRequestException('Período grande demais: até 800 dias');
    const own = await this.prisma.hr_Holiday.findMany({
      where: { companyId: actor.companyId, inactiveAt: null, startDate: { lte: asDate(to) }, endDate: { gte: asDate(from) } }, orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    });
    return {
      from, to, days: await holidaysBetween(this.prisma, actor.companyId, from, to),
      // os cadastrados, um por linha (um recesso de vários dias é um registro só)
      own: own.map((row) => ({ id: row.id, name: row.name, kind: row.kind, startDate: iso(row.startDate)!, endDate: iso(row.endDate)! })),
      kinds: HOLIDAY_KINDS,
    };
  }

  private holidayData(body: Body) {
    const name = clean(body.name, 120);
    if (name.length < 2) throw new BadRequestException('Informe o nome (ex.: São João, Recesso de fim de ano)');
    const kind = HOLIDAY_KINDS.some((item) => item.id === body.kind) ? String(body.kind) : 'municipal';
    const start = dateOf(body.startDate, 'Data');
    const end = blank(body.endDate) ? start : dateOf(body.endDate, 'Até');
    if (end < start) throw new BadRequestException('O fim não pode ser antes do início');
    if ((asDate(end).getTime() - asDate(start).getTime()) / 86400000 > 60) throw new BadRequestException('Um registro vale no máximo 60 dias');
    return { name, kind, startDate: asDate(start), endDate: asDate(end) };
  }

  async createHoliday(actor: EmployeeActor, body: Body) {
    await this.prisma.hr_Holiday.create({ data: { companyId: actor.companyId, ...this.holidayData(body), createdByUserId: actor.userId || null } });
    return this.holidays(actor, { from: String(body.startDate ?? '').slice(0, 4) + '-01-01', to: String(body.startDate ?? '').slice(0, 4) + '-12-31' });
  }

  async updateHoliday(actor: EmployeeActor, id: number, body: Body) {
    const row = await this.prisma.hr_Holiday.findFirst({ where: { id, companyId: actor.companyId, inactiveAt: null } });
    if (!row) throw new NotFoundException('Feriado não encontrado');
    const data = this.holidayData({ name: row.name, kind: row.kind, startDate: iso(row.startDate), endDate: iso(row.endDate), ...body });
    await this.prisma.hr_Holiday.update({ where: { id }, data });
    return this.holidays(actor, { from: iso(data.startDate)!.slice(0, 4) + '-01-01', to: iso(data.startDate)!.slice(0, 4) + '-12-31' });
  }

  async removeHoliday(actor: EmployeeActor, id: number) {
    const row = await this.prisma.hr_Holiday.findFirst({ where: { id, companyId: actor.companyId, inactiveAt: null } });
    if (!row) throw new NotFoundException('Feriado não encontrado');
    await this.prisma.hr_Holiday.update({ where: { id }, data: { inactiveAt: new Date() } });
    return { ok: true };
  }

  /** Tira um registro lançado por engano. Tirar o desligamento readmite a pessoa. */
  async removeEvent(actor: EmployeeActor, id: number, eventId: number) {
    this.assertOccurrences(actor);
    const row = await this.byId(actor, id);
    const event = row.events.find((item) => item.id === eventId);
    if (!event) throw new NotFoundException('Registro não encontrado');
    if (event.type === 'mudanca_funcao') throw new BadRequestException('A mudança de função é registrada pelo sistema e não é apagada');
    await this.prisma.$transaction(async (tx) => {
      await tx.hr_EmployeeEvent.update({ where: { id: eventId }, data: { inactiveAt: new Date() } });
      if (event.type === 'desligamento') await tx.hr_Employee.update({ where: { id }, data: { terminationDate: null } });
    });
    return this.get(actor, id);
  }
}
