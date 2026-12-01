// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient, WithId } from '@medplum/core';
import {
  extractServiceTypeReferences,
  getDisplayString,
  getPrimaryProvider,
  getReferenceString,
  isDefined,
  serviceTypeOffersService,
} from '@medplum/core';
import type { Appointment, HealthcareService, Schedule, Slot } from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react-hooks';
import { useEffect, useState } from 'react';
import type { SchedulingActor, SchedulingActorResource, SchedulingActorType } from '../actors';
import { BOOKABLE_ACTOR_TYPES, getActorType, getNonPatientActors, isBookableActorType } from '../actors';
import type { ActorRequirement, ActorSelections, ScheduleCandidate } from './AppointmentFinder.schedules';
import { createActorRequirement, getCandidateActor, toScheduleCandidate } from './AppointmentFinder.schedules';

const NO_SELECTIONS: ActorSelections = {};

const NO_ACTORS: readonly SchedulingActor[] = [];

const NO_SCHEDULES: readonly string[] = [];

export interface RescheduleDefaults {
  /** The visit type the appointment is on file under, where it records one. */
  readonly service: WithId<HealthcareService> | undefined;
  /** Who and what it is held on now, arranged into the rows a form asks for them in. */
  readonly selections: ActorSelections;
  /**
   * Actors the visit is held on whose schedules cannot be offered back, named where they
   * could be read.
   *
   * A Schedule that is inactive, no longer names the visit type, or is held on an actor
   * this form does not book leaves its actors out of the rows above — and a move writes
   * the actors it is given, so these are about to be dropped off the visit.
   */
  readonly droppedActors: readonly SchedulingActor[];
  /** References to every Schedule the visit is held on now, including those behind `droppedActors`. */
  readonly heldSchedules: readonly string[];
  /**
   * Set when the visit type, or a Slot or Schedule the visit is held on, could not be read.
   *
   * `$reschedule` reads those same references, so no move from here would be accepted.
   */
  readonly error: unknown;
  /**
   * True until the reads settle.
   *
   * A form reads its defaults once, at mount, so one mounted while this is true would
   * open on nothing and never take them.
   */
  readonly loading: boolean;
}

/**
 * Reads what an appointment is currently held on, for a form that offers to move it.
 *
 * The visit type comes off `Appointment.serviceType`, which carries a reference to the
 * HealthcareService it was booked under; the actors come off the Slots it holds, which
 * name the Schedules — the appointment's own participants would not say which of an
 * actor's schedules is the one being moved off.
 *
 * A visit holding no Slots, as one written by an import or another system's feed does, has
 * only its participants to go by: each bookable one is opened on the schedule of theirs that
 * offers the visit type.
 *
 * An actor that cannot be read keeps its schedule, shown under the name the schedule
 * gives it: the move is written against the schedule, not the actor.
 *
 * @param appointment - The appointment being moved.
 * @returns Its visit type and actors, whether they are still being read, who a move
 * would drop off it, and why it could not be read, where it could not.
 */
export function useRescheduleDefaults(appointment: WithId<Appointment>): RescheduleDefaults {
  const medplum = useMedplum();

  // Packed into one string so the effect turns on what is being read rather than on
  // arrays that every render builds anew.
  const slots = (appointment.slot ?? []).map((slot) => slot.reference).filter(isDefined);
  // A string, so the effect below runs only when what it reads changes.
  const key = JSON.stringify({
    service: extractServiceTypeReferences(appointment.serviceType)[0]?.reference ?? '',
    primary: getPrimaryProvider(appointment)?.reference ?? '',
    slots,
    // Only read for a visit holding no Slots.
    actors: slots.length > 0 ? [] : getBookableActorReferences(appointment),
  } satisfies HeldOn);

  const [loaded, setLoaded] = useState<LoadedDefaults>(NOTHING_LOADED);

  useEffect(() => {
    const controller = new AbortController();
    loadDefaults(medplum, JSON.parse(key) as HeldOn, controller.signal)
      .then((defaults) => {
        if (!controller.signal.aborted) {
          setLoaded({ key, ...defaults, error: undefined });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setLoaded({
            key,
            service: undefined,
            selections: NO_SELECTIONS,
            droppedActors: NO_ACTORS,
            heldSchedules: NO_SCHEDULES,
            error,
          });
        }
      });

    return () => controller.abort();
  }, [medplum, key]);

  const stale = loaded.key !== key;

  return {
    service: stale ? undefined : loaded.service,
    selections: stale ? NO_SELECTIONS : loaded.selections,
    droppedActors: stale ? NO_ACTORS : loaded.droppedActors,
    heldSchedules: stale ? NO_SCHEDULES : loaded.heldSchedules,
    error: stale ? undefined : loaded.error,
    loading: stale,
  };
}

