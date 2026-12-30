# FWCloud-API

This is the repository for the API REST of the <a href="https://fwcloud.net">FWCloud</a> project.<br>
Please, go to our main website for full information about it:<br>
https://fwcloud.net

FWCloud's source code is published under the free software license <a href="http://www.gnu.org/licenses/agpl-3.0.en.html">GNU AGPL, v3</a> and thus is freely available for download, use and share.<br>

## Selecting a replication profile

`GET /fwclouds/:fwcloud/profiles` returns a numeric `templateId` and an `origin` of `built-in` or `custom` for each entry. The catalog accepts both `origin=built-in` and the older `origin=builtin` spelling. The same code can appear in both origins. Use `templateId` to track the selection across catalog refreshes, edits and rollbacks. Both `latest` and `previous` share this ID, and `id` repeats it.

Pass the catalog entry's `code` in the path and its `templateId` in the query on every request for that template, including clone, version creation, rollback, deletion, export, preview, VPN provisioning and application. For example, a client selecting template 42 would use these requests.

```http
GET /fwclouds/7/profiles/default/latest?templateId=42
POST /fwclouds/7/profiles/default/latest/apply?templateId=42
GET /fwclouds/7/profiles/default/export?templateId=42
```

The API derives ownership from the authenticated session. An unknown or inaccessible ID, a code that does not match that ID, or a nonexistent slot returns HTTP `404`. Built-in modifications return `403`. Requests omitting `templateId` still work if the code and requested slot match exactly one built-in or caller-owned template. Multiple matches return `409`. A malformed or repeated `templateId` returns `400`.

Templates are never inactive or deprecated. The catalog rejects the former `includeDeprecated` filter with `400`, and responses no longer carry `scope`, `isActive`, `isDeprecated`, `fwcloudId`, `createdBy` or `updatedBy`, nor their snake-case forms. Request bodies that still send `scope` are rejected with `422`, except imported documents.

## Where replication profile templates are stored

Templates are JSON files; no database table lists them. Each file holds one template, with its `latest` version and, once it has been edited, its `previous` one:

```json
{
  "format": "fwcloud-replication-profile-template",
  "formatVersion": 1,
  "templateId": 1000,
  "code": "office-template",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "versions": {
    "latest": {
      "revision": 2,
      "name": "Office Template",
      "description": null,
      "category": "Custom",
      "targetKind": "firewall",
      "updatedAt": "2026-01-02T00:00:00.000Z",
      "model": { "compatibility": { "target_kinds": ["firewall"] } }
    }
  }
}
```

- Built-in templates ship in `config/templates` (config key `replication_profiles.builtin_dir`, `REPLICATION_PROFILES_BUILTIN_DIR`) and have ids below 1000.
- Custom templates belong to the user who creates them and are stored as `<user id>/<code>.json` in `replication_profiles.data_dir` (`REPLICATION_PROFILES_DATA_DIR`, default `DATA/templates`). Their owner creates, sees, edits, deletes, applies and captures them from every FWCloud they can access; nobody else sees them. Removing the user removes their directory. Backups include it.
- A template file holds no database reference, so the same file serves every FWCloud. An object reference keeps the name and a snapshot of its object, never its id, and `sourceRef` names the captured firewall or cluster without its id. The CAs, certificates and VPN connections of a capture, and the references it creates, are numbered within the template. Clients may still send the `sourceObjectId` of an object of their FWCloud when they save a template: the API takes that object's name and snapshot and drops the id. A file written with database ids is read without them.
- Applying a template uses, for each reference, the object of the destination FWCloud with the same name and an equivalent configuration. One with the same name and another configuration is a conflict to resolve. A missing object is reported by the preview and created from its snapshot only once the application is confirmed. As a template keeps no id, an object renamed or changed since it was saved no longer matches, and the editor shows it as missing.
- Codes are unique per owner, whatever their case. A code with a dot, longer than 230 characters or starting with `legacy-` is stored as `legacy-<SHA-256 of the code>.json`. Other files in these directories are ignored, and so are links: a template is a regular file in the directory of its owner. A file that is not a valid template is left out of the catalog and logged.
- Custom ids start at 1000. A new template takes an id above the id of every custom template file, even one left out of the catalog. An id is only reused after its template is deleted. The id of a file that cannot be read or parsed is unknown; such a file is logged.
- Every change is written to a temporary file and moved into place under a lock per owner, so a failed write leaves the former file intact. On a file system without hard links, a new file is renamed into place instead, which the owner's lock keeps from replacing one.

