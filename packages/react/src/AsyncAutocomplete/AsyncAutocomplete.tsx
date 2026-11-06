// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ComboboxItem, ComboboxProps } from '@mantine/core';
import { Combobox, Group, Loader, Pill, PillsInput, ScrollAreaAutosize, useCombobox } from '@mantine/core';
import { showNotification } from '@mantine/notifications';
import { normalizeErrorString } from '@medplum/core';
import { IconCheck } from '@tabler/icons-react';
import type { JSX, KeyboardEvent, ReactNode, SyntheticEvent } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { killEvent } from '../utils/dom';
import { AsyncAutocompleteTestIds } from './AsyncAutocomplete.utils';

export interface AsyncAutocompleteOption<T> extends ComboboxItem {
  readonly active?: boolean;
  readonly resource: T;
}

export interface AsyncAutocompleteProps<T> extends Omit<
  ComboboxProps,
  'data' | 'defaultValue' | 'loadOptions' | 'onChange' | 'onCreate' | 'searchable'
> {
  readonly name?: string;
  readonly label?: ReactNode;
  /**
   * Names the field for assistive technology, for use instead of a visible `label` (don't pass both). The name
   * goes on the search box and on a group around the whole field, which keeps the selected values (and, at
   * `maxValues`, the clear button) named while the search box is hidden (disabled or at `maxValues`).
   */
  readonly 'aria-label'?: string;
  readonly description?: ReactNode;
  readonly error?: ReactNode;
  readonly defaultValue?: T | T[];
  /**
   * The selected items. Passing this (`null` or `[]` for none) makes the component controlled: user
   * edits only call `onChange`. Changing it to `undefined` makes the component uncontrolled, keeping the
   * last selection, as a native `<input>` does. Don't pass it with `maxValues={0}`.
   */
  readonly value?: T | readonly T[] | null;
  readonly toOption: (item: T) => AsyncAutocompleteOption<T>;
  readonly loadOptions: (input: string, signal: AbortSignal) => Promise<T[]>;
  readonly itemComponent?: (props: AsyncAutocompleteOption<T>) => JSX.Element | ReactNode;
  readonly pillComponent?: (props: {
    item: AsyncAutocompleteOption<T>;
    disabled?: boolean;
    onRemove: () => void;
  }) => JSX.Element;
  readonly emptyComponent?: (props: { search: string }) => JSX.Element | ReactNode;
  readonly onChange: (item: T[]) => void;
  readonly onCreate?: (input: string) => T;
  readonly creatable?: boolean;
  readonly clearable?: boolean;
  readonly required?: boolean;
  readonly withAsterisk?: boolean;
  readonly className?: string;
  readonly placeholder?: string;
  readonly leftSection?: ReactNode;
  readonly maxValues?: number;
  readonly optionsDropdownMaxHeight?: number;
  readonly minInputLength?: number; // minimum number of input characters required before executing loadOptions
  /** Shows a loader in place of the clear button, as while a search runs. */
  readonly loading?: boolean;
}

export function AsyncAutocomplete<T>(props: AsyncAutocompleteProps<T>): JSX.Element {
  const { defaultValue, value, onChange, maxValues, ...rest } = props;
  const controlledItems = useMemo(() => (value === undefined ? undefined : toItems(value)), [value]);
  const [uncontrolledItems, setUncontrolledItems] = useState(() => toItems(defaultValue));
  const [prevControlledItems, setPrevControlledItems] = useState(controlledItems);
  if (controlledItems !== prevControlledItems) {
    setPrevControlledItems(controlledItems);
    if (controlledItems === undefined) {
      setUncontrolledItems(prevControlledItems ?? []);
    }
  }
  useWarnOnModeSwitch(value !== undefined, rest.name);
  const handleChange = useCallback(
    (newItems: T[]): void => {
      if (controlledItems === undefined) {
        // maxValues={0} reports each selection without keeping it
        setUncontrolledItems(maxValues === 0 ? [] : newItems);
      }
      onChange(newItems);
    },
    [controlledItems, maxValues, onChange]
  );

  return (
    <AsyncAutocompleteControlled<T>
      {...rest}
      value={controlledItems ?? uncontrolledItems}
      onChange={handleChange}
      maxValues={maxValues}
    />
  );
}

