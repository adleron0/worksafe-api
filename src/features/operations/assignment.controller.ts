import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { Permissions } from 'src/auth/decorators/permissions.decorator';
import { AssignmentService, SCHEDULE_PERMISSION } from './assignment.service';
import { actorOf } from './service-order.controller';

type Json = Record<string, unknown>;

/**
 * A Escala: quem trabalha em qual obra, em que dia e em que parte do dia. É o
 * único lugar onde se escala; o RDO confirma (presença, horas, falta).
 */
@Controller()
export class AssignmentController {
  constructor(private readonly assignments: AssignmentService) {}

  /** A escala de uma obra: dias e pessoas. Quem vê a OS vê quem está nela. */
  @Permissions('list_ordens_de_servico') @Get('service-orders/:id/assignments')
  ofOrder(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Query() query: Record<string, string>) {
    return this.assignments.ofOrder(actorOf(req), id, query ?? {});
  }

  /** Obras abertas com quantas pessoas cada uma tem daqui para frente (a tela da Escala). */
  @Permissions('list_ordens_de_servico') @Get('service-assignments/orders')
  openOrders(@Req() req: Request) { return this.assignments.openOrders(actorOf(req)); }

  /** Cadastro rápido de terceiro, feito por quem escala. */
  @Permissions(SCHEDULE_PERMISSION) @Post('service-assignments/quick-person') @HttpCode(201)
  quickPerson(@Req() req: Request, @Body() body: Json) { return this.assignments.quickPerson(actorOf(req), body ?? {}); }

  @Permissions(SCHEDULE_PERMISSION) @Post('service-assignments') @HttpCode(200)
  schedule(@Req() req: Request, @Body() body: Json) { return this.assignments.schedule(actorOf(req), body ?? {}); }

  @Permissions(SCHEDULE_PERMISSION) @Post('service-assignments/remove') @HttpCode(200)
  remove(@Req() req: Request, @Body() body: Json) { return this.assignments.remove(actorOf(req), body ?? {}); }

  @Permissions(SCHEDULE_PERMISSION) @Patch('service-assignments/:id')
  update(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.assignments.update(actorOf(req), id, body ?? {}); }
}
