# Replication profile application recovery

## Confirmed failure

The wizard creates a standalone firewall or a cluster in a separate request. It can also discover interfaces and configure the target before sending its ID to the profile API. After a failed application, the wizard's `removeFailedTarget` calls `PUT /firewall/del` or `PUT /cluster/del` for a new destination.

Both paths leaked shared objects on API revision `4b57f0308`. The reproduction used a disposable MariaDB 10.11 database, an empty destination catalog and a captured rule with an address group and a service group.

1. Install a `BEFORE INSERT` trigger on `policy_r` that raises `SIGNAL SQLSTATE '45000'`.
2. Call `POST /fwclouds/:fwcloud/profiles/:code/latest/apply` in `merge` mode. The resolver creates the shared objects, both groups and their memberships. The first rule insert fails. The API returns `422` with `Rule 1: could not save the policy rule.`
3. Call the same deletion endpoint as the wizard. Both endpoints return `204`. Query the destination tables after deletion.

| Remaining rows per destination | Original standalone | Original cluster | With rollback, either kind |
| ------------------------------ | ------------------: | ---------------: | -------------------------: |
| `firewall`                     |                   0 |                0 |                          0 |
| `ipobj`                        |                   5 |                5 |                          0 |
| `ipobj_g`                      |                   2 |                2 |                          0 |
| `ipobj__ipobjg`                |                   5 |                5 |                          0 |

The five objects were a network (type 7), address (5), range (6), TCP service (2) and UDP service (4). The groups were address (20) and service (21). The fixed API removes these writes **before** the wizard deletes the target.

`ClusterService.remove` removes the member firewalls. `FirewallService.remove` and `Firewall.deleteFirewall` handle the firewall's routing and system configuration, policy and policy links, VPN configurations and prefixes, interfaces and their addresses, tree and firewall data. Target bindings cascade on deletion. Shared catalog entries have their own lifetime. The same ownership gap applies to independently created hosts, DNS objects, marks, shared tree nodes and PKI. Those additional types were identified by inspection, outside the two-group reproduction.

## Write boundaries

`ProfileApplicationService` checks authorization, template availability, scope, target and preview compatibility. A target ID always represents an existing destination at this boundary, even when the wizard just created it. The API records the target and cluster members as reused. It never infers permission to delete a firewall from an apply request. A successful separate `/vpn` request also owns its own resources. A later `/apply` can reuse those VPN IDs.

| Stage                       | Destination changes                                                                                                                   | Previous transaction coverage                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Firewall settings           | Options, status and generated special rules for affected nodes                                                                        | Separate transaction with manual compensation                                                                                                    |
| VPN provisioning            | CAs, certificates, prefixes, VPN configurations and options, tunnel interfaces, address and network objects, tree nodes and PKI files | Independent model writes and in-memory undo actions                                                                                              |
| Declarative provisioning    | Interfaces, addresses, networks, ranges, services, hosts and their interfaces, groups and memberships, marks, tree nodes              | Individual saves and callback queries in `ObjectBindingResolver` and the policy engine                                                           |
| Policy                      | Groups, rules, references, ordering, defaults and catch-all changes                                                                   | Source-policy copy used `applyPlan`'s transaction. Declarative rules and links were independent, with a separate transaction for default removal |
| Routing and system services | Routing tables, routes, routing rules, DHCP, Keepalived, HAProxy, related links, ordering and status                                  | Native service writes and local transactions                                                                                                     |
| Final bindings              | Role and interface address mappings in `profile_object_binding`                                                                       | Written only after successful provisioning. They cover a subset of resources and disappear with the firewall                                     |

Real `/apply` and `/vpn` requests take a database advisory lock per FWCloud across workers. The existing apply mutex and preview fingerprint checks remain in place. Direct policy service calls use the same operation when writing, creating one only if the caller has none. Dry runs create no destination resources. An unresolved operation blocks new profile applications and VPN provisioning for that FWCloud.

The service creates a `profiles.apply.pending` row in `audit_logs` before changing the destination. Its ID is the operation ID. Failure to start the log stops the operation. Pending rows survive audit archival and target deletion. Completed rows become `profiles.apply` and follow normal audit retention. This uses the existing schema.

