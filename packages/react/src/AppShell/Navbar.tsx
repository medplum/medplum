// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  Box,
  Divider,
  AppShell as MantineAppShell,
  Menu,
  ScrollArea,
  Stack,
  Text,
  Tooltip,
  UnstyledButton,
} from '@mantine/core';
import { spotlight } from '@mantine/spotlight';
import { formatHumanName } from '@medplum/core';
import type { ResourceType } from '@medplum/fhirtypes';
import { useMedplum, useMedplumNavigate, useMedplumProfile, useNotificationCount } from '@medplum/react-hooks';
import { IconBookmark, IconCirclePlus, IconLayoutSidebar, IconSearch, IconX } from '@tabler/icons-react';
import type { JSX, MouseEvent, MouseEventHandler, ReactNode, SyntheticEvent } from 'react';
import { Fragment, useState } from 'react';
import { BookmarkDialog } from '../BookmarkDialog/BookmarkDialog';
import { MedplumLink } from '../MedplumLink/MedplumLink';
import { ResourceAvatar } from '../ResourceAvatar/ResourceAvatar';
import { ResourceTypeInput } from '../ResourceTypeInput/ResourceTypeInput';
import type { AppShellMenuItem } from './HeaderDropdown';
import { HeaderDropdown } from './HeaderDropdown';
import headerDropdownClasses from './HeaderDropdown.module.css';
import classes from './Navbar.module.css';
import type { SpotlightLinkAction } from './Spotlight';
import { Spotlight } from './Spotlight';
import { userMenuMiddlewares } from './userMenuMiddlewares';

export interface NavbarLink {
  readonly icon?: JSX.Element;
  readonly label?: string;
  readonly href: string;
  /** Static count to display. Ignored if notificationCount is provided. */
  readonly count?: number;
  /** If true, shows red alert styling (red dot on collapsed icon, red count text when expanded). */
  readonly alert?: boolean;
  /** Live subscription-based count. Overrides static `count` when provided. */
  readonly notificationCount?: {
    readonly resourceType: ResourceType;
    readonly countCriteria: string;
    readonly subscriptionCriteria: string;
  };
  /** Callback fired when the dismiss button is clicked. When provided, a dismiss (X) button appears on hover. */
  readonly onDismiss?: () => void;
}

export interface NavbarMenu {
  readonly title?: string;
  readonly links?: NavbarLink[];
}

export interface NavbarProps {
  readonly pathname?: string;
  readonly searchParams?: URLSearchParams;
  readonly logo?: ReactNode;
  readonly menus?: NavbarMenu[];
  readonly navbarToggle: () => void;
  readonly closeNavbar: () => void;
  readonly spotlightEnabled?: boolean;
  readonly searchHidden?: boolean;
  readonly patientsOnly?: boolean;
  readonly spotlightActions?: SpotlightLinkAction[];
  readonly userMenuEnabled?: boolean;
  readonly displayAddBookmark?: boolean;
  readonly resourceTypeSearchDisabled?: boolean;
  readonly opened?: boolean;
  readonly version?: string;
  readonly showLayoutVersionToggle?: boolean;
  readonly menuItems?: AppShellMenuItem[];
  readonly header?: ReactNode;
}

