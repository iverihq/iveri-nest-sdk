import type { Nullable } from '@iveri/contracts';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Asking for an emailed code: the language of the email, when the page knows it. */
export class BffTwoFactorEmailCodeInputDto {
    @ApiPropertyOptional({ description: 'Language of the email', example: 'ka', nullable: true })
    @IsOptional()
    @IsString()
    @MaxLength(10)
    localeCode?: Nullable<string>;
}
