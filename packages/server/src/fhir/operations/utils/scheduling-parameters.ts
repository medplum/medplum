// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DayOfWeek, WithId } from '@medplum/core';
import {
  badRequest,
  createReference,
  isDayOfWeek,
  isDefined,
  OperationOutcomeError,
  schedulingDurationToMinutes,
  SchedulingParametersURI,
} from '@medplum/core';
import type {
  Extension,
  HealthcareService,
  HealthcareServiceAvailableTime,
  Period,
  Reference,
  Resource,
  Schedule,
} from '@medplum/fhirtypes';
import { Temporal } from 'temporal-polyfill';
import { getLogger } from '../../../logger';
import {
  assertExtensionBoolean,
  assertExtensionCode,
  assertExtensionDuration,
  assertExtensionPositiveInt,
  assertExtensionTime,
  getExtensions,
} from '../../../util/extension';
import { LayeredDict } from '../../../util/layereddict';
import type { WithPath } from '../../../util/withpath';
import { getPath, withPath, withPaths } from '../../../util/withpath';

// The duration units we allow in the SchedulingParameters extension
// - "ms", "s" are not allowed due to being too fine grained (scheduling works at minute intervals only)
// - "mo", "a" are not allowed due to being ambiguous (months have different lengths, leap years have different length)
type DurationUnit = 'h' | 'min' | 'd' | 'wk';

// The SchedulingParameters extension constrains durations:
// - No comparator allowed; only exact durations supported
// - `value` is required
// - `unit` is required, and must be in a subset of values
type HardDuration = {
  value: number;
  unit: DurationUnit;
};

// Similar to a Temporal.PlainTime; represents a time without a date or time
// zone, as seen in the FHIR `time` type. Segments may be zero padded.
type WallClockTime = `${number}:${number}:${number}`;

// Nested extension types for `availability`, encoding the R5 `Availability` datatype
// in valid R4 extension form. Note: `daysOfWeek` repeats once per day value.
type AvailabilityR4AvailableTime = {
  url: 'availableTime';
  extension: (
    | { url: 'daysOfWeek'; valueCode: DayOfWeek }
    | { url: 'allDay'; valueBoolean: boolean }
    | { url: 'availableStartTime'; valueTime: WallClockTime }
    | { url: 'availableEndTime'; valueTime: WallClockTime }
    | { url: 'weekInterval'; valuePositiveInt: number }
    | { url: 'weekOffset'; valueUnsignedInt: number }
    | { url: 'nthWeekOfMonth'; valueCode: WeekOfMonth }
  )[];
};

// Typed for completeness / future use; not yet processed by parseSchedulingParametersExtensions.
type AvailabilityR4NotAvailableTime = {
  url: 'notAvailableTime';
  extension: ({ url: 'description'; valueString: string } | { url: 'during'; valuePeriod: Period })[];
};

// The allowed nested extensions
export type SchedulingParametersExtensionExtension =
  | { url: 'bufferBefore'; valueDuration: HardDuration }
  | { url: 'bufferAfter'; valueDuration: HardDuration }
  | { url: 'alignmentInterval'; valueDuration: HardDuration }
  | { url: 'alignmentOffset'; valueDuration: HardDuration }
  | { url: 'duration'; valueDuration: HardDuration }
  | { url: 'slotCapacity'; valuePositiveInt: number }
  | { url: 'service'; valueReference: Reference<HealthcareService> & { reference: string } }
  | { url: 'timezone'; valueCode: string }
  | { url: 'alignmentTimezone'; valueCode: string }
  | { url: 'alignmentAnchor'; valueCode: AlignmentAnchor }
  | {
      url: 'availability';
      extension: (AvailabilityR4AvailableTime | AvailabilityR4NotAvailableTime)[];
    };

export type SchedulingParametersExtension = {
  url: typeof SchedulingParametersURI;
  extension: SchedulingParametersExtensionExtension[];
};

