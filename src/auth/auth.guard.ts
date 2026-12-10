import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';
import { IS_STUDENT_ROUTE_KEY } from './decorators/student.decorator';
import { PERMISSIONS_KEY } from './decorators/permissions.decorator';
import { decryptPayload } from 'src/utils/crypto';
import { PROFILE_KEY } from './decorators/profiles.decorator';
import { shouldIgnoreRoute, AUTH_GUARD_CONFIG } from './auth-guard.config';
import * as Zlib from 'zlib';
import { PrismaService } from 'src/prisma/prisma.service';
import { allowedEntitiesOf, entityScope } from 'src/features/company-entity/entity-scope';
import { SessionActivityService } from './session-activity.service';

const accessTokenSecret = process.env.JWT_ACCESS_SECRET;

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    private reflector: Reflector,
    private prisma: PrismaService,
    private sessionActivity: SessionActivityService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // 1. Verifica se a rota é pública (decorator @Public())
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    // 2. Verifica se é uma rota marcada como student (decorator @IsStudentRoute())
    const isStudentRoute = this.reflector.getAllAndOverride<boolean>(
      IS_STUDENT_ROUTE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (isStudentRoute) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();

    // 3. Verifica se a rota está na lista de rotas ignoradas (configuração centralizada)
    const shouldIgnore = shouldIgnoreRoute(request.url);
    if (shouldIgnore) {
      console.log(`[AuthGuard] Ignorando rota de aluno: ${request.url}`);
      return true;
    }

    // 4. Verifica o nome do controller se estiver na lista de ignorados
    const controller = context.getClass();
    if (
      controller &&
      AUTH_GUARD_CONFIG.ignoredControllers.includes(controller.name)
    ) {
      return true;
    }

    const token = this.extractTokenFromHeader(request);
    if (!token) {
      throw new UnauthorizedException('Token não encontrado');
    }

    let payload: any;
    try {
      payload = await this.jwtService.verifyAsync(token, {
        secret: accessTokenSecret,
      });
      payload = decryptPayload(payload.data);
      request['user'] = payload;
    } catch {
      throw new UnauthorizedException('Token inválido');
    }

    // última atividade + sessão encerrada pelo administrador sai na hora
    const sessionAlive = await this.sessionActivity.onRequest(Number(payload.sub), Number(payload.sid));
    if (!sessionAlive) {
      throw new UnauthorizedException('Sessão encerrada');
    }

    // Verifica as permissões
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (requiredPermissions) {
      const userPermissionsData = payload.permissions || [];
      let userPermissionsArray;
      // Check if permissions are compressed (string) or already an array
      if (typeof userPermissionsData === 'string') {
        try {
          // Try to decompress and parse
          const userPermissions = Zlib.inflateRawSync(
            Buffer.from(userPermissionsData, 'base64'),
            {
              chunkSize: 1024 * 1024,
            },
          ).toString('utf8');
          userPermissionsArray = JSON.parse(userPermissions);
        } catch (error) {
          console.error('Error decompressing permissions:', error);
          throw new UnauthorizedException('Invalid permissions format');
        }
      } else if (Array.isArray(userPermissionsData)) {
        // Permissions are already an array
        userPermissionsArray = userPermissionsData;
      } else {
        console.error(
          'Unexpected permissions format:',
          typeof userPermissionsData,
        );
        throw new UnauthorizedException('Invalid permissions format');
      }

      // "a|b" numa entrada = basta uma delas (ex.: Comercial ou RH no cadastro de profissionais)
      const hasPermission = requiredPermissions.every((permission) =>
        permission.split('|').some((option) => userPermissionsArray.includes(option)),
      );

      if (!hasPermission) {
        throw new ForbiddenException('Acesso negado: Permissões insuficientes');
      }
    }

    // Verifica os perfis exigidos
    const requiredProfiles = this.reflector.getAllAndOverride<string[]>(
      PROFILE_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (requiredProfiles) {
      const userProfile = payload.profile;
      const hasProfile = requiredProfiles.includes(userProfile);

      if (!hasProfile) {
        throw new ForbiddenException(
          `Acesso negado: Perfil ${userProfile} não autorizado`,
        );
      }
    }

    // usuário limitado a alguns CNPJs do grupo (vazio = todos)
    entityScope.set(await allowedEntitiesOf(this.prisma, Number(payload.sub)));

    // Opcional: passa o companyId do payload para o request
    request['companyId'] = payload.companyId;

    // Opcional: passa o profile do payload para o request
    request['profile'] = payload.profile;

    return true;
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    const authHeader = request.headers.authorization;
    if (!authHeader) return undefined;

    const [type, token] = authHeader.split(' ');
    return type === 'Bearer' ? token : undefined;
  }
}
