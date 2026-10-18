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
  createInvitationSchema,
  invitationViewSchema,
  memberChangeSchema,
  memberViewSchema,
  type UpdateMemberInput,
  updateMemberSchema,
} from '@tableflow/validation';
import type { RequestMeta, StaffPrincipal } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentPrincipal, Meta, RequirePermission } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { type InvitationView, type MemberView, MembersService } from './members.service.ts';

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
  list(@CurrentPrincipal() principal: StaffPrincipal): Promise<MemberView[]> {
    return this.members.list(principal);
  }

  @Patch('members/:memberId')
  @RequirePermission('member.disable')
  @RateLimit({ rule: 'staffWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'members',
    summary: "Change a member's status (and, as owner, role)",
    body: updateMemberSchema,
    response: memberChangeSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'LAST_OWNER'],
  })
  update(
    @CurrentPrincipal() principal: StaffPrincipal,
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
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('memberId', new UuidParamPipe()) memberId: string,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.members.remove(principal, memberId, meta);
  }

  @Get('invitations')
  @RequirePermission('member.invite')
  @ApiDoc({
    tag: 'members',
    summary: 'Pending invitations',
    response: z.array(invitationViewSchema),
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  listInvitations(@CurrentPrincipal() principal: StaffPrincipal): Promise<InvitationView[]> {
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
    response: invitationViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'ALREADY_MEMBER', 'CONFLICT', 'RATE_LIMITED'],
  })
  invite(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Body(new ZodPipe(createInvitationSchema)) body: CreateInvitationInput,
    @Meta() meta: RequestMeta,
  ): Promise<InvitationView> {
    return this.members.invite(principal, body, meta);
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
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('invitationId', new UuidParamPipe()) invitationId: string,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.members.revokeInvitation(principal, invitationId, meta);
  }
}
