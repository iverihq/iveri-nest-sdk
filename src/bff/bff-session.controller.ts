import type { Principal } from '@iveri/contracts/identity';
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { Public } from '../auth/public.decorator.js';

import type {
    BffSignInAnswer,
    BffTwoFactorEnrollmentConfirmed,
    BffTwoFactorEnrollmentEmailEnabled,
} from './bff-pending-sign-in.interface.js';
import { sendRelayedAnswer } from './bff-relayed-answer.util.js';
import { BffSessionService } from './bff-session.service.js';
import { BffTwoFactorService } from './bff-two-factor.service.js';
import { BffSignInInputDto } from './dto/bff-sign-in.input.dto.js';
import { BffTwoFactorConfirmInputDto } from './dto/bff-two-factor-confirm.input.dto.js';
import { BffTwoFactorEmailCodeInputDto } from './dto/bff-two-factor-email-code.input.dto.js';
import { BffTwoFactorPasswordCodeInputDto } from './dto/bff-two-factor-password-code.input.dto.js';
import { BffTwoFactorPasswordInputDto } from './dto/bff-two-factor-password.input.dto.js';
import { BffTwoFactorSetupInputDto } from './dto/bff-two-factor-setup.input.dto.js';
import { BffTwoFactorStepInputDto } from './dto/bff-two-factor-step.input.dto.js';

/**
 * Sign-in (with its second step), sign-out, "who am I" and the person's own two-factor settings,
 * for a browser BFF, at `/session/*` under the BFF's own prefix.
 *
 * A BFF lists it in one of its modules' `controllers`. No answer ever carries a token, a challenge
 * id or an enrollment token: those stay in Redis and the browser holds httpOnly cookies.
 */
@ApiTags('session')
@Controller('session')
export class BffSessionController {
    constructor(
        private readonly sessionService: BffSessionService,
        private readonly twoFactorService: BffTwoFactorService,
    ) {}

    @ApiOperation({
        summary: 'Sign in',
        description:
            'Signs in at identity and sets the session cookie, answering who signed in. When identity asks for a ' +
            'second step, no session is created: the answer is `{ twoFactor: { methods, expiresAt } }` or, when ' +
            'the workspace requires two-factor and the person has none, `{ twoFactorEnrollment: { expiresAt } }`, ' +
            'and a short-lived pre-session cookie holds the rest. Identity’s refusals pass through as identity ' +
            'sent them, `details.reason` included.',
    })
    @ApiOkResponse({ description: 'The principal, or the second step still needed' })
    @Public()
    @Post('sign-in')
    @HttpCode(HttpStatus.OK)
    async signIn(
        @Req() request: Request,
        @Res({ passthrough: true }) response: Response,
        @Body() body: BffSignInInputDto,
    ): Promise<BffSignInAnswer> {
        response.setHeader('Cache-Control', 'no-store');

        return this.sessionService.signIn(request, response, body);
    }

    @ApiOperation({
        summary: 'Sign in: the second step',
        description:
            'A code for the challenge this browser holds. Sets the session cookie exactly as a password sign-in ' +
            'does. 401 `two-factor-challenge-expired` when no challenge is held; identity’s ' +
            '`two-factor-code-incorrect` keeps the challenge for another try, while ' +
            '`two-factor-challenge-expired` and `two-factor-attempts-exhausted` end it.',
    })
    @ApiOkResponse({ description: 'The principal' })
    @Public()
    @Post('sign-in/two-factor')
    @HttpCode(HttpStatus.OK)
    async completeTwoFactor(
        @Req() request: Request,
        @Res({ passthrough: true }) response: Response,
        @Body() body: BffTwoFactorStepInputDto,
    ): Promise<Principal> {
        response.setHeader('Cache-Control', 'no-store');

        return this.twoFactorService.completeSignIn(request, response, body);
    }

    @ApiOperation({
        summary: 'Sign in: email me a code',
        description: 'Asks identity to email a code for the challenge.',
    })
    @ApiNoContentResponse({ description: 'Sent' })
    @Public()
    @Post('sign-in/two-factor/email-code')
    @HttpCode(HttpStatus.NO_CONTENT)
    async sendTwoFactorEmailCode(
        @Req() request: Request,
        @Res({ passthrough: true }) response: Response,
        @Body() body: BffTwoFactorEmailCodeInputDto,
    ): Promise<void> {
        await this.twoFactorService.sendEmailCode(request, response, body);
    }

