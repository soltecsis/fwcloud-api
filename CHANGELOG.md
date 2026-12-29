# Changelog
All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).


## [3.0.1] - 2026-12-29
### Fixed
- The API now requires 8–64 characters, uppercase and lowercase letters, a digit and a punctuation mark or symbol when setting FWCloud user passwords. Existing passwords still work for login.
- CrowdSec cluster installation can resume after LAPI master preparation, connectivity, or partial Machine installation failures while preserving completed nodes.
- Cancelling an incomplete CrowdSec cluster installation cleans up started nodes in reverse order and reports cleanup failures.
- Cluster policy installation uses the correct FWCloud identifier when looking up the CrowdSec Firewall Bouncer backend.
- Comparing the current compilation with an installed policy over SSH now supports older scripts without compilation or installation date metadata.

### Changed
- Updated npm packages to the latest versions


## [3.0.0] - 2026-12-14
### Added
- CI workflows for SonarQube code analysis, Trivy dependency vulnerability scanning, and Gitleaks secret scanning.
- CrowdSec REST API for firewalls and clusters, covering installation, status, Console enrollment, collections, decisions, alerts, Machines, Bouncers, and system-tree access.
- CrowdSec Local API and Machine deployment modes, including cluster orchestration and manually configured external Local APIs.
- CrowdSec Firewall Bouncer compatibility, blocking statistics, collection acquisition log-path management, and Systemctl service actions.
- FWCloud imports return `migration_warnings` for affected credentials, including those discarded from older exports encrypted with another console’s key.
- WireGuard configurations with missing keys can have their keys restored or regenerated.
- Read-only users (`role: 3`, Viewer) can be created or assigned by administrators and consult explicitly permitted endpoints for their assigned FWClouds. Requests to modify data, manage locks or access unclassified endpoints return HTTP 403.
- Audit log events are classified by category (`compilation`, `installation`, `creation`, `modification`, `deletion`, `login`, `logout` and `other`), and the audit log list can be filtered by one or more categories with the `event_type` query parameter. Unsupported or empty values return HTTP 422.
- Login and logout requests are now recorded as authentication events with a `success` or `failure` outcome, excluding credentials, request bodies and session cookies. Failed logins are stored without user or session references.
- Audit logs can be sorted by start or end time, in ascending or descending order, with the `sort_by` (`start`, `end`) and `sort_order` (`asc`, `desc`) query parameters, including cursor pagination. Events without a known end time are listed last.
- Requests answered with a confirmation token challenge are now identified in audit logs and can be excluded from the list with `exclude_confirmation_token_requests=true`.
- Audit log list and detail responses include the nullable `eventType`, `outcome` and `confirmationTokenChallenge` fields. Historical records keep these values as null.
- Policy rule copy (`PUT /policy/rule/copy`) and move (`PUT /policy/rule/move`) accept an optional `idgroup` with the destination group. When it is omitted, rules join the group of `pasteOnRuleId` as before. `null` places them outside any group, immediately above or below a group when its first or last rule is the reference. The group must border the insertion point: unknown groups or groups of other firewalls return "Not found", and values that would split a group return "Not allowed".
- Authorized users can list configured clients for an OpenVPN, WireGuard or IPSec server in JSON or download a CSV, including certificate common names, configured IP addresses and client status metadata.
- Firewall policy script history, content and comparison are available through Agent and SSH, including compilation and installation dates.
- The current compiled firewall policy can be compared with the installed policy through Agent or SSH without installing it. For clusters, the comparison uses the master compilation and the selected node's installed policy.
- Policy script backup retention can be configured globally, with cleanup operations for firewalls and clusters through Agent and SSH.
- Coordinated cluster policy installation supports per-node progress and recovery of previously installed policies when an installation fails.
- Two-step login supports expiring authentication challenges for users with two-factor authentication enabled.
- Audit logs can be searched by FWCloud, firewall or cluster name or ID.
- Policy, routing, DHCP, HAProxy and Keepalived rules can be created outside rule groups.

