// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { AppShell, ErrorBoundary, Loading, Logo, useMedplum, useMedplumProfile } from '@medplum/react';
import { IconClockHour4, IconListCheck } from '@tabler/icons-react';
import { Suspense } from 'react';
import type { JSX } from 'react';
import { Route, Routes } from 'react-router';
import { ClockPage } from './pages/ClockPage';
import { LandingPage } from './pages/LandingPage';
import { SignInPage } from './pages/SignInPage';
import { VisitPage } from './pages/VisitPage';
import { VisitsPage } from './pages/VisitsPage';

export function App(): JSX.Element | null {
  const medplum = useMedplum();
  const profile = useMedplumProfile();

  if (medplum.isLoading()) {
    return null;
  }

  return (
    <AppShell
      logo={<Logo size={24} />}
      menus={[
        {
          title: 'Home care',
          links: [
            { icon: <IconClockHour4 />, label: 'Clock in / out', href: '/' },
            { icon: <IconListCheck />, label: 'Visits', href: '/visits' },
          ],
        },
      ]}
    >
      <ErrorBoundary>
        <Suspense fallback={<Loading />}>
          <Routes>
            <Route path="/" element={profile ? <ClockPage /> : <LandingPage />} />
            <Route path="/visits" element={profile ? <VisitsPage /> : <LandingPage />} />
            <Route path="/visits/:id" element={profile ? <VisitPage /> : <LandingPage />} />
            <Route path="/signin" element={<SignInPage />} />
          </Routes>
        </Suspense>
      </ErrorBoundary>
    </AppShell>
  );
}
