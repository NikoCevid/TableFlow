import { z } from 'zod';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  type CreateInvitationInput,
  type LoginLinkInput,
  createInvitationSchema,
  createdInvitationSchema,
  invitationViewSchema,
  loginLinkSchema,
  setupLinkSchema,
  memberChangeSchema,
  memberViewSchema,
  type UpdateMemberInput,
  updateMemberSchema,
} from '@tableflow/validation';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  CurrentActor,
  CurrentSession,
  Meta,
  PlatformAdminOnly,
  RequirePermission,
} from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import {
  type CreatedInvitation,
  type InvitationView,
  type MemberView,
  MembersService,
  type SetupLink,
} from './members.service.ts';

@Controller('venues/:venueId')
export class MembersController {
  constructor(@Inject(MembersService) private readonly members: MembersService) {}

  @Get('members')
  @RequirePermission('member.read')
  @ApiDoc({
    tag: 'members',
    summary: 'Members of the venue',
    response: z.array(memberViewSchema),
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  list(@CurrentActor() principal: VenueActor): Promise<MemberView[]> {
    return this.members.list(principal);
  }

  @Patch('members/:memberId')
  @RequirePermission('member.disable')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'members',
    summary: "Change a member's status or roles (the platform only)",
    body: updateMemberSchema,
    response: memberChangeSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'LAST_OWNER'],
  })
  update(
    @CurrentActor() principal: VenueActor,
    @Param('memberId', new UuidParamPipe()) memberId: string,
    @Body(new ZodPipe(updateMemberSchema)) body: UpdateMemberInput,
    @Meta() meta: RequestMeta,
  ) {
    return this.members.update(principal, memberId, body, meta);
  }

  @Delete('members/:memberId')
  @HttpCode(204)
  @RequirePermission('member.disable')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'members',
    summary: 'Remove a member (soft delete)',
    status: 204,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'LAST_OWNER'],
  })
  async remove(
    @CurrentActor() principal: VenueActor,
    @Param('memberId', new UuidParamPipe()) memberId: string,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.members.remove(principal, memberId, meta);
  }

  @Get('invitations')
  // A-213: the owner sees the staff, pending invitations included; only the
  // platform invites, re-issues and revokes.
  @RequirePermission('member.read')
  @ApiDoc({
    tag: 'members',
    summary: 'Pending invitations',
    response: z.array(invitationViewSchema),
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  listInvitations(@CurrentActor() principal: VenueActor): Promise<InvitationView[]> {
    return this.members.listInvitations(principal);
  }

  @Post('invitations')
  @HttpCode(201)
  @RequirePermission('member.invite')
  @RateLimit({ rule: 'invitePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'members',
    summary: 'Invite a person to the venue',
    body: createInvitationSchema,
    status: 201,
    response: createdInvitationSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'ALREADY_MEMBER', 'CONFLICT', 'RATE_LIMITED'],
  })
  invite(
    @CurrentActor() principal: VenueActor,
    @Body(new ZodPipe(createInvitationSchema)) body: CreateInvitationInput,
    @Meta() meta: RequestMeta,
  ): Promise<CreatedInvitation> {
    return this.members.invite(principal, body, meta);
  }

  @Post('invitations/:invitationId/reissue')
  @HttpCode(201)
  @RequirePermission('member.invite')
  @RateLimit({ rule: 'invitePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'members',
    summary:
      '"Pošalji novi link" (A-212): a new link for a pending invitation; the old link stops at once',
    body: loginLinkSchema,
    status: 201,
    response: createdInvitationSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'RATE_LIMITED'],
  })
  reissueInvitation(
    @CurrentActor() principal: VenueActor,
    @Param('invitationId', new UuidParamPipe()) invitationId: string,
    @Body(new ZodPipe(loginLinkSchema)) body: LoginLinkInput,
    @Meta() meta: RequestMeta,
  ): Promise<CreatedInvitation> {
    return this.members.reissueInvitation(principal, invitationId, body, meta);
  }

  @Delete('invitations/:invitationId')
  @HttpCode(204)
  @RequirePermission('member.invite')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'members',
    summary: 'Revoke a pending invitation',
    status: 204,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT'],
  })
  async revokeInvitation(
    @CurrentActor() principal: VenueActor,
    @Param('invitationId', new UuidParamPipe()) invitationId: string,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.members.revokeInvitation(principal, invitationId, meta);
  }
}

/**
 * "Nova prijava" (A-189): a platform administrator gives a member of one venue a
 * new single-use link to set their password. A platform route, like the floor
 * plans of A-183: no venue member issues these.
 */
@Controller('platform/venues/:venueId/members')
export class PlatformMembersController {
  constructor(@Inject(MembersService) private readonly members: MembersService) {}

  @Post(':memberId/login-link')
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'loginLinkPerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'platform',
    summary:
      'A new single-use link (7 days) for a member to set their password; older links stop, sessions end',
    body: loginLinkSchema,
    status: 201,
    response: setupLinkSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'RATE_LIMITED'],
  })
  loginLink(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Param('memberId', new UuidParamPipe()) memberId: string,
    @Body(new ZodPipe(loginLinkSchema)) body: LoginLinkInput,
    @Meta() meta: RequestMeta,
  ): Promise<SetupLink> {
    return this.members.issueLoginLink(
      { platform: true, userId: session.userId, venueId },
      memberId,
      body,
      meta,
    );
  }
}