All SQL writes share one InnoDB transaction at `READ COMMITTED`. At `REPEATABLE READ`, MariaDB 11.6.2 and later would reject the final log update after a PKI checkpoint and roll back the application. With binary logging enabled, `binlog_format` must be `ROW` or `MIXED`. `ScopedDataSource` lends its runner only to the application's asynchronous call chain, including legacy queries and cached repositories. Nested transactions use savepoints. An unsuccessful query prevents further writes in that scope. A returned error, an unapplied plan or a thrown exception rolls back the whole transaction. InnoDB undoes dependent inserts and restores updates and deletes. The service then checks the recorded primary keys for rows that remain. This preserves pre-existing rows and their other references without issuing compensating deletes by ID. The success marker commits with the destination changes.

The operation records generated IDs and composite relationship keys, plus reused bindings. Each resource inherits `operationId` and `fwCloudId` from its enclosing operation. It has `type`, `id`, optional catalog `objectType`, `creation` (`created` or `reused`), `cleanup` (`pending`, `removed`, `failed` or `not_required`) and an optional cleanup `error`. The inventory excludes request credentials and SQL parameters. It is stored intact even when larger than a normal audit summary.

Easy-RSA writes outside InnoDB. Before creating a staging directory, the service persists a checkpoint on a separate connection. It generates files in an operation-specific directory and publishes them with an ownership marker before commit. Recovery processes directories in reverse order. A published directory requires a matching marker and no live CA. Missing paths count as removed. A failed or interrupted cleanup leaves the checkpoint available to another session.

## Client and operator recovery

All routes below require the existing application permission for `:fwcloud`. The operation lookup includes the FWCloud ID. A different cloud cannot retrieve or clean an operation by guessing its ID.

| Route under `/fwclouds/:fwcloud`                  | Response                                                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /profile-applications`                       | `data` lists pending operations, including active requests and interrupted checkpoints                                                            |
| `GET /profile-applications/:operationId`          | `data` contains one operation while the audit entry is retained                                                                                   |
| `POST /profile-applications/:operationId/cleanup` | Empty body. Returns the current operation in `data`, with `200` on completion or `409` for remaining dependencies. A busy lock also returns `409` |

Read `data.application` on an application result, including a `422` result, or `errors.application` on a recovery exception. A lost response can be followed by listing pending operations. A failed rollback acknowledgement returns `503` and requires verification. The API discards the connection and guards updates with the pending marker so a successful commit cannot be overwritten.

- `running` means the writer holds the application lock. A checkpoint left behind after the writer loses the lock is reported as `reconciliation_required`.
- `applied` means the destination and success marker committed together. Cleanup is a no-op.
- `rolled_back` means the application failed and its resources have been removed. Repeated cleanup is a no-op.
- `reconciliation_required` means cleanup could not be confirmed. Inspect the operation error and resource errors. Retry cleanup after resolving file access issues. A retry checks outstanding SQL keys and file ownership. A live dependency or an ambiguous ID stays protected. Verify the actual owner and references before any manual change. Never delete an unrelated object to clear a pending operation.

Cleanup never reruns a template. After successful recovery a user can explicitly start a new application.

## Regression tests

Use only a disposable test database. The test harness rebuilds the schema and these tests install temporary failure triggers. With binary logging enabled, the default in MySQL 8, creating a trigger requires `SUPER` unless an administrator sets `log_bin_trust_function_creators = 1`. The CI MySQL 8 job sets it. With the test environment configured and TypeScript compiled, run the focused cases with

```sh
node_modules/.bin/mocha --timeout 99999 --exit \
  dist/tests/e2e/api/replication-profile/replication-profile-{custom-groups,recovery}.e2e.spec.js \
  --grep 'orphan shared|application recovery'
```

The tests compare database state before and after the fault, exercise both wizard deletion endpoints, simulate a lost rollback connection and check a recycled ID referenced by an unrelated rule. The PKI cases use real directories and substitute Easy-RSA commands to inject deterministic failures. They check a failed post-publication commit step, a live replacement CA, access from a new session, unauthorized requests, repeated retries and a subsequent successful application.
