// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useDisclosure } from '@mantine/hooks';
import { getReferenceString } from '@medplum/core';
import { useDoseSpotNotifications } from '@medplum/dosespot-react';
import type { SpotlightLinkAction } from '@medplum/react';
import { AppShell, Loading, Logo, useMedplum, useMedplumProfile } from '@medplum/react';
import {
  IconBook2,
  IconCalendarEvent,
  IconClipboardCheck,
  IconMail,
  IconPill,
  IconPrinter,
  IconReceipt,
  IconSettings,
  IconSettingsAutomation,
  IconUserPlus,
  IconUsers,
} from '@tabler/icons-react';
import type { JSX } from 'react';
import { Suspense, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { hasScriptSureIdentifier } from './components/utils';
import { useDoseSpotAccess } from './hooks/useDoseSpotAccess';
import './index.css';
import { ScriptSurePracticeProvider } from './scriptsure/ScriptSurePractice';
import { HIDE_GET_STARTED_SETTING } from './utils/projectSettings';

const SETUP_DISMISSED_KEY = 'medplum-provider-setup-completed';

import { BillingPage } from './pages/billing/BillingPage';
import { EncountersPage } from './pages/encounter/EncountersPage';
import { FaxPage } from './pages/fax/FaxPage';
import { GetStartedPage } from './pages/getstarted/GetStartedPage';
import { DoseSpotFavoritesPage } from './pages/integrations/DoseSpotFavoritesPage';
import { DoseSpotNotificationsPage } from './pages/integrations/DoseSpotNotificationsPage';
import { ScriptSurePage } from './pages/integrations/ScriptSurePage';
import { MessagesPage } from './pages/messages/MessagesPage';
import { CommunicationTab } from './pages/patient/CommunicationTab';
import { CoveragePage } from './pages/patient/CoveragePage';
import { DocumentsPage } from './pages/patient/DocumentsPage';
import { DoseSpotTab } from './pages/patient/DoseSpotTab';
import { EditTab } from './pages/patient/EditTab';
import { ExportTab } from './pages/patient/ExportTab';
import { IntakeFormPage } from './pages/patient/IntakeFormPage';
import { LabsPage } from './pages/patient/LabsPage';
import { MedicationsPage } from './pages/patient/MedicationsPage';
import { PatientPage } from './pages/patient/PatientPage';
import { PatientSearchPage } from './pages/patient/PatientSearchPage';
import { ScriptSureTab } from './pages/patient/ScriptSureTab';
import { TasksTab } from './pages/patient/TasksTab';
import { TimelineTab } from './pages/patient/TimelineTab';
import { RegisterPage } from './pages/RegisterPage';
import { ResourceCreatePage } from './pages/resource/ResourceCreatePage';
import { ResourceDetailPage } from './pages/resource/ResourceDetailPage';
import { ResourceEditPage } from './pages/resource/ResourceEditPage';
import { ResourceHistoryPage } from './pages/resource/ResourceHistoryPage';
import { ResourcePage } from './pages/resource/ResourcePage';
import { ResourceSchedulingPage } from './pages/resource/ResourceSchedulingPage';
import { SchedulePage } from './pages/schedule/SchedulePage';
import { InternalSchedulingConfigWorkspacePage } from './pages/scheduling/InternalSchedulingConfigWorkspacePage';
import { InternalSchedulingWorkspacePage } from './pages/scheduling/InternalSchedulingWorkspacePage';
import { SearchPage } from './pages/SearchPage';
import { AccountSettingsPage } from './pages/settings/AccountSettingsPage';
import {
  BillingOrganizationsSettingsPage,
  BillingPayersSettingsPage,
  BillingPractitionersSettingsPage,
  ChargeItemsSettingsPage,
  FeeSchedulesSettingsPage,
} from './pages/settings/BillingSettingsPages';
import { EligibilitySettingsPage } from './pages/settings/EligibilitySettingsPage';
import { IntegrationsSettingsPage } from './pages/settings/IntegrationsSettingsPage';
import { MembersSettingsPage } from './pages/settings/MembersSettingsPage';
import { PreferencesSettingsPage } from './pages/settings/PreferencesSettingsPage';
import { ProjectSettingsPage } from './pages/settings/ProjectSettingsPage';
import { SecuritySettingsPage } from './pages/settings/SecuritySettingsPage';
import { getSettingsMenus, isSettingsPath, SETTINGS_PATH } from './pages/settings/settingsMenus';
import { VisitServiceTypesSettingsPage } from './pages/settings/VisitServiceTypesSettingsPage';
import { SignInPage } from './pages/SignInPage';
import { SmartHealthLinkImportModal } from './pages/smart/SmartHealthLinkImportModal';
import { SmartHealthLinkImportPage } from './pages/smart/SmartHealthLinkImportPage';
import { SmartLogo } from './pages/smart/SmartLogo';
import { SpacesPage } from './pages/spaces/SpacesPage';
import { TasksPage } from './pages/tasks/TasksPage';

export function App(): JSX.Element | null {
  const medplum = useMedplum();
  const profile = useMedplumProfile();
  const doseSpotCount = useDoseSpotNotifications();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const project = medplum.getProject();
  const setupDisabledByProject =
    project?.setting?.find((s) => s.name === HIDE_GET_STARTED_SETTING)?.valueBoolean === true;
  const [setupDismissedByUser, setSetupDismissedByUser] = useState(
    () => localStorage.getItem(SETUP_DISMISSED_KEY) === 'true'
  );
  const setupDismissed = setupDisabledByProject || setupDismissedByUser;
  const { hasAccess: hasDoseSpot } = useDoseSpotAccess();
  const membership = medplum.getProjectMembership();
  const hasScriptSure = hasScriptSureIdentifier(membership);
  const hasBilling = project?.features?.includes('billing') ?? false;

  const [shlOpened, shlHandlers] = useDisclosure(false);

  const inSettings = isSettingsPath(location.pathname);
  const [appReturnHref, setAppReturnHref] = useState('/');
  const currentHref = location.pathname + location.search;
  if (!inSettings && appReturnHref !== currentHref) {
    setAppReturnHref(currentHref);
  }
  const settingsMenus = profile && inSettings ? getSettingsMenus({ returnHref: appReturnHref, hasBilling }) : undefined;

  const handleDismissSetup = (): void => {
    localStorage.setItem(SETUP_DISMISSED_KEY, 'true');
    setSetupDismissedByUser(true);
  };

  // Actions with an `href` point at a `/new` route; the destination page opens its own modal from
  // the URL. `href` both routes the click and makes them real links, so they can be opened in a new
  // tab. Actions without one open a modal in place via `onClick`.
  const spotlightActions: SpotlightLinkAction[] = [
    {
      id: 'action-import-shl',
      label: 'Import from SMART Health Link or Card',
      leftSection: <SmartLogo size={16} color="var(--mantine-color-dimmed)" />,
      onClick: shlHandlers.open,
    },
    {
      id: 'action-new-patient-intake',
      href: '/onboarding',
      label: 'New Patient Intake',
      leftSection: <IconUserPlus size={16} color="var(--mantine-color-dimmed)" />,
    },
    {
      id: 'action-new-message',
      href: '/Communication/new',
      label: 'New Message',
      leftSection: <IconMail size={16} color="var(--mantine-color-dimmed)" />,
    },
    {
      id: 'action-new-task',
      href: '/Task/new',
      label: 'New Task',
      leftSection: <IconClipboardCheck size={16} color="var(--mantine-color-dimmed)" />,
    },
    {
      id: 'action-send-fax',
      href: '/Fax/Communication/new',
      label: 'Send a Fax',
      leftSection: <IconPrinter size={16} color="var(--mantine-color-dimmed)" />,
    },
  ];

  if (medplum.isLoading()) {
    return null;
  }

  const appShellContent = (
    <AppShell
      logo={inSettings ? null : <Logo size={24} />}
      pathname={location.pathname}
      searchParams={searchParams}
      layoutVersion="v2"
      showLayoutVersionToggle={false}
      menuItems={[
        { label: 'Settings', icon: IconSettings, onClick: () => navigate(SETTINGS_PATH)?.catch(console.error) },
      ]}
      navbarSearchHidden={inSettings}
      menus={
        settingsMenus ??
        (profile
          ? [
              {
                links: [
                  { icon: <IconBook2 />, label: 'Spaces', href: '/Spaces/Communication' },
                  {
                    icon: <IconUsers />,
                    label: 'Patients',
                    href: '/Patient?_count=20&_fields=name,email,gender&_sort=-_lastUpdated',
                  },
                  { icon: <IconCalendarEvent />, label: 'Schedule', href: `/Calendar/Schedule` },
                  {
                    icon: <IconMail />,
                    label: 'Messages',
                    href: `/Communication?status=in-progress`,
                    notificationCount: {
                      resourceType: 'Communication',
                      countCriteria:
                        'status=in-progress&_has:Communication:part-of:_id:not=null&identifier:not=ai-message-topic&_summary=count',
                      subscriptionCriteria: `Communication?status=in-progress&_has:Communication:part-of:_id:not=null&identifier:not=ai-message-topic`,
                    },
                  },
                  {
                    icon: <IconClipboardCheck />,
                    label: 'Tasks',
                    href: `/Task?owner=${getReferenceString(profile)}&_sort=-_lastUpdated&status=requested,ready,received,accepted,in-progress,draft`,
                    notificationCount: {
                      resourceType: 'Task',
                      countCriteria: `owner=${getReferenceString(profile)}&status=requested,ready,received,accepted,in-progress,draft&_summary=count`,
                      subscriptionCriteria: `Task?owner=${getReferenceString(profile)}&status=requested,ready,received,accepted,in-progress,draft`,
                    },
                  },
                  { icon: <IconPrinter />, label: 'Faxes', href: '/Fax/Communication' },
                  ...(hasBilling ? [{ icon: <IconReceipt />, label: 'Billing', href: '/Billing/Claims' }] : []),
                ],
              },
              {
                title: 'Quick Links',
                links: [
                  ...(!setupDismissed
                    ? [
                        {
                          icon: <IconSettingsAutomation />,
                          label: 'Get Started',
                          href: '/getstarted',
                          onDismiss: handleDismissSetup,
                        },
                      ]
                    : []),
                  { icon: <IconUserPlus />, label: 'New Patient', href: '/onboarding' },
                  ...(hasDoseSpot
                    ? [
                        {
                          icon: <IconPill />,
                          label: 'DoseSpot',
                          href: '/dosespot',
                          alert: true,
                          count: doseSpotCount ?? 0,
                        },
                      ]
                    : []),
                  ...(hasScriptSure
                    ? [
                        {
                          icon: <IconPill />,
                          label: 'ScriptSure',
                          href: '/scriptsure',
                        },
                      ]
                    : []),
                ],
              },
            ]
          : undefined)
      }
      resourceTypeSearchDisabled={true}
      spotlightPatientsOnly={true}
      spotlightActions={spotlightActions}
    >
      <Suspense fallback={<Loading />}>
        <Routes>
          {profile ? (
            <>
              <Route path="/getstarted" element={<GetStartedPage />} />
              <Route path="/Spaces/Communication" element={<SpacesPage />}>
                <Route index element={<SpacesPage />} />
                <Route path=":topicId" element={<SpacesPage />} />
              </Route>
              <Route
                path="/"
                element={
                  <Navigate
                    to={
                      setupDismissed
                        ? '/Patient?_count=20&_fields=name,email,gender&_sort=-_lastUpdated'
                        : '/getstarted'
                    }
                    replace
                  />
                }
              />
              <Route path="/Patient/new" element={<ResourceCreatePage />} />
              <Route path="/Patient/:patientId" element={<PatientPage />}>
                <Route path="Encounter" element={<EncountersPage />} />
                <Route path="Encounter/:encounterId/Task?/:taskId?" element={<EncountersPage />} />
                <Route path="edit" element={<EditTab />} />
                <Route path="Communication" element={<CommunicationTab />} />
                <Route path="Communication/:messageId" element={<CommunicationTab />} />
                <Route path="Task" element={<TasksTab />} />
                <Route path="Task/new" element={<TasksTab />} />
                <Route path="Task/:taskId" element={<TasksTab />} />
                <Route path="Task/:taskId/new" element={<TasksTab />} />
                {hasDoseSpot && <Route path="dosespot" element={<DoseSpotTab />} />}
                {hasScriptSure && <Route path="scriptsure" element={<ScriptSureTab />} />}
                <Route path="timeline" element={<TimelineTab />} />
                <Route path="export" element={<ExportTab />} />
                <Route path="ServiceRequest" element={<LabsPage tab="open" />} />
                <Route path="ServiceRequest/:serviceRequestId" element={<LabsPage tab="open" />} />
                <Route path="DiagnosticReport" element={<LabsPage tab="completed" />} />
                <Route path="DiagnosticReport/:diagnosticReportId" element={<LabsPage tab="completed" />} />
                <Route path="MedicationRequest" element={<MedicationsPage />} />
                <Route path="MedicationRequest/:medicationRequestId" element={<MedicationsPage />} />
                <Route path="DocumentReference" element={<DocumentsPage />} />
                <Route path="DocumentReference/:documentId" element={<DocumentsPage />} />
                <Route path=":resourceType" element={<PatientSearchPage />} />
                <Route path="Coverage" element={<CoveragePage />} />
                <Route path="Coverage/:coverageId" element={<CoveragePage />} />
                <Route path="Coverage/:coverageId/CoverageEligibilityRequest/:requestId" element={<CoveragePage />} />
                <Route path=":resourceType/new" element={<ResourceCreatePage />} />
                <Route path=":resourceType/:id" element={<ResourcePage />}>
                  <Route path="" element={<ResourceDetailPage />} />
                  <Route path="edit" element={<ResourceEditPage />} />
                  <Route path="history" element={<ResourceHistoryPage />} />
                </Route>
                <Route path="" element={<TimelineTab />} />
              </Route>
              <Route path="/Communication" element={<MessagesPage />}>
                <Route index element={<MessagesPage />} />
                <Route path="new" element={<MessagesPage />} />
                <Route path=":messageId" element={<MessagesPage />} />
                <Route path=":messageId/new" element={<MessagesPage />} />
              </Route>
              <Route path="/Task" element={<TasksPage />} />
              <Route path="/Task/new" element={<TasksPage />} />
              <Route path="/Task/:taskId" element={<TasksPage />} />
              <Route path="/Task/:taskId/new" element={<TasksPage />} />
              <Route path="/Fax/Communication" element={<FaxPage />} />
              <Route path="/Fax/Communication/new" element={<FaxPage />} />
              <Route path="/Fax/Communication/:faxId" element={<FaxPage />} />
              <Route path="/Fax/Communication/:faxId/new" element={<FaxPage />} />
              <Route path="/onboarding" element={<IntakeFormPage />} />
              <Route path="/Calendar/Schedule" element={<SchedulePage />} />
              <Route path="/Calendar/Schedule/:id" element={<SchedulePage />} />
              <Route path="/Calendar/Schedule/:id/settings" element={<ScheduleSettingsRedirect />} />
              {/* Internal-only test harness for `SchedulingWorkspace` — intentionally not in `menus` above */}
              <Route path="/internal-scheduling-workspace" element={<InternalSchedulingWorkspacePage />} />
              {/* Internal-only test harness for `SchedulingConfigWorkspace` — intentionally not in `menus` above */}
              <Route path="/internal-scheduling-config" element={<InternalSchedulingConfigWorkspacePage />} />
              <Route path="/signin" element={<SignInPage />} />
              <Route path="/register" element={<RegisterPage />} />
              {hasDoseSpot && <Route path="/dosespot" element={<DoseSpotNotificationsPage />} />}
              {hasScriptSure && <Route path="/scriptsure" element={<ScriptSurePage />} />}
              <Route path="/integrations" element={<Navigate to={`${SETTINGS_PATH}/integrations`} replace />} />
              {/* Must precede the /:resourceType catch-alls below */}
              <Route path={SETTINGS_PATH}>
                <Route index element={<Navigate to="account" replace />} />
                <Route path="account" element={<AccountSettingsPage />} />
                <Route path="preferences" element={<PreferencesSettingsPage />} />
                <Route path="security" element={<SecuritySettingsPage />} />
                <Route path="project" element={<ProjectSettingsPage />} />
                <Route path="members" element={<MembersSettingsPage />} />
                <Route path="integrations" element={<IntegrationsSettingsPage />} />
                <Route
                  path="billing"
                  element={<Navigate to={hasBilling ? 'organizations' : 'charge-items'} replace />}
                />
                {hasBilling && (
                  <>
                    <Route path="billing/organizations" element={<BillingOrganizationsSettingsPage />} />
                    <Route path="billing/practitioners" element={<BillingPractitionersSettingsPage />} />
                    <Route path="billing/payers" element={<BillingPayersSettingsPage />} />
                    <Route path="billing/eligibility" element={<EligibilitySettingsPage />} />
                  </>
                )}
                <Route path="billing/charge-items" element={<ChargeItemsSettingsPage />} />
                <Route path="billing/fee-schedules" element={<FeeSchedulesSettingsPage />} />
                <Route path="schedule/visit-service-types" element={<VisitServiceTypesSettingsPage />} />
                <Route path="*" element={<Navigate to={`${SETTINGS_PATH}/account`} replace />} />
              </Route>
              {hasBilling && <Route path="/Billing/*" element={<BillingPage />} />}
              <Route path="/smart-health-link" element={<SmartHealthLinkImportPage />} />
              <Route path="/:resourceType" element={<SearchPage />} />
              <Route path="/:resourceType/new" element={<ResourceCreatePage />} />
              <Route path="/:resourceType/:id" element={<ResourcePage />}>
                <Route path="" element={<ResourceDetailPage />} />
                <Route path="details" element={<ResourceDetailPage />} />
                <Route path="edit" element={<ResourceEditPage />} />
                <Route path="history" element={<ResourceHistoryPage />} />
                <Route path="scheduling" element={<ResourceSchedulingPage />} />
              </Route>
              {hasDoseSpot && <Route path="/integrations/dosespot" element={<DoseSpotFavoritesPage />} />}
            </>
          ) : (
            <>
              <Route path="/signin" element={<SignInPage />} />
              <Route path="/register" element={<RegisterPage />} />
              <Route path="*" element={<Navigate to="/signin" replace />} />
            </>
          )}
        </Routes>
      </Suspense>
    </AppShell>
  );

  const content = (
    <>
      {appShellContent}
      <SmartHealthLinkImportModal opened={shlOpened} onClose={shlHandlers.close} />
    </>
  );

  return hasScriptSure ? <ScriptSurePracticeProvider>{content}</ScriptSurePracticeProvider> : content;
}

/**
 * The per-calendar settings page moved into settings; keep old links working.
 * @returns A redirect to the calendar's visit service types settings.
 */
function ScheduleSettingsRedirect(): JSX.Element {
  const { id } = useParams<{ id: string }>();
  return <Navigate to={`${SETTINGS_PATH}/schedule/visit-service-types?schedule=${id}`} replace />;
}