const ALIGNMENT_ANCHORS = ['midnight', 'availability-start'] as const;
type AlignmentAnchor = (typeof ALIGNMENT_ANCHORS)[number];

// Repeats every `interval` weeks, on the weeks whose count since `WEEK_EPOCH` leaves `offset`.
export type WeekRepeat = { interval: number; offset: number };

// On a HealthcareService's native `availableTime` entry: holds the same `weekInterval`, `weekOffset` and
// `nthWeekOfMonth` children a Schedule's `availability.availableTime` sets directly.
export const SchedulingAvailableTimeWeeksURI =
  'https://medplum.com/fhir/StructureDefinition/SchedulingAvailableTimeWeeks';

// R5's `week-of-month` codes. Each names the Nth occurrence of a weekday in its month.
const WEEKS_OF_MONTH = ['first', 'second', 'third', 'fourth', 'last'] as const;
export type WeekOfMonth = (typeof WEEKS_OF_MONTH)[number];

type SchedulingParametersAvailability = {
  dayOfWeek: DayOfWeek[];
  availableStartTime: WallClockTime;
  availableEndTime: WallClockTime;
  weeks?: WeekRepeat;
  weeksOfMonth?: WeekOfMonth[];
};

type BaseSchedulingParameters = {
  availability: SchedulingParametersAvailability[];
  bufferBefore: number; // minutes
  bufferAfter: number; // minutes
  alignmentInterval: number; // minutes
  alignmentOffset: number; // minutes
  slotCapacity: number; // max concurrent bookings per time (1 = no overbooking)
  service: Reference<HealthcareService> & { reference: string };
  timezone?: string;
  alignmentTimezone: string;
  alignmentAnchor: AlignmentAnchor;
};

type ServiceSchedulingParameters = BaseSchedulingParameters & {
  duration?: number; // minutes
};

export type SchedulingParameters = BaseSchedulingParameters & {
  duration: number; // minutes
};

// FHIR Convention: when end <= start, the end time is interpreted as being in
// the following day.  So 00:00:00 -> 00:00:00 on all 7 days means 24/7
// availability.
const alwaysAvailable: SchedulingParametersAvailability = {
  dayOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
  availableStartTime: '00:00:00',
  availableEndTime: '00:00:00',
};

// Default values applied to HealthcareService SchedulingParameters (indirectly
// applied to Schedule SchedulingParameters which inherit from HealthcareService
// when not specified).
const SERVICE_DEFAULTS = Object.freeze({
  availability: [alwaysAvailable],
  alignmentInterval: 60,
  bufferBefore: 0,
  bufferAfter: 0,
  alignmentOffset: 0,
  alignmentTimezone: 'Etc/UTC',
  alignmentAnchor: 'midnight',
  slotCapacity: 1,
});

// This is a `Temporal.Instant` singleton that we instantiate once for
// performance.
const epochInstant = Temporal.Instant.fromEpochMilliseconds(0);

function isReferenceTo<T extends Resource>(reference: Reference<T> | undefined, resource: WithId<T>): boolean {
  if (!reference?.reference) {
    return false;
  }
  const [refType, id] = reference.reference.split('/');
  return refType === resource.resourceType && id === resource.id;
}

function extensionDurationToMinutes(extension: WithPath<Extension>): number {
  assertExtensionDuration(extension);

  const { value, unit } = extension.valueDuration;
  if (value === undefined) {
    throw new OperationOutcomeError(badRequest('Got duration without value', getPath(extension)));
  }

  if (value < 0) {
    throw new OperationOutcomeError(badRequest('Got duration with negative value', getPath(extension)));
  }

  const minutes = schedulingDurationToMinutes(extension.valueDuration);
  if (minutes === undefined) {
    throw new OperationOutcomeError(badRequest(`Got unhandled duration unit "${unit}"`, getPath(extension)));
  }
  return minutes;
}

