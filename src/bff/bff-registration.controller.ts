import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiCreatedResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { Public } from '../auth/public.decorator.js';

import type { BffSignInAnswer } from './bff-pending-sign-in.interface.js';
import { BffSessionService } from './bff-session.service.js';
import { BffRegisterInputDto } from './dto/bff-register.input.dto.js';

/**
 * `POST /session/register`, for a BFF whose people create their own accounts (a shop, a gym's
 * members). A separate controller so a staff panel's BFF simply does not list it, rather than
 * carrying a route its workspace would refuse anyway.
 *
 * The browser's `Origin` reaches identity, which uses it to choose the app the confirmation link
 * opens; it has already passed the CSRF allowlist by then.
 */
@ApiTags('session')
@Controller('session')
export class BffRegistrationController {
    constructor(private readonly sessionService: BffSessionService) {}

    @ApiOperation({ summary: 'Register and sign in', description: 'Creates the account at identity and signs it in.' })
    @ApiCreatedResponse({ description: 'The principal, or the second step still needed, as at sign-in' })
    @Public()
    @Post('register')
    @HttpCode(HttpStatus.CREATED)
    async register(
        @Req() request: Request,
        @Res({ passthrough: true }) response: Response,
        @Body() body: BffRegisterInputDto,
    ): Promise<BffSignInAnswer> {
        return this.sessionService.register(request, response, body);
    }
}
