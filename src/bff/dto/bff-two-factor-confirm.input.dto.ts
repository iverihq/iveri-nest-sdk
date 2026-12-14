import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** Confirming an authenticator setup with the first code it shows. */
export class BffTwoFactorConfirmInputDto {
    @ApiProperty({ description: 'The setup identity started' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    setupId: string;

    @ApiProperty({ example: '123456' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    code: string;
}