function assertValidTimezone(ext: WithPath<Extension>): void {
  assertExtensionCode(ext);
  // Check that we can build a Temporal.ZonedDateTime with the given timezone.
  // Note that this accepts non-canonical timezone identifiers (example:
  // "US/Pacific" is an alias for "America/Los_Angeles"), and is
  // case-insensitive (we accept "america/los_angeles" as valid).
  try {
    epochInstant.toZonedDateTimeISO(ext.valueCode);
  } catch {
    throw new OperationOutcomeError(badRequest(`Invalid timezone '${ext.valueCode}'`, getPath(ext)));
  }
}

function atMostOne<T extends object>(arr: WithPath<T>[], attribute: string): WithPath<T> | undefined {
  if (arr.length > 1) {
    throw new OperationOutcomeError(
      badRequest(
        `Scheduling parameter attribute '${attribute}' has too many values`,
        arr.map((obj) => getPath(obj))
      )
    );
  }
  return arr[0];
}

function exactlyZero(arr: WithPath<object>[], attribute: string, resourceType: string): void {
  if (arr.length > 0) {
    throw new OperationOutcomeError(
      badRequest(
        `Scheduling parameter attribute '${attribute}' is not allowed on ${resourceType}`,
        arr.map((obj) => getPath(obj))
      )
    );
  }
}

// slightly tricky: we test values by strict equality (`===`), so this doesn't
// work on complex types like `Availability`. We restrict this to a subset of
// keys from SchedulingParameters that we know contain primitive types.
function assertAllMatch(
  values: LayeredDict<SchedulingParameters>[],
  attribute: 'duration' | 'alignmentInterval' | 'alignmentOffset' | 'alignmentTimezone'
): void {
  if (values.length <= 1) {
    return;
  }
  const mismatched = values.find((value) => value.get(attribute) !== values[0].get(attribute));
  if (mismatched) {
    throw new OperationOutcomeError(
      badRequest(`Scheduling parameters attribute '${attribute}' does not match`, [
        values[0].getPath(attribute),
        mismatched.getPath(attribute),
      ])
    );
  }
}

export function extractCommonParameters(
  schedulingParameters: LayeredDict<SchedulingParameters>[]
): Pick<SchedulingParameters, 'duration' | 'alignmentInterval' | 'alignmentOffset' | 'alignmentTimezone'> {
  assertAllMatch(schedulingParameters, 'duration');
  assertAllMatch(schedulingParameters, 'alignmentInterval');
  assertAllMatch(schedulingParameters, 'alignmentOffset');
  assertAllMatch(schedulingParameters, 'alignmentTimezone');

  return {
    duration: schedulingParameters[0].get('duration'),
    alignmentInterval: schedulingParameters[0].get('alignmentInterval'),
    alignmentOffset: schedulingParameters[0].get('alignmentOffset'),
    alignmentTimezone: schedulingParameters[0].get('alignmentTimezone'),
  };
}

function extractWeekRepeat(availTime: WithPath<Extension>): WeekRepeat | undefined {
  const interval = atMostOne(getExtensions(availTime, 'weekInterval'), 'availability.availableTime.weekInterval');
  const offset = atMostOne(getExtensions(availTime, 'weekOffset'), 'availability.availableTime.weekOffset');
  if (!interval) {
    if (offset) {
      throw new OperationOutcomeError(badRequest('weekOffset requires weekInterval', getPath(offset)));
    }
    return undefined;
  }
  assertExtensionPositiveInt(interval);
  if (interval.valuePositiveInt !== 2) {
    throw new OperationOutcomeError(badRequest('weekInterval must be 2', getPath(interval)));
  }
  const offsetValue = offset ? offset.valueUnsignedInt : 0;
  if (
    offsetValue === undefined ||
    !Number.isInteger(offsetValue) ||
    offsetValue < 0 ||
    offsetValue >= interval.valuePositiveInt
  ) {
    throw new OperationOutcomeError(
      badRequest('weekOffset must be an unsignedInt less than weekInterval', getPath(offset ?? interval))
    );
  }
  return { interval: interval.valuePositiveInt, offset: offsetValue };
}

