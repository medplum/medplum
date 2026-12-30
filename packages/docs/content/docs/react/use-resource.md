---
id: use-resource
title: useResource Hook
weight: 38
description: Resolve a FHIR resource or reference in a React component, and handle loading and errors with the returned status.
---

`useResource` takes a FHIR resource or a `Reference` and returns the resolved resource. It reads a reference through the shared `MedplumClient`, so a resource that is already in the client's cache resolves without a request.

```tsx
const [resource, { loading, outcome }] = useResource(reference);
```

The hook returns a two-element tuple: the resource, then a status object with `loading` and `outcome`. This return value requires Medplum v6. In v5, the hook returns only the resource; see [Migrating from Medplum v5](#migrating-from-v5).

| Value      | Type                            | Meaning                                                                                 |
| ---------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| `resource` | `WithId<T> \| undefined`        | The resolved resource. `undefined` while loading, after an error, or with no value.     |
| `loading`  | `boolean`                       | `true` while the reference is being read from the server.                               |
| `outcome`  | `OperationOutcome \| undefined` | `allOk` once the resource resolves, the error if the read fails, otherwise `undefined`. |

Name the resource whatever suits the component, and take only the status fields it needs: `const [patient] = useResource(ref)` or `const [, { loading }] = useResource(ref)`. Rename fields when a component reads several resources: `const [patient, { loading: patientLoading }] = useResource(ref)`.

The status object keeps its identity until the result changes, so it can be passed to a child or used as an effect dependency without causing extra work.

## How `loading` behaves

| Input                                 | First render                                          | After the read                                                                                        |
| ------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| A resource                            | `[resource, { loading: false, outcome: allOk }]`      | No read is made                                                                                       |
| A reference to a cached resource      | `[resource, { loading: false, outcome: allOk }]`      | No read is made                                                                                       |
| A reference that is not cached        | `[undefined, { loading: true, outcome: undefined }]`  | `[resource, { loading: false, outcome: allOk }]` or `[undefined, { loading: false, outcome: error }]` |
| `undefined`, or no `reference` string | `[undefined, { loading: false, outcome: undefined }]` | No read is made                                                                                       |

- **No flash of empty content:** `loading` is already `true` on the first render that needs a read, including the render right after the value changes, so a component never renders an empty state before the request starts.
- **A different reference clears the result:** when the value changes to another reference, `resource` becomes `undefined` and `loading` becomes `true` until the new resource is read. No render returns one patient's data while the value refers to another patient.
- **The same reference keeps its result:** rerendering with the same reference string keeps the current result, and `loading` stays `false`. If the value is a new object, such as an inline `{ reference }` literal, the hook also checks the client cache again, which makes a server request if the resource is not cached.
- **Not live:** the hook does not subscribe to changes. Use [`useResourceModified`](https://github.com/medplum/medplum/blob/main/packages/react-hooks/src/useResourceModified/useResourceModified.ts) for edits made through the same client, and [`useSubscription`](/docs/react/use-subscription) for edits made by other users.

{{< note title="Check loading before checking the resource" >}}
`!resource` is true in three different situations: the read is still pending, the read failed, or there was nothing to read. Check `loading` and `outcome` first so each one gets the right UI.
{{< /note >}}

## Recipes

### Show a loader, an error, or the resource

Check the elements in this order: `loading`, then a failed `outcome`, then the resource.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="basic" >}}

`OperationOutcomeAlert` renders nothing for an OK outcome, so you can also render it unconditionally next to the content.

### Optional references and placeholder text

Many references are optional, such as `Task.owner`. Check whether the reference exists before checking the resource, so that "not assigned" is not confused with "not loaded yet" or "could not be read". A reference's `display` is a copy saved with the referencing resource, so it can stand in for the resource while the read is pending or after it fails.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="optional" >}}

### Handle a deleted or inaccessible resource

Use the outcome helpers from `@medplum/core`, such as `isNotFound` and `isGone`, to give specific errors their own message. A user without read access to the target receives either outcome depending on their [access policy](/docs/access/access-policies): not-found when the policy grants the resource type but excludes this resource, or forbidden when it does not grant the resource type at all. Here, a forbidden read falls through to the generic error.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="notFound" >}}

### Wait for several resources

Combine the loading flags when an action needs more than one resource. Here the button shows a spinner while either read is pending and stays disabled if either one fails.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="combined" >}}

### React to an error with a side effect

To notify, log, or redirect when a read fails, run the side effect in a `useEffect` that depends on `outcome`. The outcome object only changes when the result changes, so the effect does not repeat on every render.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="sideEffect" >}}

## Migrating from Medplum v5 {#migrating-from-v5}

{{< warning title="Breaking change in Medplum v6" >}}
In Medplum v5, `useResource` returned the resource alone and reported errors through an optional `setOutcome` callback. Starting in v6, it returns a `[resource, { loading, outcome }]` tuple and takes no callback.
{{< /warning >}}

Destructure the first element where only the resource is needed:

```tsx
// Before
const patient = useResource(reference);

// After
const [patient] = useResource(reference);
```

Replace the `setOutcome` callback and the state that held its result with the returned outcome. A `loading` flag derived from `!resource && !outcome` becomes the returned `loading`:

```tsx
// Before
const [outcome, setOutcome] = useState<OperationOutcome>();
const patient = useResource(reference, setOutcome);
const loading = !patient && !outcome;

// After
const [patient, { loading, outcome }] = useResource(reference);
```

The v5 callback received errors only, so code that treated any outcome as an error, such as `if (outcome) { ... }`, now needs `if (outcome && !isOk(outcome)) { ... }`, because a successful read returns `allOk`.

Also check components that switch between references, such as a detail panel beside a list. When the new resource is not in the client's cache, v5 kept the previous resource on screen until the read finished. In v6, `resource` is `undefined` and `loading` is `true` during the read, so use `loading` to show a loader instead of an empty state. A cached resource is returned immediately, with no loading state.
