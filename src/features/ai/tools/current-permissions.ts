import type { PrismaService } from 'src/prisma/prisma.service';

/**
 * Permissões ATUAIS da pessoa (perfil + individuais), lidas do banco — não do
 * JWT, que guarda as permissões do login até um novo login. Mesma regra do
 * AuthService.buildAccessPayload. null = usuário inativo ou de outra empresa.
 */
export async function currentPermissions(prisma: PrismaService, userId: number, companyId: number): Promise<string[] | null> {
  const user = await prisma.user.findFirst({
    where: { id: userId, companyId, inactiveAt: null, active: true },
    select: {
      permissions: { where: { inactiveAt: null }, select: { permission: { select: { name: true } } } },
      profile: { select: { permissions: { where: { inactiveAt: null }, select: { permission: { select: { name: true } } } } } },
    },
  });
  if (!user) return null;
  return [...new Set([...user.permissions.map((item) => item.permission.name), ...(user.profile?.permissions ?? []).map((item) => item.permission.name)])];
}