Templates need no migration: no table stores them or records their applications. Each interface of a template goes to the destination interface chosen for its role or, failing that, to the one with its name, whatever its case; without one, it is created.

## Reviewing a replication profile capture

`POST /fwclouds/:fwcloud/profiles/from-source` now returns a preview with HTTP `200`. Clients that previously expected a saved profile and HTTP `201` must add a confirmation step, even for a clean capture. All three requests use the same authenticated user and FWCloud and require the usual `X-FWC-Confirm-Token` handshake when enabled. Viewers cannot capture templates. Only confirmation acquires the FWCloud write lock.

For a new template, send the source and name. The API chooses an available code from the name if omitted. To replace an existing custom template, append `?templateId=1000` using its catalog ID and include its matching `code` in the body. A code alone never requests an update.

```json
{
  "source": { "kind": "firewall", "id": 42 },
  "name": "Office edge",
  "code": "office-edge",
  "category": "Custom",
  "description": "Configuration for branch offices"
}
```

For a cluster, use `"kind": "cluster"` and the cluster ID. Display `data.model` and the proposed metadata (`name`, `description`, `category`, `code`, `targetKind`). The model includes `sourceRef` with the source name and capture time. `operation` is `create` or `update`. `templateId` is null until a new template is saved. The preview contains the exact portable configuration for storage. The usual saved profile response also includes destination object resolution and runtime VPN parameters.

| Preview | Meaning | Client action |
| --- | --- | --- |
| `200`, `valid: true`, `complete: true` | No warnings or errors | Offer confirmation or cancellation |
| `200`, `valid: true`, `complete: false` | Some elements were omitted or have application limitations | Show all warnings and request explicit acceptance |
| `422`, `valid: false` | Blocking errors, possibly alongside warnings | Show the diagnostics, correct the source and capture again. Both `captureId` and `expiresAt` are null |

`data.warnings` and `data.errors` contain objects with `severity`, a stable `code`, a human-readable `message` and, where available, a `path`. Paths beginning with `source` identify source records by ID. Model paths point into the reviewed configuration. For example, an omitted DHCP rule produces a warning like this.

```json
{
  "severity": "warning",
  "code": "unsupported_dhcp_rule",
  "path": "source.dhcp_r[27]",
  "message": "DHCP rule 1 was not captured: templates only support DHCP servers. Fixed IPs and raw configuration were omitted."
}
```

Malformed request bodies also return `422`, with the usual request validation `errors` outside `data`.

Other warnings include `unsupported_node_restriction`, `omitted_vpn_credential`, `missing_vpn_ca`, `unsupported_firewall_options`, `inactive_ipv6_mark` and `incompatible_rule_script`. An unsupported action, unresolved policy dependency or lost mark or script blocks saving. The API reports `unresolved_rule_mark`, `invalid_rule_mark`, `invalid_rule_script`, `unsupported_rule_mark` and `unsupported_rule_script` at the affected fields. Scripts are treated as data throughout review and confirmation.

- To save, send `POST /fwclouds/:fwcloud/profiles/from-source/confirm` with `{"captureId":"<uuid>","acceptWarnings":true}`. Omit `acceptWarnings` for a clean capture. Missing acceptance when warnings exist returns `422` and leaves the capture available. The response on success is `201` with the saved profile and its structured warnings. Never send a model or metadata to this endpoint.
- To discard, send `POST /fwclouds/:fwcloud/profiles/from-source/cancel` with `{"captureId":"<uuid>"}`. It returns `204` with no body. Preview and cancellation leave the catalog, file and both version slots unchanged.
- The server freezes the snapshot at capture time. Later source edits require a fresh capture to include them. Confirmation rechecks permissions, claims the ID once and uses the existing atomic file store. A successful update preserves the template ID and moves the former `latest` into `previous`. A conflicting create, deletion or change to either slot returns `409`. After a conflict or failed write, request a new preview.
- Valid previews expire after ten minutes at `expiresAt` (UTC). They live in memory on the API worker that created them. Use worker affinity across these requests. Restarting the worker clears pending captures. Expired, unknown, consumed, cancelled or inaccessible IDs return `404`. Request a new preview if needed. Each user may have ten pending captures per worker (`429`). Total storage is bounded at 1,000 captures and 64 MiB per worker (`503`).

