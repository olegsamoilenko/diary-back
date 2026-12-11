import { IsDateString, IsInt, IsPositive, IsUUID } from 'class-validator';

export class CreateMomentStatDto {
  @IsUUID('4')
  momentId: string;

  @IsDateString({ strict: true })
  createdAt: string;

  @IsInt()
  @IsPositive()
  ownerId: number;
}
