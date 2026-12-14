import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Starting an authenticator setup while signing in to a workspace that requires two-factor. The
 * password is passed to identity when the page sends it; identity decides whether it must.
 */
export class BffTwoFactorSetupInputDto {
    @ApiPropertyOptional({ format: 'password' })
    @IsOptional()
    @IsString()
    @IsNotEmpty()
    @MaxLength(256)
    password?: string;
}
