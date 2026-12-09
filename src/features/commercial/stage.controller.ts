import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { Permissions } from 'src/auth/decorators/permissions.decorator';
import { ALL_PROPOSALS_PERMISSION } from './ownership';
import { permissionsOf } from './proposal.controller';
import { CommercialStageService, STAGES_APPROVE_PERMISSION, STAGES_MANAGE_PERMISSION, StageActor } from './stage.service';

type Json = Record<string, unknown>;
const actorOf = (req: Request): StageActor => {
  const user = (req as Request & { user?: { sub?: number; companyId?: number; permissions?: unknown } }).user;
  const permissions = permissionsOf(user?.permissions);
  return { userId: Number(user?.sub ?? 0), companyId: Number(user?.companyId ?? 0), seesAll: permissions.includes(ALL_PROPOSALS_PERMISSION), permissions };
};

/**
 * CRM: etapas do funil de propostas. Ver as etapas é de quem vê propostas;
 * criar e editar pede `manage_etapas_comercial`; mover a proposta pede poder
 * editar propostas; aprovar pede `approve_etapas_comercial`.
 */
@Controller('commercial')
export class CommercialStageController {
  constructor(private readonly stages: CommercialStageService) {}

  @Permissions('list_comercial') @Get('stages')
  list(@Req() req: Request) { return this.stages.list(actorOf(req)); }

  @Permissions(STAGES_MANAGE_PERMISSION) @Get('stages/approvers')
  approvers(@Req() req: Request) { return this.stages.approverOptions(actorOf(req)); }

  @Permissions(STAGES_APPROVE_PERMISSION) @Get('stages/pending')
  pending(@Req() req: Request) { return this.stages.pendingFor(actorOf(req)); }

  @Permissions(STAGES_MANAGE_PERMISSION) @Post('stages')
  create(@Req() req: Request, @Body() body: Json) { return this.stages.create(actorOf(req), body ?? {}); }

  @Permissions(STAGES_MANAGE_PERMISSION) @Put('stages/order')
  reorder(@Req() req: Request, @Body() body: Json) { return this.stages.reorder(actorOf(req), body ?? {}); }

  @Permissions(STAGES_MANAGE_PERMISSION) @Put('stages/:id')
  update(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.stages.update(actorOf(req), id, body ?? {}); }

  /** `moveTo`: etapa que recebe as propostas da que sai (vazio = ficam sem etapa). */
  @Permissions(STAGES_MANAGE_PERMISSION) @Delete('stages/:id')
  remove(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Query('moveTo') moveTo?: string) { return this.stages.remove(actorOf(req), id, Number(moveTo) || null); }

  @Permissions('update_comercial') @Patch('proposals/:id/stage')
  move(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.stages.move(actorOf(req), id, body ?? {}); }

  @Permissions(STAGES_APPROVE_PERMISSION) @Patch('proposals/:id/stage/approve')
  approve(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.stages.approve(actorOf(req), id, body ?? {}); }

  @Permissions(STAGES_APPROVE_PERMISSION) @Patch('proposals/:id/stage/reject')
  reject(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.stages.reject(actorOf(req), id, body ?? {}); }
}
