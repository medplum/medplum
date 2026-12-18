---
id: use-resource
title: useResource Hook
weight: 38
description: Resolve a FHIR resource or reference in a React component, and handle loading and errors with the returned tuple.
---

`useResource` takes a FHIR resource or a `Reference` and returns the resolved resource. It reads a reference through the shared `MedplumClient`, so a resource that is already in the client's cache resolves without a request.

```tsx
const [resource, loading, outcome] = useResource(reference);
```

| Element    | Type                            | Meaning                                                                                 |
| ---------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| `resource` | `WithId<T> \| undefined`        | The resolved resource. `undefined` while loading, after an error, or with no value.     |
| `loading`  | `boolean`                       | `true` while the reference is being read from the server.                               |
| `outcome`  | `OperationOutcome \| undefined` | `allOk` once the resource resolves, the error if the read fails, otherwise `undefined`. |

The tuple matches the shape of [`useSearch`, `useSearchOne`, and `useSearchResources`](/docs/react/building-an-application#search-and-display-data). Name the elements whatever suits the component, and skip the ones it does not need: `const [patient] = useResource(ref)` or `const [, loading] = useResource(ref)`.

## How `loading` behaves

| Input                                      | First render                    | After the read                                            |
| ------------------------------------------ | ------------------------------- | --------------------------------------------------------- |
| A resource                                 | `[resource, false, allOk]`      | No read is made                                           |
| A reference to a cached resource           | `[resource, false, allOk]`      | No read is made                                           |
| A reference that is not cached             | `[undefined, true, undefined]`  | `[resource, false, allOk]` or `[undefined, false, error]` |
| `undefined`, or a reference with no target | `[undefined, false, undefined]` | No read is made                                           |

- **No flash of empty content:** `loading` is already `true` on the first render when a read is needed, so a component never renders an empty state before the request starts.
- **A different reference clears the result:** when the value changes to another reference, `resource` becomes `undefined` and `loading` becomes `true` until the new resource is read. The component does not keep showing one patient's data while another patient loads.
- **The same reference keeps its result:** rerendering with an equal reference keeps the current `resource` while the hook checks the client cache again. `loading` stays `false`.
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

Many references are optional, such as `Task.owner`. When the value is `undefined`, `loading` is `false` and `resource` is `undefined`, which lets you tell "not assigned" apart from "not loaded yet". A reference's `display` is a copy saved with the referencing resource, so it can serve as placeholder text while the read is pending.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="optional" >}}

### Handle a deleted or inaccessible resource

Use the outcome helpers from `@medplum/core`, such as `isNotFound` and `isGone`, to give specific errors their own message. A user whose [access policy](/docs/access/access-policies) does not grant read access to the target also receives a not-found outcome.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="notFound" >}}

### Wait for several resources

Combine the loading flags when an action needs more than one resource. Here the button shows a spinner while either read is pending and stays disabled if either one fails.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="combined" >}}

### React to an error with a side effect

To notify, log, or redirect when a read fails, run the side effect in a `useEffect` that depends on `outcome`. The outcome object only changes when the result changes, so the effect does not repeat on every render.

{{< code-example file="packages/examples/src/react/use-resource.tsx" language="tsx" blocks="sideEffect" >}}

## Migrating from Medplum v5 {#migrating-from-v5}

{{< warning title="Breaking change in Medplum v6" >}}
In Medplum v5, `useResource` returned the resource alone and reported errors through an optional `setOutcome` callback. Starting in v6, it returns a `[resource, loading, outcome]` tuple and takes no callback.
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
const [patient, loading, outcome] = useResource(reference);
```

The v5 callback received errors only, so code that treated any outcome as an error, such as `if (outcome) { ... }`, now needs `if (outcome && !isOk(outcome)) { ... }`, because a successful read returns `allOk`.
