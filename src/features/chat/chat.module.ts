import { Module } from '@nestjs/common';
import { PrivateStorageModule } from 'src/common/storage/module';
import { BotsAiModule } from 'src/features/ai/ai.module';
import { CommercialModule } from 'src/features/commercial/module';
import { ChatActionsService } from './chat-actions.service';
import { ChatBotService } from './chat-bot.service';
import { ChatController } from './chat.controller';
import { ChatChannelsService } from './chat-channels.service';
import { ChatConversationsService } from './chat-conversations.service';
import { ChatEventsService } from './chat-events.service';
import { ChatInboundService } from './chat-inbound.service';
import { ChatInstagramService } from './chat-instagram.service';
import { ChatCustomerService } from './chat-customer.service';
import { ChatLibraryService } from './chat-library.service';
import { ChatMediaService } from './chat-media.service';
import { ChatSendService } from './chat-send.service';
import { EvolutionProvider } from './providers/evolution.provider';
import { ChatMetricsService } from './chat-metrics.service';
import { ChatCloudService } from './chat-cloud.service';
import { ChatTranscribeService } from './chat-transcribe.service';
import { CloudProvider } from './providers/cloud.provider';
import { ChatSectorsService } from './chat-sectors.service';
import { ChatTicketsService } from './chat-tickets.service';
import { ChatFlowService } from './chat-flow.service';
import { ChatQueueService } from './chat-queue.service';
import { ChatClassifierService } from './chat-classifier.service';
import { ChatSupervisionService } from './chat-supervision.service';

/** Conversas: WhatsApp (Evolution) e Instagram Direct na caixa de entrada, em tempo real. */
@Module({
  imports: [PrivateStorageModule, BotsAiModule, CommercialModule],
  controllers: [ChatController],
  providers: [ChatSectorsService, ChatTicketsService, ChatQueueService, ChatClassifierService, ChatFlowService, ChatSupervisionService, EvolutionProvider, CloudProvider, ChatCloudService, ChatTranscribeService, ChatEventsService, ChatBotService, ChatActionsService, ChatCustomerService, ChatLibraryService, ChatMediaService, ChatInstagramService, ChatChannelsService, ChatInboundService, ChatSendService, ChatConversationsService, ChatMetricsService],
  exports: [ChatSectorsService, ChatChannelsService, ChatConversationsService, ChatSendService, ChatEventsService],
})
export class ChatModule {}