export function Navbar(props: NavbarProps): JSX.Element {
  const medplum = useMedplum();
  const navigate = useMedplumNavigate();
  const profile = useMedplumProfile();
  const activeLink = getActiveLink(props.pathname, props.searchParams, props.menus);
  const [userMenuOpened, setUserMenuOpened] = useState(false);
  const [bookmarkDialogVisible, setBookmarkDialogVisible] = useState(false);
  const projectDisplay = medplum.getProject()?.name ?? medplum.getActiveLogin()?.project.display;

  function onLinkClick(e: SyntheticEvent, to: string): void {
    e.stopPropagation();
    e.preventDefault();
    navigate(to);
    if (window.innerWidth < 768) {
      props.closeNavbar();
    }
  }

  function navigateResourceType(resourceType: string | undefined): void {
    if (resourceType) {
      navigate(`/${resourceType}`);
    }
  }

  const opened = props.opened ?? true;

  return (
    <>
      <MantineAppShell.Navbar id="navbar" className={classes.navbar}>
        {props.header && (
          <MantineAppShell.Section data-opened={opened || undefined}>{props.header}</MantineAppShell.Section>
        )}
        {props.logo && !props.header && (
          <MantineAppShell.Section px="xs" pt="xs" pb="4px">
            <UnstyledButton
              className={classes.logoButton}
              onClick={props.navbarToggle}
              aria-expanded={opened}
              aria-controls="navbar"
              aria-label="Medplum Logo"
            >
              {props.logo}
            </UnstyledButton>
          </MantineAppShell.Section>
        )}
        <ScrollArea px="xs" pb="xs" pt={props.logo ? 'sm' : 'xs'} h="100%">
          <MantineAppShell.Section grow>
            {props.spotlightEnabled && !props.searchHidden && (
              <Box mb={2}>
                <Tooltip label="Search" position="right" transitionProps={{ duration: 0 }} disabled={opened}>
                  <UnstyledButton className={classes.link} onClick={() => spotlight.open()} aria-label="Search">
                    <IconSearch size="1.2rem" />
                    <span className={classes.linkLabel} data-opened={opened || undefined}>
                      Search
                    </span>
                  </UnstyledButton>
                </Tooltip>
              </Box>
            )}
            {props.spotlightEnabled && (
              <Spotlight patientsOnly={props.patientsOnly} staticActions={props.spotlightActions} />
            )}
            {!props.resourceTypeSearchDisabled && (
              <MantineAppShell.Section mb="sm">
                <ResourceTypeInput
                  key={window.location.pathname}
                  name="resourceType"
                  placeholder="Resource Type"
                  maxValues={0}
                  onChange={(newValue) => navigateResourceType(newValue)}
                />
              </MantineAppShell.Section>
            )}
            {props.menus?.map((menu, index) => (
              <Fragment key={`menu-${menu.title ?? index}`}>
                {menu.title && (
                  <Text className={classes.menuTitle} data-opened={opened || undefined}>
                    {menu.title}
                  </Text>
                )}
                <Stack gap="2">
                  {menu.links?.map((link) =>
                    link.notificationCount ? (
                      <NavbarLinkWithSubscription
                        key={link.href}
                        to={link.href}
                        active={link.href === activeLink?.href}
                        onClick={(e) => onLinkClick(e, link.href)}
                        icon={link.icon}
                        label={link.label ?? ''}
                        opened={opened}
                        alert={link.alert}
                        notificationCount={link.notificationCount}
                        onDismiss={link.onDismiss}
                      />
                    ) : (
                      <NavbarLinkContent
                        key={link.href}
                        to={link.href}
                        active={link.href === activeLink?.href}
                        onClick={(e) => onLinkClick(e, link.href)}
                        icon={link.icon}
                        label={link.label ?? ''}
                        opened={opened}
                        alert={link.alert}
                        count={link.count}
                        onDismiss={link.onDismiss}
                      />
                    )
                  )}
                </Stack>
              </Fragment>
            ))}
            {props.displayAddBookmark && (
              <Tooltip label="Add Bookmark" position="right" transitionProps={{ duration: 0 }} disabled={opened}>
                <UnstyledButton
                  className={`${classes.link} ${classes.addBookmarkLink}`}
                  onClick={() => setBookmarkDialogVisible(true)}
                >
                  <IconCirclePlus />
                  <span className={classes.linkLabel} data-opened={opened || undefined}>
                    Add Bookmark
                  </span>
                </UnstyledButton>
              </Tooltip>
            )}
          </MantineAppShell.Section>
        </ScrollArea>
        {props.userMenuEnabled && (
          <MantineAppShell.Section px="xs" py="xs">
            <Tooltip
              label={opened ? 'Close Sidebar' : 'Open Sidebar'}
              position="right"
              transitionProps={{ duration: 0 }}
            >
              <UnstyledButton
                className={classes.toggleButton}
                data-opened={opened || undefined}
                aria-label={opened ? 'Close Sidebar' : 'Open Sidebar'}
                onClick={props.navbarToggle}
                aria-expanded={opened}
                aria-controls="navbar"
              >
                <IconLayoutSidebar />
              </UnstyledButton>
            </Tooltip>
            <Divider my="xs" className={classes.divider} />
            <Menu
              width={260}
              shadow="md"
              radius="md"
              position="top-start"
              middlewares={userMenuMiddlewares}
              transitionProps={{ transition: 'fade-up' }}
              opened={userMenuOpened}
              onClose={() => setUserMenuOpened(false)}
            >
              <Menu.Target>
                <UnstyledButton
                  className={`${classes.link} ${classes.userLink}`}
                  pl="7"
                  aria-label="User menu"
                  data-active={userMenuOpened || undefined}
                  onClick={() => setUserMenuOpened((o) => !o)}
                  bd="1px 0 0 0 solid var(--mantine-color-gray-200)"
                >
                  <ResourceAvatar value={profile} radius="xl" size={24} />
                  <span className={classes.userLinkLabel} data-opened={opened || undefined}>
                    <Text span inherit truncate>
                      {formatHumanName(profile?.name?.[0])}
                    </Text>
                    {projectDisplay && (
                      <Text span inherit fz="xs" c="dimmed" truncate title={projectDisplay}>
                        {projectDisplay}
                      </Text>
                    )}
                  </span>
                </UnstyledButton>
              </Menu.Target>
              <Menu.Dropdown className={headerDropdownClasses.dropdown}>
                <HeaderDropdown
                  version={props.version}
                  showLayoutVersionToggle={props.showLayoutVersionToggle}
                  menuItems={props.menuItems}
                />
              </Menu.Dropdown>
            </Menu>
          </MantineAppShell.Section>
        )}
      </MantineAppShell.Navbar>
      {props.pathname && props.searchParams && (
        <BookmarkDialog
          pathname={props.pathname}
          searchParams={props.searchParams}
          visible={bookmarkDialogVisible}
          onOk={() => setBookmarkDialogVisible(false)}
          onCancel={() => setBookmarkDialogVisible(false)}
        />
      )}
    </>
  );
}

