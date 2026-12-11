import type { LoginBody } from '@iveri/contracts/identity';
import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * `POST /session/sign-in`. The shape only: identity decides whether the password is right, and a
 * stricter rule here would refuse an account made before today's.
 */
export class BffSignInInputDto implements LoginBody {
    @ApiProperty({ description: 'The workspace to sign in to', example: 'iveri-demo' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    tenantSlug: string;

    @ApiProperty({ example: 'member@iveri.local' })
    @IsEmail()
    @MaxLength(320)
    email: string;

    @ApiProperty({ format: 'password' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(256)
    password: string;
}
