---
id: client
title: Client Application Endpoint
---

## POST `/admin/projects/:projectId/client`

Creates a new [ClientApplication](/docs/api/fhir/medplum/clientapplication). Posting to this endpoint creates a [`ClientApplication`](/docs/api/fhir/medplum/clientapplication) resource and a corresponding [`ProjectMembership`](/docs/api/fhir/medplum/projectmembership) resource.

### Parameters

```ts
{
  name: string;
  description?: string;
  redirectUri?: string;
  accessPolicy?: Reference<AccessPolicy>;
  identityProvider?: {
    authorizeUrl?: string;
    tokenUrl?: string;
    userInfoUrl?: string;
    clientId?: string;
    clientSecret?: string;
    useSubject?: boolean;
  }
}
```

If you leave out `accessPolicy`, the client's membership gets the project's `ClientApplication` [default access policy](/docs/access/access-policies#default-access-policies). If the project has no `ClientApplication` default, the request fails with `400 Bad Request`.

### Example request

{{< tabs groupId="language" >}}
  {{< tab value="ts" label="Typescript" >}}

```ts
await medplum.post('admin/projects/:projectId/client', {
  name: 'Hello World Client',
  description: 'Client App for Medplum Hello World',
  redirectUri: 'https://example.com/redirect',
  accessPolicy: {
    reference: 'AccessPolicy/access-policy-id',
  },
});
```

  {{< /tab >}}
  {{< tab value="cli" label="CLI" >}}

```bash
medplum post admin/projects/:projectId/client \
'{
  "name": "Hello World Client",
  "description": "Client App for Medplum Hello World",
  "redirectUri": "https://example.com/redirect"
  "accessPolicy": {
    "reference": "AccessPolicy/access-policy-id"
  }
}'
```

  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}

```bash
curl https://api.medplum.com/admin/projects/:projectId/client \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
  "name": "Hello World Client",
  "description": "Hello world",
  "redirectUri": "https://example.com/redirect"
  "accessPolicy": {
    "reference": "AccessPolicy/:access-policy-id"
  }'
```

  {{< /tab >}}
{{< /tabs >}}

### Example Response

```ts
{
  meta: {
    project: ':projectId',
    //...
  },
  resourceType: 'ClientApplication',
  name: 'Hello World Client',
  id: ':clientId',
  secret: ':clientSecret',
  description: 'Client App for Medplum Hello World',
  redirectUri: 'https://example.com/redirect'
}
```