interface NavbarLinkContentProps {
  readonly to: string;
  readonly active: boolean;
  readonly onClick: MouseEventHandler;
  readonly icon?: JSX.Element;
  readonly label: string;
  readonly opened?: boolean;
  readonly count?: number;
  readonly alert?: boolean;
  readonly onDismiss?: () => void;
}

function NavbarLinkContent(props: NavbarLinkContentProps): JSX.Element {
  const { to, icon, label, onClick, active, count, alert, opened, onDismiss } = props;
  const showCount = count !== undefined && count > 0;

  const iconElement = icon ?? <IconBookmark />;
  const showDot = showCount && alert && !opened;

  function handleDismiss(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    onDismiss?.();
  }

  return (
    <Tooltip label={label} position="right" transitionProps={{ duration: 0 }} disabled={opened}>
      <MedplumLink to={to} onClick={onClick} className={classes.link} data-active={active || undefined}>
        <span className={classes.iconWrapper}>
          {iconElement}
          {showDot && <span className={classes.alertDot} />}
        </span>
        <span className={classes.linkLabel} data-opened={opened || undefined}>
          {label}
        </span>
        {showCount && (
          <span className={classes.linkCount} data-opened={opened || undefined} data-alert={alert || undefined}>
            {count.toLocaleString()}
          </span>
        )}
        {onDismiss && opened && (
          <Tooltip label="Dismiss" openDelay={500}>
            <UnstyledButton aria-label="Dismiss" className={classes.dismissButton} onClick={handleDismiss}>
              <IconX size={14} />
            </UnstyledButton>
          </Tooltip>
        )}
      </MedplumLink>
    </Tooltip>
  );
}