export interface AsyncAutocompleteControlledProps<T> extends Omit<AsyncAutocompleteProps<T>, 'defaultValue' | 'value'> {
  readonly value: readonly T[];
}

/**
 * For inputs that hold their own uncontrolled selection. Not exported from the package.
 * @param props - The autocomplete props, with the selection always given as `value`.
 * @returns The autocomplete element.
 */
export function AsyncAutocompleteControlled<T>(props: AsyncAutocompleteControlledProps<T>): JSX.Element {
  const combobox = useCombobox({
    onDropdownClose: () => combobox.resetSelectedOption(),
    onDropdownOpen: () => combobox.updateSelectedOptionIndex('active'),
  });
  const {
    name,
    label,
    'aria-label': ariaLabel,
    description,
    error,
    value,
    toOption,
    loadOptions,
    itemComponent,
    pillComponent,
    emptyComponent,
    onChange,
    onCreate,
    creatable,
    clearable,
    required,
    withAsterisk,
    placeholder,
    leftSection,
    maxValues,
    optionsDropdownMaxHeight = 320,
    minInputLength = 0,
    loading,
    ...rest
  } = props;
  const disabled = rest.disabled; // leave in rest so it also propagates to ComboBox
  const selected = useMemo(() => value.map(toOption), [value, toOption]);
  const [search, setSearch] = useState('');
  const [timer, setTimer] = useState<number>();
  const [abortController, setAbortController] = useState<AbortController>();
  const [options, setOptions] = useState<AsyncAutocompleteOption<T>[]>([]);

  // The search input is hidden at the cap, which `value` can also reach. Clear the search so stale
  // text and options don't linger with no input left to dismiss them.
  const capReached = !!maxValues && selected.length >= maxValues;
  const [prevCapReached, setPrevCapReached] = useState(capReached);
  if (capReached !== prevCapReached) {
    setPrevCapReached(capReached);
    if (capReached) {
      setSearch('');
      setOptions([]);
    }
  }
  const ItemComponent = itemComponent ?? DefaultItemComponent;
  const PillComponent = pillComponent ?? DefaultPillComponent;
  const EmptyComponent = emptyComponent ?? DefaultEmptyComponent;

  const searchRef = useRef(search);
  const lastLoadOptionsRef = useRef<AsyncAutocompleteProps<T>['loadOptions']>(undefined);
  const lastValueRef = useRef<string>(undefined);
  const timerRef = useRef<number>(timer);
  const abortControllerRef = useRef<AbortController>(abortController);
  const autoSubmitRef = useRef<boolean>(false);
  const selectedRef = useRef(selected);
  const capReachedRef = useRef(capReached);
  useLayoutEffect(() => {
    searchRef.current = search;
    timerRef.current = timer;
    abortControllerRef.current = abortController;
    selectedRef.current = selected;
    capReachedRef.current = capReached;
  });

  useEffect(() => {
    if (capReached) {
      // The cap cleared the options, so the same search text has to load again.
      lastValueRef.current = undefined;
      combobox.closeDropdown();
    }
  }, [capReached, combobox]);

  const handleValueAdd = useCallback(
    (item: AsyncAutocompleteOption<T>): void => {
      const selected = selectedRef.current;
      if (selected.some((v) => v.value === item.value)) {
        return;
      }

      // when maxValues is 0, still fire the onChange when an item is selected
      if (maxValues === 0) {
        onChange([item.resource]);
        return;
      }

      const newSelected = [...selected, item];

      if (maxValues !== undefined) {
        while (newSelected.length > maxValues) {
          // Remove from the front
          newSelected.shift();
        }
      }

      onChange(newSelected.map((v) => v.resource));
    },
    [maxValues, onChange]
  );

  const handleTimer = useCallback((): void => {
    setTimer(undefined);

    // A search still pending when the cap hid the input is dropped, auto-submit included.
    if (capReachedRef.current) {
      autoSubmitRef.current = false;
      return;
    }

    if (searchRef.current === lastValueRef.current && loadOptions === lastLoadOptionsRef.current) {
      // Same search input and loadOptions function, move on
      return;
    }
    if ((searchRef.current?.length ?? 0) < minInputLength) {
      return;
    }

    lastValueRef.current = searchRef.current;
    lastLoadOptionsRef.current = loadOptions;

    const newAbortController = new AbortController();
    setAbortController(newAbortController);

    loadOptions(searchRef.current ?? '', newAbortController.signal)
      .then((newValues: T[]) => {
        if (newAbortController.signal.aborted) {
          return;
        }
        if (capReachedRef.current) {
          autoSubmitRef.current = false;
          return;
        }
        const newOptions = newValues.map(toOption);
        setOptions(newOptions);
        if (autoSubmitRef.current) {
          if (newOptions.length > 0) {
            handleValueAdd(newOptions[0]);
          }
          autoSubmitRef.current = false;
        } else if (newValues.length > 0) {
          combobox.openDropdown();
        }
      })
      .catch((err) => {
        if (!(newAbortController.signal.aborted || err.message.includes('aborted'))) {
          showNotification({ color: 'red', message: normalizeErrorString(err) });
        }
      })
      .finally(() => {
        if (!newAbortController.signal.aborted) {
          setAbortController(undefined);
        }
      });
  }, [combobox, loadOptions, handleValueAdd, toOption, minInputLength, setTimer, setAbortController]);

  const handleSearchChange = useCallback(
    (e: SyntheticEvent): void => {
      if ((options && options.length > 0) || creatable) {
        combobox.openDropdown();
      }

      combobox.updateSelectedOptionIndex();
      setSearch((e.currentTarget as HTMLInputElement).value);

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        setAbortController(undefined);
      }

      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }

      const newTimer = window.setTimeout(() => handleTimer(), 100);
      setTimer(newTimer);
    },
    [combobox, options, creatable, handleTimer, setTimer, setSearch, setAbortController]
  );

  const toggleSelected = useCallback(
    (newValue: string): void => {
      const alreadySelected = selected.some((v) => v.value === newValue);
      if (alreadySelected) {
        onChange(selected.filter((v) => v.value !== newValue).map((v) => v.resource));
      } else {
        let option = options?.find((option) => option.value === newValue);
        if (!option && creatable !== false && onCreate) {
          const createdResource = onCreate(newValue);
          option = toOption(createdResource);
        }
        if (option) {
          handleValueAdd(option);
        }
      }
    },
    [selected, onChange, handleValueAdd, onCreate, toOption, options, creatable]
  );

  const handleValueSelect = useMemo(() => {
    if (disabled) {
      return undefined;
    }

    return (val: string): void => {
      if (disabled) {
        return;
      }
      lastValueRef.current = undefined;
      if (val === '$create') {
        setSearch('');
        toggleSelected(search);
      } else {
        toggleSelected(val);
      }
    };
  }, [toggleSelected, disabled, search, setSearch]);

  const handleValueRemove = useCallback(
    (item: AsyncAutocompleteOption<T>): void => {
      onChange(selected.filter((v) => v.value !== item.value).map((v) => v.resource));
    },
    [selected, onChange]
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent): void => {
      if (e.key === 'Enter') {
        if (timer || abortController) {
          // The user pressed enter, but we don't have results yet.
          // We need to wait for the results to come in.
          autoSubmitRef.current = true;
        }
      } else if (e.key === 'Backspace' && search.length === 0 && selected.length > 0) {
        killEvent(e);
        handleValueRemove(selected[selected.length - 1]);
      }
    },
    [abortController, handleValueRemove, search.length, selected, timer]
  );

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  // Based on Mantine MultiSelect:
  // https://github.com/mantinedev/mantine/blob/master/packages/%40mantine/core/src/components/MultiSelect/MultiSelect.tsx
  const clearButton = !disabled && clearable && selected.length > 0 && (
    <Combobox.ClearButton
      title="Clear all"
      size="sm"
      onClear={() => {
        setSearch('');
        onChange([]);
        combobox.closeDropdown();
      }}
    />
  );

  const createVisible = creatable && search.trim().length > 0;
  const comboboxVisible = options.length > 0 || createVisible;

  return (
    <Combobox store={combobox} onOptionSubmit={handleValueSelect} withinPortal={true} shadow="xl" {...rest}>
      <Combobox.DropdownTarget>
        <PillsInput
          label={label}
          description={description}
          error={error}
          className={props.className}
          leftSection={leftSection}
          rightSection={loading || abortController ? <Loader size={16} /> : clearButton}
          required={required}
          withAsterisk={withAsterisk}
          disabled={disabled}
          wrapperProps={ariaLabel ? { role: 'group', 'aria-label': ariaLabel } : undefined}
        >
          <Pill.Group data-testid={AsyncAutocompleteTestIds.selectedItems}>
            {selected.map((item) => (
              <PillComponent
                key={item.value}
                item={item}
                disabled={disabled}
                onRemove={() => handleValueRemove(item)}
              />
            ))}
            {!disabled && (maxValues === undefined || maxValues === 0 || selected.length < maxValues) && (
              <Combobox.EventsTarget>
                <PillsInput.Field
                  role="searchbox"
                  name={name}
                  aria-label={ariaLabel}
                  value={search}
                  placeholder={placeholder}
                  onFocus={handleSearchChange}
                  onBlur={() => {
                    combobox.closeDropdown();
                    setSearch('');
                  }}
                  onKeyDown={handleKeyDown}
                  onChange={handleSearchChange}
                />
              </Combobox.EventsTarget>
            )}
          </Pill.Group>
        </PillsInput>
      </Combobox.DropdownTarget>

      <Combobox.Dropdown hidden={!comboboxVisible} data-testid={AsyncAutocompleteTestIds.options}>
        <Combobox.Options>
          <ScrollAreaAutosize type="scroll" mah={optionsDropdownMaxHeight}>
            {options.map((item) => {
              const active = selected.some((v) => v.value === item.value);
              return (
                <Combobox.Option value={item.value} key={item.value} active={active}>
                  <ItemComponent {...item} active={active} />
                </Combobox.Option>
              );
            })}

            {createVisible && <Combobox.Option value="$create">+ Create {search}</Combobox.Option>}

            {!creatable && search.trim().length > 0 && options.length === 0 && <EmptyComponent search={search} />}
          </ScrollAreaAutosize>
        </Combobox.Options>
      </Combobox.Dropdown>
    </Combobox>
  );
}

