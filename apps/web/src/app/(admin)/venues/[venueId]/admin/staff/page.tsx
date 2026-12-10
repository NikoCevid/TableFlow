'use client';

import { ROLES, type Role } from '@tableflow/types';
import { createInvitationSchema } from '@tableflow/validation';
import { Alert, Badge, Button, TextField } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { ApiError } from '@tableflow/api-client';
import { type SubmitEvent, useEffect, useRef, useState } from 'react';
import { mayManageRole, useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { ConfirmDialog } from '../../../../../../components/admin/confirm-dialog.tsx';
import {
  type ShownSetupLink,
  SetupLinkDialog,
} from '../../../../../../components/admin/setup-link-dialog.tsx';
import { useFieldError } from '../../../../../../components/admin/use-field-error.ts';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import { type InvitationView, type MemberView, api, call } from '../../../../../../lib/api.ts';
import { useFormat } from '../../../../../../lib/use-format.ts';
import { type FieldErrors, apiFieldErrors, check } from '../../../../../../lib/admin/form.ts';
import { can } from '../../../../../../lib/admin/permissions.ts';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { formText } from '../../../../../../lib/form.ts';
import { DEFAULT_TIME_ZONE } from '../../../../../../i18n/locales.ts';

type Pending =
  | { readonly kind: 'disable'; readonly member: MemberView }
  | { readonly kind: 'remove'; readonly member: MemberView }
  /** Giving and taking away roles (A-213 B16): the platform's alone. */
  | { readonly kind: 'roles'; readonly member: MemberView; readonly roles: readonly Role[] }
  | { readonly kind: 'revoke'; readonly invitation: InvitationView }
  /** "Pošalji novi link" (A-212): the old link stops, a new one is issued. */
  | { readonly kind: 'reissue'; readonly invitation: InvitationView }
  /** "Nova prijava": a platform administrator only (A-189). */
  | { readonly kind: 'loginLink'; readonly member: MemberView };

export default function StaffPage() {
  const { displayDateTime } = useFormat();
  const t = useTranslations();
  const ts = useTranslations('admin.staff');
  const errorText = useErrorText();
  const { venueId, access, me } = useAdmin();
  const members = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}/members', { params: { path: { venueId } } })),
    [venueId],
  );
  const invitations = useResource(
    () =>
      call(api().GET('/api/v1/venues/{venueId}/invitations', { params: { path: { venueId } } })),
    [venueId],
  );
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [shown, setShown] = useState<ShownSetupLink | null>(null);
  // A platform administrator sets venues up with links, never passwords (A-189).
  const platform = access.roles === null;
  const mayChangeRoles = can(access, 'member.change_role');
  const mayInvite = can(access, 'member.invite');
  const reloadAll = () => {
    members.reload();
    invitations.reload();
  };
  // A-213: an invitation may be accepted on another device while this list is
  // open (the tablet the new waiter just used). The list follows: when the
  // page is shown again, and every 30 s while it is.
  const reloadLists = useRef(reloadAll);
  useEffect(() => {
    reloadLists.current = reloadAll;
  });
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') reloadLists.current();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      window.clearInterval(timer);
    };
  }, []);

  const enable = async (member: MemberView) => {
    setNotice(null);
    try {
      await call(
        api().PATCH('/api/v1/venues/{venueId}/members/{memberId}', {
          params: { path: { venueId, memberId: member.id } },
          body: { status: 'ACTIVE' },
        }),
      );
      members.reload();
    } catch (error) {
      setNotice({ ok: false, text: errorText(error) });
    }
  };

  return (
    <div>
      <h2 className="admin-title">{ts('title')}</h2>
      {notice === null ? null : (
        <Alert
          tone={notice.ok ? 'success' : 'danger'}
          live={notice.ok ? 'status' : 'alert'}
          className="board-notice"
        >
          {notice.text}
        </Alert>
      )}
      <section className="admin-section" aria-labelledby="members-title">
        <div className="admin-section__head">
          <h3 id="members-title">{ts('members')}</h3>
        </div>
        {members.state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
        {members.state.status === 'error' ? (
          <Alert tone="danger" live="alert">
            {errorText(members.state.error)}
          </Alert>
        ) : null}
        {members.state.status === 'ready' ? (
          <table className="tf-table">
            <thead>
              <tr>
                <th scope="col">{ts('name')}</th>
                <th scope="col">{ts('email')}</th>
                <th scope="col">{ts('role')}</th>
                <th scope="col">{ts('status')}</th>
                <th scope="col">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {members.state.value.map((member) => {
                const self = member.userId === me.user.id;
                const manageable = !self && mayManageRole(access, member.roles);
                return (
                  <tr key={member.id} data-testid="member-row" data-email={member.email}>
                    <th scope="row">
                      {member.name} {self ? <span className="muted">{ts('you')}</span> : null}
                    </th>
                    <td>{member.email}</td>
                    <td>
                      {manageable && mayChangeRoles && platform ? (
                        <MemberRoles
                          member={member}
                          onSave={(roles) => {
                            setPending({ kind: 'roles', member, roles });
                          }}
                        />
                      ) : (
                        <RoleBadges roles={member.roles} />
                      )}
                    </td>
                    <td>
                      {member.status === 'ACTIVE' ? (
                        ts('active')
                      ) : (
                        <Badge tone="warning">{ts('disabled')}</Badge>
                      )}
                    </td>
                    <td>
                      {manageable ? (
                        <div className="row-actions">
                          {member.status === 'ACTIVE' ? (
                            <Button
                              variant="secondary"
                              onClick={() => {
                                setPending({ kind: 'disable', member });
                              }}
                            >
                              {ts('disable')}
                            </Button>
                          ) : (
                            <Button variant="secondary" onClick={() => void enable(member)}>
                              {ts('enable')}
                            </Button>
                          )}
                          {platform && member.status === 'ACTIVE' ? (
                            <Button
                              variant="secondary"
                              onClick={() => {
                                setPending({ kind: 'loginLink', member });
                              }}
                            >
                              {ts('loginLink')}
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            onClick={() => {
                              setPending({ kind: 'remove', member });
                            }}
                          >
                            {ts('remove')}
                          </Button>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}
      </section>

      <section className="admin-section" aria-labelledby="invitations-title">
        <div className="admin-section__head">
          <h3 id="invitations-title">{ts('invitations')}</h3>
        </div>
        {mayInvite ? (
          <InviteForm
            roles={ROLES.filter((role) => mayManageRole(access, [role]))}
            platform={platform}
            onInvited={(email, link) => {
              setNotice({
                ok: true,
                text: link === null ? ts('invited', { email }) : ts('invitedLink', { email }),
              });
              if (link !== null) setShown({ who: email, kind: 'invitation', ...link });
              invitations.reload();
            }}
          />
        ) : null}
        {invitations.state.status === 'ready' && invitations.state.value.length === 0 ? (
          <p>{ts('noInvitations')}</p>
        ) : null}
        {invitations.state.status === 'ready' && invitations.state.value.length > 0 ? (
          <table className="tf-table">
            <thead>
              <tr>
                <th scope="col">{ts('email')}</th>
                <th scope="col">{ts('role')}</th>
                <th scope="col">{ts('status')}</th>
                <th scope="col">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {invitations.state.value.map((invitation) => (
                <tr key={invitation.id}>
                  <th scope="row">{invitation.email}</th>
                  <td>
                    <RoleBadges roles={invitation.roles} />
                  </td>
                  <td>
                    {invitation.expired ? (
                      <Badge tone="warning">{ts('expired')}</Badge>
                    ) : (
                      <>
                        <Badge tone="neutral">{ts('awaiting')}</Badge>{' '}
                        {ts('expires', {
                          time: displayDateTime(invitation.expiresAt, DEFAULT_TIME_ZONE),
                        })}
                      </>
                    )}
                  </td>
                  <td>
                    {mayManageRole(access, invitation.roles) ? (
                      <div className="row-actions">
                        <Button
                          variant="secondary"
                          onClick={() => {
                            setPending({ kind: 'reissue', invitation });
                          }}
                        >
                          {ts('reissue')}
                        </Button>
                        <Button
                          variant="ghost"
                          onClick={() => {
                            setPending({ kind: 'revoke', invitation });
                          }}
                        >
                          {ts('revoke')}
                        </Button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>

      <StaffAction
        pending={pending}
        onClose={() => {
          setPending(null);
        }}
        onNotice={(text) => {
          setNotice({ ok: true, text });
        }}
        onStale={() => {
          // Accepted, revoked or already replaced meanwhile: say so, show the list as it is.
          setPending(null);
          setNotice({ ok: false, text: ts('notPending') });
          reloadAll();
        }}
        onDone={(link) => {
          if (link !== null) setShown(link);
          setPending(null);
          reloadAll();
        }}
      />
      <SetupLinkDialog
        link={shown}
        onClose={() => {
          setShown(null);
        }}
      />
    </div>
  );
}

function InviteForm({
  roles,
  platform,
  onInvited,
}: {
  readonly roles: readonly Role[];
  readonly platform: boolean;
  readonly onInvited: (
    email: string,
    link: { url: string; expiresAt: string; emailed: boolean } | null,
  ) => void;
}) {
  const t = useTranslations();
  const ts = useTranslations('admin.staff');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const checked = check(createInvitationSchema, {
      email: formText(form, 'email').trim(),
      roles: form.getAll('roles').map(String),
      ...(platform ? { sendEmail: form.get('sendEmail') === 'on' } : {}),
    });
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setFailure(null);
    setBusy(true);
    try {
      const created = await call(
        api().POST('/api/v1/venues/{venueId}/invitations', {
          params: { path: { venueId } },
          body: checked.data,
        }),
      );
      formElement.reset();
      onInvited(checked.data.email, created.setupLink);
    } catch (error) {
      setErrors(apiFieldErrors(error) ?? {});
      setFailure(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="tf-card form-grid board-notice" onSubmit={(e) => void submit(e)} noValidate>
      <TextField
        label={ts('inviteEmail')}
        name="email"
        type="email"
        autoComplete="off"
        required
        error={fieldError('email')}
      />
      <fieldset className="tf-field role-checks" data-testid="invite-roles">
        <legend className="tf-field__label">{ts('inviteRoles')}</legend>
        {roles.map((role) => (
          <label key={role} className="tf-check">
            <input type="checkbox" name="roles" value={role} defaultChecked={role === 'WAITER'} />
            <span>{t(`venues.role.${role}`)}</span>
          </label>
        ))}
        {fieldError('roles') === undefined ? null : (
          <span className="tf-field__error" role="alert">
            {ts('rolesNone')}
          </span>
        )}
      </fieldset>
      {platform ? (
        <label className="tf-check">
          <input type="checkbox" name="sendEmail" />
          <span>{ts('sendEmail')}</span>
        </label>
      ) : null}
      <div className="tf-field">
        <span className="tf-field__label" aria-hidden="true">
          &nbsp;
        </span>
        <Button type="submit" busy={busy}>
          {platform ? ts('invitePlatform') : ts('invite')}
        </Button>
      </div>
      {failure === null ? null : (
        <Alert tone="danger" live="alert">
          {errorText(failure)}
        </Alert>
      )}
    </form>
  );
}

function StaffAction({
  pending,
  onClose,
  onNotice,
  onStale,
  onDone,
}: {
  readonly pending: Pending | null;
  readonly onClose: () => void;
  readonly onNotice: (text: string) => void;
  /** The invitation is no longer pending (accepted, revoked or replaced meanwhile). */
  readonly onStale: () => void;
  readonly onDone: (link: ShownSetupLink | null) => void;
}) {
  const t = useTranslations();
  const ts = useTranslations('admin.staff');
  const { venueId } = useAdmin();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // A second tap before the first has re-rendered the button as busy must not
  // send the request twice (the second would find the invitation replaced).
  const running = useRef(false);

  const close = () => {
    setError(null);
    onClose();
  };

  const run = async () => {
    if (pending === null || running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      if (pending.kind === 'loginLink') {
        const link = await call(
          api().POST('/api/v1/platform/venues/{venueId}/members/{memberId}/login-link', {
            params: { path: { venueId, memberId: pending.member.id } },
            body: {},
          }),
        );
        onDone({ who: pending.member.name, kind: 'login', ...link });
        return;
      }
      if (pending.kind === 'reissue') {
        const created = await call(
          api().POST('/api/v1/venues/{venueId}/invitations/{invitationId}/reissue', {
            params: { path: { venueId, invitationId: pending.invitation.id } },
            body: {},
          }),
        );
        if (created.setupLink === null) {
          onNotice(ts('reissued', { email: created.email }));
          onDone(null);
        } else {
          onDone({ who: created.email, kind: 'invitation', ...created.setupLink });
        }
        return;
      }
      if (pending.kind === 'revoke') {
        await call(
          api().DELETE('/api/v1/venues/{venueId}/invitations/{invitationId}', {
            params: { path: { venueId, invitationId: pending.invitation.id } },
          }),
        );
      } else {
        const params = { path: { venueId, memberId: pending.member.id } };
        if (pending.kind === 'remove') {
          await call(api().DELETE('/api/v1/venues/{venueId}/members/{memberId}', { params }));
        } else {
          await call(
            api().PATCH('/api/v1/venues/{venueId}/members/{memberId}', {
              params,
              body:
                pending.kind === 'roles' ? { roles: [...pending.roles] } : { status: 'DISABLED' },
            }),
          );
        }
      }
      onDone(null);
    } catch (failure) {
      if (
        failure instanceof ApiError &&
        failure.code === 'CONFLICT' &&
        failure.details.reason === 'invitation_not_pending'
      ) {
        onStale();
        return;
      }
      setError(failure);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const texts =
    pending === null
      ? { title: '', body: '', confirm: '' }
      : pending.kind === 'loginLink'
        ? {
            title: ts('loginLinkTitle', { name: pending.member.name }),
            body: ts('loginLinkBody'),
            confirm: ts('loginLink'),
          }
        : pending.kind === 'reissue'
          ? {
              title: ts('reissueTitle', { email: pending.invitation.email }),
              body: ts('reissueBody'),
              confirm: ts('reissue'),
            }
          : pending.kind === 'revoke'
            ? {
                title: ts('revokeTitle', { email: pending.invitation.email }),
                body: '',
                confirm: ts('revoke'),
              }
            : pending.kind === 'remove'
              ? {
                  title: ts('removeTitle', { name: pending.member.name }),
                  body: ts('removeBody'),
                  confirm: ts('remove'),
                }
              : pending.kind === 'disable'
                ? {
                    title: ts('disableTitle', { name: pending.member.name }),
                    body: ts('disableBody'),
                    confirm: ts('disable'),
                  }
                : {
                    title: ts('rolesTitle', {
                      name: pending.member.name,
                      roles: pending.roles.map((role) => t(`venues.role.${role}`)).join(', '),
                    }),
                    body: ts('rolesBody'),
                    confirm: ts('saveRoles'),
                  };

  return (
    <ConfirmDialog
      open={pending !== null}
      title={texts.title}
      body={texts.body}
      confirmLabel={texts.confirm}
      busy={busy}
      error={error}
      onConfirm={() => void run()}
      onClose={close}
    />
  );
}

/** A member's or an invitation's roles, as badges (A-213 B16). */
function RoleBadges({ roles }: { readonly roles: readonly Role[] }) {
  const t = useTranslations();
  return (
    <span className="role-badges" data-testid="member-roles" data-roles={roles.join(',')}>
      {roles.map((role) => (
        <Badge key={role} tone="neutral">
          {t(`venues.role.${role}`)}
        </Badge>
      ))}
    </span>
  );
}

/**
 * The platform gives and takes away a member's roles with a tick per role
 * (A-213 B16). At least one stays ticked; "Spremi uloge" asks first.
 */
function MemberRoles({
  member,
  onSave,
}: {
  readonly member: MemberView;
  readonly onSave: (roles: readonly Role[]) => void;
}) {
  const t = useTranslations();
  const ts = useTranslations('admin.staff');
  const [chosen, setChosen] = useState<readonly Role[]>(member.roles);
  const [known, setKnown] = useState(member.roles.join(','));
  if (known !== member.roles.join(',')) {
    // The list was read again: start from what is stored now.
    setKnown(member.roles.join(','));
    setChosen(member.roles);
  }
  const ordered = ROLES.filter((role) => chosen.includes(role));
  const changed = ordered.join(',') !== member.roles.join(',');
  return (
    <fieldset className="role-checks" data-testid="member-role-checks">
      <legend className="tf-visually-hidden">{ts('rolesOf', { name: member.name })}</legend>
      {ROLES.map((role) => (
        <label key={role} className="tf-check">
          <input
            type="checkbox"
            checked={chosen.includes(role)}
            onChange={(event) => {
              const on = event.currentTarget.checked;
              setChosen((now) => (on ? [...now, role] : now.filter((held) => held !== role)));
            }}
          />
          <span>{t(`venues.role.${role}`)}</span>
        </label>
      ))}
      {ordered.length === 0 ? (
        <span className="tf-field__error" role="alert">
          {ts('rolesNone')}
        </span>
      ) : null}
      {changed && ordered.length > 0 ? (
        <Button
          variant="secondary"
          onClick={() => {
            onSave(ordered);
          }}
        >
          {ts('saveRoles')}
        </Button>
      ) : null}
    </fieldset>
  );
}
