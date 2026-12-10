# FWCloud-API
This is the repository for the API REST of the <a href="https://fwcloud.net">FWCloud</a> project.<br>
Please, go to our main website for full information about it:<br>
https://fwcloud.net

FWCloud's source code is published under the free software license <a href="http://www.gnu.org/licenses/agpl-3.0.en.html">GNU AGPL, v3</a> and thus is freely available for download, use and share.<br>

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