function extractWeeksOfMonth(availTime: WithPath<Extension>): WeekOfMonth[] | undefined {
  const extensions = getExtensions(availTime, 'nthWeekOfMonth');
  if (extensions.length === 0) {
    return undefined;
  }
  const weeksOfMonth: WeekOfMonth[] = [];
  for (const ext of extensions) {
    assertExtensionCode(ext);
    if (!WEEKS_OF_MONTH.includes(ext.valueCode as WeekOfMonth)) {
      throw new OperationOutcomeError(
        badRequest(`nthWeekOfMonth must be one of ${WEEKS_OF_MONTH.join(', ')}`, getPath(ext))
      );
    }
    weeksOfMonth.push(ext.valueCode as WeekOfMonth);
  }
  return weeksOfMonth;
}

function extractWeekSelection(
  availTime: WithPath<Extension>
): Pick<SchedulingParametersAvailability, 'weeks' | 'weeksOfMonth'> {
  const weeks = extractWeekRepeat(availTime);
  const weeksOfMonth = extractWeeksOfMonth(availTime);
  if (weeks && weeksOfMonth) {
    throw new OperationOutcomeError(
      badRequest('availableTime may set weekInterval or nthWeekOfMonth, not both', getPath(availTime))
    );
  }
  if (weeks) {
    return { weeks };
  }
  if (weeksOfMonth) {
    return { weeksOfMonth };
  }
  return {};
}

// Convert a single availability extension into SchedulingParametersAvailability entries.
// notAvailableTime sub-extensions are ignored for now.
function extractAvailabilityR4(ext: WithPath<Extension>): SchedulingParametersAvailability[] {
  // Intentionally ignored for now: any subextensions with URL `notAvailableTime`
  return getExtensions(ext, 'availableTime')
    .map((availTime) => {
      const weeks = extractWeekSelection(availTime);
      const dayOfWeek = getExtensions(availTime, 'daysOfWeek').map((e) => {
        assertExtensionCode(e);
        if (!isDayOfWeek(e.valueCode)) {
          throw new OperationOutcomeError(
            badRequest('Invalid SchedulingParameters.availability.availableTime.daysOfWeek entry', getPath(e))
          );
        }
        return e.valueCode;
      });

      const allDay = atMostOne(getExtensions(availTime, 'allDay'), 'availability.availableTime.allDay');
      if (allDay) {
        assertExtensionBoolean(allDay);
        if (allDay.valueBoolean) {
          // FHIR doesn't allow representing end-of-day as `24:00:00` in a time
          //
          // We follow a convention where when end <= start, we treat it as
          // belonging to the next day. In other words, this availability is
          // from the start of the given weekdays to the start of the
          // subsequent day.
          //
          // Note that we don't use a sentinel value like `23:59:59`, as we
          // don't want to introduce a 1sec gap in availability; some events
          // are scheduled to cross that boundary.
          return {
            dayOfWeek,
            availableStartTime: '00:00:00' as const,
            availableEndTime: '00:00:00' as const,
            ...weeks,
          };
        }
      }

      const start = atMostOne(
        getExtensions(availTime, 'availableStartTime'),
        'availability.availableTime.availableStartTime'
      );
      const end = atMostOne(
        getExtensions(availTime, 'availableEndTime'),
        'availability.availableTime.availableEndTime'
      );
      if (start) {
        assertExtensionTime(start);
      }
      if (end) {
        assertExtensionTime(end);
      }

      if (start && end) {
        return {
          dayOfWeek,
          availableStartTime: start.valueTime as WallClockTime,
          availableEndTime: end.valueTime as WallClockTime,
          ...weeks,
        };
      }

      if (start) {
        throw new OperationOutcomeError(
          badRequest('availableTime has availableStartTime without availableEndTime', getPath(availTime))
        );
      }

      if (end) {
        throw new OperationOutcomeError(
          badRequest('availableTime has availableEndTime without availableStartTime', getPath(availTime))
        );
      }

      return undefined;
    })
    .filter(isDefined);
}