function useWarnOnModeSwitch(controlled: boolean, name: string | undefined): void {
  const controlledRef = useRef(controlled);
  const warnedRef = useRef(false);
  useEffect(() => {
    if (import.meta.env.NODE_ENV !== 'production' && controlled !== controlledRef.current && !warnedRef.current) {
      warnedRef.current = true;
      console.warn(
        `AsyncAutocomplete${name ? ` "${name}"` : ''} switched from ${controlled ? 'uncontrolled to controlled' : 'controlled to uncontrolled'}` +
          ' because `value` changed to or from undefined. Pass null or [] for an empty controlled value.'
      );
    }
    controlledRef.current = controlled;
  }, [controlled, name]);
}

function toItems<T>(value: T | readonly T[] | null | undefined): T[] {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return [...value];
  }
  return [value as T];
}

function DefaultItemComponent<T>(props: AsyncAutocompleteOption<T>): JSX.Element {
  return (
    <Group gap="xs">
      {props.active && <IconCheck size={12} />}
      <span>{props.label}</span>
    </Group>
  );
}

function DefaultPillComponent<T>({
  item,
  disabled,
  onRemove,
}: {
  readonly item: AsyncAutocompleteOption<T>;
  readonly disabled?: boolean;
  readonly onRemove: () => void;
}): JSX.Element {
  return (
    <Pill withRemoveButton={!disabled} onRemove={onRemove}>
      {item.label}
    </Pill>
  );
}

function DefaultEmptyComponent(): JSX.Element {
  return <Combobox.Empty>Nothing found</Combobox.Empty>;
}
