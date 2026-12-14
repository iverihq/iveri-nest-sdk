import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** A two-factor setting that needs the password and a current code: turning a method off, new codes. */
export class BffTwoFactorPasswordCodeInputDto {
    @ApiProperty({ format: 'password' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(256)
    password: string;

    @ApiProperty({ example: '123456' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    code: string;
}