// Convert HealthcareService.availability entries into a format matching
// our extension.availability values
function extractAvailability(
  availableTime: WithPath<HealthcareServiceAvailableTime>
): SchedulingParametersAvailability | undefined {
  // A native element can't hold the short-named children, so they ride in one absolute-url extension
  const weeksExtension = atMostOne(
    getExtensions(availableTime, SchedulingAvailableTimeWeeksURI),
    'availableTime.extension:SchedulingAvailableTimeWeeks'
  );
  const weeks = weeksExtension ? extractWeekSelection(weeksExtension) : {};

  if (availableTime.allDay) {
    return {
      dayOfWeek: availableTime.daysOfWeek ?? [],
      availableStartTime: '00:00:00',
      availableEndTime: '00:00:00',
      ...weeks,
    };
  }

  if (availableTime.availableStartTime && availableTime.availableEndTime) {
    return {
      dayOfWeek: availableTime.daysOfWeek ?? [],
      availableStartTime: availableTime.availableStartTime as WallClockTime,
      availableEndTime: availableTime.availableEndTime as WallClockTime,
      ...weeks,
    };
  }

  return undefined;
}

// Extracts alignmentInterval from an extension: converts the 0→60 sentinel
// ("align to the hour") and rejects values > 1440 min (one day), since the
// per-day grid anchoring in findAlignedSlotTimes makes longer intervals meaningless.
function extractAlignmentInterval(ext: WithPath<Extension>): number {
  const value = extensionDurationToMinutes(ext);
  if (value === 0) {
    return 60;
  }
  if (value > 1440) {
    throw new OperationOutcomeError(badRequest('alignmentInterval cannot exceed 1440 minutes (1 day)', getPath(ext)));
  }
  return value;
}

function extractAlignmentAnchor(ext: WithPath<Extension>): AlignmentAnchor {
  assertExtensionCode(ext);
  const value = ext.valueCode as AlignmentAnchor;
  if (!ALIGNMENT_ANCHORS.includes(value)) {
    throw new OperationOutcomeError(badRequest(`Invalid alignmentAnchor '${ext.valueCode}'`, getPath(ext)));
  }
  return value;
}

function extractSlotCapacity(ext: WithPath<Extension>): number {
  assertExtensionPositiveInt(ext);
  return ext.valuePositiveInt;
}

