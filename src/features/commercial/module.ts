import { StockModule } from 'src/features/stock/module';
import { Module } from '@nestjs/common';
import { EmailModule } from 'src/features/email/email.module';
import { HrModule } from 'src/features/hr/module';
import { FilesModule } from 'src/features/files/module';
import { OperationsModule } from 'src/features/operations/module';
import { ActivityService } from './activity.service';
import { CommercialService } from './commercial.service';
import { ContractService } from './contract.service';
import { DealEvents } from './deal.events';
import { DealService } from './deal.service';
import { DocumentService } from './document.service';
import { MeasurementService } from './measurement.service';
import { WorkMeasurementService } from './work.service';
import { ProgressMeasurementService } from './progress-measurement.service';
import { PipelineService } from './pipeline.service';
import { ProposalService } from './proposal.service';
import { CommercialStageService } from './stage.service';

@Module({
  imports: [EmailModule, OperationsModule, HrModule, FilesModule, StockModule],
  providers: [ActivityService, CommercialService, ContractService, MeasurementService, WorkMeasurementService, ProgressMeasurementService, DocumentService, ProposalService, PipelineService, DealEvents, DealService, CommercialStageService],
  exports: [ActivityService, CommercialService, ContractService, MeasurementService, WorkMeasurementService, ProgressMeasurementService, DocumentService, ProposalService, PipelineService, DealEvents, DealService, CommercialStageService],
})
export class CommercialModule {}