interface NavbarLinkWithSubscriptionProps {
  readonly to: string;
  readonly active: boolean;
  readonly onClick: MouseEventHandler;
  readonly icon?: JSX.Element;
  readonly label: string;
  readonly opened?: boolean;
  readonly alert?: boolean;
  readonly notificationCount: {
    readonly resourceType: ResourceType;
    readonly countCriteria: string;
    readonly subscriptionCriteria: string;
  };
  readonly onDismiss?: () => void;
}

function NavbarLinkWithSubscription(props: NavbarLinkWithSubscriptionProps): JSX.Element {
  const count = useNotificationCount(props.notificationCount);
  return (
    <NavbarLinkContent
      to={props.to}
      active={props.active}
      onClick={props.onClick}
      icon={props.icon}
      label={props.label}
      opened={props.opened}
      alert={props.alert}
      count={count}
      onDismiss={props.onDismiss}
    />
  );
}

/**
 * Returns the best "active" link for the menu.
 * A link is a candidate when its pathname is the current pathname or a parent of it,
 * so a section stays active on its detail pages (e.g. "/Task" on "/Task/123").
 * The deepest pathname wins. Between links on the same pathname, search params break the tie,
 * so separate links can still be distinguished by their search filters.
 * The first link in menu order wins any remaining tie.
 * @param currentPathname - The web browser current pathname.
 * @param currentSearchParams - The web browser current search parameters.
 * @param menus - Collection of navbar menus and links.
 * @returns The active link if one is found.
 */
function getActiveLink(
  currentPathname: string | undefined,
  currentSearchParams: URLSearchParams | undefined,
  menus: NavbarMenu[] | undefined
): NavbarLink | undefined {
  if (!currentPathname || !currentSearchParams || !menus) {
    return undefined;
  }

  let bestLink = undefined;
  let bestScore: LinkScore | undefined = undefined;

  for (const menu of menus) {
    if (menu.links) {
      for (const link of menu.links) {
        const score = getLinkScore(currentPathname, currentSearchParams, link.href);
        if (score && (!bestScore || compareLinkScores(score, bestScore) > 0)) {
          bestScore = score;
          bestLink = link;
        }
      }
    }
  }

  return bestLink;
}

interface LinkScore {
  /** Length of the link pathname; longer means a deeper, more specific match. */
  readonly pathLength: number;
  readonly paramsMatch: boolean;
  readonly matchedParams: number;
}

const ignoredParams = ['_count', '_offset'];

/**
 * Scores a link against the current location.
 * Ignores pagination parameters "_count" and "_offset".
 * @param currentPathname - The web browser current pathname.
 * @param currentSearchParams - The web browser current search parameters.
 * @param linkHref - A candidate link href.
 * @returns The link score, or undefined if the link does not match.
 */
function getLinkScore(
  currentPathname: string,
  currentSearchParams: URLSearchParams,
  linkHref: string
): LinkScore | undefined {
  const linkUrl = new URL(linkHref, 'https://example.com');
  const linkPathname = linkUrl.pathname;
  const pathPrefix = linkPathname.endsWith('/') ? linkPathname : linkPathname + '/';
  const isParentPath = linkPathname !== '/' && currentPathname.startsWith(pathPrefix);
  if (currentPathname !== linkPathname && !isParentPath) {
    return undefined;
  }

  let paramsMatch = true;
  for (const [key, value] of linkUrl.searchParams.entries()) {
    if (!ignoredParams.includes(key) && currentSearchParams.get(key) !== value) {
      paramsMatch = false;
    }
  }

  let matchedParams = 0;
  for (const [key, value] of currentSearchParams.entries()) {
    if (!ignoredParams.includes(key) && linkUrl.searchParams.get(key) === value) {
      matchedParams++;
    }
  }

  return { pathLength: linkPathname.length, paramsMatch, matchedParams };
}

function compareLinkScores(a: LinkScore, b: LinkScore): number {
  return (
    a.pathLength - b.pathLength || Number(a.paramsMatch) - Number(b.paramsMatch) || a.matchedParams - b.matchedParams
  );
}