### Changed
- Runtime and development dependencies were updated to resolve known security vulnerabilities.
- FWCloud exports omit console-encrypted credentials from the archive and its snapshots, including SSH credentials, FWCloud-Agent API keys, WireGuard key pairs, and IPsec pre-shared keys.
- CrowdSec Firewall Bouncer activation is reported separately from firewall policy installation; its setup state is tracked per node.
- Route operation policies now control read-only access, confirmation token requirements and FWCloud locking independently. Permitted consultations do not acquire locks or require confirmation tokens, and tree queries no longer initialize missing data.
- A new database migration adds the audit log category, outcome and confirmation token challenge columns, and backfills missing durations of historical records from their stored payloads.
- Compiled policy scripts record local and UTC compilation and installation dates and use strict error handling.
- Policy installation and recovery progress is synchronized with Agent and SSH output, including per-node cluster state transitions.
- Runtime and development dependencies were updated, including security-related dependency updates.

### Fixed
- Suricata activation on cluster nodes now accepts interfaces defined on the cluster master.
- Firewall policy installation now resolves DNS objects used as rule sources or destinations.
- Policy loading now handles unavailable or disabled IPv6 and reports failed policy loads correctly.
- Imported FWClouds no longer inherit session locks.
- Imports regenerate missing WireGuard key pairs and mark affected servers for reinstallation. Peers must be updated with the new public keys.
- Policy history requests report missing firewall connection settings instead of failing with an invalid URL.
- FWCloud lock acquisition is now atomic, lock release only affects locks owned by the requesting session, and expiration checks preserve locks transferred or renewed concurrently.
- Confirmation token checks are restored for routes without an explicit operation policy, preserving the existing exemptions for consultation and session endpoints.
- Negative, non-numeric or out-of-range audit log durations are now ignored instead of being reported as zero.
- Moving several policy rules keeps them together in policy order, also when moving them below a rule, and applies the move in a single transaction, so a failure leaves positions and group membership unchanged. Rules of another policy type than the destination rule are rejected, as for copies, and groups emptied by a move with offset 0 are removed, as with the other offsets.
- Cluster policy installation supports agents using the legacy policy progress protocol and reports when coordinated recovery is unavailable.
- Policy script cleanup reports connection failures and warns when the agent does not support cleanup.
- OpenVPN server network validation is enforced when saving, generating and installing configurations, modifying related network objects, and activating the service.
- OpenVPN and WireGuard systemd service instance names can contain dots.
- Policy script failures are propagated, while routing table flush failures do not interrupt policy loading.
- Easy-RSA failures and VPN client block state updates are handled correctly.
- Creation audit logs are attributed to the FWCloud, firewall or cluster that was created.
- Database backup and restore support MariaDB dump clients and suppress MySQL client warnings in console output.


## [2.5.7] - 2026-08-26
### Fixed
- Allow Suricata activation on cluster nodes when the selected network interface is defined on the cluster master.


## [2.5.6] - 2026-08-19
### Added
- OpenVPN status sampling now supports configurable sampling interval, request max lines, and cache max size per server, validated and persisted alongside the existing settings.

### Changed
- Runtime dependencies (axios, mysql2, openai, typeorm, among others) and development tooling (TypeScript ESLint, eslint, prettier, sinon, `@types/node`) were bumped to their latest compatible versions.
- The policy load script now determines the system boot state once and reuses it to skip routing reapplication and defer the Fail2Ban restart while the system is still starting up.

### Fixed
- OpenVPN status sampling file paths are now normalized consistently when saved, synced to the agent, returned by the API, and read by the status and history workers, keeping sampling in sync when the status file option changes.
- Fail2Ban special rule compilation indentation was corrected.
- Fail2Ban compilation code is now generated during policy compilation instead of being stored in policy rules, and existing stored code is removed by a data migration.
- OpenVPN `status-version` values are now restricted to supported versions 1 through 3.


## [2.5.5] - 2026-07-08
### Added
- Optimized NFTables policy compilation support.
- OpenVPN status sampling management, including persistence, API endpoints, active collector queries, agent state exposure, and server-scoped lifecycle handling.
- Generic plugin installation parameters are now forwarded to the agent, enabling parameterized plugin activation flows.

### Changed
- OpenVPN status sampling state is now stored directly on OpenVPN entities, removing legacy sampling table usage, environment import flow, and collector DTO fields.
- OpenVPN 2FA activation and deactivation progress logs were simplified for client and server flows.
- Systemctl service validation now supports `openvpn-server` units.
- Runtime and development dependencies were aligned with the supported Node.js 20 environment.
- Expose OpenVPN status sampling state in tree info.

