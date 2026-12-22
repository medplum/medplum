---
id: rotate-client-secret
title: ClientApplication $rotate-secret
---

The `$rotate-secret` operation securely rotates client application credentials with zero downtime. It uses a two-phase rotation process: first moving the current secret to a "retiring" state while generating a new primary secret, then later removing the retiring secret—ensuring that active clients aren't immediately locked out during credential updates.

Regular credential rotation is a security best practice that limits the impact of compromised credentials and meets compliance requirements for many healthcare security frameworks.

## Use Cases

- **Security Best Practices**: Implement regular credential rotation schedules (e.g., every 90 days)
- **Incident Response**: Quickly rotate credentials when a potential compromise is detected
- **Compliance Requirements**: Meet HIPAA, SOC 2, or other security framework requirements for credential management
- **Zero-Downtime Rotation**: Update credentials without disrupting active integrations during the transition period
- **Automated Credential Management**: Integrate with CI/CD pipelines or secret management tools for automated rotation

## Invoke the `$rotate-secret` operation

```
[baseUrl]/ClientApplication/[id]/$rotate-secret
```

{{< warning title="Privileged Operation" >}}

This operation is only available to Project Admins and Super Admins. Project Admins can only rotate secrets of
`ClientApplication` resources in their own Project, and their access policy must allow updating the `ClientApplication`.
The default `ClientApplication` access policy makes `ClientApplication` read-only, so an admin client using it cannot
rotate secrets.

Without `secret` or `retiringSecret`, the operation returns a working credential for the client, so it also requires
that the admin's access policy does not hide `secret` or `secretHash` on the `ClientApplication`.

{{< /warning >}}

## Parameters

| Name             | Type      | Description                                                                   | Required |
| ---------------- | --------- | ----------------------------------------------------------------------------- | -------- |
| `secret`         | `string`  | The current secret. Optional; if provided, it must match                      | No       |
| `retiringSecret` | `string`  | The retiring secret, to remove it from use                                    | No       |
| `revokeRetiring` | `boolean` | Remove the retiring secret without providing its value                        | No       |
| `force`          | `boolean` | Rotate with no secret even though the retiring secret still works (see below) | No       |

At most one of `secret`, `retiringSecret`, and `revokeRetiring` may be provided.

## Output

The operation returns the `ClientApplication` resource.

- With no parameters, a new secret is generated and returned in `ClientApplication.secret`. The previous secret moves
  to the retiring slot and keeps working for 7 days, until `ClientApplication.retiringSecretExpires`, so that running
  instances can be updated.
- With the current `secret`, a new secret is generated the same way, but the previous secret keeps working until it is
  removed with `retiringSecret`, as it did before secrets were hashed.
- With `retiringSecret` or `revokeRetiring` set to `true`, the retiring secret is removed and can no longer be used to
  grant application access. The current secret is not changed. After a leak, rotate and then revoke the retiring
  secret, so that the leaked secret stops working at once.

While the retiring secret still works, rotating with no parameters is refused with a `400`, because it would revoke that
secret immediately. This keeps a retried request from locking out applications that still use it. Pass `force` set to
`true` to rotate anyway, or pass the current `secret`.

{{< note title="The new secret is shown once" >}}

Client secrets are stored only as hashes (`secretHash` and `retiringSecretHash`). The plaintext of a new secret appears
only in this response, so store it before the response is discarded. Reading the `ClientApplication` afterwards does
not return it. If it is lost, rotate again.

{{< /note >}}

## Examples

**Fully rotate client secret**:

{{< code-example file="packages/examples/src/api/fhir/operations/rotate-client-secret.ts" language="ts" blocks="rotate" >}}

## Related

- [ClientApplication Guide](/docs/auth/client-credentials) - Understanding client credentials authentication
- [Admin Access](/docs/access/admin) - Admin credentials required for this operation
- [Authentication Overview](/docs/auth) - Medplum authentication methods
- [Compliance](/docs/compliance) - Security and compliance for healthcare applications
- [SMART App Launch](/docs/integration/smart-app-launch) - OAuth-based authentication for FHIR applications
