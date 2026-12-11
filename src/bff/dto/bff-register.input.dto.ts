import type { Nullable } from '@iveri/contracts';
import type { RegisterShopperBody } from '@iveri/contracts/identity';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** `POST /session/register`. Identity holds the password and name rules; this is the shape. */
export class BffRegisterInputDto implements RegisterShopperBody {
    @ApiProperty({ example: 'iveri-demo' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    tenantSlug: string;

    @ApiProperty({ example: 'nino@example.com' })
    @IsEmail()
    @MaxLength(320)
    email: string;

    @ApiProperty({ format: 'password' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(256)
    password: string;

    @ApiProperty({ example: 'Nino' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    firstName: string;

    @ApiProperty({ example: 'Beridze' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(100)
    lastName: string;

    @ApiPropertyOptional({ description: 'Language of the confirmation email', example: 'ka', nullable: true })
    @IsOptional()
    @IsString()
    @MaxLength(10)
    localeCode?: Nullable<string>;
}