### Fixed
- OpenVPN server installation now manages the client configuration directory correctly.
- Optimized policy cleanup no longer emits mixed IPTables and NFTables warnings.
- Firewall policy load elapsed time is calculated portably across operating systems.
- OpenVPN history and graph queries were optimized for better performance and scalability.
- Object and service tree loading now works without legacy filter flags and preserves country tree roots during repairs.
- Fail2Ban compatibility was improved with safer rule handling, command execution, and hook script rule comment formatting.
- Policy compiler source formatting now handles DNS names and different IP object types more consistently.
- Suricata plugin parameters are now validated before activation.
- OpenVPN status sampling column naming was normalized across the model and database layer.


## [2.5.1] - 2026-05-20
### Added
- New `getBody(request, requestBody)` helper in the base controller class to standardize payload reading and preserve compatibility between `@Body()` and `request.body`.

### Changed
- Automatic synchronization of the `openapi.json` version using the `package.json` version during specification generation.
- Updated the Redoc generation command (`@redocly/cli`) to a newer version and regenerated the static documentation.
- Updated firewall and FWCloud controllers to use DTOs with `@Body()` and unified body access through the helper (`this.getBody(...)`).


## [2.5.0] - 2026-05-19
### Added
- OpenAPI documentation generation based on TSOA, including generated `openapi.json`, static Redoc HTML output, and npm scripts to rebuild the specification.
- TSOA documentation coverage for FWCloud, firewall, ping, and selected legacy user, customer, firewall, cluster, and FWCloud API routes.
- OpenAPI documentation introduction, reusable documentation prompts, and a documented process for adding TSOA coverage to legacy and non-legacy endpoints.
- GitHub Actions workflow to build and publish OpenAPI static documentation on version tags.
- Optimized IPTables policy compilation mode, generating `iptables-restore` and `ip6tables-restore` blocks from firewall policy rules when the firewall `Optimized IPTables compilation` option is enabled.
- Audit log request duration and HTTP status persistence, including database migrations and API response fields for request timing and result status.
- Audit log detail endpoint, available globally and scoped to a FWCloud, with sanitized payload data and request/response details.
- OpenVPN server 2FA now ensures the `auth-gen-token` option is configured when 2FA is enabled.

### Changed
- API route documentation now declares session-cookie and confirmation-token security requirements for documented protected and mutating operations.
- Response builder typing was refined to support documented response payloads with objects, arrays, and null values.
- TypeScript lint-staged matching was narrowed to source, app, lib, and test TypeScript files.
- Audit log list responses now return summaries without full payload data, while detailed payloads are exposed through the dedicated detail endpoint.
- Audit log timestamps, filters, cursors, and descriptions were normalized around UTC `startedAt` values, duration in milliseconds, and consistent HTTP/internal event descriptions.
- Firewall policy compilation now resolves the configured compilation mode from firewall options and validates optimized compilation for IPTables firewalls only.
- Generated firewall policy scripts now provide clearer spacing, rule labels, optimized block grouping, and millisecond precision for policy installation timing.
- Updated npm packages to the latest versions, including Axios to resolve security audit vulnerabilities.

### Fixed
- OpenAPI documentation deployment triggers and paths were corrected so publishing only runs from version tags with the expected static bundle.
- Audit log lifecycle timestamps are recorded consistently in UTC, preserve millisecond precision, and keep published migration history stable.
- OpenVPN client 2FA enable flow now uploads the client CCD file to the target firewall before installing the 2FA secret.


## [2.4.1] - 2026-04-29
### Changed
- Before enabling or disabling OpenVPN 2FA, cluster and node operations now verify connectivity with each target firewall and report progress during the check.
- When OpenVPN client 2FA is enabled or disabled, the server users list is now synchronized on every target node to keep access data consistent.
- OpenVPN 2FA E2E tests were updated to mock communication `ping` checks and isolate flaky scenarios, improving test reliability.


## [2.4.0] - 2026-04-14
### Added
- Audit logs support for application changes, including HTTP requests and internal processes such as cron tasks, workers, CLI commands, and imports.
- Audit logs listing API with filtering by user, session, source IP, FWCloud, firewall, and cluster, plus pagination and cursor-based navigation.
- Audit logs archive generation and configuration endpoints for archive and retention management.
- OpenVPN two-factor authentication (2FA) management for server and client configurations, including dedicated API calls, database migration, script-based authentication, per-server user lists, and Google Authenticator secret files deployment.
- Configuration toggles to enable or disable persistence of internal audit events by source.

