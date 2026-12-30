/*!
    Copyright 2026 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
    https://soltecsis.com
    info@soltecsis.com


    This file is part of FWCloud (https://fwcloud.net).

    FWCloud is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    FWCloud is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/

import { OpenVPNArchiveConfigController } from '../controllers/firewalls/openvpn/archive/config/openvpn-archive-config.controller';
import { OpenVPNArchiveController } from '../controllers/firewalls/openvpn/archive/openvpn-archive.controller';
import { RouteCollection } from '../fonaments/http/router/route-collection';
import { BackupController } from '../controllers/backups/backup.controller';
import { BackupConfigController } from '../controllers/backups/backup-config/backup-config.controller';
import { RouterParser } from '../fonaments/http/router/router-parser';
import { isAdmin } from '../gates/isAdmin';
import { VersionController } from '../controllers/version.controller';
import { SnapshotController } from '../controllers/snapshots/snapshot.controller';
import { isLoggedIn } from '../gates/isLoggedIn';
import { FwCloudExportController } from '../controllers/fwclouds/fwcloud-export/fwcloud-export.controller';
import { OpenVPNController } from '../controllers/firewalls/openvpn/openvpn.controller';
import { VPNClientsController } from '../controllers/firewalls/vpn-clients.controller';
import { OpenVPNStatusSamplingController } from '../controllers/firewalls/openvpn/openvpn-status-sampling.controller';
import { FwCloudController } from '../controllers/fwclouds/fwcloud.controller';
import { UpdateController } from '../controllers/updates/update.controller';
import { IptablesSaveController } from '../controllers/iptables-save/iptables-save.controller';
import { PingController } from '../controllers/ping/ping.controller';
import { RoutingTableController } from '../controllers/routing/routing-tables/routing-tables.controller';
import { RouteController } from '../controllers/routing/route/route.controller';
import { RoutingRuleController } from '../controllers/routing/routing-rule/routing-rule.controller';
import { RoutingGroupController } from '../controllers/routing/routing-group/routing-group.controller';
import { RouteGroupController } from '../controllers/routing/route-group/route-group.controller';
import { FirewallController } from '../controllers/firewalls/firewall.controller';
import { ClusterController } from '../controllers/clusters/cluster.controller';
import { PolicyRuleController } from '../controllers/policy-rule/policy-rule.controller';
import { TfaController } from '../controllers/auth/tfa.controller';
import { CaController } from '../controllers/ca/ca.controller';
import { CrtController } from '../controllers/crt/crt.controller';
import { DhcpGroupController } from '../controllers/system/dhcp-group/dhcp-group.controller';
import { DhcpController } from '../controllers/system/dhcp/dhcp.controller';
import { SystemCtlController } from '../controllers/systemctl/systemctl.controller';
import { KeepalivedGroupController } from '../controllers/system/keepalived-group/keepalived-group.controller';
import { KeepalivedController } from '../controllers/system/keepalived/keepalived.controller';
import { HAProxyGroupController } from '../controllers/system/haproxy-group/haproxy-group.controller';
import { HAProxyController } from '../controllers/system/haproxy/haproxy.controller';
import { FirewallWireGuardController } from '../controllers/firewalls/wireguard/wireguard.controller';
import { WireGuardController } from './vpn/wireguard/wireguard.controller';
import { WireGuardPrefixController } from './vpn/wireguard/wireguard.prefix.controller';
import { IPSecController } from './vpn/ipsec/ipsec.controller';
import { IPSecPrefixController } from './vpn/ipsec/ipsec.prefix.controller';
import { FirewallIPSecController } from '../controllers/firewalls/ipsec/ipsec.controller';
import { AIassistantController } from '../controllers/ai-assistant/ai-assistant.controller';
import { AuditLogController } from '../controllers/audit/audit-log.controller';
import { AuditLogArchiveConfigController } from '../controllers/audit/audit-log-archive-config.controller';
import { AuditLogArchiveController } from '../controllers/audit/audit-log-archive.controller';
import { CrowdSecController } from '../controllers/system/crowdsec/crowdsec.controller';
import { CrowdSecClusterController } from '../controllers/system/crowdsec/crowdsec-cluster.controller';
import { PolicyScriptRetentionConfigController } from '../controllers/firewalls/policy-script-retention-config.controller';
import { ReplicationProfileController } from '../controllers/replication-profile/replication-profile.controller';

import {
  confirmedOperationWithoutLock,
  consultationOperation,
  sessionOperation,
} from '../authorization/operation-policy';

export class Routes extends RouteCollection {
  public routes(router: RouterParser): void {
    router.gates([isLoggedIn], (router) => {
      //Admin routes
      router.gates([isAdmin], (router) => {
        router.prefix('/policy-script-retention/config', (router: RouterParser) => {
          router
            .get('/', PolicyScriptRetentionConfigController, 'show')
            .name('policyScriptRetention.config.show');
          router
            .put('/', PolicyScriptRetentionConfigController, 'update')
            .name('policyScriptRetention.config.update');
        });
        router.prefix('/backups', (router: RouterParser) => {
          //Backups
          router.get('/', BackupController, 'index').name('backups.index');
          router.post('/', BackupController, 'store').name('backups.store');
          router.post('/import', BackupController, 'import').name('backups.import');

          // Backups Config
          router.prefix('/config', (router: RouterParser) => {
            router.get('/', BackupConfigController, 'show').name('backups.config.show');
            router.put('/', BackupConfigController, 'update').name('backups.config.update');
          });

          router.get('/:backup', BackupController, 'show').name('backups.show');
          router.post('/:backup/restore', BackupController, 'restore').name('backups.restore');
          router.delete('/:backup', BackupController, 'destroy').name('backups.destroy');
          router.get('/:backup/export', BackupController, 'export').name('backups.export');
        });

        router.prefix('/openvpnarchives', (router: RouterParser) => {
          router.post('/', OpenVPNArchiveController, 'store').name('openvpnarchives.store');
          router.prefix('/config', (router: RouterParser) => {
            router
              .get('/', OpenVPNArchiveConfigController, 'show')
              .name('openvpnarchives.config.show');
            router
              .put('/', OpenVPNArchiveConfigController, 'update')
              .name('openvpnarchives.config.update');
          });
        });

        //Version
        router.get('/version', VersionController, 'show').name('versions.show');

        //Update requests
        router.prefix('/updates', (router: RouterParser) => {
          router.get('/', UpdateController, 'proxy').name('updates.show');
          router
            .get('/type/pkg', UpdateController, 'pkgInstallUpdatesData')
            .name('updates.show-pkg-install');
          router.put('/websrv', UpdateController, 'proxy').name('updates.fwcloud-websrv');
          router.put('/ui', UpdateController, 'proxy').name('updates.fwcloud-updater');
          router.put('/api', UpdateController, 'proxy').name('updates.fwcloud-api');
          router.put('/updater', UpdateController, 'update').name('updates.fwcloud-updater');
        });
      });

      router.prefix('/auditlogarchives', (router: RouterParser) => {
        router.post('/', AuditLogArchiveController, 'store').name('auditlogarchives.store');
        router.prefix('/config', (router: RouterParser) => {
          router
            .get('/', AuditLogArchiveConfigController, 'show')
            .name('auditlogarchives.config.show');
          router
            .put('/', AuditLogArchiveConfigController, 'update')
            .name('auditlogarchives.config.update');
        });
      });

      router.prefix('/auditlogs', (router: RouterParser) => {
        router.get('/', AuditLogController, 'list').name('auditlogs.list');
        router.put('/', AuditLogController, 'list');
        router.get('/:auditlog', AuditLogController, 'show').name('auditlogs.show');
      });

      //Systemctl routes
      router
        .post('/systemctl', SystemCtlController, 'systemctlCommunication')
        .name('systemctl.communication');

      //VPN routes
      router.prefix('/vpn', (router: RouterParser) => {
        router.put('/client/block', VPNClientsController, 'setBlocked').name('vpn.client.block');

        router.prefix('/wireguard', (router: RouterParser) => {
          router.post('/', WireGuardController, 'store').name('vpn.wireguard.store');
          router.put('/', WireGuardController, 'update').name('vpn.wireguard.update');
          router.put('/get', WireGuardController, 'get').name('vpn.wireguard.get');
          router.put('/file/get', WireGuardController, 'getFile').name('vpn.wireguard.file.get');
          router
            .put('/keys/restore', WireGuardController, 'restoreKeys')
            .name('vpn.wireguard.keys.restore');
          router
            .put('/keys/regenerate', WireGuardController, 'regenerateKeys')
            .name('vpn.wireguard.keys.regenerate');
          router.put('/ipobj/get', WireGuardController, 'getIpObj').name('vpn.wireguard.ipobj.get');
          router.put('/ip/get', WireGuardController, 'getIp').name('vpn.wireguard.ip.get');
          router.put('/info/get', WireGuardController, 'getInfo').name('vpn.wireguard.info.get');
          router.put('/del', WireGuardController, 'delete').name('vpn.wireguard.delete');
          router
            .put('/restricted', WireGuardController, 'restricted')
            .name('vpn.wireguard.restrictions');
          router
            .put('/where', WireGuardController, 'where')
            .operation(consultationOperation)
            .name('vpn.wireguard.where');
          router.put('/install', WireGuardController, 'install').name('vpn.wireguard.install');
          router
            .put('/uninstall', WireGuardController, 'uninstall')
            .name('vpn.wireguard.uninstall');
          router
            .put('/config/filename', WireGuardController, 'getConfigFilename')
            .name('vpn.wireguard.config.filename');
          router
            .put('/client/options/get', WireGuardController, 'getClientOptions')
            .name('vpn.wireguard.client.options.get');
          router
            .put('/client/options/update', WireGuardController, 'updateClientOptions')
            .name('vpn.wireguard.client.options.update');
          router
            .put('/clients/get', WireGuardController, 'getClients')
            .name('vpn.wireguard.clients.get');
          router.prefix('/prefix', (router: RouterParser) => {
            router.post('/', WireGuardPrefixController, 'prefix').name('vpn.wireguard.prefix');
            router
              .put('/', WireGuardPrefixController, 'update')
              .name('vpn.wireguard.prefix.update');
            router
              .put('/info/get', WireGuardPrefixController, 'getInfo')
              .name('vpn.wireguard.prefix.info.get');
            router
              .put('/restricted', WireGuardPrefixController, 'restricted')
              .name('vpn.wireguard.prefix.restrictions');
            router
              .put('/where', WireGuardPrefixController, 'where')
              .operation(consultationOperation)
              .name('vpn.wireguard.prefix.where');
            router
              .put('/del', WireGuardPrefixController, 'delete')
              .name('vpn.wireguard.prefix.del');
          });
        });

        router.prefix('/ipsec', (router: RouterParser) => {
          router.post('/', IPSecController, 'store').name('vpn.ipsec.store');
          router.put('/', IPSecController, 'update').name('vpn.ipsec.update');
          router.put('/get', IPSecController, 'get').name('vpn.ipsec.get');
          router.put('/file/get', IPSecController, 'getFile').name('vpn.ipsec.file.get');
          router.put('/ipobj/get', IPSecController, 'getIpObj').name('vpn.ipsec.ipobj.get');
          router.put('/ip/get', IPSecController, 'getIp').name('vpn.ipsec.ip.get');
          router.put('/info/get', IPSecController, 'getInfo').name('vpn.ipsec.info.get');
          //router.get('/firewall/get', IPSecController, 'getFirewall').name('vpn.ipsec.firewall.get');
          router.put('/del', IPSecController, 'delete').name('vpn.ipsec.delete');
          router.put('/restricted', IPSecController, 'restricted').name('vpn.ipsec.restrictions');
          router
            .put('/where', IPSecController, 'where')
            .operation(consultationOperation)
            .name('vpn.ipsec.where');
          router.put('/install', IPSecController, 'install').name('vpn.ipsec.install');
          router.put('/uninstall', IPSecController, 'uninstall').name('vpn.ipsec.uninstall');
          //router.put('/ccdsync', IPSecController, 'ccdsync').name('vpn.ipsec.ccdsync');
          router
            .put('/config/filename', IPSecController, 'getConfigFilename')
            .name('vpn.ipsec.config.filename');
          //router.get('/status/get', IPSecController, 'getStatus').name('vpn.ipsec.status.get');
          router
            .put('/client/options/get', IPSecController, 'getClientOptions')
            .name('vpn.ipsec.client.options.get');
          router
            .put('/client/options/update', IPSecController, 'updateClientOptions')
            .name('vpn.ipsec.client.options.update');
          router.put('/clients/get', IPSecController, 'getClients').name('vpn.ipsec.clients.get');
          router.prefix('/prefix', (router: RouterParser) => {
            router.post('/', IPSecPrefixController, 'prefix').name('vpn.ipsec.prefix');
            router.put('/', IPSecPrefixController, 'update').name('vpn.ipsec.prefix.update');
            router
              .put('/info/get', IPSecPrefixController, 'getInfo')
              .name('vpn.ipsec.prefix.info.get');
            router
              .put('/restricted', IPSecPrefixController, 'restricted')
              .name('vpn.ipsec.prefix.restrictions');
            router
              .put('/where', IPSecPrefixController, 'where')
              .operation(consultationOperation)
              .name('vpn.ipsec.prefix.where');
            router.put('/del', IPSecPrefixController, 'delete').name('vpn.ipsec.prefix.del');
          });
        });
      });

      router.prefix('/fwclouds', (router: RouterParser) => {
        router.post('/', FwCloudController, 'store').name('fwclouds.store');
        router.post('/import', FwCloudExportController, 'import').name('fwclouds.exports.import');

        router.prefix('/:fwcloud', (router: RouterParser) => {
          router.put('/', FwCloudController, 'update').name('fwclouds.update');
          router
            .get('/auditlogs/:auditlog', AuditLogController, 'show')
            .name('fwclouds.auditlogs.show');
          router
            .get('/profiles', ReplicationProfileController, 'index')
            .name('fwclouds.profiles.index');
          router
            .get('/profile-applications', ReplicationProfileController, 'pendingApplications')
            .name('fwclouds.profiles.applications.pending');
          router
            .get(
              '/profile-applications/:operationId',
              ReplicationProfileController,
              'applicationStatus',
            )
            .name('fwclouds.profiles.applications.show');
          router
            .post(
              '/profile-applications/:operationId/cleanup',
              ReplicationProfileController,
              'retryCleanup',
            )
            .name('fwclouds.profiles.applications.cleanup');
          router
            .post('/profiles', ReplicationProfileController, 'store')
            .name('fwclouds.profiles.store');
          router
            .get('/profiles/standard-objects', ReplicationProfileController, 'standardObjects')
            .name('fwclouds.profiles.standardObjects');
          router
            .post('/profiles/validate', ReplicationProfileController, 'validateDefinition')
            .name('fwclouds.profiles.validate');
          router
            .post('/profiles/from-source', ReplicationProfileController, 'previewFromSource')
            .operation(confirmedOperationWithoutLock)
            .name('fwclouds.profiles.fromSource');
          router
            .post('/profiles/from-source/confirm', ReplicationProfileController, 'confirmCapture')
            .name('fwclouds.profiles.fromSource.confirm');
          router
            .post('/profiles/from-source/cancel', ReplicationProfileController, 'cancelCapture')
            .operation(confirmedOperationWithoutLock)
            .name('fwclouds.profiles.fromSource.cancel');
          router
            .post('/assistant/profiles/import', ReplicationProfileController, 'import')
            .name('fwclouds.assistant.profiles.import');
          router
            .get('/assistant/profiles/:code/export', ReplicationProfileController, 'export')
            .name('fwclouds.assistant.profiles.export');
          router
            .post('/profiles/import', ReplicationProfileController, 'import')
            .name('fwclouds.profiles.import');
          router
            .get('/profiles/:code/export', ReplicationProfileController, 'export')
            .name('fwclouds.profiles.export');
          router
            .post('/profiles/:code/rollback', ReplicationProfileController, 'rollback')
            .name('fwclouds.profiles.rollback');
          router
            .post('/profiles/:code/versions', ReplicationProfileController, 'storeVersion')
            .name('fwclouds.profiles.versions.store');
          router
            .post('/profiles/:code/:profileVersion/clone', ReplicationProfileController, 'clone')
            .name('fwclouds.profiles.clone');
          router
            .get('/profiles/:code/:profileVersion', ReplicationProfileController, 'show')
            .name('fwclouds.profiles.show');
          router
            .delete('/profiles/:code/:profileVersion', ReplicationProfileController, 'destroy')
            .name('fwclouds.profiles.destroy');
          router
            .post('/profiles/:code/:profileVersion/apply', ReplicationProfileController, 'apply')
            .name('fwclouds.profiles.apply');
          router
            .post(
              '/profiles/:code/:profileVersion/vpn',
              ReplicationProfileController,
              'provisionVpn',
            )
            .name('fwclouds.profiles.provisionVpn');
          router.prefix('/cas', (router: RouterParser) => {
            router.prefix('/:ca', (router: RouterParser) => {
              router.put('/', CaController, 'update').name('fwclouds.cas.update');
              router.prefix('/crts', (router: RouterParser) => {
                router.prefix('/:crt', (router: RouterParser) => {
                  router.put('/', CrtController, 'update').name('fwclouds.cas.crts.update');
                });
              });
            });
          });
          router.prefix('/clusters/:cluster', (router: RouterParser) => {
            router
              .post('/policy/install', ClusterController, 'installClusterPolicy')
              .name('fwclouds.clusters.policy.install');
            router
              .post('/policyScripts/cleanup', ClusterController, 'cleanupPolicyScripts')
              .name('fwclouds.clusters.policyScripts.cleanup');
          });
          router.prefix('/firewalls', (router: RouterParser) => {
            router
              .post('/communication/ping', FirewallController, 'pingCommunication')
              .name('fwclouds.firewalls.communication.ping');
            router
              .post('/communication/info', FirewallController, 'infoCommunication')
              .name('fwclouds.firewalls.communication.info');
            router
              .post('/plugin', FirewallController, 'installPlugin')
              .name('fwcloud.firewalls.communication.installPlugin');
            router.prefix('/:firewall', (router: RouterParser) => {
              router.prefix('/policyScripts', (router: RouterParser) => {
                router
                  .post('/cleanup', FirewallController, 'cleanupPolicyScripts')
                  .name('fwclouds.firewalls.policyScripts.cleanup');
                router
                  .get('/history', FirewallController, 'getPolicyScriptHistory')
                  .name('fwclouds.firewalls.policyScripts.history');
                router
                  .post('/history', FirewallController, 'getPolicyScriptHistoryWithCredentials')
                  .name('fwclouds.firewalls.policyScripts.history.credentials');
                router
                  .post('/content', FirewallController, 'getPolicyScriptContent')
                  .name('fwclouds.firewalls.policyScripts.content');
                router
                  .post('/diff', FirewallController, 'comparePolicyScripts')
                  .name('fwclouds.firewalls.policyScripts.diff');
                router
                  .post('/current/diff', FirewallController, 'compareCurrentPolicyScript')
                  .name('fwclouds.firewalls.policyScripts.current.diff');
              });

              router.prefix('/policyRules', (router: RouterParser) => {
                router
                  .get('/read', PolicyRuleController, 'read')
                  .operation(consultationOperation)
                  .name('fwclouds.firewalls.policyRules.read');
                router
                  .post('/download', PolicyRuleController, 'download')
                  .operation(consultationOperation)
                  .name('fwclouds.firewalls.policyRules.download');
              });

              router.prefix('/openvpns', (router: RouterParser) => {
                router.prefix('/:openvpn', (router: RouterParser) => {
                  router
                    .get('/clients', VPNClientsController, 'index')
                    .name('fwclouds.firewalls.openvpns.clients.index');
                  router
                    .get('/clients/download', VPNClientsController, 'download')
                    .name('fwclouds.firewalls.openvpns.clients.download');
                  router
                    .get('/statusSampling', OpenVPNStatusSamplingController, 'show')
                    .name('fwclouds.firewalls.openvpns.statusSampling.show');
                  router
                    .put('/statusSampling', OpenVPNStatusSamplingController, 'update')
                    .name('fwclouds.firewalls.openvpns.statusSampling.update');
                  router
                    .post('/installer', OpenVPNController, 'installer')
                    .name('fwclouds.firewalls.openvpns.installer');
                  router
                    .get('/history', OpenVPNController, 'history')
                    .operation(consultationOperation)
                    .name('fwclouds.firewalls.openvpns.history');
                  router
                    .get('/graph', OpenVPNController, 'graph')
                    .operation(consultationOperation)
                    .name('fwclouds.firewalls.openvpns.graph');
                });
              });

              router.prefix('/wireguards', (router: RouterParser) => {
                router.prefix('/:wireguard', (router: RouterParser) => {
                  router
                    .get('/clients', VPNClientsController, 'index')
                    .name('fwclouds.firewalls.wireguards.clients.index');
                  router
                    .get('/clients/download', VPNClientsController, 'download')
                    .name('fwclouds.firewalls.wireguards.clients.download');
                  router
                    .post('/installer', FirewallWireGuardController, 'installer')
                    .name('fwclouds.firewalls.wireguards.installer');
                  router
                    .get('/history', FirewallWireGuardController, 'history')
                    .name('fwclouds.firewalls.wireguards.history');
                  router
                    .get('/graph', FirewallWireGuardController, 'graph')
                    .name('fwclouds.firewalls.wireguards.graph');
                });
              });

              router.prefix('/ipsecs', (router: RouterParser) => {
                router.prefix('/:ipsec', (router: RouterParser) => {
                  router
                    .get('/clients', VPNClientsController, 'index')
                    .name('fwclouds.firewalls.ipsecs.clients.index');
                  router
                    .get('/clients/download', VPNClientsController, 'download')
                    .name('fwclouds.firewalls.ipsecs.clients.download');
                  router
                    .post('/installer', FirewallIPSecController, 'installer')
                    .name('fwclouds.firewalls.ipsecs.installer');
                  router
                    .get('/history', FirewallIPSecController, 'history')
                    .name('fwclouds.firewalls.ipsecs.history');
                  router
                    .get('/graph', FirewallIPSecController, 'graph')
                    .name('fwclouds.firewalls.ipsecs.graph');
                });
              });

              router.prefix('/routingTables', (router: RouterParser) => {
                router
                  .post('/', RoutingTableController, 'create')
                  .name('fwclouds.firewalls.routing.tables.store');
                router
                  .get('/', RoutingTableController, 'index')
                  .operation(consultationOperation)
                  .name('fwclouds.firewalls.routing.tables.index');
                router.prefix('/:routingTable', (router: RouterParser) => {
                  router
                    .get('/', RoutingTableController, 'show')
                    .operation(consultationOperation)
                    .name('fwclouds.firewalls.routing.tables.show');
                  router
                    .get('/grid', RoutingTableController, 'grid')
                    .operation(consultationOperation)
                    .name('fwclouds.firewalls.routing.tables.grid');
                  router
                    .put('/', RoutingTableController, 'update')
                    .name('fwclouds.firewalls.routing.tables.update');
                  router
                    .get('/restricted', RoutingTableController, 'restrictions')
                    .name('fwclouds.firewalls.routing.tables.restrictions');
                  router
                    .delete('/', RoutingTableController, 'remove')
                    .name('fwclouds.firewalls.routing.tables.delete');

                  router.prefix('/routes', (router: RouterParser) => {
                    router
                      .get('/compile', RoutingTableController, 'compileRoutes')
                      .name('fwclouds.firewalls.routing.tables.compile');
                    router
                      .get('/', RouteController, 'index')
                      .operation(consultationOperation)
                      .name('fwclouds.firewalls.routing.tables.routes.index');
                    router
                      .post('/', RouteController, 'store')
                      .name('fwclouds.firewalls.routing.tables.routes.store');
                    router
                      .post('/copy', RouteController, 'copy')
                      .name('fwclouds.firewalls.routing.tables.routes.copy');
                    router
                      .put('/bulkUpdate', RouteController, 'bulkUpdate')
                      .name('fwclouds.firewalls.routing.tables.routes.bulkUpdate');
                    router
                      .put('/move', RouteController, 'move')
                      .name('fwclouds.firewalls.routing.tables.routes.move');
                    router
                      .put('/moveTo', RouteController, 'moveTo')
                      .name('fwclouds.firewalls.routing.tables.routes.moveTo');
                    router
                      .put('/moveInterface', RouteController, 'moveInterface')
                      .name('fwclouds.firewalls.routing.tables.routes.moveInterface');
                    router
                      .put('/moveToGateway', RouteController, 'moveToGateway')
                      .name('fwclouds.firewalls.routing.tables.routes.moveToGateway');
                    router
                      .delete('/bulkRemove', RouteController, 'bulkRemove')
                      .name('fwclouds.firewalls.routing.tables.routes.bulkRemove');
                    router.prefix('/:route', (router: RouterParser) => {
                      router
                        .get('/', RouteController, 'show')
                        .operation(consultationOperation)
                        .name('fwclouds.firewalls.routing.tables.routes.show');
                      router
                        .get('/compile', RouteController, 'compile')
                        .name('fwclouds.firewalls.routing.tables.routes.compile');
                      router
                        .put('/', RouteController, 'update')
                        .name('fwclouds.firewalls.routing.tables.routes.update');
                      router
                        .delete('/', RouteController, 'remove')
                        .name('fwclouds.firewalls.routing.tables.routes.delete');
                    });
                  });
                });
              });

              router.prefix('/AIassistant', (router: RouterParser) => {
                router
                  .post('/', AIassistantController, 'checkPolicyScript')
                  .name('AIassistant.checkPolicyScript');
                router
                  .post('/rules', AIassistantController, 'checkCompiledRules')
                  .name('AIassistant.checkCompiledRules');
              });

              router.prefix('/system', (router: RouterParser) => {
                router.prefix('/crowdsec', (router: RouterParser) => {
                  router
                    .get('/status', CrowdSecController, 'status')
                    .name('fwclouds.firewalls.system.crowdsec.status');
                  router
                    .get('/decisions', CrowdSecController, 'decisions')
                    .name('fwclouds.firewalls.system.crowdsec.decisions.index');
                  router
                    .get('/alerts', CrowdSecController, 'alerts')
                    .name('fwclouds.firewalls.system.crowdsec.alerts.index');
                  router
                    .get('/bouncers', CrowdSecController, 'bouncers')
                    .name('fwclouds.firewalls.system.crowdsec.bouncers.index');
                  router
                    .get(
                      '/blocking-statistics/sampling',
                      CrowdSecController,
                      'blockingStatisticsSampling',
                    )
                    .name('fwclouds.firewalls.system.crowdsec.blockingStatistics.sampling.show');
                  router
                    .put(
                      '/blocking-statistics/sampling',
                      CrowdSecController,
                      'updateBlockingStatisticsSampling',
                    )
                    .name('fwclouds.firewalls.system.crowdsec.blockingStatistics.sampling.update');
                  router
                    .get(
                      '/blocking-statistics/addresses/options',
                      CrowdSecController,
                      'blockingStatisticsAddressOptions',
                    )
                    .name(
                      'fwclouds.firewalls.system.crowdsec.blockingStatistics.addresses.options',
                    );
                  router
                    .get(
                      '/blocking-statistics/addresses',
                      CrowdSecController,
                      'blockingStatisticsAddresses',
                    )
                    .name('fwclouds.firewalls.system.crowdsec.blockingStatistics.addresses.index');
                  router
                    .get('/blocking-statistics', CrowdSecController, 'blockingStatistics')
                    .name('fwclouds.firewalls.system.crowdsec.blockingStatistics.index');
                  router
                    .get('/machines', CrowdSecController, 'machines')
                    .name('fwclouds.firewalls.system.crowdsec.machines.index');
                  router
                    .get('/lapi/central/candidates', CrowdSecController, 'centralLapiCandidates')
                    .name('fwclouds.firewalls.system.crowdsec.lapi.central.candidates');
                  router
                    .post('/lapi/central/configure', CrowdSecController, 'configureCentralLapi')
                    .name('fwclouds.firewalls.system.crowdsec.lapi.central.configure');
                  router
                    .post('/lapi/connectivity', CrowdSecController, 'checkLapiConnectivity')
                    .name('fwclouds.firewalls.system.crowdsec.lapi.connectivity');
                  router
                    .post('/machines/:machine/validate', CrowdSecController, 'validateMachine')
                    .name('fwclouds.firewalls.system.crowdsec.machines.validate');
                  router
                    .post('/machines/reauthenticate', CrowdSecController, 'reauthenticateMachine')
                    .name('fwclouds.firewalls.system.crowdsec.machines.reauthenticate');
                  router
                    .delete('/machines/:machine', CrowdSecController, 'removeMachine')
                    .name('fwclouds.firewalls.system.crowdsec.machines.delete');
                  router
                    .post('/machines/install', CrowdSecController, 'installMachine')
                    .name('fwclouds.firewalls.system.crowdsec.machines.install');
                  router
                    .post('/transitions/address', CrowdSecController, 'transitionMachineAddress')
                    .name('fwclouds.firewalls.system.crowdsec.transitions.address');
                  router
                    .post(
                      '/transitions/central',
                      CrowdSecController,
                      'transitionMachineCentralLapi',
                    )
                    .name('fwclouds.firewalls.system.crowdsec.transitions.central');
                  router
                    .post(
                      '/transitions/remediation',
                      CrowdSecController,
                      'transitionMachineRemediation',
                    )
                    .name('fwclouds.firewalls.system.crowdsec.transitions.remediation');
                  router
                    .post('/transitions/role', CrowdSecController, 'transitionCrowdSecRole')
                    .name('fwclouds.firewalls.system.crowdsec.transitions.role');
                  router
                    .post('/bouncers/register', CrowdSecController, 'registerBouncer')
                    .name('fwclouds.firewalls.system.crowdsec.bouncers.register');
                  router
                    .delete('/bouncers/:bouncer', CrowdSecController, 'removeBouncer')
                    .name('fwclouds.firewalls.system.crowdsec.bouncers.delete');
                  router
                    .delete('/decisions/:decision', CrowdSecController, 'deleteDecision')
                    .name('fwclouds.firewalls.system.crowdsec.decisions.delete');
                  router
                    .post('/decisions/flush', CrowdSecController, 'flushDecisions')
                    .name('fwclouds.firewalls.system.crowdsec.decisions.flush');
                  router
                    .get('/collections', CrowdSecController, 'collections')
                    .name('fwclouds.firewalls.system.crowdsec.collections.index');
                  router
                    .get('/collections/acquisition', CrowdSecController, 'collectionAcquisition')
                    .name('fwclouds.firewalls.system.crowdsec.collections.acquisition.show');
                  router
                    .put(
                      '/collections/acquisition',
                      CrowdSecController,
                      'updateCollectionAcquisition',
                    )
                    .name('fwclouds.firewalls.system.crowdsec.collections.acquisition.update');
                  router
                    .put(
                      '/collections/acquisition/parser',
                      CrowdSecController,
                      'selectCollectionAcquisitionParser',
                    )
                    .name('fwclouds.firewalls.system.crowdsec.collections.acquisition.parser');
                  router
                    .get('/console/status', CrowdSecController, 'consoleStatus')
                    .name('fwclouds.firewalls.system.crowdsec.console.status');
                  router
                    .post('/console/enroll', CrowdSecController, 'enrollConsole')
                    .name('fwclouds.firewalls.system.crowdsec.console.enroll');
                  router
                    .post(
                      '/console/enrollment/confirm',
                      CrowdSecController,
                      'confirmConsoleEnrollment',
                    )
                    .name('fwclouds.firewalls.system.crowdsec.console.enrollment.confirm');
                  router
                    .post('/console/enrollment/clear', CrowdSecController, 'clearConsoleEnrollment')
                    .name('fwclouds.firewalls.system.crowdsec.console.enrollment.clear');
                  router
                    .post('/collections/install', CrowdSecController, 'installCollection')
                    .name('fwclouds.firewalls.system.crowdsec.collections.install');
                  router
                    .post('/collections/remove', CrowdSecController, 'removeCollection')
                    .name('fwclouds.firewalls.system.crowdsec.collections.remove');
                  router
                    .post('/collections/update', CrowdSecController, 'updateCollections')
                    .name('fwclouds.firewalls.system.crowdsec.collections.update');
                  router
                    .post('/install', CrowdSecController, 'install')
                    .name('fwclouds.firewalls.system.crowdsec.install');
                  router
                    .post('/uninstall', CrowdSecController, 'uninstall')
                    .name('fwclouds.firewalls.system.crowdsec.uninstall');
                });

                router.prefix('/dhcpGroups', (router: RouterParser) => {
                  router
                    .get('/', DhcpGroupController, 'index')
                    .name('fwclouds.firewalls.system.dhcp.groups.index');
                  router
                    .post('/', DhcpGroupController, 'create')
                    .name('fwclouds.firewalls.system.dhcp.groups.store');
                  router.prefix(':dhcpgroup', (router: RouterParser) => {
                    router
                      .get('/', DhcpGroupController, 'show')
                      .name('fwclouds.firewalls.system.dhcp.groups.show');
                    router
                      .put('/', DhcpGroupController, 'update')
                      .name('fwclouds.firewalls.system.dhcp.groups.update');
                    router
                      .delete('/', DhcpGroupController, 'remove')
                      .name('fwclouds.firewalls.system.dhcp.groups.delete');
                  });
                });

                router.prefix('/dhcpRules', (router: RouterParser) => {
                  router.prefix('/grid', (router: RouterParser) => {
                    router.prefix('/:set', (router: RouterParser) => {
                      router
                        .get('/', DhcpController, 'grid')
                        .name('fwclouds.firewalls.system.dhcp.grid');
                    });
                  });
                  router
                    .get('/', DhcpController, 'index')
                    .name('fwclouds.firewalls.system.dhcp.index');
                  router
                    .post('/', DhcpController, 'create')
                    .name('fwclouds.firewalls.system.dhcp.store');
                  router
                    .post('/copy', DhcpController, 'copy')
                    .name('fwclouds.firewalls.system.dhcp.copy');
                  router
                    .put('/move', DhcpController, 'move')
                    .name('fwclouds.firewalls.system.dhcp.move');
                  router
                    .put('/moveFrom', DhcpController, 'moveFrom')
                    .name('fwclouds.firewalls.system.dhcp.moveFrom');
                  router
                    .put('/bulkUpdate', DhcpController, 'bulkUpdate')
                    .name('fwclouds.firewalls.system.dhcp.bulkUpdate');
                  router
                    .get('/compile', FirewallController, 'compileDHCPRules')
                    .name('fwclouds.firewalls.system.dhcp.compile');
                  router
                    .put('/install', DhcpController, 'install')
                    .name('fwclouds.firewalls.system.dhcp.install');
                  router
                    .delete('/bulkRemove', DhcpController, 'bulkRemove')
                    .name('fwclouds.firewalls.system.dhcp.bulkRemove');
                  router.prefix('/:dhcp', (router: RouterParser) => {
                    router
                      .get('/', DhcpController, 'show')
                      .name('fwclouds.firewalls.system.dhcp.rules.show');
                    router
                      .put('/', DhcpController, 'update')
                      .name('fwclouds.firewalls.system.dhcp.rules.update');
                    router
                      .get('/compile', DhcpController, 'compile')
                      .name('fwclouds.firewalls.system.dhcp.rules.compile');
                    router
                      .delete('/', DhcpController, 'remove')
                      .name('fwclouds.firewalls.system.dhcp.rules.delete');
                  });
                });

                router.prefix('/keepalivedGroups', (router: RouterParser) => {
                  router
                    .get('/', KeepalivedGroupController, 'index')
                    .name('fwclouds.firewalls.system.keepalived.groups.index');
                  router
                    .post('/', KeepalivedGroupController, 'create')
                    .name('fwclouds.firewalls.system.keepalived.groups.store');
                  router.prefix(':keepalivedgroup', (router: RouterParser) => {
                    router
                      .get('/', KeepalivedGroupController, 'show')
                      .name('fwclouds.firewalls.system.keepalived.groups.show');
                    router
                      .put('/', KeepalivedGroupController, 'update')
                      .name('fwclouds.firewalls.system.keepalived.groups.update');
                    router
                      .delete('/', KeepalivedGroupController, 'remove')
                      .name('fwclouds.firewalls.system.keepalived.groups.delete');
                  });
                });

                router.prefix('/keepalivedRules', (router: RouterParser) => {
                  router
                    .get('/grid', KeepalivedController, 'grid')
                    .name('fwclouds.firewalls.system.keepalived.grid');
                  router
                    .get('/', KeepalivedController, 'index')
                    .name('fwclouds.firewalls.system.keepalived.index');
                  router
                    .post('/', KeepalivedController, 'create')
                    .name('fwclouds.firewalls.system.keepalived.store');
                  router
                    .post('/copy', KeepalivedController, 'copy')
                    .name('fwclouds.firewalls.system.keepalived.copy');
                  router
                    .put('/move', KeepalivedController, 'move')
                    .name('fwclouds.firewalls.system.keepalived.move');
                  router
                    .put('/moveFrom', KeepalivedController, 'moveFrom')
                    .name('fwclouds.firewalls.system.keepalived.moveFrom');
                  router
                    .put('/bulkUpdate', KeepalivedController, 'bulkUpdate')
                    .name('fwclouds.firewalls.system.keepalived.bulkUpdate');
                  router
                    .delete('/bulkRemove', KeepalivedController, 'bulkRemove')
                    .name('fwclouds.firewalls.system.keepalived.bulkRemove');
                  router
                    .get('/compile', FirewallController, 'compileKeepalivedRules')
                    .name('fwclouds.firewalls.system.keepalived.compile');
                  router
                    .put('/install', KeepalivedController, 'install')
                    .name('fwclouds.firewalls.system.keepalived.install');
                  router.prefix('/:keepalived', (router: RouterParser) => {
                    router
                      .get('/', KeepalivedController, 'show')
                      .name('fwclouds.firewalls.system.keepalived.show');
                    router
                      .put('/', KeepalivedController, 'update')
                      .name('fwclouds.firewalls.system.keepalived.update');
                    router
                      .get('/compile', KeepalivedController, 'compile')
                      .name('fwclouds.firewalls.system.keepalived.compile');
                    router
                      .delete('/', KeepalivedController, 'remove')
                      .name('fwclouds.firewalls.system.keepalived.delete');
                  });
                });

                router.prefix('haproxyGroups', (router: RouterParser) => {
                  router
                    .get('/', HAProxyGroupController, 'index')
                    .name('fwclouds.firewalls.system.haproxy.groups.index');
                  router
                    .post('/', HAProxyGroupController, 'create')
                    .name('fwclouds.firewalls.system.haproxy.groups.store');
                  router.prefix('/:haproxygroup', (router: RouterParser) => {
                    router
                      .get('/', HAProxyGroupController, 'show')
                      .name('fwclouds.firewalls.system.haproxy.groups.show');
                    router
                      .put('/', HAProxyGroupController, 'update')
                      .name('fwclouds.firewalls.system.haproxy.groups.update');
                    router
                      .delete('/', HAProxyGroupController, 'remove')
                      .name('fwclouds.firewalls.system.haproxy.groups.delete');
                  });
                });

                router.prefix('/haproxyRules', (router: RouterParser) => {
                  router
                    .get('/grid', HAProxyController, 'grid')
                    .name('fwclouds.firewalls.system.haproxy.grid');
                  router
                    .get('/', HAProxyController, 'index')
                    .name('fwclouds.firewalls.system.haproxy.index');
                  router
                    .post('/', HAProxyController, 'create')
                    .name('fwclouds.firewalls.system.haproxy.store');
                  router
                    .post('/copy', HAProxyController, 'copy')
                    .name('fwclouds.firewalls.system.haproxy.copy');
                  router
                    .put('/move', HAProxyController, 'move')
                    .name('fwclouds.firewalls.system.haproxy.move');
                  router
                    .put('/moveFrom', HAProxyController, 'moveFrom')
                    .name('fwclouds.firewalls.system.haproxy.moveFrom');
                  router
                    .put('/bulkUpdate', HAProxyController, 'bulkUpdate')
                    .name('fwclouds.firewalls.system.haproxy.bulkUpdate');
                  router
                    .get('/compile', FirewallController, 'compileHAProxyRules')
                    .name('fwclouds.firewalls.system.haproxy.compile');
                  router
                    .put('/install', HAProxyController, 'install')
                    .name('fwclouds.firewalls.system.haproxy.install');
                  router
                    .delete('/bulkRemove', HAProxyController, 'bulkRemove')
                    .name('fwclouds.firewalls.system.haproxy.bulkRemove');
                  router.prefix('/:haproxy', (router: RouterParser) => {
                    router
                      .get('/', HAProxyController, 'show')
                      .name('fwclouds.firewalls.system.haproxy.rules.show');
                    router
                      .put('/', HAProxyController, 'update')
                      .name('fwclouds.firewalls.system.haproxy.rules.update');
                    router
                      .get('/compile', HAProxyController, 'compile')
                      .name('fwclouds.firewalls.system.haproxy.rules.compile');
                    router
                      .delete('/', HAProxyController, 'remove')
                      .name('fwclouds.firewalls.system.haproxy.rules.delete');
                  });
                });
              });

              router.prefix('/routeGroups', (router: RouterParser) => {
                router
                  .get('/', RouteGroupController, 'index')
                  .name('fwclouds.firewalls.routing.routeGroups.index');
                router
                  .post('/', RouteGroupController, 'create')
                  .name('fwclouds.firewalls.routing.routeGroups.create');
                router.prefix('/:routeGroup', (router: RouterParser) => {
                  router
                    .get('/', RouteGroupController, 'show')
                    .name('fwclouds.firewalls.routing.routeGroups.show');
                  router
                    .put('/', RouteGroupController, 'update')
                    .name('fwclouds.firewalls.routing.routeGroups.update');
                  router
                    .delete('/', RouteGroupController, 'remove')
                    .name('fwclouds.firewalls.routing.routeGroups.delete');
                });
              });

              router.prefix('/routingGroups', (router: RouterParser) => {
                router
                  .get('/', RoutingGroupController, 'index')
                  .name('fwclouds.firewalls.routing.routingGroups.index');
                router
                  .post('/', RoutingGroupController, 'create')
                  .name('fwclouds.firewalls.routing.routingGroups.create');
                router.prefix('/:routingGroup', (router: RouterParser) => {
                  router
                    .get('/', RoutingGroupController, 'show')
                    .name('fwclouds.firewalls.routing.routingGroups.show');
                  router
                    .put('/', RoutingGroupController, 'update')
                    .name('fwclouds.firewalls.routing.routingGroups.update');
                  router
                    .delete('/', RoutingGroupController, 'remove')
                    .name('fwclouds.firewalls.routing.routingGroups.delete');
                });
              });

              router.prefix('/routingRules', (router: RouterParser) => {
                router
                  .post('/', RoutingRuleController, 'create')
                  .name('fwclouds.firewalls.routing.rules.store');
                router
                  .get('/', RoutingRuleController, 'index')
                  .name('fwclouds.firewalls.routing.rules.index');
                router
                  .get('/grid', RoutingRuleController, 'grid')
                  .name('fwclouds.firewalls.routing.rules.grid');
                router
                  .post('/copy', RoutingRuleController, 'copy')
                  .name('fwclouds.firewalls.routing.rules.copy');
                router
                  .put('/move', RoutingRuleController, 'move')
                  .name('fwclouds.firewalls.routing.rules.move');
                router
                  .put('/moveFrom', RoutingRuleController, 'moveFrom')
                  .name('fwclouds.firewalls.routing.rules.moveFrom');
                router
                  .get('/compile', FirewallController, 'compileRoutingRules')
                  .name('fwclouds.firewalls.routing.compile');
                router
                  .put('/bulkUpdate', RoutingRuleController, 'bulkUpdate')
                  .name('fwclouds.firewalls.routing.rules.bulkUpdate');
                router
                  .delete('/bulkRemove', RoutingRuleController, 'bulkRemove')
                  .name('fwclouds.firewalls.routing.rules.bulkRemove');
                router.prefix('/:routingRule', (router: RouterParser) => {
                  router
                    .get('/', RoutingRuleController, 'show')
                    .name('fwclouds.firewalls.routing.rules.show');
                  router
                    .get('/compile', RoutingRuleController, 'compile')
                    .name('fwclouds.firewalls.routing.rules.compile');
                  router
                    .put('/', RoutingRuleController, 'update')
                    .name('fwclouds.firewalls.routing.rules.update');
                  router
                    .delete('/', RoutingRuleController, 'remove')
                    .name('fwclouds.firewalls.routing.rules.delete');
                });
              });
            });
          });

          router.prefix('/clusters/:cluster/system/crowdsec', (router: RouterParser) => {
            router
              .get(
                '/blocking-statistics/sampling',
                CrowdSecClusterController,
                'blockingStatisticsSampling',
              )
              .name('fwclouds.clusters.system.crowdsec.blockingStatistics.sampling.show');
            router
              .put(
                '/blocking-statistics/sampling',
                CrowdSecClusterController,
                'updateBlockingStatisticsSampling',
              )
              .name('fwclouds.clusters.system.crowdsec.blockingStatistics.sampling.update');
            router
              .get(
                '/blocking-statistics/addresses/options',
                CrowdSecClusterController,
                'blockingStatisticsAddressOptions',
              )
              .name('fwclouds.clusters.system.crowdsec.blockingStatistics.addresses.options');
            router
              .get(
                '/blocking-statistics/addresses',
                CrowdSecClusterController,
                'blockingStatisticsAddresses',
              )
              .name('fwclouds.clusters.system.crowdsec.blockingStatistics.addresses.index');
            router
              .get('/blocking-statistics', CrowdSecClusterController, 'blockingStatistics')
              .name('fwclouds.clusters.system.crowdsec.blockingStatistics.index');
            router
              .post('/lapi/connectivity', CrowdSecClusterController, 'checkLapiConnectivity')
              .name('fwclouds.clusters.system.crowdsec.lapi.connectivity');
            router
              .post('/topology/lapi-master', CrowdSecClusterController, 'installLapiMaster')
              .name('fwclouds.clusters.system.crowdsec.topology.lapi.master.install');
            router
              .post('/topology/cancel', CrowdSecClusterController, 'cancelLapiMasterTopology')
              .name('fwclouds.clusters.system.crowdsec.topology.cancel');
            router
              .post('/console/enroll', CrowdSecClusterController, 'enrollConsole')
              .name('fwclouds.clusters.system.crowdsec.console.enroll');
            router
              .post('/machines/install', CrowdSecClusterController, 'installMachine')
              .name('fwclouds.clusters.system.crowdsec.machines.install');
            router
              .get('/collections', CrowdSecClusterController, 'collections')
              .name('fwclouds.clusters.system.crowdsec.collections.index');
            router
              .get('/collections/acquisition', CrowdSecClusterController, 'collectionAcquisition')
              .name('fwclouds.clusters.system.crowdsec.collections.acquisition.show');
            router
              .put(
                '/collections/acquisition',
                CrowdSecClusterController,
                'updateCollectionAcquisition',
              )
              .name('fwclouds.clusters.system.crowdsec.collections.acquisition.update');
            router
              .put(
                '/collections/acquisition/parser',
                CrowdSecClusterController,
                'selectCollectionAcquisitionParser',
              )
              .name('fwclouds.clusters.system.crowdsec.collections.acquisition.parser');
            router
              .post('/collections/install', CrowdSecClusterController, 'installCollection')
              .name('fwclouds.clusters.system.crowdsec.collections.install');
            router
              .post('/collections/remove', CrowdSecClusterController, 'removeCollection')
              .name('fwclouds.clusters.system.crowdsec.collections.remove');
            router
              .post('/collections/update', CrowdSecClusterController, 'updateCollections')
              .name('fwclouds.clusters.system.crowdsec.collections.update');
            router
              .post('/transitions/role', CrowdSecClusterController, 'transitionRole')
              .name('fwclouds.clusters.system.crowdsec.transitions.role');
            router
              .post('/transitions/remediation', CrowdSecClusterController, 'transitionRemediation')
              .name('fwclouds.clusters.system.crowdsec.transitions.remediation');
            router
              .post('/transitions/lapi', CrowdSecClusterController, 'transitionMachineCentralLapi')
              .name('fwclouds.clusters.system.crowdsec.transitions.lapi');
            router
              .post('/transitions/address', CrowdSecClusterController, 'transitionMachineAddress')
              .name('fwclouds.clusters.system.crowdsec.transitions.address');
          });

          //Firewalls
          // Old way restored. These routes has been disabled temporarily
          /*router.prefix('/firewalls/:firewall(\\d+)', (router: RouterParser) => {
                        router.post('/compile', FirewallController, 'compile').name('firewalls.compile');
                        router.post('/install', FirewallController, 'install').name('firewalls.install');
                    });*/

          //Colors usage.
          router.get('/colors', FwCloudController, 'colors').name('fwclouds.colors');

          //Snapshots
          router.prefix('/snapshots', (router: RouterParser) => {
            router.get('/', SnapshotController, 'index').name('snapshots.index');
            router.get('/:snapshot', SnapshotController, 'show').name('snapshots.show');
            router.post('/', SnapshotController, 'store').name('snapshots.store');
            router.put('/:snapshot', SnapshotController, 'update').name('snapshots.update');
            router
              .post('/:snapshot/restore', SnapshotController, 'restore')
              .name('snapshots.restore');
            router.delete('/:snapshot', SnapshotController, 'destroy').name('snapshots.destroy');
          });

          router.post('/export', FwCloudExportController, 'store').name('fwclouds.exports.store');
        });
      });

      // iptables-save import/export
      router.prefix('/iptables-save', (router: RouterParser) => {
        router.put('/import', IptablesSaveController, 'import').name('iptables-save.import');
        router.put('/export', IptablesSaveController, 'export').name('iptables-save.export');
      });

      // ping for keep session alive
      router.prefix('/ping', (router: RouterParser) => {
        router.put('/', PingController, 'ping').operation(sessionOperation).name('ping.pong');
      });
    });
    router.prefix('/profile/tfa', (router: RouterParser) => {
      router.post('/verify', TfaController, 'verify').name('profile.tfa.verify');
      router.prefix('/setup', (router: RouterParser) => {
        router.get('/', TfaController, 'getSetup').name('profile.tfa.setup.get');
        router.post('/', TfaController, 'setup').name('profile.tfa.setup');
        router.delete('/', TfaController, 'deleteSetup').name('profile.tfa.setup.delete');
      });
    });

    router.prefix('/aiassistant', (router: RouterParser) => {
      router.get('/', AIassistantController, 'getConfig').name('aiassistant.get');
      router.put('/', AIassistantController, 'updateConfig').name('aiassistant.update');
      router.delete('/', AIassistantController, 'deleteConfig').name('aiassistant.delete');
    });

    router.prefix('/config', (router: RouterParser) => {
      router
        .get('/', FwCloudController, 'getConfig')
        .operation(consultationOperation)
        .name('config.get');
    });
  }
}