/** What was read, stamped with the appointment it was read for. */
/** What an appointment says about where it is held, which is all the defaults are read from. */
interface HeldOn {
  /** The HealthcareService it names, or empty for one naming none. */
  readonly service: string;
  /** The provider it marks primary, or empty for one marking none. */
  readonly primary: string;
  /** The Slots it holds. */
  readonly slots: readonly string[];
  /** The bookable actors it names, for one holding no Slots. */
  readonly actors: readonly string[];
}

interface LoadedDefaults {
  readonly key: string | undefined;
  readonly service: WithId<HealthcareService> | undefined;
  readonly selections: ActorSelections;
  readonly droppedActors: readonly SchedulingActor[];
  readonly heldSchedules: readonly string[];
  readonly error: unknown;
}

/**
 * Nothing read yet. `key` is undefined, which no appointment's key can be, so a first
 * render always reads as stale.
 */
const NOTHING_LOADED: LoadedDefaults = {
  key: undefined,
  service: undefined,
  selections: NO_SELECTIONS,
  droppedActors: NO_ACTORS,
  heldSchedules: NO_SCHEDULES,
  error: undefined,
};

/**
 * Reads the visit type and the held schedules.
 * @param medplum - The Medplum client.
 * @param heldOn - What the appointment says about where it is held.
 * @param signal - Abort signal.
 * @returns The defaults to open a form on. Rejects when the visit type, or a Slot or
 * Schedule the visit is held on, cannot be read.
 */
async function loadDefaults(
  medplum: MedplumClient,
  heldOn: HeldOn,
  signal: AbortSignal
): Promise<Omit<RescheduleDefaults, 'loading' | 'error'>> {
  const { service: serviceReference, primary: primaryReference, slots: slotReferences } = heldOn;
  const [service, heldSchedules] = await Promise.all([
    serviceReference
      ? medplum.readReference<HealthcareService>({ reference: serviceReference }, { signal })
      : undefined,
    loadHeldSchedules(medplum, slotReferences, signal),
  ]);
  const schedules =
    slotReferences.length > 0 ? heldSchedules : await loadActorSchedules(medplum, heldOn.actors, service, signal);

  const actors = await loadActors(medplum, schedules, signal);
  const candidates = schedules.map((schedule) => toScheduleCandidate(schedule, service, actors)).filter(isDefined);
  // A move marks the first provider row primary, so the current primary opens there.
  const isPrimary = (candidate: ScheduleCandidate): boolean =>
    !!primaryReference && getCandidateActor(candidate).reference === primaryReference;
  candidates.sort((a, b) => Number(isPrimary(b)) - Number(isPrimary(a)));
  return {
    service,
    selections: toActorSelections(candidates),
    droppedActors: getDroppedActors(schedules, candidates, actors),
    heldSchedules: schedules.map(getReferenceString).filter(isDefined),
  };
}

/**
 * The Schedules an appointment's Slots are held on.
 *
 * Deduped, since the buffer either side of a visit is held on the same schedule as the
 * visit itself.
 *
 * @param medplum - The Medplum client.
 * @param slotReferences - The Slots the appointment holds.
 * @param signal - Abort signal.
 * @returns The schedules, in the order the slots name them.
 */
async function loadHeldSchedules(
  medplum: MedplumClient,
  slotReferences: readonly string[],
  signal: AbortSignal
): Promise<WithId<Schedule>[]> {
  const slots = await Promise.all(
    slotReferences.map((reference) => medplum.readReference<Slot>({ reference }, { signal }))
  );

  const scheduleReferences = [...new Set(slots.map((slot) => slot.schedule.reference))].filter(isDefined);

  return Promise.all(scheduleReferences.map((reference) => medplum.readReference<Schedule>({ reference }, { signal })));
}

/**
 * The Schedules a visit holding no Slots is taken to be on: for each actor, the one that offers
 * the visit type, or failing that their first, so an actor who cannot be moved with the visit is
 * still named as one a move would drop.
 *
 * @param medplum - The Medplum client.
 * @param actorReferences - The bookable actors the appointment names.
 * @param service - The visit type, where the appointment records one.
 * @param signal - Abort signal.
 * @returns One schedule for each actor that has any.
 */