// Get SchedulingParameters from a HealthcareService or throw
export function getHealthcareServiceSchedulingParameters(
  healthcareService: WithPath<HealthcareService>
): LayeredDict<ServiceSchedulingParameters> {
  const defaultsLayer = withPath(
    {
      service: createReference(healthcareService),
      ...SERVICE_DEFAULTS,
    },
    getPath(healthcareService)
  );

  let result: LayeredDict<ServiceSchedulingParameters> = LayeredDict.from(defaultsLayer);

  // HealthcareService stores availability in a native field, read it from there.
  // Note: explicitly setting this field to an empty array makes this default to "never" available.
  if (healthcareService.availableTime) {
    result = result.addLayer(
      withPath(
        {
          availability: withPaths(healthcareService.availableTime, `${getPath(healthcareService)}.availableTime`)
            .map(extractAvailability)
            .filter(isDefined),
        },
        getPath(healthcareService)
      )
    );
  }

  const extensions = getExtensions(healthcareService, SchedulingParametersURI);
  if (extensions.length === 0) {
    // Proposal: make this an error before scheduling GA launch. Consider
    // making `duration` a required field at the same time. This would simplify
    // the type logic (`duration` could always be guaranteed, removing the
    // difference between ServiceSchedulingParameters and SchedulingParameters.
    getLogger().warn('HealthcareService used for scheduling operation without SchedulingParameters extension');
    return result;
  }
  if (extensions.length > 1) {
    throw new OperationOutcomeError(
      badRequest('HealthcareService has too many scheduling parameters extensions', getPath(healthcareService))
    );
  }
  const extension = extensions[0];

  const durationExt = atMostOne(getExtensions(extension, 'duration'), 'duration');
  const bufferBeforeExt = atMostOne(getExtensions(extension, 'bufferBefore'), 'bufferBefore');
  const bufferAfterExt = atMostOne(getExtensions(extension, 'bufferAfter'), 'bufferAfter');
  const alignmentOffsetExt = atMostOne(getExtensions(extension, 'alignmentOffset'), 'alignmentOffset');
  const alignmentIntervalExt = atMostOne(getExtensions(extension, 'alignmentInterval'), 'alignmentInterval');
  const alignmentTimezoneExt = atMostOne(getExtensions(extension, 'alignmentTimezone'), 'alignmentTimezone');
  const alignmentAnchorExt = atMostOne(getExtensions(extension, 'alignmentAnchor'), 'alignmentAnchor');
  const timezoneExt = atMostOne(getExtensions(extension, 'timezone'), 'timezone');
  const slotCapacityExt = atMostOne(getExtensions(extension, 'slotCapacity'), 'slotCapacity');

  // `service` sub-extension not allowed in HealthcareService; implied by resource
  exactlyZero(getExtensions(extension, 'service'), 'service', healthcareService.resourceType);

  // `availability` sub-extension not allowed in HealthcareService; use `HealthcareService.availableTime` instead
  exactlyZero(getExtensions(extension, 'availability'), 'availability', healthcareService.resourceType);

  if (timezoneExt) {
    assertValidTimezone(timezoneExt);
  }

  if (alignmentTimezoneExt) {
    assertValidTimezone(alignmentTimezoneExt);
  }

  return result.patchLayer(
    withPath(
      {
        ...(durationExt && { duration: extensionDurationToMinutes(durationExt) }),
        ...(bufferBeforeExt && { bufferBefore: extensionDurationToMinutes(bufferBeforeExt) }),
        ...(bufferAfterExt && { bufferAfter: extensionDurationToMinutes(bufferAfterExt) }),
        ...(alignmentOffsetExt && { alignmentOffset: extensionDurationToMinutes(alignmentOffsetExt) }),
        ...(alignmentIntervalExt && { alignmentInterval: extractAlignmentInterval(alignmentIntervalExt) }),
        ...(alignmentTimezoneExt && { alignmentTimezone: alignmentTimezoneExt.valueCode }),
        ...(alignmentAnchorExt && { alignmentAnchor: extractAlignmentAnchor(alignmentAnchorExt) }),
        ...(timezoneExt && { timezone: timezoneExt.valueCode }),
        ...(slotCapacityExt && { slotCapacity: extractSlotCapacity(slotCapacityExt) }),
      },
      getPath(extension)
    )
  );
}

