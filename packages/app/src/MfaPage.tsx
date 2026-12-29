// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Anchor, Button, Center, Group, List, Modal, Stack, Text, Title } from '@mantine/core';
import { showNotification } from '@mantine/notifications';
import { normalizeErrorString } from '@medplum/core';
import type { OperationOutcome } from '@medplum/fhirtypes';
import type { MfaMethod } from '@medplum/react';
import { Document, Logo, MfaEnrollForm, MfaForm, MfaVerificationForm, useMedplum } from '@medplum/react';
import { IconCircleCheck } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useCallback, useEffect, useState } from 'react';

const METHOD_LABELS: Record<MfaMethod, string> = {
  totp: 'Authenticator app',
  email: 'Email',
};

interface MfaStatus {
  readonly enrolled: boolean;
  readonly enrolledMethods?: MfaMethod[];
  readonly allowedMethods?: MfaMethod[];
  readonly mfaRequired?: boolean;
  readonly email?: string;
  readonly enrollQrCode?: string;
}

export function MfaPage(): JSX.Element | null {
  const medplum = useMedplum();
  const [qrCodeUrl, setQrCodeUrl] = useState<string>();
  const [enrolled, setEnrolled] = useState<boolean | undefined>(undefined);
  const [enrolledMethods, setEnrolledMethods] = useState<MfaMethod[]>([]);
  const [allowedMethods, setAllowedMethods] = useState<MfaMethod[]>([]);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [email, setEmail] = useState<string>();
  const [addingTotp, setAddingTotp] = useState(false);
  const [enrollingEmail, setEnrollingEmail] = useState(false);
  // Adding a method to an enrolled account takes a code from each method. The emailed code is
  // collected first because it outlives an authenticator code.
  const [emailCode, setEmailCode] = useState<string>();
  const [confirmingWithTotp, setConfirmingWithTotp] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [removingMethod, setRemovingMethod] = useState<MfaMethod>();

  const fetchStatus = useCallback(() => {
    medplum
      .get<MfaStatus>('auth/mfa/status', { cache: 'no-cache' })
      .then((response) => {
        setQrCodeUrl(response.enrollQrCode);
        setEnrolled(response.enrolled);
        setEnrolledMethods(response.enrolledMethods ?? []);
        setAllowedMethods(response.allowedMethods ?? ['totp']);
        setMfaRequired(Boolean(response.mfaRequired));
        setEmail(response.email);
      })
      .catch((err) => showNotification({ color: 'red', message: normalizeErrorString(err), autoClose: false }));
  }, [medplum]);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const markEnrolled = useCallback((method: MfaMethod) => {
    setEnrolled(true);
    setEnrolledMethods((prev) => (prev.includes(method) ? prev : [...prev, method]));
  }, []);

  // When adding a method, the emailed code is only checked by the server at the last step.
  // If it was rejected, go back to the email step so it can be re-entered or resent.
  const retryEmailCode = useCallback(() => {
    setEmailCode(undefined);
    setAddingTotp(false);
    setConfirmingWithTotp(false);
    setEnrollingEmail(true);
    showNotification({
      color: 'red',
      message: 'The emailed code was incorrect or has expired. Enter it again or request a new one.',
      autoClose: false,
    });
  }, []);

  const enrollTotp = useCallback(
    (token: string) => {
      medplum
        .post('auth/mfa/enroll', { method: 'totp', token, enrolledFactorToken: emailCode })
        .then(() => {
          setAddingTotp(false);
          setEmailCode(undefined);
          markEnrolled('totp');
          showNotification({ color: 'green', message: 'Authenticator app enabled' });
        })
        .catch((err) => {
          const message = normalizeErrorString(err);
          // When adding an authenticator, the emailed code is the enrolled factor
          if (emailCode && message === 'Invalid enrolled factor token') {
            retryEmailCode();
            return;
          }
          showNotification({
            color: 'red',
            // Enrollment offers expire. The app may still hold an entry for the old QR code, which will not work.
            message:
              message === 'Secret not found'
                ? 'This QR code has expired. Remove its entry from your authenticator app, then scan the new QR code.'
                : message,
            autoClose: false,
          });
          fetchStatus();
        });
    },
    [medplum, markEnrolled, fetchStatus, emailCode, retryEmailCode]
  );

  // Email a verification code to the current user so they can prove control of
  // their email address — both when reverifying to enroll in email-based MFA
  // and when changing MFA settings.
  const requestEmailChallenge = useCallback(async (): Promise<void> => {
    await medplum.post('auth/mfa/send-email-challenge', {});
  }, [medplum]);

  // Begin email MFA enrollment by emailing a verification code and opening the
  // code-entry dialog. Enrollment only completes once the user reverifies their
  // email by entering the code (see completeEnrollEmail).
  const enrollEmail = useCallback((): void => {
    requestEmailChallenge()
      .then(() => setEnrollingEmail(true))
      .catch((err) => showNotification({ color: 'red', message: normalizeErrorString(err), autoClose: false }));
  }, [requestEmailChallenge]);

  const completeEnrollEmail = useCallback(
    async (token: string, enrolledFactorToken?: string): Promise<void> => {
      try {
        // This will throw if the emailed code is missing, invalid, or expired.
        await medplum.post('auth/mfa/enroll', { method: 'email', token, enrolledFactorToken });
      } catch (err) {
        // On an enrolled account, this is submitted from the authenticator code step,
        // so an emailed code rejected here has to be re-entered on the email step
        if (enrolledFactorToken && normalizeErrorString(err) === 'Invalid token') {
          retryEmailCode();
          return;
        }
        throw err;
      }
      setEnrollingEmail(false);
      setConfirmingWithTotp(false);
      setEmailCode(undefined);
      markEnrolled('email');
      showNotification({ color: 'green', message: 'Email-based MFA enabled' });
    },
    [medplum, markEnrolled, retryEmailCode]
  );

  const disableMfa = useCallback(
    async (token: string): Promise<OperationOutcome> => {
      return medplum.post('auth/mfa/disable', { token });
    },
    [medplum]
  );

  const removeMethod = useCallback(
    async (method: MfaMethod, token: string): Promise<void> => {
      // This will throw if the factor failed to be removed
      await medplum.post('auth/mfa/disable', { method, token });
      setRemovingMethod(undefined);
      showNotification({ color: 'green', message: `${METHOD_LABELS[method]} removed` });
      // Refresh the status so the remaining methods (and TOTP QR code) are up to date
      fetchStatus();
    },
    [medplum, fetchStatus]
  );

  if (enrolled === undefined) {
    return null;
  }

  const emailAllowed = allowedMethods.includes('email');
  const totpAllowed = allowedMethods.includes('totp');
  const emailEnrolled = enrolledMethods.includes('email');
  const totpEnrolled = enrolledMethods.includes('totp');

  // On an enrolled account, the emailed code either proves the enrolled email method (adding an
  // authenticator) or confirms the new one (adding email). Either way, the authenticator code is next.
  const continueAddingMethod = (code: string): void => {
    setEmailCode(code);
    setEnrollingEmail(false);
    if (emailEnrolled) {
      setAddingTotp(true);
    } else {
      setConfirmingWithTotp(true);
    }
  };

  // Shown in both the enrolled and not-yet-enrolled views: enrolling in email
  // MFA requires the user to reverify their email by entering an emailed code.
  const emailEnrollModal = (
    <Modal title="Verify your email" opened={enrollingEmail} onClose={() => setEnrollingEmail(false)}>
      <MfaVerificationForm
        methods={['email']}
        email={email}
        initialEmailMode
        onRequestEmailCode={requestEmailChallenge}
        onSubmit={enrolled ? continueAddingMethod : completeEnrollEmail}
        buttonText={enrolled ? 'Continue' : 'Verify and enable'}
      />
    </Modal>
  );

  if (enrolled) {
    const canAddEmail = emailAllowed && !emailEnrolled;
    const canAddTotp = totpAllowed && !totpEnrolled;
    // Removing an individual factor only makes sense when more than one is
    // enrolled; removing the last one is handled by "Disable MFA" below.
    const canRemoveMethods = enrolledMethods.length > 1;
    // When email is the only connected factor, verification happens via an
    // emailed code, so send it as the verification dialog opens.
    const emailOnly = emailEnrolled && !totpEnrolled;

    const openDisable = (): void => {
      if (emailOnly) {
        requestEmailChallenge().catch((err) =>
          showNotification({ color: 'red', message: normalizeErrorString(err), autoClose: false })
        );
      }
      setDisabling(true);
    };

    const openRemove = (method: MfaMethod): void => {
      if (emailOnly) {
        requestEmailChallenge().catch((err) =>
          showNotification({ color: 'red', message: normalizeErrorString(err), autoClose: false })
        );
      }
      setRemovingMethod(method);
    };

    return (
      <Document width={400}>
        {emailEnrollModal}
        <Modal title="Disable MFA" opened={disabling} onClose={() => setDisabling(false)}>
          <MfaVerificationForm
            methods={enrolledMethods}
            email={email}
            initialEmailMode={emailOnly}
            onRequestEmailCode={requestEmailChallenge}
            onSubmit={async (token) => {
              // This will throw if MFA failed to disable
              await disableMfa(token);
              setDisabling(false);
              setEnrolled(false);
              setEnrolledMethods([]);
              setAddingTotp(false);
              showNotification({
                id: 'mfa-disabled',
                color: 'green',
                title: 'Success',
                message: 'MFA disabled',
                icon: <IconCircleCheck />,
              });
              // We fetch the status so that the MFA QR code is refreshed
              fetchStatus();
            }}
          />
        </Modal>
        <Modal
          title={removingMethod ? `Remove ${METHOD_LABELS[removingMethod]}` : undefined}
          opened={Boolean(removingMethod)}
          onClose={() => setRemovingMethod(undefined)}
        >
          {removingMethod && (
            <MfaVerificationForm
              methods={enrolledMethods}
              email={email}
              initialEmailMode={emailOnly}
              onRequestEmailCode={requestEmailChallenge}
              onSubmit={(token) => removeMethod(removingMethod, token)}
            />
          )}
        </Modal>
        <Modal
          title="Add email-based MFA"
          opened={confirmingWithTotp}
          onClose={() => {
            setConfirmingWithTotp(false);
            setEmailCode(undefined);
          }}
        >
          {emailCode && (
            <MfaVerificationForm
              methods={enrolledMethods}
              onRequestEmailCode={requestEmailChallenge}
              onSubmit={(token) => completeEnrollEmail(emailCode, token)}
              buttonText="Verify and enable"
            />
          )}
        </Modal>
        <Modal
          opened={addingTotp}
          onClose={() => {
            setAddingTotp(false);
            setEmailCode(undefined);
          }}
        >
          <MfaForm
            title="Add an authenticator app"
            description="Scan this QR code with your authenticator app, then enter the code it generates."
            buttonText="Enroll"
            qrCodeUrl={qrCodeUrl}
            onSubmit={(fields) => enrollTotp(fields.token)}
          />
        </Modal>
        <Stack>
          <Center py="xs" style={{ flexDirection: 'column' }}>
            <Logo size={32} />
            <Title order={3} py="md" ta="center">
              Multi-factor authentication
            </Title>
          </Center>
          <Stack pb="lg">
            <Text c="dimmed">Enabled methods:</Text>
            <List>
              {enrolledMethods.map((method) => (
                <List.Item key={method}>
                  <Group justify="space-between" wrap="nowrap">
                    <Text>{METHOD_LABELS[method]}</Text>
                    {canRemoveMethods && (
                      <Anchor href="#" c="red" onClick={() => openRemove(method)}>
                        Remove
                      </Anchor>
                    )}
                  </Group>
                </List.Item>
              ))}
            </List>
          </Stack>
          {(canAddEmail || canAddTotp) && (
            <Stack>
              {canAddEmail && (
                <Button variant="default" onClick={enrollEmail}>
                  Add email-based MFA
                </Button>
              )}
              {canAddTotp && (
                <Button variant="default" onClick={enrollEmail}>
                  Add an authenticator app
                </Button>
              )}
            </Stack>
          )}

          {!mfaRequired && (
            <Group>
              <Button color="red" variant="outline" onClick={openDisable} fullWidth>
                Disable MFA
              </Button>
            </Group>
          )}
        </Stack>
      </Document>
    );
  }

  // Not yet enrolled: chooser, email-only, or authenticator (TOTP) enrollment.
  return (
    <Document width={400}>
      {emailEnrollModal}
      <MfaEnrollForm
        allowedMethods={allowedMethods}
        qrCodeUrl={qrCodeUrl}
        onEnrollEmail={enrollEmail}
        onEnrollTotp={enrollTotp}
        totpTitle="Multi Factor Auth Setup"
      />
    </Document>
  );
}