## Recovering a failed replication profile application

Check `data.application` on an apply result or `errors.application` on an exception. Use `GET /fwclouds/:fwcloud/profile-applications` to find pending operations after reopening the wizard. When cleanup is incomplete, use `POST /fwclouds/:fwcloud/profile-applications/:operationId/cleanup` to retry cleanup. This endpoint never reapplies a template. See [application ownership, rollback and recovery](docs/replication-profile-application-recovery.md) for states, permissions and failure tests.

## Replication profile import and export

`GET /fwclouds/:fwcloud/assistant/profiles/:code/export?templateId=:templateId` downloads a portable JSON template with `Content-Type: application/json` and an attachment filename. `POST /fwclouds/:fwcloud/assistant/profiles/import` accepts that document as an `application/json` request body and returns the created profile with its own `templateId` and HTTP `201`. Both routes also accept the existing `/fwclouds/:fwcloud/profiles/` prefix. Normal authentication, FWCloud access and mutation confirmation rules apply.

The version 1 document format is:

```json
{
  "format": "fwcloud-replication-profile",
  "formatVersion": 1,
  "profile": {
    "code": "office-template",
    "name": "Office Template",
    "description": "Office firewall configuration",
    "category": "Custom",
    "targetKind": "firewall"
  },
  "versions": {
    "latest": {
      "model": {
        "compatibility": { "target_kinds": ["firewall"] },
        "provision": {
          "interfaces": [{ "name": "eth0", "role": "wan" }],
          "rules": []
        }
      }
    }
  }
}
```

`profile.code`, `profile.name`, `profile.targetKind` and `versions.latest.model` are required. `targetKind` supports `firewall` and `cluster`. Description and category default to `null`. A `scope`, which documents exported before scopes were removed carry, is accepted and ignored. `versions.previous` may be absent or `null`, or contain another complete `model`. Export includes `previous.metadata` with the same portable fields as `profile` to preserve that revision's deployment settings; when omitted on import, the previous version inherits `profile`. Its code must match the profile code. Only `latest` and `previous` are supported. Models retain their full configuration and extension fields and pass the existing profile validator. Unknown document, version and metadata fields are rejected.

Export includes stored external object snapshots and stable `referenceId` relationships. Source database IDs and response-only object resolution data are removed. Import validates snapshots through the existing object validators without querying or creating destination objects. Missing objects are resolved or recreated through the normal confirmed apply operation. Credentials and secret fields are rejected by the profile validator.

Imported templates are always custom templates owned by the authenticated user, including copies of built-in templates. They are available from every FWCloud their owner can access and are private to that owner. Both versions go to one new file of the owner, `DATA/templates/<user>/<code>.json` by default, written in a single step: a failure leaves no file behind. Import never overwrites an existing file, even one that is not a valid template.

Names must be nonempty, at most 255 characters, and cannot contain dots, path separators, control characters or unsafe filesystem characters. A duplicate code or name in the owner's namespace returns HTTP `409` with portable conflicting metadata in `errors.conflicts`; edit `profile.code` or `profile.name` before retrying. Unsupported formats, unsupported versions and invalid definitions return `422`; malformed JSON returns `400`. Imports exceeding `REPLICATION_PROFILES_IMPORT_MAX_SIZE` (default `2097152` uncompressed bytes, config key `replication_profiles.import_max_size`) return `413`. The size limit applies while reading the request body, including compressed requests.

## Replication profile catch-all rules

FWCloud ends each INPUT, OUTPUT and FORWARD policy of both IP families with one catch-all rule (`policy_r.special = 2`). Its action decides what happens to the traffic no other rule matches. NAT policies have no catch-all rule. A template keeps these rules in `catchAllRules`, next to `rules`, in `provision`:

```json
"catchAllRules": [
  { "chain": "input", "ipVersion": 4, "action": "deny", "active": true, "options": 0, "comment": "Catch-all rule." },
  { "chain": "output", "ipVersion": 4, "action": "deny", "active": true, "options": 2, "comment": "Catch-all rule." },
  { "chain": "forward", "ipVersion": 6, "action": "reject", "active": true, "options": 4 }
]
```