    @ApiOperation({
        summary: 'Sign in: two-factor setup status',
        description: 'Identity’s two-factor status for a person who must set it up before signing in.',
    })
    @Public()
    @Get('sign-in/two-factor-enrollment')
    async enrollmentStatus(@Req() request: Request, @Res() response: Response): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.enrollmentStatus(request, response));
    }

    @ApiOperation({
        summary: 'Sign in: start an authenticator setup',
        description: 'Answers the secret, its `otpauth://` address and a QR code, to be shown once.',
    })
    @Public()
    @Post('sign-in/two-factor-enrollment/totp/setup')
    async enrollmentSetupTotp(
        @Req() request: Request,
        @Res() response: Response,
        @Body() body: BffTwoFactorSetupInputDto,
    ): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.enrollmentSetupTotp(request, response, body));
    }

    @ApiOperation({
        summary: 'Sign in: confirm the authenticator',
        description: 'Confirms the setup, sets the session cookie, and answers the recovery codes and the principal.',
    })
    @ApiOkResponse({ description: '`{ recoveryCodes, principal }`' })
    @Public()
    @Post('sign-in/two-factor-enrollment/totp/confirm')
    @HttpCode(HttpStatus.OK)
    async enrollmentConfirmTotp(
        @Req() request: Request,
        @Res({ passthrough: true }) response: Response,
        @Body() body: BffTwoFactorConfirmInputDto,
    ): Promise<BffTwoFactorEnrollmentConfirmed> {
        response.setHeader('Cache-Control', 'no-store');

        return this.twoFactorService.enrollmentConfirmTotp(request, response, body);
    }

    @ApiOperation({
        summary: 'Sign in: turn email codes on',
        description:
            'Turns email codes on while signing in, answering the recovery codes. No session follows: the person ' +
            'signs in again and is asked for an emailed code.',
    })
    @ApiOkResponse({ description: '`{ recoveryCodes }`' })
    @Public()
    @Post('sign-in/two-factor-enrollment/email')
    @HttpCode(HttpStatus.OK)
    async enrollmentEnableEmail(
        @Req() request: Request,
        @Res({ passthrough: true }) response: Response,
        @Body() body: BffTwoFactorSetupInputDto,
    ): Promise<BffTwoFactorEnrollmentEmailEnabled> {
        response.setHeader('Cache-Control', 'no-store');

        return this.twoFactorService.enrollmentEnableEmail(request, response, body);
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

    @ApiOperation({ summary: 'My two-factor', description: 'Identity’s `GET /auth/me/two-factor`, as it answers.' })
    @Get('two-factor')
    async twoFactorStatus(@Req() request: Request, @Res() response: Response): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.relaySettings(request, 'GET', ''));
    }

    @ApiOperation({ summary: 'Start an authenticator setup', description: 'Needs the current password.' })
    @Post('two-factor/totp/setup')
    async setupTotp(
        @Req() request: Request,
        @Res() response: Response,
        @Body() body: BffTwoFactorPasswordInputDto,
    ): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.relaySettings(request, 'POST', '/totp/setup', body));
    }

    @ApiOperation({ summary: 'Confirm the authenticator', description: 'Answers the recovery codes, shown once.' })
    @Post('two-factor/totp/confirm')
    async confirmTotp(
        @Req() request: Request,
        @Res() response: Response,
        @Body() body: BffTwoFactorConfirmInputDto,
    ): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.relaySettings(request, 'POST', '/totp/confirm', body));
    }

    @ApiOperation({ summary: 'Turn the authenticator off', description: 'Needs the password and a current code.' })
    @Delete('two-factor/totp')
    async disableTotp(
        @Req() request: Request,
        @Res() response: Response,
        @Body() body: BffTwoFactorPasswordCodeInputDto,
    ): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.relaySettings(request, 'DELETE', '/totp', body));
    }

    @ApiOperation({ summary: 'Turn email codes on', description: 'Needs the current password.' })
    @Post('two-factor/email')
    async enableEmail(
        @Req() request: Request,
        @Res() response: Response,
        @Body() body: BffTwoFactorPasswordInputDto,
    ): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.relaySettings(request, 'POST', '/email', body));
    }

    @ApiOperation({ summary: 'Turn email codes off', description: 'Needs the password and a current code.' })
    @Delete('two-factor/email')
    async disableEmail(
        @Req() request: Request,
        @Res() response: Response,
        @Body() body: BffTwoFactorPasswordCodeInputDto,
    ): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.relaySettings(request, 'DELETE', '/email', body));
    }

    @ApiOperation({
        summary: 'Email me a code',
        description:
            'Emails a code for turning a method off or replacing recovery codes, for a person with email codes.',
    })
    @Post('two-factor/email-code')
    async sendOwnEmailCode(
        @Req() request: Request,
        @Res() response: Response,
        @Body() body: BffTwoFactorEmailCodeInputDto,
    ): Promise<void> {
        sendRelayedAnswer(response, await this.twoFactorService.relaySettings(request, 'POST', '/email-code', body));
    }

    @ApiOperation({
        summary: 'New recovery codes',
        description: 'Replaces every recovery code; needs the password and a current code.',
    })
    @Post('two-factor/recovery-codes')
    async regenerateRecoveryCodes(
        @Req() request: Request,
        @Res() response: Response,
        @Body() body: BffTwoFactorPasswordCodeInputDto,
    ): Promise<void> {
        sendRelayedAnswer(
            response,
            await this.twoFactorService.relaySettings(request, 'POST', '/recovery-codes', body),
        );
    }
}
