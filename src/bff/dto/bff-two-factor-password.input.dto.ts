import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** A two-factor setting that needs the current password: starting a setup, turning email on. */
export class BffTwoFactorPasswordInputDto {
    @ApiProperty({ format: 'password' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(256)
    password: string;
}