- `chain` (`input`, `output` or `forward`), `ipVersion` (`4` or `6`) and `action` are required. `action` is `accept`, `deny` (compiled as DROP) or `reject`, the actions FWCloud allows on a catch-all rule. Each policy can appear only once. Other fields are rejected, because a catch-all rule matches everything that reaches the end of its policy.
- `active` (boolean), `options` (the native `policy_r.options` bitmask, such as LOG `4` or STATELESS `2`), `comment`, `mark`, `run_before` and `run_after` are optional. When one is omitted, the destination keeps its own value. A `null` mark or script removes the destination's. See [Replication profile rule marks and scripts](#replication-profile-rule-marks-and-scripts).
- Capturing a firewall or cluster stores the catch-all rule of every filter policy, whether or not it was changed from FWCloud's default. A catch-all rule the template cannot represent makes the capture fail with HTTP `422` and names its policy. This applies to an action other than ACCEPT, DENY or REJECT, a restriction to one cluster node, a negation or validity period, a reference to interfaces or objects, or a second catch-all rule in the same policy.
- Applying a template in `replace_defaults` mode updates the destination's catch-all rule of each listed policy in place, so no second catch-all rule is created. A policy without a catch-all rule gets one as its last rule. The result's `catchAllRules` lists every one with its `previous` and `next` settings, `targetRuleId`, and whether it `changed`. Each change also appears in `warnings`, for example `Catch-all rule of OUTPUT IPv4: action ACCEPT -> DENY.`. A `dry_run` preview defaults to `replace_defaults` and reports the same entries without writing any rules. A rule it would create has `targetRuleId: null`.
- To preview a merge, send `"mode": "dry_run", "previewMode": "merge"` to the template's `/apply` endpoint. Confirm with `"mode": "merge"`. Both responses return `effectiveCatchAllRules` in template order, including matches. The `catchAllRules` change list is omitted. When the template declares no final rules, both lists are omitted.
- An invalid `catchAllRules` entry is rejected with HTTP `422` when the template is saved, imported or validated. It is also rejected before any write when the template is applied. No action is ever replaced by a default.
- Applying a template never deletes catch-all rules. This includes templates saved before catch-all rules were captured. When a template has no entry for a policy, the destination keeps its own catch-all rule and action, moved below the provisioned rules. A missing entry is never taken as ACCEPT or DENY.

### Reading a merge result

Each entry identifies one filter policy by `chain`, `ipVersion` and `policyTypeId`. Display `effective` as its final rule. `requested` contains only the settings the template supplied, including explicit clears. In this example OUTPUT IPv4 keeps accepting traffic even though the template requests DENY.

```json
{
  "chain": "output",
  "ipVersion": 4,
  "policyTypeId": 2,
  "targetRuleId": 42,
  "requested": { "action": "deny" },
  "effective": { "action": "accept", "active": true, "options": 2, "comment": "Catch-all rule." },
  "differs": true
}
```

If the destination has no final rule, `effective` and `targetRuleId` are both `null`. Merge leaves the rule absent. A difference or a missing rule sets `differs` to `true` and adds a `different_catch_all_rule` conflict. These conflicts are informational and allow the merge to proceed. A match has `differs: false` and produces no conflict.

## Replication profile rule marks and scripts

A policy rule's packet mark (`policy_r.mark`) and its `run_before` and `run_after` scripts travel with the rule, in `rules` and `catchAllRules`:

```json
{
  "chain": "forward",
  "ipVersion": 4,
  "action": "accept",
  "mark": { "code": 100, "name": "secondary-wan", "comment": "Policy routing through WAN 2" },
  "run_before": "logger -t fwcloud \"before the rule\"",
  "run_after": null
}
```