// Get SchedulingParameters for a Schedule/HealthcareService pairing.
export function getScheduleSchedulingParameters(
  schedule: WithPath<Schedule>,
  healthcareService: WithPath<WithId<HealthcareService>>,
  serviceParameters?: LayeredDict<ServiceSchedulingParameters>
): LayeredDict<SchedulingParameters> {
  // Parameters not set at the Schedule level get inherited from the Service level.
  // We accept parsed serviceParameters as an optional input so that multi-scheduling
  // endpoints can perform that parsing once and have the value be reused.
  const defaultParameters = serviceParameters ?? getHealthcareServiceSchedulingParameters(healthcareService);

  const extensions = getExtensions(schedule, SchedulingParametersURI).filter((extension) => {
    const serviceExt = getExtensions(extension, 'service');
    return serviceExt.some((ext) => isReferenceTo(ext.valueReference, healthcareService));
  });

  // If we didn't find an extension on the schedule for this service, use the
  // service-derived values directly.
  if (extensions.length === 0) {
    // The only value we don't have a default for is `duration`, ensure it was
    // set in the service layer or fail.
    return defaultParameters.refine((p): asserts p is SchedulingParameters => {
      if (p.duration === undefined) {
        throw new OperationOutcomeError(
          badRequest("Scheduling parameter attribute 'duration' is missing", [
            getPath(healthcareService),
            getPath(schedule),
          ])
        );
      }
    });
  }

  // If there are multiple matching extensions, the intention is unclear; abort.
  if (extensions.length > 1) {
    throw new OperationOutcomeError(
      badRequest('Schedule has too many scheduling parameters extensions', getPath(schedule))
    );
  }
  const extension = extensions[0];
  const durationExt = atMostOne(getExtensions(extension, 'duration'), 'duration');
  const bufferBeforeExt = atMostOne(getExtensions(extension, 'bufferBefore'), 'bufferBefore');
  const bufferAfterExt = atMostOne(getExtensions(extension, 'bufferAfter'), 'bufferAfter');
  const alignmentOffsetExt = atMostOne(getExtensions(extension, 'alignmentOffset'), 'alignmentOffset');
  const alignmentIntervalExt = atMostOne(getExtensions(extension, 'alignmentInterval'), 'alignmentInterval');
  const alignmentTimezoneExt = atMostOne(getExtensions(extension, 'alignmentTimezone'), 'alignmentTimezone');
  const alignmentAnchorExt = atMostOne(getExtensions(extension, 'alignmentAnchor'), 'alignmentAnchor');
  const timezoneExt = atMostOne(getExtensions(extension, 'timezone'), 'timezone');
  const slotCapacityExt = atMostOne(getExtensions(extension, 'slotCapacity'), 'slotCapacity');

  if (timezoneExt) {
    assertValidTimezone(timezoneExt);
  }

  if (alignmentTimezoneExt) {
    assertValidTimezone(alignmentTimezoneExt);
  }

  // The "availability" sub-extension uses format that mirrors
  // `HealthcareService.availableTime` attribute. When Medplum moves to FHIR
  // R5+, this can use the native `Availability` Metadata type instead.
  const availabilityExt = getExtensions(extension, 'availability');

  const layer = withPath(
    {
      ...(availabilityExt.length && { availability: availabilityExt.flatMap(extractAvailabilityR4) }),
      ...(durationExt && { duration: extensionDurationToMinutes(durationExt) }),
      ...(bufferBeforeExt && { bufferBefore: extensionDurationToMinutes(bufferBeforeExt) }),
      ...(bufferAfterExt && { bufferAfter: extensionDurationToMinutes(bufferAfterExt) }),
      ...(alignmentOffsetExt && { alignmentOffset: extensionDurationToMinutes(alignmentOffsetExt) }),
      ...(alignmentIntervalExt && { alignmentInterval: extractAlignmentInterval(alignmentIntervalExt) }),
      ...(alignmentTimezoneExt && { alignmentTimezone: alignmentTimezoneExt.valueCode }),
      ...(alignmentAnchorExt && { alignmentAnchor: extractAlignmentAnchor(alignmentAnchorExt) }),
      ...(timezoneExt && { timezone: timezoneExt.valueCode }),
      ...(slotCapacityExt && { slotCapacity: extractSlotCapacity(slotCapacityExt) }),
    },
    getPath(extension)
  );

  return defaultParameters.patchLayer(layer).refine((p): asserts p is SchedulingParameters => {
    if (p.duration === undefined) {
      throw new OperationOutcomeError(
        badRequest("Scheduling parameter attribute 'duration' is missing", [getPath(schedule)])
      );
    }
  });
}