### Changed
- IPSec client and server handling, validation, and tests, including support for clients without associated servers and improved compatibility with legacy data.
- Runtime and development dependencies upgraded, with Node.js engine requirements and lint/test tooling aligned to the current TypeScript and ESLint stack.
- Update and installation compatibility checks now report unsupported Node.js runtime versions more clearly.
- OpenVPN status worker auditing now records summarized internal events for each iteration.

### Fixed
- OpenVPN 2FA route error codes and validation flow.
- Foreign key handling for the `crt` column in the IPSec migration.
- `checkIpsecAccess` type conversion and default assignment issues.
- TypeScript build failures related to `Error` cause handling in ES2021 environments.
- npm install conflicts, deprecated type packages, and low-severity audit issues in project dependencies.
- WebSocket RawData messages are now converted to strings before being resolved and emitted.
- Redundant FWCloud data cleanup after forced deletion.
- IPSec tree loading fallback when legacy schemas do not include the `name` column.


## [2.3.1] - 2026-01-28
### Fixed
- Node.js version in Dockerfile for Docker containers generation.

### Added
- `irqbalance` plugin support.


## [2.3.0] - 2026-01-22
### Added
- Support for compiling firewall policies to VyOS through a dedicated policy compiler.
- VyOS-specific script templates (header and footer) applied when generating policy exports.
- API validation and firewall compiler detection updated to allow selecting VyOS.
- Dangerous rules detection during policy compilation, including warning/critical flags and per-rule progress updates.
- Dangerous rules configuration loaded from JSON, plus a migration to persist dangerous-rule flags in firewall configuration.
- `firewallApplyToId` support for DHCP, Keepalived, and HAProxy rules, including cluster-wide rule handling.
- WebSocket room management for FWCloud locks, with the previous lock owner included in lock responses.

### Changed
- Express 5 routes migration with related E2E adjustments.
- Request parameter normalization now accepts bracketed array syntax.
- OpenVPN configurations are marked dirty on any option change.
- `sanitizeGroupName` now handles null input and strips leading `!` characters.
- Dangerous-rule matching normalizes IPv4/IPv6 and compiler names (IPTables, NFTables, VyOS).
- npm dependencies updated; mocha pinned to 11.3.0 to resolve audit issues.

### Fixed
- System services apply migration.
- Dangerous rules checks and loading (single import at startup and improved detection logic).
- CLI startup when loading ESM yargs.
- API call for force the lock of a FWCloud already locked by another user.


## [2.2.0] - 2025-09-30
### Added
- Support for compiling firewall policies to VyOS through a dedicated policy compiler.
- VyOS-specific script templates (header and footer) applied when generating policy exports.
- API validation and firewall compiler detection updated to allow selecting VyOS.
- API call for force the lock of a FWCloud already locked by another user.

### Fixed
- Don't allow certificate names begin with non alphanumeric characters.


## [2.1.5] - 2025-09-17
### Fixed
- OpenVPN over SSH block/sync/install/uninstall actions do not work.
- Axios NPM package vulnerability.


## [2.1.4] - 2025-09-11
### Fixed
- Performance problem in `/firewall/cloud/get` API call. It was causing delays in the load of firewalls/clusters tree in FWClouds with lot of firewalls/clusters.
- Optimized the code for checking amount of firewalls and cluster nodes limits.


## [2.1.2] - 2025-09-09
### Added
- Use the header `x-forwarded-for` to store the user's IP in the session information.
- Return the user's IP and name in the answer to a failed FWCloud lock request, this way it can be shown this information y the tooltip.
- Migration for add and index to the `address` field for the `ipobj` table.
- Standard TCP ports for `Proxmox` and `Checkmk` services.

### Fixed
- Upgraded npm packages to the latest versions.
- Upgracde Node.js version in Docker CI from 16 to 18.