- `mark` holds the code, name and optional comment of the FWCloud mark, never its database id. Applying a template uses the destination FWCloud's mark with the same code. If there is none, the application creates it in the objects tree, as the mark API does, and a `dry_run` preview warns that it would. Warnings also name a mark whose template name differs from the destination's. They also name a mark that no active routing rule of the destination uses, or that its routing rules do not cover on a cluster node a marked rule applies to: marking traffic does not route it. SNAT and DNAT rules cannot have a mark. FWCloud compiles marks for IPv4 INPUT, OUTPUT and FORWARD rules only. An IPv6 rule keeps its mark without effect, as it has in FWCloud.
- `run_before` and `run_after` are the shell code FWCloud places before and after the rule in the generated firewall script. Templates keep them verbatim. Capturing, validating, importing, previewing and applying a template never run them. A script must pass the policy rule API's validation and fit the 65535-byte column. It must not embed credentials (private keys, credentials in URLs, `Authorization` headers, and secret-like variables, options, URL parameters, JSON keys or HTTP headers with a literal value) or reference sensitive local paths (`../`, `/etc/shadow`, `~/.ssh/`, `/run/secrets/`). A secret the firewall keeps is accepted, such as `TOKEN="$TOKEN"`, `TOKEN=$(cat /etc/fwcloud/token)` or `--password-file=/etc/rsync.pass`, and so is prose such as `# token: rotated weekly`. Error messages name the rule, the field and the setting holding a credential, never a value.
- A missing field, `null` and an empty script all mean that a rule has none. Captured templates store `null` explicitly for catch-all rules, so the destination's catch-all rule ends up like the source's.
- Capturing fails with HTTP `422` instead of dropping a mark or a script. This happens with an invalid script, a mark that cannot be resolved in the source FWCloud, or a mark or script on a special rule. FWCloud generates the stateful, Docker, CrowdSec and Fail2Ban rules from the firewall options, and hook script rules cannot be templated yet. Saving, importing or applying a template rejects invalid marks and scripts the same way.
- Applying or previewing a template on a VyOS firewall fails before any write if a rule it would write has scripts: the VyOS compiler only runs the code of hook script rules. Merge mode writes no catch-all rule, so it only reports their differences. If a mark cannot be resolved or created, or a rule cannot be saved, the application stops with an error naming the rule and the field. If a rule reference fails, the API rolls back the application, including earlier rules. On failure, `applied` is `false` and `createdRules` describes attempted writes. Check `application.resources` for their cleanup status. `createdRules` includes the mark and scripts of every rule, so a preview shows what will be recreated.

## Replication profile policy copies

A template's policy (its interfaces, rules, catch-all rules, routing and system settings) is `provision`. Templates saved by earlier editors may also hold a copy of it in `policyStructure`, `policy_structure`, `templateStructure` or `template_structure`. A template can never show one policy and apply another:

- `provision` is the policy that is validated, previewed and applied, even when it is empty. Only a template without `provision` uses a copy, the first one in the order above. Capturing a firewall or cluster stores `provision` only.
- Every copy gets the same validation as `provision`. Copies keep the leniencies of earlier editors where an application reads them the same way: an interface without a role takes its name as the role, `null` interfaces, rules, routing or system settings are empty, and an empty chain is `forward`.
- When a template has more than one copy, all of them must describe the policy `provision` describes. They are compared as an application reads them, setting by setting: the order of the rules and each rule's chain, IP version, action, interfaces, objects, services, negation, enabled state, options (such as LOG or STATELESS), validity period, cluster node, mark, scripts and comment, then catch-all rules, routing and system settings. Spellings an application reads the same way are equal, such as `FORWARD` and `forward`, an omitted `active` and `true`, or interfaces listed in another order. Values an application treats differently are not, even when one of them is omitted. For example, a rule without a comment is saved with `Provisioned by replication profile.`, so it differs from a rule with an empty comment. A catch-all rule without a mark keeps the destination's, so it differs from one with `"mark": null`, which removes it. Having the same number of rules never makes two copies equal.
- Each difference is rejected with a `REPLICATION_PROFILE_POLICY_MISMATCH` error, up to ten per copy. The error names the copy and the place where it differs, never a value:

  ```json
  {
    "code": "REPLICATION_PROFILE_POLICY_MISMATCH",
    "message": "model.policyStructure and model.provision describe different policies: they differ at rules[0].action.",
    "path": "model.policyStructure.rules[0].action",
    "severity": "error"
  }
  ```

  Copies are compared once a template has no other validation error. Saving a profile or a version, and importing either version, return these errors in `errors.profile` with HTTP `422` and write nothing. `POST /fwclouds/:fwcloud/profiles/validate` returns them with `valid: false`.
