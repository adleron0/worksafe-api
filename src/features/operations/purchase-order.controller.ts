import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Put, Query, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Request } from 'express';
import { Permissions } from 'src/auth/decorators/permissions.decorator';
import { COSTS_PERMISSION, permissionsOf } from 'src/features/commercial/proposal.controller';
import { getDocumentMulterOptions } from 'src/features/upload/upload.middleware';
import { PurchaseActor, PurchaseOrderService } from './purchase-order.service';
import { ALL_ORDERS_PERMISSION } from './service-order.service';
import { SaleResultActor, SaleResultService } from './sale-result.service';
import { ORDER_COSTS_PERMISSION } from './permissions';

export const APPROVE_PURCHASE_PERMISSION = 'approve_pedidos_de_compra';

const actorOf = (req: Request): PurchaseActor => {
  const user = (req as Request & { user?: { sub?: number; companyId?: number; permissions?: unknown } }).user;
  const permissions = permissionsOf(user?.permissions);
  return {
    userId: Number(user?.sub ?? 0), companyId: Number(user?.companyId ?? 0),
    // custos das compras de obra (orçado da OS, valores das compras da OS): permissão de custos das Obras
    canApprove: permissions.includes(APPROVE_PURCHASE_PERMISSION), canSeeCosts: permissions.includes(ORDER_COSTS_PERMISSION),
    seesPurchases: permissions.includes('list_pedidos_de_compra'), seesAllOrders: permissions.includes(ALL_ORDERS_PERMISSION),
  };
};
/** Resultado da OL e da turma: segue a permissão de custos do Comercial (não é obra). */
const saleActorOf = (req: Request): SaleResultActor => {
  const user = (req as Request & { user?: { companyId?: number; permissions?: unknown } }).user;
  return { companyId: Number(user?.companyId ?? 0), canSeeCosts: permissionsOf(user?.permissions).includes(COSTS_PERMISSION) };
};
type Json = Record<string, unknown>;

/** Pedidos de compra: a esteira de Suprimentos (solicitar, aprovar, comprar, receber). */
@Controller('purchase-orders')
export class PurchaseOrderController {
  constructor(private readonly purchases: PurchaseOrderService, private readonly results: SaleResultService) {}

  @Permissions('list_pedidos_de_compra') @Get()
  list(@Req() req: Request, @Query() query: Record<string, string>) { return this.purchases.list(actorOf(req), query ?? {}); }

  @Permissions('list_pedidos_de_compra') @Get('options')
  options(@Req() req: Request) { return this.purchases.options(actorOf(req)); }

  /** O comprometido de uma obra: quem vê a OS vê as compras dela. */
  @Permissions('list_ordens_de_servico') @Get('service-order/:orderId')
  ofServiceOrder(@Param('orderId', ParseIntPipe) orderId: number, @Req() req: Request) { return this.purchases.ofServiceOrder(actorOf(req), orderId); }

  /** As compras de uma Ordem de Locação (frete, sublocação…): quem vê a OL vê. */
  @Permissions('list_locacoes') @Get('rental/:rentalId')
  ofRental(@Param('rentalId', ParseIntPipe) rentalId: number, @Req() req: Request) { return this.purchases.ofRental(actorOf(req), rentalId); }

  /** As compras de uma turma (material de curso, instrutor de fora…): quem vê a venda da turma vê. */
  @Permissions('list_comercial') @Get('class/:classId')
  ofClass(@Param('classId', ParseIntPipe) classId: number, @Req() req: Request) { return this.purchases.ofClass(actorOf(req), classId); }

  /** Resultado (receita − custo) da OL e da turma; o serviço exige a permissão de ver custos. */
  @Permissions('list_locacoes') @Get('rental/:rentalId/result')
  rentalResult(@Param('rentalId', ParseIntPipe) rentalId: number, @Req() req: Request) { return this.results.ofRental(saleActorOf(req), rentalId); }

  @Permissions('list_comercial') @Get('class/:classId/result')
  classResult(@Param('classId', ParseIntPipe) classId: number, @Req() req: Request) { return this.results.ofClass(saleActorOf(req), classId); }

  @Permissions('create_pedidos_de_compra') @Post('suppliers')
  createSupplier(@Req() req: Request, @Body() body: Json) { return this.purchases.createSupplier(actorOf(req), body ?? {}); }

  @Permissions('list_pedidos_de_compra') @Get(':id')
  get(@Param('id', ParseIntPipe) id: number, @Req() req: Request) { return this.purchases.get(actorOf(req), id); }

  @Permissions('create_pedidos_de_compra') @Post()
  create(@Req() req: Request, @Body() body: Json) { return this.purchases.create(actorOf(req), body ?? {}); }

  @Permissions('update_pedidos_de_compra') @Put(':id')
  update(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.purchases.update(actorOf(req), id, body ?? {}); }

  /** A permissão de aprovar é conferida no serviço, só nas passagens de aprovar e recusar. */
  @Permissions('update_pedidos_de_compra') @Patch(':id/status')
  move(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.purchases.move(actorOf(req), id, body ?? {}); }

  /** Recebimento detalhado dos itens do estoque (quantidade, local, lote, peças). */
  @Permissions('update_pedidos_de_compra') @Post(':id/receive')
  receive(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json) { return this.purchases.receive(actorOf(req), id, body ?? {}); }

  @Permissions('update_pedidos_de_compra') @Post(':id/attachments')
  @UseInterceptors(FileInterceptor('file', getDocumentMulterOptions('purchase-orders')))
  attach(@Param('id', ParseIntPipe) id: number, @Req() req: Request, @Body() body: Json, @UploadedFile() file?: Express.MulterS3.File) {
    return this.purchases.addAttachment(actorOf(req), id, file, body?.kind);
  }

  @Permissions('update_pedidos_de_compra') @Delete(':id/attachments/:attachmentId')
  detach(@Param('id', ParseIntPipe) id: number, @Param('attachmentId') attachmentId: string, @Req() req: Request) {
    return this.purchases.removeAttachment(actorOf(req), id, attachmentId);
  }
}