## [2.1.0] - 2025-09-04
### Added 
- Exclusive write access to fwclouds. Only one user can edit a fwcloud at a time; additional users accessing the same fwcloud will be placed in read-only mode.
- Integration with AI API to query firewall policies. Users can now ask questions about the rules within a policy and receive AI-generated responses.
- Configuration section for AI integration. Administrators can set up and manage the communication parameters with the AI API directly from FWCloud.
- New plugins are available to install and configure WireGuard and IPsec (based on strongSwan) directly from FWCloud.
- Multi-VPN support. In addition to OpenVPN, FWCloud can now manage WireGuard and IPsec (strongSwan) VPNs in the same way as OpenVPN.
- Systemctl management for WireGuard and IPsec (strongSwan) services, allowing direct control (start, stop, restart, status, etc.) from FWCloud.
- Database schema migrations to support new features. Includes updates to tables and indexes required for recent functionality.
- Test coverage for new features, including unit and integration tests to ensure stability and prevent regressions.

### Fixed
- Multiple bugs resolved, improving overall stability and performance.
- Firewall mark modification bug.
- Updated Node.js packages to the latest versions.


## [2.0.16] - 2024-12-02
### Fixed
- IPTables6 missing command bug reported in FWCloud forum: https://forum.fwcloud.net/threads/nft-only-system-missing-iptables-command.136/


## [2.0.15] - 2024-12-01
### Fixed
- IPTables missing command bug reported in FWCloud forum: https://forum.fwcloud.net/threads/nft-only-system-missing-iptables-command.136/


## [2.0.14] - 2024-11-27
### Fixed
- Resolved issues with migration commands (`reset`, `rollback`, `run`, `create`, `data`, `backup:create`, `backup:restore`) caused by recent updates in TypeORM. Adjusted migration logic to ensure compatibility and proper functionality.
- OpenVPN validation issues.
- Updated Node.js packages to the latest versions.


## [2.0.13] - 2024-11-11
### Fixed
- In the `.deb` and `.rpm` package versions of FWCloud-API, run database migrations after upgrade.


## [2.0.12] - 2024-11-10
### Fixed
- OpenVPN cipher validation. Allow cipher algorithms names in both, upper and lower case.

### Added
- More cipher algorithms for the configuration options in which it is necessary to indicate one or several algorithms names.


## [2.0.11] - 2024-11-07
### Fixed
- Updated Node.js packages to the latest versions.
- Replaced deprecated methods createCiper and createDecipher.
- Updated SocketIO package to version 4.8.0.
- Solved error when trying to delete a host in objects section.
- Solved several OpenVPN related issues.

### Added
- New options of the latest OpenVPN versions.
- `comp` option in server and client configurations to solve problem between OpenVPN 2.5 and default OpenVPN options.


## [2.0.10] - 2024-10-02
### Fixed
- Database migration for increase the size of the field `plugins` of the `firewall` and `cluster` tables, from `smallint` to `int`. This migration had a bug and didn't preserve the value of the `plugins` field.


## [2.0.9] - 2024-10-01
### Fixed
- Change default config options for host to bind, database host and fwcloud-updater host form `localhost` to `127.0.0.1`.
- Error: `/var/lib/dpkg/info/fwcloud-api.postinst: 139: [: Disabled: unexpected operator`.
- Problem installing .deb package in Debian 12. Use `127.0.0.1` instead of `localhost` for the `DBHOST` variable in the `after-install.sh` script.


## [2.0.4] - 2024-09-29
### Added
- CI scripts update.
- HAProxy service API calls and service compiler.
- KeepAlived service API calls and service compiler.
- DHCP service API calls and service compiler.
- Database migration for the KeepAlived service management.
- Database migration for the HAProxy service management.
- Database migration for the DHCP service management.
- Added query data to get Agent host information.
- HAProxy plugin.
- Systemctl management API call.
- Database migration for the DHCP service management.
- In the firewalls/clusters tree new sort of nodes under a firewall or cluster node. 
- Migrations are added to create the System nodes and their children: DHCP, Keepalived, and HAProxy.

### Changed
- Dependencies upgraded to the last version.
- 'TypeORM' upgraded and made changes from last version (v0.3.20). 
- 'SocketIO' upgraded as well.
- Replaced 'ip' package by 'ipaddr.js' package. 
- Replaced 'chalk' package by 'kleur' package.
- Added 'husky' and 'lint-staged' to manage Prettier and ESlint before each commit.
- ESLint and Prettier configured into the project and fixed errors afterwards.
- Optimize and reduce the time for the firewalls and clusters tree creation.


