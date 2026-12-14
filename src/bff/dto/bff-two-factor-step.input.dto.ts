import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';

import type { BffTwoFactorMethod } from '../bff-pending-sign-in.interface.js';
import { BFF_TWO_FACTOR_METHODS } from '../bff.constant.js';

/**
 * `POST /session/sign-in/two-factor`. No challenge id: the BFF holds it behind the pre-session
 * cookie. Identity decides whether the code is right.
 */
export class BffTwoFactorStepInputDto {
    @ApiProperty({ enum: BFF_TWO_FACTOR_METHODS, example: 'totp' })
    @IsIn(BFF_TWO_FACTOR_METHODS)
    method: BffTwoFactorMethod;

    @ApiProperty({ description: 'The code from the authenticator, the email, or a recovery code', example: '123456' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(64)
    code: string;
}
