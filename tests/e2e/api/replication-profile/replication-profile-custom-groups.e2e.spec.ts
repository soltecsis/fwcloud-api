import { captureAndConfirmProfile } from '../../../utils/replication-profile-capture';
import * as fs from 'fs';
import request = require('supertest');
import { Application } from '../../../../src/Application';
import { PolicyCompiler } from '../../../../src/compiler/policy/PolicyCompiler';
import db from '../../../../src/database/database-manager';
import { Cluster } from '../../../../src/models/firewall/Cluster';
import { Firewall } from '../../../../src/models/firewall/Firewall';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { Interface } from '../../../../src/models/interface/Interface';
import { IPObj } from '../../../../src/models/ipobj/IPObj';
import { IPObjGroup } from '../../../../src/models/ipobj/IPObjGroup';
import { PolicyRule, PolicyRuleOptMask } from '../../../../src/models/policy/PolicyRule';
import { PolicyTypesMap } from '../../../../src/models/policy/PolicyType';
import { Tree } from '../../../../src/models/tree/Tree';
import type { ProfileApplicationStatus } from '../../../../src/models/replication-profile/profile-application-resources';
import { getProvisionRulePositions } from '../../../../src/models/replication-profile/policy-replication.service';
import type { ReplicationProfile } from '../../../../src/models/replication-profile/replication-profile.model';
import { User } from '../../../../src/models/user/User';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import {
  loadStoredReplicationProfileModel,
  removeReplicationProfileFixture,
  replicationProfileTemplateFile,
  storedReplicationProfileVersion,
  writeStoredReplicationProfileModel,
} from '../../../utils/replication-profile-fixtures';
import { attachSession, createUser, generateSession } from '../../../utils/utils';