## [1.9.2] - 2023-06-07
### Added
- `GET updates/type/pkg` API call. It will be used by FWCloud-UI to get the updates information in a FWCloud DEB/RPM packages based installation.

### Changed
- Updated EASY-RSA to the latest version.
- Updated OpenVPN GUI installer to the latest version.


## [1.9.1] - 2023-05-15 
### Fixed
- Bug in GitHub Actions procedure for automatically generate packages for `deb` and `rpm` based Linux distributions.


## [1.9.0] - 2023-05-11 
### Added
- Automatically generated packages by means of GitHub Actions for `deb` and `rpm` based Linux distributions.
- `After=mariadb-server.service mysql-server.service` to the `fwcloud-api.service` systemd file to make sure that the database engine is started before the `fwcloud-api` service.


## [1.8.4] - 2023-03-27
### Added
- Relation with countries and continents in `ipobj_type__policy_position` table.

### Fixed
- Bug in database migration: 1653374901932-add_relation_countries_ipobj_type__policy_position


## [1.8.2] - 2023-03-23
### Added
- ISC DHCP plugin.
- ISC Bind9 plugin.


## [1.8.1] - 2023-03-13
### Fixed
- Avoid update errors that can arise if we update FWCloud-Updater together with other modules at the same time. For example, if we update FWCloud-Updater first and next FWCloud-Websrv, if we don't wait, we will try to communicate with FWCloud-Updater for make the FWCloud-Websrv update before the fwcloud-updater service is available.


## [1.8.0] - 2023-03-13
### Added
- Task in package.json file for TLS certificates update.
- Script for TLS certificate update.
- Changes in the compiled policy script for detect if the `iptables` or `nft` commands exists depending of the policy compiler. For example, if the selected policy compiler is `IPTables` and the `iptables` command doesn't exists in the destination firewall then stop the policy load script and notify the error.

### Changed
- If PID file exists, stop before start.


## [1.7.2] - 2023-01-30
### Fixed
- Several vulnerabilities reported by the command `npm audit`. 
- Bug in `iptables-save` import procedure when `-p tcp` and `-m tcp` are used at the same time in combination with the `multiport` IPTables module. This bug created TCP port 0 service in affected policy rules. Reported by Jeremy Mueller.


## [1.7.1] - 2022-12-01
### Added
- Database migration for create some new indexes to the `openvpn_status_history` table.
- Debug logs for the worker that collects and processes OpenVPN history data.

