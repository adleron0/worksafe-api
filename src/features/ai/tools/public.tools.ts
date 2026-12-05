import { Prisma } from '@prisma/client';
import { iso, money, text, todayBr } from './actors';
import { ToolDefinition } from './tool.types';

/**
 * Ferramentas do atendimento automático das Conversas (WhatsApp e Direct do
 * Instagram), onde quem fala com o bot é um CLIENTE DE FORA da empresa.
 *
 * Só devolvem o que o site já mostra para qualquer visitante: turmas abertas
 * no site (curso, datas, cidade, vagas restantes, preço publicado) e os cursos
 * ativos. Nada de alunos, CPF, clientes, turmas fechadas para empresas,
 * custos, financeiro ou propostas — mesmo que o texto do cliente peça
 * (injeção de prompt). Por isso não pedem permissão nenhuma: o dado é público.
 *
 * O atendimento usa SÓ estas ferramentas (mais conversa_responder e
 * conversa_encaminhar), independente da lista do bot escolhido para o número.
 * O catálogo também barra qualquer outra quando a origem é 'conversas'.
 */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string) => ({ type: 'string', description });

const siteLink = (domain: string | null | undefined, path: string) => {
  const host = String(domain ?? '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return host ? `https://${host}${path}` : path;
};

export const PUBLIC_TOOLS: ToolDefinition[] = [
  {
    name: 'turmas_abertas',
    title: 'Consultando as turmas abertas',
    description: 'Turmas abertas para inscrição no site: curso, datas, cidade, vagas restantes, preço publicado e o link da página da turma. Só o que o site mostra a qualquer visitante.',
    inputSchema: obj({ busca: str('Parte do nome do curso ou da turma (ex.: NR-35)') }),
    permissions: [],
    risk: 'read',
    botsOnly: true,
    run: async (ctx, input, deps) => {
      const term = text(input.busca, 80);
      const where: Prisma.CourseClassWhereInput = {
        companyId: ctx.companyId, inactiveAt: null, active: true, openClass: true, customerId: null,
        OR: [{ finalDate: null }, { finalDate: { gte: new Date(`${todayBr()}T00:00:00Z`) } }],
        ...(term ? { AND: [{ OR: [{ name: { contains: term, mode: 'insensitive' } }, { course: { name: { contains: term, mode: 'insensitive' } } }] }] } : {}),
      };
      const [company, rows] = await Promise.all([
        deps.prisma.company.findUnique({ where: { id: ctx.companyId }, select: { lp_domain: true } }),
        deps.prisma.courseClass.findMany({
          where, orderBy: [{ initialDate: 'asc' }, { id: 'asc' }], take: 30,
          select: {
            id: true, name: true, initialDate: true, finalDate: true, city: true, state: true, maxSubscriptions: true, unlimitedSubscriptions: true, allowSubscriptions: true,
            price: true, discountPrice: true, course: { select: { name: true, hoursDuration: true } },
            _count: { select: { subscriptions: { where: { subscribeStatus: 'confirmed', inactiveAt: null } } } },
          },
        }),
      ]);
      return {
        turmas: rows.map((row) => ({
          nome: row.name, curso: row.course?.name ?? null, cargaHoraria: row.course?.hoursDuration ?? null, inicio: iso(row.initialDate), fim: iso(row.finalDate),
          cidade: [row.city, row.state].filter(Boolean).join('/') || null,
          vagasRestantes: row.unlimitedSubscriptions ? 'ilimitadas' : row.maxSubscriptions === null ? null : Math.max(0, row.maxSubscriptions - row._count.subscriptions),
          inscricoesAbertas: row.allowSubscriptions,
          preco: row.price === null ? null : money(row.price), precoPromocional: row.discountPrice === null ? null : money(row.discountPrice),
          pagina: siteLink(company?.lp_domain, `/turma/${row.id}`),
        })),
      };
    },
  },
  {
    name: 'cursos_oferecidos',
    title: 'Consultando os cursos oferecidos',
    description: 'Cursos que a empresa oferece: nome, carga horária, validade do certificado (anos) e a página do curso no site.',
    inputSchema: obj({ busca: str('Parte do nome do curso') }),
    permissions: [],
    risk: 'read',
    botsOnly: true,
    run: async (ctx, input, deps) => {
      const term = text(input.busca, 80);
      const [company, rows] = await Promise.all([
        deps.prisma.company.findUnique({ where: { id: ctx.companyId }, select: { lp_domain: true } }),
        deps.prisma.course.findMany({
          where: { companyId: ctx.companyId, inactiveAt: null, active: true, ...(term ? { name: { contains: term, mode: 'insensitive' } } : {}) },
          orderBy: { name: 'asc' }, take: 60,
          select: { name: true, hoursDuration: true, yearOfValidation: true, slug: true },
        }),
      ]);
      return {
        cursos: rows.map((row) => ({
          nome: row.name, cargaHoraria: row.hoursDuration, validadeAnos: row.yearOfValidation ?? null,
          pagina: row.slug ? siteLink(company?.lp_domain, `/cursos/${row.slug}`) : null,
        })),
      };
    },
  },
];

/** Tudo que o bot pode consultar no atendimento automático (lista fixa). */
export const CONVERSAS_READ_TOOLS = PUBLIC_TOOLS.map((tool) => tool.name);
/** E as duas formas de agir na conversa. */
export const CONVERSAS_ACTION_TOOLS = ['conversa_responder', 'conversa_encaminhar'];
/** Lista fechada da origem 'conversas': o catálogo nega qualquer outra. */
export const CONVERSAS_TOOLS = [...CONVERSAS_READ_TOOLS, ...CONVERSAS_ACTION_TOOLS];
/** Permissões com que o atendimento roda (no máximo estas, e só as que o dono do número tem). */
export const CONVERSAS_PERMISSIONS = ['responder_conversas', 'instagram_mensagens_bots'];
