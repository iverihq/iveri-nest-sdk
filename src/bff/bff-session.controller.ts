import type { Principal } from '@iveri/contracts/identity';
import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { Public } from '../auth/public.decorator.js';

import { BffSessionService } from './bff-session.service.js';
import { BffSignInInputDto } from './dto/bff-sign-in.input.dto.js';

/**
 * Sign-in, sign-out and "who am I" for a browser BFF, at `/session/*` under the BFF's own prefix.
 *
 * A BFF lists it in one of its modules' `controllers`. Every answer is the principal and **never a
 * token**: the tokens stay in Redis and the browser holds an httpOnly cookie.
 */
@ApiTags('session')
@Controller('session')
export class BffSessionController {
    constructor(private readonly sessionService: BffSessionService) {}

    @ApiOperation({
        summary: 'Sign in',
        description:
            'Signs in at identity and sets the session cookie. Answers who signed in. Identity’s refusals pass ' +
            'through as identity sent them, `details.reason` included.',
    })
    @ApiOkResponse({ description: 'The principal' })
    @Public()
    @Post('sign-in')
    @HttpCode(HttpStatus.OK)
    async signIn(
        @Req() request: Request,
        @Res({ passthrough: true }) response: Response,
        @Body() body: BffSignInInputDto,
    ): Promise<Principal> {
        return this.sessionService.signIn(request, response, body);
    }

    @ApiOperation({
        summary: 'Sign out',
        description: 'Revokes the refresh token, ends the session and clears the cookie. 204 with no session too.',
    })
    @ApiNoContentResponse({ description: 'Signed out' })
    @Public()
    @Post('sign-out')
    @HttpCode(HttpStatus.NO_CONTENT)
    async signOut(@Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
        await this.sessionService.signOut(request, response);
    }

    @ApiOperation({
        summary: 'Who am I',
        description: 'The signed-in principal, read live from identity. 401 when there is no session.',
    })
    @ApiOkResponse({ description: 'The principal' })
    @Get('me')
    @HttpCode(HttpStatus.OK)
    async me(@Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<Principal> {
        return this.sessionService.me(request, response);
    }
}