- Stored templates are not migrated. A template with one copy, or with copies that describe the same policy, keeps working as stored. A stored template whose copies differ is never repaired, and neither copy is chosen. The catalog lists it with `templateError` (reason `invalid_model`) and `model: null`. Showing, exporting or applying it returns HTTP `500` with the errors in `errors.template`, before anything is written. The `latest` and `previous` versions are checked separately, but an export includes both, so it fails if either is invalid. A new version cannot be saved and a rollback cannot be made while `latest` is invalid. To correct a template, delete the invalid version or the whole profile and create it again. Deleting `latest` restores `previous`.
- `POST /fwclouds/:fwcloud/profiles/:code/:profileVersion/apply?templateId=:templateId` returns the resolved `templateId`, `origin` and `previewHash` in every mode. This SHA-256 fingerprint covers the resolved template ID, version slot, internal revision and stored model. Send the `dry_run` preview's hash in the request body for application and any preceding VPN provisioning (`POST .../:profileVersion/vpn?templateId=:templateId`). A mismatch returns HTTP `422` before any changes, without a new hash. Generate a fresh preview to confirm the new selection or revision. Parameters, mappings and the target still come with each request. Requests without `previewHash` remain supported. A hash other than 64 lowercase hexadecimal characters is rejected with HTTP `422`.

## Assisted Profile agent transport

`AgentHttpClient` is the single production transport for Assisted Profile generation. It connects directly to the configured agent's `POST /generate` endpoint and authenticates every request with `X-API-Key`. Agent traffic does not use application intermediaries, and proxy environment variables such as `HTTP_PROXY` and `HTTPS_PROXY` are ignored for this connection.

Production deployments must use an `https:` agent URL. Certificate verification is always enabled; `ASSISTED_PROFILE_AGENT_CA_FILE` may point to a PEM CA bundle for deployments using a private CA. In Compose, configure the agent service name as the URL host (for example, `https://fwcloud-ai-agent:8443`) and place both services on a network that permits this direct connection.

| Variable                                      | Default  | Purpose                                   |
| --------------------------------------------- | -------- | ----------------------------------------- |
| `ASSISTED_PROFILE_AGENT_URL`                  | none     | Required direct agent base URL            |
| `ASSISTED_PROFILE_AGENT_API_KEY`              | none     | Required service key; never logged        |
| `ASSISTED_PROFILE_AGENT_CONNECT_TIMEOUT_MS`   | `10000`  | TCP/TLS establishment timeout             |
| `ASSISTED_PROFILE_AGENT_READ_TIMEOUT_MS`      | `180000` | Response/read timeout for local inference |
| `ASSISTED_PROFILE_AGENT_CA_FILE`              | none     | Optional readable PEM CA bundle           |
| `ASSISTED_PROFILE_GENERATION_QUEUE_MAX_DEPTH` | `3`      | Maximum waiting generations               |

Initialization rejects a missing URL or API key, an unsupported protocol, non-positive or invalid timeout values, an invalid CA path/bundle, and non-HTTPS URLs in production.

Only a failure proven to occur before request establishment is retried, exactly once (two attempts total). Avoiding duplicate inference takes precedence over automatic recovery.

| Result                                                                      | Automatic retry |
| --------------------------------------------------------------------------- | --------------- |
| Connection-establishment failure before the request can reach the agent     | Exactly once    |
| Read timeout or cancellation                                                | Never           |
| HTTP `429`, any other `4xx`, or any `5xx`                                   | Never           |
| TLS handshake/certificate failure before a secure connection is established | Exactly once    |
| Response parsing, invalid HTTP response, or API-1 contract/version failure  | Never           |
| Unclassified transport failure after request establishment                  | Never           |

Every successful HTTP response is parsed as untrusted input and validated by the vendored API-1 contract gateway before application code can receive it. Response bodies and credentials are not logged by default.

## Assisted Profile generation queue

`GenerationQueue` is the process-local admission boundary that generation orchestration must use before calling `AgentHttpClient`. It is a FIFO queue with one active slot. `ASSISTED_PROFILE_GENERATION_QUEUE_MAX_DEPTH` limits waiting requests only, so the default permits one active plus three waiting generations. A value of `0` permits one active generation and rejects every request that would need to wait. Negative, fractional, and unsupported values fail configuration validation.

The queue rejects a full waiting list with HTTP `503` and code `ASSISTED_PROFILE_GENERATION_QUEUE_SATURATED`. It also reserves each accepted `user_id + fwcloud_id` pair until the job succeeds or fails. A duplicate receives HTTP `409`, code `ASSISTED_PROFILE_GENERATION_ALREADY_IN_PROGRESS`, and the existing `generation_id`. The guard is released on every terminal path before the next FIFO job starts.