async function loadActorSchedules(
  medplum: MedplumClient,
  actorReferences: readonly string[],
  service: WithId<HealthcareService> | undefined,
  signal: AbortSignal
): Promise<WithId<Schedule>[]> {
  const found = await Promise.all(
    actorReferences.map(async (reference) => {
      const schedules = await medplum.searchResources(
        'Schedule',
        { actor: reference, 'active:not': 'false' },
        { signal }
      );
      const offering = schedules.find(
        (schedule) => !service || serviceTypeOffersService(schedule.serviceType, service)
      );
      return offering ?? schedules[0];
    })
  );
  return found.filter(isDefined);
}

function getBookableActorReferences(appointment: Appointment): string[] {
  return getNonPatientActors(appointment)
    .map((actor) => actor.reference)
    .filter(isDefined)
    .filter((reference) => BOOKABLE_ACTOR_TYPES.some((actorType) => reference.startsWith(`${actorType}/`)));
}

/**
 * Reads the actors the schedules are held on.
 *
 * One that cannot be read is left out, which costs its schedule nothing but the name it
 * would have been shown under.
 *
 * @param medplum - The Medplum client.
 * @param schedules - The schedules whose actors to read.
 * @param signal - Abort signal.
 * @returns The actors that could be read, by reference.
 */
async function loadActors(
  medplum: MedplumClient,
  schedules: readonly WithId<Schedule>[],
  signal: AbortSignal
): Promise<Map<string, SchedulingActorResource>> {
  const references = [
    ...new Set(schedules.flatMap((schedule) => schedule.actor.map((actor) => actor.reference)).filter(isDefined)),
  ];

  const actorsByReference = new Map<string, SchedulingActorResource>();
  await Promise.all(
    references.map(async (reference) => {
      const actor = await medplum
        .readReference<SchedulingActorResource>({ reference }, { signal })
        .catch(() => undefined);
      if (actor) {
        actorsByReference.set(reference, actor);
      }
    })
  );
  return actorsByReference;
}

/**
 * The actors a move would take off the visit: those on a held schedule that could not
 * be offered back. These actors will be dropped when `$reschedule` is invoked.
 *
 * This can happen if the Schedule is inactive, is no longer eligible for booking against
 * this visit's service type, or is held on an actor this form does not book.
 *
 * @param schedules - The schedules the visit is held on.
 * @param candidates - The ones among them that were offered back.
 * @param actors - The actors that could be read, by reference, to name them by.
 * @returns The actors, deduped, with their names filled in where they could be read.
 */
function getDroppedActors(
  schedules: readonly WithId<Schedule>[],
  candidates: readonly ScheduleCandidate[],
  actors: ReadonlyMap<string, SchedulingActorResource>
): SchedulingActor[] {
  const offered = new Set(candidates.map((candidate) => candidate.schedule.id));
  const kept = new Set(candidates.map((candidate) => getCandidateActor(candidate).reference));

  const dropped = new Map<string, SchedulingActor>();
  const notOffered = schedules.filter((schedule) => !offered.has(schedule.id));
  for (const actor of notOffered.flatMap((schedule) => schedule.actor)) {
    if (actor.reference && !kept.has(actor.reference)) {
      const resource = actors.get(actor.reference);
      dropped.set(actor.reference, { ...actor, display: resource ? getDisplayString(resource) : actor.display });
    }
  }
  return [...dropped.values()];
}

/**
 * Arranges candidates into the rows a form asks for them in, one row each.
 *
 * Rows of one actor type are ANDed, which is what a set of actors already holding a
 * visit between them means: every one of them attends.
 *
 * @param candidates - The candidates to arrange, as {@link toScheduleCandidate} returns them.
 * @returns What to ask for, per actor type.
 */
function toActorSelections(candidates: readonly ScheduleCandidate[]): ActorSelections {
  const selections: Partial<Record<SchedulingActorType, ActorRequirement[]>> = {};
  for (const candidate of candidates) {
    const actorType = getActorType(getCandidateActor(candidate));
    if (isBookableActorType(actorType)) {
      const rows = (selections[actorType] ??= []);
      rows.push(createActorRequirement([candidate]));
    }
  }
  return selections;
}
