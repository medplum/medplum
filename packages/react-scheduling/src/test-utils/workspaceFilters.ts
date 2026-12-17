// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { pillRemoveButton } from './asyncAutocomplete';
import { fireEvent, screen, userEvent, within } from './render';

/**
 * Picks an option from one of the two filter typeaheads, as a user does: click the field,
 * wait for the options the empty search brings back, click one.
 *
 * Real timers throughout — the workspace's own fetches settle on them, and the field's
 * debounce is short enough for `findBy` to outwait.
 *
 * @param placeholder - The field's placeholder, which says whether it holds anything yet.
 * @param option - The option's label.
 */
export async function chooseFilter(placeholder: string, option: string | RegExp): Promise<void> {
  await userEvent.click(screen.getByPlaceholderText(placeholder));
  // Scoped to the dropdown, since the calendar's events are titled with the visit type too.
  await userEvent.click(await within(await screen.findByRole('listbox')).findByText(option));
}

/**
 * Takes a filter back to matching everything, the one way there is: the pill's own
 * remove button, which Mantine leaves aria-hidden and out of the tab order. Tracked
 * as an accessibility gap in https://github.com/medplum/medplum/issues/10609.
 *
 * @param name - The value the filter is currently on.
 */
export async function clearFilter(name: string): Promise<void> {
  await userEvent.click(pillRemoveButton(name));
}

/**
 * Moves the Service Facility filter from the one site it holds to another. The pill comes
 * off first: choosing the other site with it still on would add to it.
 *
 * @param from - The site the filter is on.
 * @param to - The site to move it to.
 */
export async function changeFilterSite(from: string, to: string): Promise<void> {
  await clearFilter(from);
  await chooseFilter('Choose a service facility', to);
}

/** Opens the filters pane, which starts closed. */
export function openFilters(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Show Calendar Filters' }));
}
