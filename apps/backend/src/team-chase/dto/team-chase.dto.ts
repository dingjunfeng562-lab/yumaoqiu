import { Type } from 'class-transformer';
import { IsArray, IsIn, IsInt, IsOptional, IsString, Min, ValidateNested } from 'class-validator';

export class ChaseStartDto {
  @IsOptional()
  @IsIn([1, 2])
  servingSide?: 1 | 2;
}

export class ChasePointDto {
  @IsIn([1, 2])
  side!: 1 | 2;
}

export class ChaseLineupDto {
  @IsInt()
  @Min(1)
  gameNo!: number;

  @IsInt()
  @Min(0)
  idx!: number;

  @IsString()
  teamId!: string;

  @IsOptional()
  @IsString()
  player1Id?: string | null;

  @IsOptional()
  @IsString()
  player2Id?: string | null;
}

export class ChaseLineupRowDto {
  @IsString()
  itemId!: string;

  @IsString()
  teamId!: string;

  @IsOptional()
  @IsString()
  player1Id?: string | null;

  @IsOptional()
  @IsString()
  player2Id?: string | null;
}

export class ChaseLineupsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ChaseLineupRowDto)
  lineups!: ChaseLineupRowDto[];
}