Queue lifecycle updates use the request-scoped `Channel` created after normal FWCloud authorization. They are delivered only on the requesting user's channel:

| Event                                   | Meaning                        |
| --------------------------------------- | ------------------------------ |
| `assistant.generation.queued`           | Accepted with initial position |
| `assistant.generation.position_changed` | Moved forward in the wait list |
| `assistant.generation.started`          | Entered the sole active slot   |
| `assistant.generation.completed`        | Generation completed           |
| `assistant.generation.failed`           | Generation failed              |

Each payload includes its stable `generation_id`, FWCloud and user identifiers, status, number of waiting jobs, and timestamp. Position `0` is the active slot, position `1` is next, and position `2` is the second waiting request. Events never contain prompts or generated proposals. Operational logs expose queue depth, active generation id, and wait/execution durations; the queue's safe `stats` snapshot exposes enqueue, rejection, completion, and failure counters. Neither includes request or proposal bodies.

Client disconnection is not user-facing cancellation. The initial implementation lets an accepted job finish normally: queued work remains queued and an active request is never retried or duplicated. Regardless of how its execution callback settles, the queue releases the user/FWCloud guard. Cancellation can be added later at the orchestration boundary when disconnect propagation is reliable.

> The in-process queue guarantees strict serialization only inside one `fwcloud-api` instance.

It is not a distributed lock. For multi-instance deployment, keep this queue for local backpressure and UX, but move the authoritative limit to a semaphore in `fwcloud-ai-agent`: the agent accepts at most one active inference, returns a deterministic busy response to additional callers, and every API instance continues classifying that response through `AgentHttpClient`. Introduce a shared external coordinator separately only if distributed queueing becomes necessary.

## Audit event categories

Run the database migrations (`npm run fwcloud -- migration:run`) before deploying this API.
The audit log list and detail responses include nullable `eventType` and `outcome` fields.
Existing response fields and descriptions remain available.

`GET /auditlogs?event_type=compilation,installation` filters by one or more categories.
A single value (`event_type=login`) and repeated query parameters
(`event_type=login&event_type=logout`) are also supported. Unsupported or empty values
return HTTP 422. Omit `event_type` to display all accessible events, including historical
records. The filter combines with existing date, username, session, FWCloud, firewall,
cluster and source IP filters, `limit`, `page`, and `cursor`. Filtering and total counts
are computed in the database before page limits are applied. Cursor totals describe the
remaining matching records after the cursor, preserving the existing API behavior.

| Category | Classification |
| --- | --- |
| `compilation` | Policy compilation routes (including rule compilation), or a `compile` route action. |
| `installation` | Policy installation routes, or an `install` route action. |
| `creation` | Explicit add/create/store/clone/copy actions, known legacy collection creation routes, or POST responses with status 201. |
| `modification` | Explicit update, move, assignment, attachment, enable/disable, lock/unlock and sync actions; otherwise PUT/PATCH operations. |
| `deletion` | DELETE operations, explicit delete/remove actions, and the legacy firewall deletion instrumentation. |
| `login` | POST `/user/login`. |
| `logout` | POST `/user/logout`. |
| `other` | Newly recorded operations without a reliable classification, including internal events unless explicitly categorized. |

Classification uses route actions, paths and HTTP operation metadata, never free text
descriptions or client-supplied operation hints. Compilation and installation take
precedence over generic modifications. Read operations remain excluded. Historical
records retain a null category and outcome; the migration does not guess their category
or backfill authentication events. They remain visible when no category filter is set.

Authentication events are recorded once on response completion, with `outcome` equal to
`success` or `failure`, request start time, duration, source IP and HTTP status. An
interrupted response is a failure. Successful logins use the authenticated session identity;
logout snapshots the identity before session destruction. Failed logins have null user,
username and session references, with no lookup of the attempted username. Administrators
can read anonymous failures; regular users can read only their own authentication events,
even when another event shares their session reference. Existing access policies for other
audit records are preserved.

Authentication payloads contain only method, route path (without query strings), HTTP
status, duration, source IP, category and outcome. Request bodies, headers, query parameters,
response bodies, credentials, TFA codes and raw session cookies are excluded. Session
references use the existing numeric audit identifier rather than the session cookie.
Audit persistence failures do not change authentication responses or session handling.