describe(describeName('Replication profile custom group capture E2E Tests'), () => {
  let app: Application;
  let sessionId: string;
  let sourceCloud: FwCloud;
  let destinationCloud: FwCloud;
  let source: Firewall;
  let destination: Firewall;
  let prefix: string;
  let profiles: ReplicationProfile[];
  const positions = getProvisionRulePositions(4, 'forward');
  const manager = () => db.getSource().manager;
  const cookie = () => [attachSession(sessionId)];
  // Test authentication starts a separate session for each request.
  const unlock = (fwCloudId: number) =>
    manager().update(FwCloud, fwCloudId, { locked: false, locked_by: null, locked_at: null });
  const profileUrl = (profile: ReplicationProfile, cloud = destinationCloud.id) =>
    `/fwclouds/${cloud}/profiles/${profile.code}/${profile.versionSlot}`;

  beforeEach(async () => {
    app = testSuite.app;
    profiles = [];
    prefix = `rp-group-${Date.now()}-${Math.round(Math.random() * 10000)}-`;
    [sourceCloud, destinationCloud] = await manager()
      .getRepository(FwCloud)
      .save(
        ['source', 'destination'].map((name) => ({
          name: `${prefix}${name}`,
          locked: false,
          locked_by: null,
        })),
      );
    [source, destination] = await manager()
      .getRepository(Firewall)
      .save(
        [sourceCloud, destinationCloud].map((cloud) => ({
          name: `${prefix}${cloud.id}-firewall`,
          fwCloudId: cloud.id,
        })),
      );
    const user = await createUser({ role: 0 });
    user.fwClouds = [sourceCloud, destinationCloud];
    await manager().getRepository(User).save(user);
    sessionId = generateSession(user);
  });

  afterEach(async () => {
    for (const profile of profiles) removeReplicationProfileFixture(profile);
  });

  async function createGroup(
    name: string,
    type: number,
    members: IPObj[],
    fwCloudId = sourceCloud.id,
  ): Promise<IPObjGroup> {
    const group = await manager()
      .getRepository(IPObjGroup)
      .save({
        name,
        type,
        comment: `${name} configuration`,
        fwCloudId,
      });
    for (const member of members) {
      await manager().query('INSERT INTO ipobj__ipobjg (ipobj, ipobj_g) VALUES (?, ?)', [
        member.id,
        group.id,
      ]);
    }
    return group;
  }

  async function createGroups() {
    const addresses: IPObj[] = await manager()
      .getRepository(IPObj)
      .save([
        {
          name: `${prefix}OFFICE_LAN`,
          ipObjTypeId: 7,
          address: '10.219.37.0',
          netmask: '/24',
          ip_version: 4,
          comment: 'Office LAN',
          fwCloudId: sourceCloud.id,
        },
        {
          name: `${prefix}OFFICE_SERVER`,
          ipObjTypeId: 5,
          address: '192.168.3.20',
          netmask: '/32',
          ip_version: 4,
          fwCloudId: sourceCloud.id,
        },
        {
          name: `${prefix}OFFICE_POOL`,
          ipObjTypeId: 6,
          range_start: '192.168.2.10',
          range_end: '192.168.2.30',
          ip_version: 4,
          fwCloudId: sourceCloud.id,
        },
      ]);
    const services: IPObj[] = await manager()
      .getRepository(IPObj)
      .save(
        [
          { name: 'HTTP', ipObjTypeId: 2, protocol: 6, port: 80 },
          { name: 'DNS', ipObjTypeId: 4, protocol: 17, port: 53 },
        ].map(({ name, port, ...configuration }) => ({
          name: `${prefix}${name}`,
          ...configuration,
          source_port_start: 1024,
          source_port_end: 65535,
          destination_port_start: port,
          destination_port_end: port,
          options: '0',
          fwCloudId: sourceCloud.id,
        })),
      );
    const addressGroup = await createGroup(`${prefix}OFFICE_NETWORKS`, 20, addresses);
    const serviceGroup = await createGroup(`${prefix}OFFICE_SERVICES`, 21, services);
    return { addresses, services, addressGroup, serviceGroup };
  }

  async function addRule(
    order: number,
    addressGroup: IPObjGroup,
    serviceGroup: IPObjGroup,
  ): Promise<number> {
    const rule = await PolicyRule.insertPolicy_r({
      firewall: source.id,
      type: 3,
      rule_order: order,
      comment: `Office traffic ${order}`,
      action: 1,
      active: 1,
      special: 0,
      options: 0,
    });
    for (const [position, group] of [
      [positions.source, addressGroup],
      [positions.destination, addressGroup],
      [positions.service, serviceGroup],
    ] as const) {
      await manager().query(
        'INSERT INTO policy_r__ipobj (rule, ipobj, ipobj_g, interface, position, position_order) VALUES (?, -1, ?, -1, ?, 1)',
        [rule, group.id, position],
      );
    }
    return rule;
  }

  async function capture(kind: 'firewall' | 'cluster' = 'firewall', id = source.id) {
    const response = await captureAndConfirmProfile(
      app,
      `/fwclouds/${sourceCloud.id}/profiles/from-source`,
      cookie(),
      { source: { kind, id }, name: 'Office group template', code: `${prefix}profile` },
    );
    expect(response.body.data.warnings).to.deep.eq([]);
    const profile = storedReplicationProfileVersion(response.body.data);
    profiles.push(profile);
    return profile;
  }

  async function clusterFor(firewall: Firewall) {
    const cluster = await manager()
      .getRepository(Cluster)
      .save({
        name: `${prefix}${firewall.id}-cluster`,
        fwCloudId: firewall.fwCloudId,
      });
    await manager().getRepository(Firewall).update(firewall.id, {
      clusterId: cluster.id,
      fwmaster: 1,
    });
    const backup = await manager()
      .getRepository(Firewall)
      .save({
        name: `${prefix}${firewall.id}-backup`,
        fwCloudId: firewall.fwCloudId,
        clusterId: cluster.id,
        fwmaster: 0,
      });
    return { cluster, backup };
  }

  const compilePolicy = async (firewall: Firewall, type: number) =>
    PolicyCompiler.compile(
      'IPTables',
      await PolicyRule.getPolicyData(
        'compiler',
        db.getQuery(),
        firewall.fwCloudId,
        firewall.id,
        type,
        null,
        null,
      ),
    );

  async function members(groupId: number) {
    return manager().query(
      'SELECT O.* FROM ipobj__ipobjg R INNER JOIN ipobj O ON O.id = R.ipobj WHERE R.ipobj_g = ? ORDER BY O.name',
      [groupId],
    );
  }

  describe('Direct and grouped DNS and host capture', () => {
    const dns = {
      name: 'unresolved.invalid',
      comment: 'Resolve at runtime',
      diff_serv: 8,
      options: '2',
    };
    const host = { name: 'Application server', comment: 'Dual stack', options: '1' };
    const lanAddresses = [
      { name: 'LAN v4', address: '192.0.2.12', ip_version: 4, netmask: '/24' },
      { name: 'LAN v6', address: '2001:db8::12', ip_version: 6, netmask: '/64' },
    ];
    const managementAddresses = [
      { name: 'Management', address: '198.51.100.10', ip_version: 4, netmask: '/32' },
    ];
    const addresses = [...lanAddresses, ...managementAddresses];

    async function addSourceObjects() {
      const fwCloudId = sourceCloud.id;
      const [domain, server] = await manager()
        .getRepository(IPObj)
        .save([
          { ...dns, fwCloudId, ipObjTypeId: 9 },
          { ...host, fwCloudId, ipObjTypeId: 8 },
        ]);
      const [management, lan] = await manager()
        .getRepository(Interface)
        .save(
          ['mgmt0', 'lan0'].map((name, index) => ({
            name,
            type: '11',
            interface_type: '11',
            labelName: name.toUpperCase(),
            mac: `02:00:00:00:00:0${index}`,
            comment: `Interface ${name}`,
          })),
        );
      // Link management first even though LAN comes first in the configured order.
      for (const [interfaceId, order] of [
        [management.id, 2],
        [lan.id, 1],
      ]) {
        await manager().query(
          'INSERT INTO interface__ipobj (interface, ipobj, interface_order) VALUES (?, ?, ?)',
          [interfaceId, server.id, order],
        );
      }
      const interfaces = [
        { ...lan, addresses: lanAddresses },
        { ...management, addresses: managementAddresses },
      ];
      await manager()
        .getRepository(IPObj)
        .save(
          interfaces.flatMap(({ id, addresses }) =>
            addresses.map((address) => ({
              ...address,
              ipObjTypeId: 5,
              fwCloudId,
              interfaceId: id,
              comment: 'Host address',
              options: '0',
              diff_serv: 4,
            })),
          ),
        );
      const sites = await createGroup('Sites', 20, [domain]);
      const servers = await createGroup('Servers', 20, [server]);
      for (const family of [4, 6] as const) {
        const side = getProvisionRulePositions(family, 'forward');
        for (const grouped of [true, false]) {
          const rule = await PolicyRule.insertPolicy_r({
            firewall: source.id,
            type: PolicyTypesMap.get(`IPv${family}:FORWARD`)!,
            rule_order: grouped ? 1 : 2,
            comment: grouped ? 'Groups' : 'Direct',
            action: 1,
            active: 1,
            special: 0,
            options: 0,
          });
          for (const [position, object, group] of [
            [side.source, server, servers],
            [side.destination, domain, sites],
          ] as const) {
            await manager().query(
              'INSERT INTO policy_r__ipobj (rule, ipobj, ipobj_g, interface, position, position_order) VALUES (?, ?, ?, -1, ?, 1)',
              [rule, grouped ? -1 : object.id, grouped ? group.id : -1, position],
            );
          }
        }
      }
      return { domain, server, interfaces };
    }

    it('keeps both reviewed versions in one portable file, including the original rule links', async () => {
      const { domain, server } = await addSourceObjects();
      const profile = await capture();
      const catalog = `/fwclouds/${sourceCloud.id}/profiles`;
      await manager().update(IPObj, domain.id, { options: '3' });
      await manager().update(IPObj, server.id, { comment: 'Updated host' });
      const update = await request(app.express)
        .post(`${catalog}/from-source`)
        .set('Cookie', cookie())
        .query({ templateId: profile.id })
        .send({
          source: { kind: 'firewall', id: source.id },
          name: profile.name,
          code: profile.code,
        })
        .expect(200);
      expect(update.body.data.complete).to.eq(true);
      await unlock(sourceCloud.id);
      await request(app.express)
        .post(`${catalog}/from-source/confirm`)
        .set('Cookie', cookie())
        .send({ captureId: update.body.data.captureId })
        .expect(201);
      const { versions } = JSON.parse(
        fs.readFileSync(replicationProfileTemplateFile(profile), 'utf8'),
      );
      expect(versions).to.have.keys('latest', 'previous');
      expect(versions.latest.model).to.deep.eq(update.body.data.model);
      const exported = await request(app.express)
        .get(`${catalog}/${profile.code}/export`)
        .set('Cookie', cookie())
        .expect(200);
      const importer = await createUser({ role: 1 });
      const imported = await request(app.express)
        .post(`/fwclouds/${destinationCloud.id}/profiles/import`)
        .set('Cookie', [attachSession(generateSession(importer))])
        .send(exported.body)
        .expect(201);
      const copy = storedReplicationProfileVersion(imported.body.data);
      profiles.push(copy);
      const importedFile = JSON.parse(
        fs.readFileSync(replicationProfileTemplateFile(copy), 'utf8'),
      );
      for (const slot of ['previous', 'latest']) {
        const { model } = versions[slot];
        expect(JSON.stringify(model)).not.to.match(
          /"(?:id|sourceObjectId|fwcloud|interface|host_id|interface_id)":/,
        );
        expect(exported.body.versions[slot].model).to.deep.eq(model);
        expect(importedFile.versions[slot].model).to.deep.eq(model);
        const reopened = await request(app.express)
          .get(`${catalog}/${profile.code}/${slot}`)
          .set('Cookie', cookie())
          .expect(200);
        expect(reopened.body.data.model.provision).to.deep.eq(model.provision);
        expect(model.objectReferences).to.have.length(4);
        for (const ref of model.objectReferences) {
          expect(ref.locations).to.have.length(2);
          expect(
            reopened.body.data.model.objectReferences.find(
              (r) => r.referenceId === ref.referenceId,
            ),
          ).to.deep.include(ref);
        }
        const byName = (name: string) =>
          model.objectReferences.find((ref) => ref.sourceName === name);
        const domainRef = byName(dns.name);
        const hostRef = byName(host.name);
        expect(domainRef.objectType).to.eq('dns');
        expect(domainRef.snapshot).to.deep.eq({
          ...dns,
          type: 9,
          options: slot === 'previous' ? 2 : 3,
        });
        expect(hostRef.objectType).to.eq('host');
        expect(hostRef.snapshot).to.include({
          ...host,
          type: 8,
          options: 1,
          comment: slot === 'previous' ? host.comment : 'Updated host',
        });
        const [lan, mgmt] = hostRef.snapshot.interfaces;
        expect(lan).to.include({
          name: 'lan0',
          interface_order: 1,
          mac: '02:00:00:00:00:01',
          labelName: 'LAN0',
          comment: 'Interface lan0',
        });
        expect(mgmt).to.include({ name: 'mgmt0', interface_order: 2 });
        expect([...lan.addresses, ...mgmt.addresses]).to.deep.eq(
          addresses.map((ip) => ({
            ...ip,
            type: 5,
            options: 0,
            comment: 'Host address',
            diff_serv: 4,
          })),
        );
        expect(byName('Sites').snapshot.members).to.deep.eq([domainRef.snapshot]);
        expect(byName('Servers').snapshot.members).to.deep.eq([hostRef.snapshot]);
        for (const rule of model.provision.rules) {
          const grouped = rule.comment === 'Groups';
          expect(rule.source).to.deep.eq([
            { kind: 'external', referenceId: (grouped ? byName('Servers') : hostRef).referenceId },
          ]);
          expect(rule.destination).to.deep.eq([
            { kind: 'external', referenceId: (grouped ? byName('Sites') : domainRef).referenceId },
          ]);
        }
      }
    });

    for (const kind of ['firewall', 'cluster'] as const) {
      it(`previews and recreates shared DNS and host dependencies once on a ${kind} in another FWCloud`, async () => {
        const { server, domain, interfaces } = await addSourceObjects();
        const profile = await capture();
        const cluster = kind === 'cluster' ? await clusterFor(destination) : undefined;
        const fwCloudId = destinationCloud.id;
        const apply = async (mode: string, status = 200) => {
          await unlock(fwCloudId);
          const response = await request(app.express)
            .post(`${profileUrl(profile)}/apply`)
            .set('Cookie', cookie())
            .send({ target: { kind, id: cluster?.cluster.id ?? destination.id }, mode });
          expect(response.status, JSON.stringify(response.body.data?.errors)).to.eq(status);
          return response.body.data;
        };
        const preview = await apply('dry_run');
        expect(preview.applied).to.eq(false);
        expect(preview.missingObjects.map((ref) => ref.sourceName)).to.have.members([
          host.name,
          dns.name,
          'Sites',
          'Servers',
        ]);
        expect(
          preview.missingObjects.find((ref) => ref.objectType === 'host').snapshot.interfaces,
        ).to.have.length(2);
        expect(await manager().countBy(IPObj, { fwCloudId })).to.eq(0);
        expect(await manager().countBy(IPObjGroup, { fwCloudId })).to.eq(0);
        expect(await manager().countBy(PolicyRule, { firewallId: destination.id })).to.eq(0);

        const first = await apply('merge');
        expect(first.applied).to.eq(true);
        expect(first.missingObjects).to.be.empty;
        const reused = await apply('dry_run');
        expect(reused.missingObjects).to.be.empty;
        const second = await apply('merge');
        expect(second.applied).to.eq(true);
        const ids = (result) => result.objectReferences.map((ref) => ref.currentObject.id);
        expect(ids(second)).to.deep.eq(ids(first));
        const objects = await manager().findBy(IPObj, { fwCloudId });
        expect(objects).to.have.length(5);
        const copiedHost = objects.find((object) => object.ipObjTypeId === 8)!;
        const copiedDns = objects.find((object) => object.ipObjTypeId === 9)!;
        expect(copiedHost).to.include(host);
        expect(copiedDns).to.include({ ...dns, address: null, ip_version: null });
        expect(copiedHost.id).not.to.eq(server.id);
        expect(copiedDns.id).not.to.eq(domain.id);
        const links = await manager().query(
          `SELECT I.id, I.name, I.labelName, I.mac, I.comment, H.interface_order FROM interface__ipobj H
           JOIN interface I ON I.id = H.interface WHERE H.ipobj = ? ORDER BY H.interface_order`,
          [copiedHost.id],
        );
        expect(links).to.have.length(2);
        for (const [index, link] of links.entries()) {
          const { id, name, labelName, mac, comment, addresses: expected } = interfaces[index];
          expect(link.id).not.to.eq(id);
          expect(link).to.include({ name, labelName, mac, comment });
          const ips = objects.filter((object) => object.interfaceId === link.id);
          expect(ips).to.have.length(expected.length);
          for (const ip of expected)
            expect(ips.find((object) => object.name === ip.name)).to.include(ip);
        }
        const groups = await manager().findBy(IPObjGroup, { fwCloudId });
        expect(groups).to.have.length(2);
        const groupId = (name: string) => groups.find((group) => group.name === name)!.id;
        expect((await members(groupId('Servers'))).map(({ id }) => id)).to.deep.eq([copiedHost.id]);
        expect((await members(groupId('Sites'))).map(({ id }) => id)).to.deep.eq([copiedDns.id]);
        const policyLinks = await manager().query(
          `SELECT R.type, O.position, O.ipobj, O.ipobj_g FROM policy_r R JOIN policy_r__ipobj O ON R.id = O.rule
           WHERE R.firewall = ? AND R.special = 0`,
          [destination.id],
        );
        for (const family of [4, 6] as const) {
          const type = PolicyTypesMap.get(`IPv${family}:FORWARD`)!;
          const side = getProvisionRulePositions(family, 'forward');
          expect(policyLinks.filter((link) => link.type === type)).to.have.deep.members([
            { type, position: side.source, ipobj: copiedHost.id, ipobj_g: -1 },
            { type, position: side.destination, ipobj: copiedDns.id, ipobj_g: -1 },
            { type, position: side.source, ipobj: -1, ipobj_g: groupId('Servers') },
            { type, position: side.destination, ipobj: -1, ipobj_g: groupId('Sites') },
          ]);
          const compiled = await compilePolicy(destination, type);
          for (const comment of ['Direct', 'Groups']) {
            const rule = compiled.find((item) => item.comment === comment)!;
            const commands = JSON.stringify(rule.cs);
            expect(commands).to.include(dns.name);
            for (const ip of addresses) {
              if (ip.ip_version === family) expect(commands).to.include(ip.address);
              else expect(commands).not.to.include(ip.address);
            }
          }
        }

        await manager().update(IPObj, copiedDns.id, { options: '0' });
        await manager().update(IPObj, objects.find((object) => object.name === 'LAN v6')!.id, {
          address: '2001:db8::99',
        });
        for (const mode of ['dry_run', 'merge']) {
          const conflict = await apply(mode, 422);
          expect(conflict.applied).to.eq(false);
          for (const object of [copiedHost, copiedDns]) {
            const ref = conflict.objectReferences.find((item) => item.sourceName === object.name);
            expect(ref.snapshotConflict).to.include('conflict');
            expect(ref.conflictingObjects[0].id).to.eq(object.id);
          }
        }
        expect(await manager().countBy(IPObj, { fwCloudId })).to.eq(5);
      });
    }
  });

  for (const kind of ['firewall', 'cluster'] as const) {
    it(`does not orphan shared groups after a failed rule write and wizard ${kind} deletion`, async () => {
      const { addressGroup, serviceGroup } = await createGroups();
      await addRule(1, addressGroup, serviceGroup);
      const profile = await capture();
      const cloud = destinationCloud.id;
      const cluster = kind === 'cluster' ? await clusterFor(destination) : undefined;
      const id = cluster?.cluster.id ?? destination.id;
      const parent = cluster
        ? await Tree.newNode(db.getQuery(), cloud, 'cluster', null, 'CL', id, 100)
        : null;
      for (const firewall of cluster ? [destination, cluster.backup] : [destination]) {
        await Tree.newNode(db.getQuery(), cloud, firewall.name, parent, 'FW', firewall.id, 0);
      }

      let operation: ProfileApplicationStatus;
      await manager().query(`CREATE TRIGGER fail_profile_rule BEFORE INSERT ON policy_r
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Injected policy write failure'`);
      try {
        const response = await request(app.express)
          .post(`${profileUrl(profile)}/apply`)
          .set('Cookie', cookie())
          .send({ target: { kind, id }, mode: 'merge' })
          .expect(422);
        expect(response.body.data.errors.join(' ')).to.include('could not save the policy rule');
        operation = response.body.data.application;
        expect(operation).to.deep.include({
          fwCloudId: cloud,
          target: { kind, id },
          state: 'rolled_back',
        });
        const created = operation.resources.filter((r) => r.creation === 'created');
        expect(created.filter((r) => r.type === 'ipobj').map((r) => r.objectType)).to.have.members([
          7, 5, 6, 2, 4,
        ]);
        expect(
          created.filter((r) => r.type === 'ipobj_g').map((r) => r.objectType),
        ).to.have.members([20, 21]);
        const links = created.filter((r) => r.type === 'ipobj__ipobjg');
        expect(links).to.have.length(5);
        expect(
          created.every((r) => typeof r.id === 'number' && r.id > 0 && r.cleanup === 'removed'),
        ).to.eq(true);
        expect(
          await manager().query('SELECT id_gi FROM ipobj__ipobjg WHERE id_gi IN (?)', [
            links.map((r) => r.id),
          ]),
        ).to.be.empty;
        expect(await manager().countBy(IPObj, { fwCloudId: cloud })).to.eq(0);
        expect(await manager().countBy(IPObjGroup, { fwCloudId: cloud })).to.eq(0);
      } finally {
        await manager().query('DROP TRIGGER fail_profile_rule');
      }
      await unlock(cloud);
      await request(app.express)
        .put(`/${kind}/del`)
        .set('Cookie', cookie())
        .send({ fwcloud: cloud, [kind]: id })
        .expect(204);
      const status = await request(app.express)
        .get(`/fwclouds/${cloud}/profile-applications/${operation.operationId}`)
        .set('Cookie', cookie())
        .expect(200);
      expect(status.body.data).to.deep.equal(operation);
      expect(await manager().countBy(Firewall, { fwCloudId: cloud })).to.eq(0);
      expect(await manager().countBy(IPObj, { fwCloudId: cloud })).to.eq(0);
      expect(await manager().countBy(IPObjGroup, { fwCloudId: cloud })).to.eq(0);
    });

    it(`should capture shared custom address and service groups from a ${kind}, persist JSON and recreate complete policy in another FWCloud`, async () => {
      const { addresses, services, addressGroup, serviceGroup } = await createGroups();
      const sourceCluster = kind === 'cluster' ? await clusterFor(source) : undefined;
      const destinationCluster = kind === 'cluster' ? await clusterFor(destination) : undefined;
      const interfaces = await manager()
        .getRepository(Interface)
        .save(
          ['lan0', 'wan0'].map((name) => ({
            name,
            type: '10',
            interface_type: '10',
            firewallId: source.id,
          })),
        );
      const ruleId = await addRule(1, addressGroup, serviceGroup);
      await addRule(2, addressGroup, serviceGroup);
      const options = PolicyRuleOptMask.LOG | PolicyRuleOptMask.STATELESS;
      const negate = [positions.source, positions.destination, positions.service].join(' ');
      const timeStart = new Date('2026-10-01T06:15:30Z');
      const timeEnd = new Date('2026-10-31T18:45:59Z');
      await manager().query(
        'UPDATE policy_r SET options = ?, negate = ?, time_start = ?, time_end = ?, fw_apply_to = ? WHERE id = ?',
        [options, negate, timeStart, timeEnd, sourceCluster?.backup.id ?? null, ruleId],
      );
      for (const [index, iface] of interfaces.entries()) {
        await manager().query(
          'INSERT INTO policy_r__interface (rule, interface, position, position_order) VALUES (?, ?, ?, 1)',
          [ruleId, iface.id, [positions.in, positions.out][index]],
        );
      }
      const originalObjects = await manager().getRepository(IPObj).findBy({
        fwCloudId: sourceCloud.id,
      });
      const originalGroups = await manager().getRepository(IPObjGroup).findBy({
        fwCloudId: sourceCloud.id,
      });
      const originalMembers = await members(addressGroup.id);
      const profile = await capture(kind, sourceCluster?.cluster.id ?? source.id);
      const model = JSON.parse(JSON.stringify(loadStoredReplicationProfileModel(profile)));
      expect(model.provision.rules).to.have.length(2);
      expect(model).not.to.have.property('policyStructure');
      expect(model.objectReferences).to.have.length(2);
      for (const [group, objects, objectType] of [
        [addressGroup, addresses, 'group'],
        [serviceGroup, services, 'serviceGroup'],
      ] as const) {
        const reference = model.objectReferences.find((item) => item.objectType === objectType);
        expect(reference).to.include({ sourceName: group.name });
        expect(reference).not.to.have.property('sourceObjectId');
        expect(reference.snapshot).to.include({
          name: group.name,
          type: group.type,
          comment: group.comment,
        });
        expect(reference.snapshot.members).to.have.length(objects.length);
        for (const object of objects) {
          const member = reference.snapshot.members.find((item) => item.name === object.name);
          expect(member).to.include({ type: object.ipObjTypeId, name: object.name });
          const fields =
            object.ipObjTypeId === 6
              ? ['range_start', 'range_end', 'ip_version']
              : object.ipObjTypeId === 5 || object.ipObjTypeId === 7
                ? ['address', 'netmask', 'ip_version']
                : [
                    'protocol',
                    'source_port_start',
                    'source_port_end',
                    'destination_port_start',
                    'destination_port_end',
                  ];
          for (const field of fields)
            expect(member[field], `${object.name}.${field}`).to.eq(object[field]);
        }
        for (const rule of model.provision.rules) {
          const fields = objectType === 'group' ? ['source', 'destination'] : ['services'];
          for (const field of fields) {
            expect(rule[field]).to.deep.eq([
              { kind: 'external', referenceId: reference.referenceId },
            ]);
          }
        }
        expect(reference.locations).to.have.length(objectType === 'group' ? 4 : 2);
      }
      expect(model.provision.rules[0]).to.include({
        options,
        negate,
        inRole: 'lan0',
        outRole: 'wan0',
        time_start: timeStart.toISOString(),
        time_end: timeEnd.toISOString(),
        ...(sourceCluster ? { nodeRole: 'backup' } : {}),
      });
      writeStoredReplicationProfileModel(profile, model);
      expect(loadStoredReplicationProfileModel(profile)).to.deep.eq(model);
      const detail = await request(app.express)
        .get(profileUrl(profile, sourceCloud.id))
        .set('Cookie', cookie())
        .expect(200);
      const { objectReferences: detailReferences, ...detailBlocks } = detail.body.data.model;
      const { objectReferences: savedReferences, ...savedBlocks } = model;
      expect(detailBlocks).to.deep.eq(savedBlocks);
      expect(detailReferences).to.have.length(savedReferences.length);
      for (const reference of savedReferences) {
        // API details also expose live resolution status alongside the stored definition.
        expect(
          detailReferences.find((item) => item.referenceId === reference.referenceId),
        ).to.deep.include(reference);
      }
      const file = replicationProfileTemplateFile(profile);
      const jsonBeforeApply = fs.readFileSync(file, 'utf8');
      expect(
        await manager().query(
          'SELECT id, name, address, netmask, fwcloud FROM ipobj WHERE address = ? AND type = 7 AND (fwcloud IS NULL OR fwcloud = ?)',
          [addresses[0].address, destinationCloud.id],
        ),
      ).to.deep.eq([]);
      const applied = await request(app.express)
        .post(`${profileUrl(profile)}/apply`)
        .set('Cookie', cookie())
        .send({
          target: { kind, id: destinationCluster?.cluster.id ?? destination.id },
          mode: 'merge',
          ...(destinationCluster
            ? { nodeRoleMapping: { master: destination.id, backup: destinationCluster.backup.id } }
            : {}),
        })
        .expect((response) => {
          expect(
            response.status,
            JSON.stringify(response.body.data?.errors ?? response.body),
          ).to.eq(200);
        });
      expect(applied.body.data.applied).to.eq(true);
      expect(applied.body.data.errors).to.deep.eq([]);
      const copies = await manager()
        .getRepository(IPObj)
        .findBy({ fwCloudId: destinationCloud.id });
      const groups = await manager().getRepository(IPObjGroup).findBy({
        fwCloudId: destinationCloud.id,
      });
      expect(copies).to.have.length(addresses.length + services.length);
      expect(groups).to.have.length(2);
      for (const original of originalObjects) {
        const copy = copies.find((item) => item.name === original.name)!;
        const { id, fwCloudId, created_at, updated_at, ...configuration } = original;
        expect(copy.id).not.to.eq(id);
        expect(copy).to.include(configuration);
      }
      for (const original of [addressGroup, serviceGroup]) {
        const group = groups.find((item) => item.name === original.name)!;
        expect(group.id).not.to.eq(original.id);
        expect(group).to.include({ type: original.type, comment: original.comment });
        const originalNames = (await members(original.id)).map((item) => item.name);
        const recreatedMembers = await members(group.id);
        expect(recreatedMembers.map((item) => item.name)).to.deep.eq(originalNames);
        expect(recreatedMembers.every((item) => item.fwcloud === destinationCloud.id)).to.eq(true);
      }
      const rules = await manager().query(
        'SELECT * FROM policy_r WHERE firewall = ? AND special = 0 ORDER BY rule_order',
        [destination.id],
      );
      expect(rules).to.have.length(2);
      expect(rules[0]).to.include({
        action: 1,
        options,
        negate,
        fw_apply_to: destinationCluster?.backup.id ?? null,
      });
      expect(rules[0].time_start).to.deep.eq(timeStart);
      expect(rules[0].time_end).to.deep.eq(timeEnd);
      for (const rule of rules) {
        const references = await manager().query(
          'SELECT position, ipobj_g FROM policy_r__ipobj WHERE rule = ? ORDER BY position',
          [rule.id],
        );
        expect(references).to.deep.eq([
          { position: positions.source, ipobj_g: groups.find((item) => item.type === 20)!.id },
          { position: positions.destination, ipobj_g: groups.find((item) => item.type === 20)!.id },
          { position: positions.service, ipobj_g: groups.find((item) => item.type === 21)!.id },
        ]);
      }
      const interfaceRefs = await manager().query(
        'SELECT R.position, I.name, I.firewall FROM policy_r__interface R INNER JOIN interface I ON I.id = R.interface WHERE R.rule = ? ORDER BY R.position',
        [rules[0].id],
      );
      expect(interfaceRefs).to.deep.eq([
        { position: positions.in, name: 'lan0', firewall: destination.id },
        { position: positions.out, name: 'wan0', firewall: destination.id },
      ]);
      // Compare the expanded address and port expressions emitted for the actual policies.
      const expressions = (value: unknown) =>
        JSON.stringify(value).match(/(?:\d{1,3}\.){3}\d{1,3}(?:\/\d+)?|--(?:s|d)port [\d:]+/g) ??
        [];
      const originalPolicy = await compilePolicy(source, 3);
      const recreatedPolicy = await compilePolicy(destination, 3);
      expect(recreatedPolicy).to.have.length(originalPolicy.length);
      for (const rule of recreatedPolicy) {
        const original = originalPolicy.find((item) => item.comment === rule.comment)!;
        expect(expressions(rule.cs)).to.deep.eq(expressions(original.cs));
        expect(expressions(rule.cs)).not.to.be.empty;
      }
      expect(await manager().getRepository(IPObj).findBy({ fwCloudId: sourceCloud.id })).to.deep.eq(
        originalObjects,
      );
      expect(
        await manager().getRepository(IPObjGroup).findBy({ fwCloudId: sourceCloud.id }),
      ).to.deep.eq(originalGroups);
      expect(await members(addressGroup.id)).to.deep.eq(originalMembers);
      expect(fs.readFileSync(file, 'utf8')).to.eq(jsonBeforeApply);
    });
  }

  it('should reuse equivalent destination groups and their members once for every rule reference', async () => {
    const { addresses, services, addressGroup, serviceGroup } = await createGroups();
    await addRule(1, addressGroup, serviceGroup);
    await addRule(2, addressGroup, serviceGroup);
    const profile = await capture();
    const copyObjects = async (objects: IPObj[]) => {
      const result: IPObj[] = [];
      for (const original of objects) {
        const { id, created_at, updated_at, ...data } = original;
        result.push(
          await manager()
            .getRepository(IPObj)
            .save({ ...data, fwCloudId: destinationCloud.id }),
        );
      }
      return result;
    };
    const existingAddressGroup = await createGroup(
      addressGroup.name,
      20,
      await copyObjects(addresses),
      destinationCloud.id,
    );
    const existingServiceGroup = await createGroup(
      serviceGroup.name,
      21,
      await copyObjects(services),
      destinationCloud.id,
    );
    await manager()
      .query(`CREATE TRIGGER fail_existing_group_reference BEFORE INSERT ON policy_r__ipobj
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Injected reference failure'`);
    try {
      const failed = await request(app.express)
        .post(`${profileUrl(profile)}/apply`)
        .set('Cookie', cookie())
        .send({ target: { kind: 'firewall', id: destination.id }, mode: 'merge' })
        .expect(422);
      const operation = failed.body.data.application;
      expect(operation.state).to.equal('rolled_back');
      const groups = operation.resources.filter((r) => r.type === 'ipobj_g');
      expect(groups.map((r) => r.id)).to.have.members([
        existingAddressGroup.id,
        existingServiceGroup.id,
      ]);
      expect(groups.every((r) => r.creation === 'reused' && r.cleanup === 'not_required')).to.eq(
        true,
      );
      expect(
        await manager().query('SELECT id_gi FROM ipobj__ipobjg WHERE ipobj_g IN (?, ?)', [
          existingAddressGroup.id,
          existingServiceGroup.id,
        ]),
      ).to.have.length(5);
    } finally {
      await manager().query('DROP TRIGGER fail_existing_group_reference');
    }
    await unlock(destinationCloud.id);
    await request(app.express)
      .post(`${profileUrl(profile)}/apply`)
      .set('Cookie', cookie())
      .send({ target: { kind: 'firewall', id: destination.id }, mode: 'merge' })
      .expect(200);
    expect(await manager().getRepository(IPObj).countBy({ fwCloudId: destinationCloud.id })).to.eq(
      5,
    );
    expect(
      await manager().getRepository(IPObjGroup).countBy({ fwCloudId: destinationCloud.id }),
    ).to.eq(2);
    const refs = await manager().query(
      'SELECT O.position, O.ipobj_g FROM policy_r__ipobj O INNER JOIN policy_r R ON R.id = O.rule WHERE R.firewall = ? ORDER BY R.rule_order, O.position',
      [destination.id],
    );
    expect(refs).to.deep.eq(
      [1, 2].flatMap(() => [
        { position: positions.source, ipobj_g: existingAddressGroup.id },
        { position: positions.destination, ipobj_g: existingAddressGroup.id },
        { position: positions.service, ipobj_g: existingServiceGroup.id },
      ]),
    );
  });

  it('should reject same-name destination groups with different membership before creating objects or policy', async () => {
    const { addressGroup, serviceGroup } = await createGroups();
    await addRule(1, addressGroup, serviceGroup);
    const profile = await capture();
    const incompatible = await createGroup(addressGroup.name, 20, [], destinationCloud.id);
    const incompatibleBefore = await manager()
      .getRepository(IPObjGroup)
      .findOneByOrFail({ id: incompatible.id });
    const response = await request(app.express)
      .post(`${profileUrl(profile)}/apply`)
      .set('Cookie', cookie())
      .send({ target: { kind: 'firewall', id: destination.id }, mode: 'merge' })
      .expect(422);
    expect(JSON.stringify(response.body)).to.include(addressGroup.name);
    expect(JSON.stringify(response.body)).to.include('conflict');
    expect(await manager().getRepository(IPObj).countBy({ fwCloudId: destinationCloud.id })).to.eq(
      0,
    );
    expect(
      await manager().getRepository(IPObjGroup).findBy({ fwCloudId: destinationCloud.id }),
    ).to.deep.eq([incompatibleBefore]);
    expect(await members(incompatible.id)).to.deep.eq([]);
    expect(await manager().getRepository(PolicyRule).countBy({ firewallId: destination.id })).to.eq(
      0,
    );
  });
});
