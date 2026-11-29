import { ArrayMinSize, ArrayMaxSize, IsArray, IsString, MinLength } from 'class-validator';

export class BatchPasswordsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsString({ each: true })
  userIds!: string[];

  @IsString()
  @MinLength(8)
  newPassword!: string;
}