The audit panel in `fwcloud-ui-src` provides a category multiselect. Empty selection means
all events; its clear action resets only the category selection, and the existing filter
reset clears all editable filters. Changing categories resets pagination, preserves the
remaining filters and stores the selection with the existing filter preferences. List
and detail views show category and authentication outcome, with labels for unauthenticated
and historical events.

## Policy rule copy and move

`PUT /policy/rule/copy` and `PUT /policy/rule/move` paste the rules in `rulesIds` next to
`pasteOnRuleId`: above it with `pasteOffset: -1`, below it with `pasteOffset: 1`. They keep
the policy order of the selected rules, whatever the order of `rulesIds`. For copies,
`pasteOffset: 0` pastes above the rule. For moves, it keeps the rules where they are and only
changes their group.

The optional `idgroup` sets the group of the pasted rules:

| `idgroup` | Group of the pasted rules |
| --- | --- |
| Omitted | The group of `pasteOnRuleId` (previous behavior). |
| `null` | No group. Allowed only at a group boundary, e.g. above the first rule or below the last rule of a group. |
| Group id | The group of `pasteOnRuleId` or of the rule on the other side of the insertion point. |

Values that would split a group, or `null`/another group with `pasteOffset: 0` on a move, return
HTTP 400 "Not allowed". Unknown groups and groups of other firewalls return HTTP 400 "Not found".
Moves run in a single transaction and remove the groups they leave empty.

## FWCloud export credentials

FWCloud exports leave out the credentials encrypted with the key of the console (`crypt.secret`),
because another console cannot decrypt them:

| Category | Stored in | Value in the export |
| --- | --- | --- |
| `ssh_username`, `ssh_password` | `firewall.install_user`, `firewall.install_pass` | `null` |
| `agent_api_key` | `firewall.install_apikey` | `null` |
| `wireguard_keys` | `wireguard.public_key`, `wireguard.private_key` | `''` |
| `ipsec_psk` | `ipsec_opt.arg` of the `<<psk>>` option | `''` |

The rest of the configuration is exported as before, including the communication settings
(protocol, install address, interface and port). The snapshots of the FWCloud are copied into the
export the same way. Credentials that were not set (`null` or `''`) are kept: an empty API key is
valid for agents that have API keys disabled. Exporting does not change the FWCloud or its
snapshots, and snapshots keep their credentials.

`POST /fwclouds/import` returns the imported FWCloud as before, plus `migration_warnings`: the
resources whose credentials must be configured again. The list is empty when there are none.

```json
"migration_warnings": [
  {
    "reason": "omitted_from_export",
    "type": "wireguard",
    "id": 42,
    "name": "WireGuard-Server",
    "parent": { "type": "firewall", "id": 7, "name": "fw1" },
    "credentials": ["wireguard_keys"]
  }
]
```

- `reason` is `omitted_from_export`, or `incompatible_encryption_key` for an export made before
  this change by another console. Such an export still carries its credentials, encrypted with the
  key of the other console; the import drops them before storing anything.
- `type` is `firewall`, `cluster_node`, `wireguard` or `ipsec`, and `id` is the imported id.
  Cluster nodes have their cluster as `parent`. VPN configurations have their firewall or cluster.
- `credentials` lists the categories of the table above. Warnings never include values.

Restoring a snapshot made by another console drops its credentials the same way. Snapshots made by
this console restore their credentials.

Until their credentials are configured again, installing these resources returns HTTP 400 with
the reason, for example "SSH credentials are required to connect to firewall 'fw1'" or "The
WireGuard keys of 'WireGuard-Server' are not configured". SSH credentials, API keys and PSKs are
configured again with the usual edit routes. WireGuard keys identify the configuration to its peers,
so they have their own routes:

| Route | Body | Result |
| --- | --- | --- |
| `PUT /vpn/wireguard/keys/restore` | `fwcloud`, `wireguard`, `private_key` | Restores the original keys. `private_key` is encrypted with the PGP key of the session. The public key is derived from it, so the peers keep working. |
| `PUT /vpn/wireguard/keys/regenerate` | `fwcloud`, `wireguard` | Generates new keys. The peers must be configured again with the new public key. |

Both routes return HTTP 204 and mark the WireGuard server to be installed again. They return HTTP
400 when the configuration already has keys.
