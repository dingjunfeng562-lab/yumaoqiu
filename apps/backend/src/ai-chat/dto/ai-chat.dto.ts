import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsIn,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class ChatMessageDto {
  @IsString()
  @IsNotEmpty()
  @IsIn(['user', 'assistant'])
  role!: 'user' | 'assistant';

  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  content!: string;
}

export class AiChatRequestDto {
  @IsNotEmpty()
  @ArrayNotEmpty()
  @ArrayMaxSize(24)
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  messages!: ChatMessageDto[];

  @IsOptional()
  @IsIn(['CHAT', 'EVENT_AGENT'])
  mode?: 'CHAT' | 'EVENT_AGENT';

  @IsOptional()
  @IsString()
  @MaxLength(64)
  tournamentId?: string;

  @IsOptional()
  @IsBoolean()
  createTournamentIntent?: boolean;

  @IsOptional()
  @IsUUID('4')
  tournamentCreationKey?: string;

  @IsOptional()
  @IsUUID('4')
  clientMessageId?: string;

  @IsOptional()
  @IsUUID('4')
  conversationId?: string;

  @IsOptional()
  @IsUUID('4')
  priceVersion?: string;

  @IsOptional()
  @IsIn(['GIFT', 'PAID'])
  pointSource?: 'GIFT' | 'PAID';
}