### Fixed
- Out of memory error for OpenVPN history data worker (issue #569).


## [1.7.0] - 2022-11-18
### Added
- fwcli command `standard:services:add` for add new standard services.
- Keepalived plugin.
- Suricata plugin.
- Zeek plugin.
- Elasticsearch plugin.
- Kibana plugin.
- Logstash plugin.
- Filebeat plugin.
- Web Safety Proxy plugin.
- DNS Safety plugin.
- CrowdSec plugin.
- NtopNG plugin.


## [1.6.3] - 2022-10-10
### Changed
- Authentication required for the `config` API call.
- Only run GitHub actions on pull requests over the `devel` branch and on `push` over the `main` branch.
- Avoid running GitHub actions in the repository forks.
- Changed the default repository branch to `devel` in order to avoid the generation of pull requests over the `main` branch by mistake. 


## [1.6.2] - 2022-10-06
### Fix
- Commit revert problem in `main` branch.


## [1.6.1] - 2022-10-06
### Added
- Configuration that allows disabling communication with firewalls by means of SSH protocol.
- Configuration options for limit the amount of FWClouds that can be created and, into each fwcloud, the amount of firewalls, clusters and nodes within a cluster.


## [1.6.0] - 2022-09-22
### Added
- Mutex for avoir race conditions in backup tasks.
- API call for gather FWC-Agent information.
- Use of the 'ws' NPM module for for realtime output in plugins enabling/disabling procedure by means of WebSocket communication with FWCloud-Agent.
- API call for plugins management.
- Allow option OpenVPNArchiver to store records of openvpn status history. Also added CRON tasks to schedule the process.
- 2FA Support.
- Allow option 'apply to' for routes and routing policy.
- Download and show policy script.
- Allow the use of continents and countries in objects tree to filter by IPs of a full continent or country.

### Changed
- In the API call for policy load script, allow the use of a websocket with FWCloud-Agent for realtime output display in FWCloud-UI.
- New call created returns the openvpn nodes with additional information such as the address.
- Backup sql is compressed (zip) in order to save space.
- Changed OpenVPN status history worker iteration in order to avoid iteration overlaps.

### Fixed
- Out of memory error in OpenVPN history data collector task.
- Ip6tables script logic error results in repeated rules.
- Avoid session expiration in long lasting plugins actions.
- Fix sync ccd operation when destination directory does not exist
- Fixed error handler when a ccd file is removed using the agent
- Special rules not created for new firewall/clusters.
- Backup related tasks are not scheduled twice.
- Backup retention policy task is scheduled.
- Fixed tree repair process.
- Updated easy-rsa package from 3.0.6 to 3.1.0.
- Syntax error in some OpenVPN logs.


## [1.5.1] - 2022-04-28
### Fixed
- Bug in new release deployment procedure.


## [1.5.0] - 2022-04-28
### Added
- Added `mysql:8` support.
- New special Hook script rule.
- New special CrowdSec compatibility rule for IPTables/NFTables CrowdSec firewall bouncer.
- New special Fail2Ban compatibility rule.
- Code in policy script for detect if Docker automatic rule generation is disabled when the Docker compatibility option is enabled.


## [1.4.3] - 2022-03-18
### Added
- Generate self signed TLS certificates for Docker image.
- Enable HTTPS for API access in the Docker image.


## [1.4.2] - 2022-03-07
### Fixed
- Bug in Docker workflow.



## [1.4.1] - 2022-03-07
### Added
- Added `Dockerfile`.
- Added `CORS.enabled` configuration parameter which enables/disables CORS middleware.

### Fixed
- Bug in restrictions check when removing node from a firewall cluster.
- Prevent `keys:generate` cli command from generating new keys if they are already defined (included `--force` option)
- Prevent `migration:data` cli command from importing default data if data is already imported (included `--force` option)


## [1.4.0] - 2021-12-02
### Added
- Firewall communication through FWCloud Agent.
- OpenVPN history statistics and graphs.

### Fixed
- Remove `_object` property from ValidationError response.


## [1.3.1] - 2021-10-08
### Added
- Allow the use of vtun interfaces in OpenVPN configurations. 
  
### Fixed
- Bug in compiler for firewall policy comments.


## [1.3.0] - 2021-09-22
### Added
- Advanced routing management using the drag and drop features of FWCloud-UI. It is possible to easily create routing tables, routes and routing policy by means of the user web interface FWCloud-UI and the new set of API calls for routing management.
- Routing compiler for generate the script code that allows apply the routing configuration in the destination firewall.
- NFTables compiler. A new firewall policy compiler that allows generate the policy installation script using the NFTables Linux kernel packet classification framework. At this moment two compilers are available: IPTables and NFTables.
- Improved the `Where used` feature including the new routing feature.
- Better control to avoid leaving empty groups or hosts used in policy, routes or routing policy.
- Take into account routes and routing rules in the API call for the most used colors.
- Compilation of several firewall rules, routes or routing rules.
- Hundreds of new software tests.

### Fixed
- Fixed 'After adding host to a group it is not possible move it to policy positions'.
- Fixed 'Bug in firewall cluster node remove'.
- Remove restrictions added for groups which are being used in policy rules.
- Fixed 'Problem getting host information'
- Disallow adding hosts without addresses to groups.
- Adding/removing IPs from hosts used by firewalls updates firewall status flags
- Changing mark name updates its node in the tree node
- Changing the OpenVPN prefixes updates all nodes which reference to it
- Changing mark settings updates firewalls status flags which use it


## [1.2.0] - 2021-04-30
### Added
- Hook scripts feature at the rule level. It allows to add shell script code before and/or after a policy rule load.
- Extended the information displayed by the "where used" search feature. For example, if we use this feature over an OpenVPN, display the rules with groups that include OpenVPN prefixes that include this OpenVPN.
- Include VPN connection status (enabled/disabled) in tree's nodes for the OpenVPN connections.
- Additional info (TCP/UDP port and IPv4/IPv6 address) in tree's nodes.
- Hundreds of new software tests for IPTables compiler.

### Fixed
- Error in interfaces discover feature in CentOS 7.
- Set `MYSQL_PWD` environment variable for database password (mysqldump and mysql commands) instead of using it in command line.
- In iptables-save import process lines like this `-A CHAIN.NAME -j RETURN`.
- Detect FWCloud accounting rules in the iptables-save import procedure.
- Bug removing a firewall cloud with OpenVPN in group (table openvpn__ipobj_g).
- Restore related firewall, cluster and host information for objects in rules.
- Bug in OpenVPN pending CCD files synchronization.
- IPTables compiler error when using a service in the Translated `Service position` of a DNAT rule.
- Performance improvements in `snapshot` import process.

### Security
- Updated npm module y18n from 3.2.1 to 3.2.2.


## [1.1.0] - 2021-03-18
### Added
- Optimizations in API calls for policy and trees (firewalls, objects, services and CA) get. Around 10 times faster.
- Huge improvement in IPTables compiler process. Nearly 40 times faster. 
- Option for only sync the CCD files of the OpenVPN clients pending of install.
- New API call `PUT /policy/rule/type/ingroup/get` for get only the firewall rules into a rules group, including the data about objects into rules positions.
- New API call `PUT /policy/rule/type/grouped/get` for get firewall policy rules of one type but without getting data about objects into rules positions into rules groups. This is very useful for speed up policy load in FWCloud-UI.
- Improved performance in the process for harvest information about each object in each rule position. It is now nearly 3 times faster.
- Improve snapshots performance.
- Improve backup and restore performance.
- Header description in OpenVPN configuration files.
- Configuration parameters for socket.io pingInterval and pingTimeout.
- Send heartbeats through socket.io in FWCloud import/export operations.
- For SSH connections detect if we are using the `root` user and don't use `sudo` in such cases.
- Improve session check in socket.io connection establishment.
- API call `PUT /ping`.
- Improved SSH errors management.
- Include rule metadata (color, group, group color, etc.) in the comment of rule compilation. Thanks to this it is possible to restore these metadata information when we import a FWCloud firewall using `iptables-save import feature`.
- API call `PUT /iptables-save/import`: Import iptables-save data into an existing firewall.
- API call `PUT /iptables-save/export`: Get iptables-save data exit from a FWCloud managed firewall.
- Upgrade to Socket.IO v3. Upgraded npm module socket.io from 2.3.0 to 3.0.4.
- By default listen to localhost.

### Fixed
- Remove standard objects when a fwcloud is removed.
- Ignore maintenance mode for ping API requests.
- Set the mysqldump node module format option to false for avoid long high CPU usage in backups of databases with lot of registers.
- Multiport module, up to 15 ports limit control.
- Bug in session expiration.
- fwcloud-updater doesn't process update requests (for example, PUT /updates/ui) when all request headers are forwarded. Forward only the cookie header, required for the authentication middleware of the fwcloud-updater.
- Log detailed information for websocket connection/disconnection.
- Disable etag in express for avoid the problem explained in the http-application.ts file.
- Bug in autodiscover when the `ip a` command returns interfaces with name like this one: `ens193.40@ens193:` In such cases the interface name must be the string preceding the `@` character.

### Changed
- Removed table policy_c and all the code that uses it.
- Removed `mysqldump` and `mysql-import` node modules.
- Set the maximum size of accepted data for BodyParser to 2MB.
- Disable confirmation token for `PUT /ping` API call.
- Clean firewall policy before iptables-save import.
- Don't add comment in firewall rules generated by iptables-save import procedure.

### Security
- Updated npm module highlight.js from 9.18.0 to 9.18.5.
- Updated npm module ini from 1.3.5 to 1.3.7.
- Updated npm module axios from 0.21.0 to 0.21.1.


## [1.0.1] 
### Added
- Log format for http.log.
- Rename log file from 'fwcloud.log' to 'api.log'.
- Unify log format with all other applications (fwcloud-updater and fwcloud-websrv) logs format.
- Store pid in .pid file.
- Npm script for stop process using the pid stored in .pid file.
- SGTERM and SIGINT signal handlers.
- Implement API call for FWCloud Websrv updates (PUT /updates/websrv).
- Ignore self signed certificate for fwcloud-updater.
