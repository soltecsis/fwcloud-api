import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import sinon from 'sinon';
import { MysqlQueryRunner } from 'typeorm/driver/mysql/MysqlQueryRunner';
import request = require('supertest');
import db from '../../../../src/database/database-manager';
import { Firewall, FireWallOptMask } from '../../../../src/models/firewall/Firewall';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { Interface } from '../../../../src/models/interface/Interface';
import { IPObj } from '../../../../src/models/ipobj/IPObj';
import { PolicyRule } from '../../../../src/models/policy/PolicyRule';
import { ProfileApplicationFiles } from '../../../../src/models/replication-profile/profile-application-files';
import { ProfileApplicationOperation } from '../../../../src/models/replication-profile/profile-application-operation';
import type { ProfileApplicationStatus } from '../../../../src/models/replication-profile/profile-application-resources';
import type { ReplicationProfile } from '../../../../src/models/replication-profile/replication-profile.model';
import { Tree } from '../../../../src/models/tree/Tree';
import { User } from '../../../../src/models/user/User';
import { Ca } from '../../../../src/models/vpn/pki/Ca';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import {
  makeReplicationProfileFixture,
  removeReplicationProfileFixtures,
} from '../../../utils/replication-profile-fixtures';
import { attachSession, createUser, generateSession } from '../../../utils/utils';

describe(describeName('Replication profile application recovery'), () => {
  const manager = () => db.getSource().manager;
  const sandbox = sinon.createSandbox();
  let cloud: FwCloud;
  let target: Firewall;
  let user: User;
  let cookie: string;
  let profile: ReplicationProfile;
  let base: string;

  const network = { kind: 'network', value: '192.168.60.0/24' };
  const shared = { kind: 'address', value: '192.168.60.20' };
  const port = { protocol: 'tcp', port: 8443 };
  const provision = {
    interfaces: [{ name: 'LAN', role: 'lan', addresses: ['192.168.60.1/24'] }],
    rules: [
      {
        chain: 'forward',
        action: 'accept',
        inRole: 'lan',
        source: [network],
        destination: [shared],
        services: [port],
        mark: { name: 'office', code: 53 },
      },
    ],
  };
  const vpnTemplate = {
    version: 1,
    cas: [
      { id: 'ca', name: 'Office CA', commonName: '', validityDays: 365, keyAlgorithm: 'rsa4096' },
    ],
    certificates: [
      {
        id: 'client',
        name: 'OfficeClient',
        caId: 'ca',
        commonName: '',
        validityDays: 30,
        kind: 'client',
      },
    ],
    connections: [],
  };

  beforeEach(async () => {
    user = await createUser({ role: 0 });
    cloud = await manager().save(FwCloud, {
      name: 'Recovery test',
      locked: false,
      locked_by: null,
    });
    user.fwClouds = [cloud];
    await manager().save(User, user);
    cookie = attachSession(generateSession(user));
    base = `/fwclouds/${cloud.id}`;
    target = await manager().save(Firewall, { name: 'Target', fwCloudId: cloud.id });
    const node = await Tree.newNode(db.getQuery(), cloud.id, 'Target', null, 'FW', target.id, 0);
    await Tree.newNode(db.getQuery(), cloud.id, 'Interfaces', node, 'FDI', target.id, 10);
    await Tree.newNode(db.getQuery(), cloud.id, 'PKI', null, 'FCA', null, null);
  });

  afterEach(async () => {
    sandbox.restore();
    await manager().query('DROP TRIGGER IF EXISTS fail_replication');
    if (profile) removeReplicationProfileFixtures(user.id);
  });

  async function save(model: Record<string, unknown> = { provision }) {
    profile = await makeReplicationProfileFixture({
      code: `recovery-${cloud.id}`,
      userId: user.id,
      model,
    });
  }

  async function inject(table: string, condition = 'TRUE', event = 'INSERT') {
    await manager().query(`CREATE TRIGGER fail_replication BEFORE ${event} ON \`${table}\`
      FOR EACH ROW BEGIN IF ${condition} THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Injected replication failure';
      END IF; END`);
  }

  async function post(url: string, body = {}, as = cookie) {
    // The test authentication middleware generates a new lock session per request.
    await manager().update(FwCloud, cloud.id, { locked: false, locked_by: null, locked_at: null });
    return request(testSuite.app.express).post(url).set('Cookie', [as]).send(body);
  }

  const apply = (mode = 'replace_defaults') =>
    post(`${base}/profiles/${profile.code}/latest/apply`, {
      target: { kind: 'firewall', id: target.id },
      mode,
    });
  const applications = () => `${base}/profile-applications`;
  const get = (url: string, as = cookie) =>
    request(testSuite.app.express).get(url).set('Cookie', [as]);

  async function snapshot() {
    const rows = (sql: string, id = target.id) =>
      manager().query(`SELECT * FROM ${sql} ORDER BY id`, [id]);
    return {
      target: await rows('firewall WHERE id = ?'),
      interfaces: await rows('interface WHERE firewall = ?'),
      objects: await rows('ipobj WHERE fwcloud = ?', cloud.id),
      rules: await rows('policy_r WHERE firewall = ?'),
      marks: await rows('mark WHERE fwcloud = ?', cloud.id),
      nodes: await rows('fwc_tree WHERE fwcloud = ?', cloud.id),
      routing: await rows('routing_table WHERE firewall = ?'),
      dhcp: await rows('dhcp_r WHERE firewall = ?'),
      keepalived: await rows('keepalived_r WHERE firewall = ?'),
      haproxy: await rows('haproxy_r WHERE firewall = ?'),
      cas: await rows('ca WHERE fwcloud = ?', cloud.id),
    };
  }

  function failed(response: request.Response): ProfileApplicationStatus {
    expect(response.status, JSON.stringify(response.body)).to.be.oneOf([422, 500, 503]);
    const status = response.body.data?.application ?? response.body.errors?.application;
    expect(status, JSON.stringify(response.body)).to.include({ fwCloudId: cloud.id });
    expect(status.operationId).to.be.greaterThan(0);
    return status;
  }

  it('refuses to write when the durable operation log cannot be created', async () => {
    await save();
    const before = await snapshot();
    await inject('audit_logs', "NEW.`call` = 'profiles.apply.pending'");
    const result = await apply();
    expect(result.status).to.equal(503);
    expect(await snapshot()).to.deep.equal(before);
    expect((await get(applications()).expect(200)).body.data).to.be.empty;
  });

  for (const [stage, table, condition, types] of [
    ['destination creation', 'interface', 'TRUE', []],
    ['interface creation', 'ipobj', 'TRUE', ['interface', 'fwc_tree']],
    ['IP creation', 'ipobj', 'NEW.type = 2', ['interface', 'ipobj']],
    ['service creation', 'mark', 'TRUE', ['ipobj']],
    ['mark creation', 'policy_r', 'TRUE', ['ipobj', 'mark']],
    ['rule creation', 'policy_r__ipobj', 'TRUE', ['policy_r', 'policy_r__interface']],
  ] as const) {
    it(`rolls back a database fault after ${stage}`, async () => {
      await save();
      const before = await snapshot();
      await inject(table, condition);
      const status = failed(await apply());
      expect(status.state).to.equal('rolled_back');
      const created = status.resources.filter((r) => r.creation === 'created');
      expect(created.map((r) => r.type)).to.include.members([...types]);
      expect(created.every((r) => r.cleanup === 'removed')).to.equal(true);
      if (stage === 'service creation')
        expect(created.some((r) => r.objectType === 2)).to.equal(true);
      if (stage === 'destination creation') expect(created).to.be.empty;
      expect(await snapshot()).to.deep.equal(before);
      const read = await get(`${applications()}/${status.operationId}`).expect(200);
      expect(read.body.data).to.deep.equal(status);
      expect((await get(applications()).expect(200)).body.data).to.be.empty;
    });
  }

  it('restores settings, defaults and service writes and preserves an unrelated rule using a reused IP', async () => {
    const other = await manager().save(Firewall, { name: 'Unrelated', fwCloudId: cloud.id });
    const object = await manager().save(IPObj, {
      name: 'Existing',
      address: shared.value,
      netmask: '/32',
      ip_version: 4,
      ipObjTypeId: 5,
      fwCloudId: cloud.id,
    });
    const iface = await manager().save(Interface, {
      name: 'LAN',
      type: '10',
      interface_type: '10',
      firewallId: target.id,
    });
    const rule = await PolicyRule.insertPolicy_r({
      firewall: other.id,
      type: 3,
      action: 1,
      rule_order: 1,
    });
    await manager().query(
      'INSERT INTO policy_r__ipobj (rule,ipobj,ipobj_g,interface,position,position_order) VALUES (?,?,-1,-1,9,1)',
      [rule, object.id],
    );
    await PolicyRule.insertDefaultPolicy(target.id, null, FireWallOptMask.STATEFUL);
    await save({
      firewallSettings: { options: FireWallOptMask.STATEFUL },
      provision: {
        ...provision,
        routing: {
          tables: [
            {
              key: 'isp',
              number: 10,
              name: 'ISP',
              routes: [{ destination: [network], interfaceRole: 'lan' }],
            },
          ],
          rules: [{ table: 'isp', from: [network] }],
        },
        system: {
          dhcp: [
            {
              network,
              range: { kind: 'range', value: '192.168.60.100-192.168.60.150' },
              router: { kind: 'address', value: '192.168.60.1' },
              dns: [shared],
              maxLease: 3600,
            },
          ],
          keepalived: [{ interfaceRole: 'lan', virtualIps: [shared] }],
          haproxy: [
            {
              frontendIp: shared,
              frontendService: port,
              backendIps: [shared],
              backendService: { protocol: 'tcp', port: 443 },
            },
          ],
        },
      },
    });
    const before = await snapshot();
    // Fail the final write, once every resource is provisioned.
    await inject('audit_logs', "NEW.status = 200 AND NEW.`call` = 'profiles.apply'", 'UPDATE');
    const status = failed(await apply());
    expect(status.resources).to.deep.include({
      type: 'interface',
      id: iface.id,
      creation: 'reused',
      cleanup: 'not_required',
    });
    expect(status.resources).to.deep.include({
      type: 'ipobj',
      id: object.id,
      objectType: 5,
      creation: 'reused',
      cleanup: 'not_required',
    });
    expect(status.resources.map((r) => r.type)).to.include.members([
      'routing_table',
      'route',
      'routing_r',
      'dhcp_r',
      'keepalived_r',
      'haproxy_r',
      'route__ipobj',
      'routing_r__ipobj',
      'dhcp_r__ipobj',
      'keepalived_r__ipobj',
      'haproxy_r__ipobj',
    ]);
    expect(await snapshot()).to.deep.equal(before);
    expect(
      await manager().query('SELECT ipobj FROM policy_r__ipobj WHERE rule = ?', [rule]),
    ).to.deep.equal([{ ipobj: object.id }]);
  });

  it('discards a failed rollback connection and rechecks IDs without deleting a reused, referenced object', async () => {
    await save();
    const before = await snapshot();
    await inject('policy_r__ipobj');
    const rollback = sandbox.stub(MysqlQueryRunner.prototype, 'rollbackTransaction').callThrough();
    rollback.onFirstCall().rejects(new Error('Injected rollback failure'));
    const status = failed(await apply());
    expect(status.state).to.equal('reconciliation_required');
    expect(status.error).to.include('confirm rollback');
    expect(await snapshot()).to.deep.equal(before);
    expect((await get(applications()).expect(200)).body.data).to.deep.equal([status]);

    // Recycle a rolled-back ID and attach it to a different configuration.
    await manager().query('DROP TRIGGER fail_replication');
    const id = status.resources.find((r) => r.type === 'ipobj').id;
    await manager().query("INSERT INTO ipobj (id,name,type,fwcloud) VALUES (?, 'Recycled', 5, ?)", [
      id,
      cloud.id,
    ]);
    const other = await manager().save(Firewall, { name: 'Other', fwCloudId: cloud.id });
    const rule = await PolicyRule.insertPolicy_r({
      firewall: other.id,
      type: 3,
      action: 1,
      rule_order: 1,
    });
    await manager().query(
      'INSERT INTO policy_r__ipobj (rule,ipobj,ipobj_g,interface,position,position_order) VALUES (?,?,-1,-1,9,1)',
      [rule, id],
    );
    const url = `${applications()}/${status.operationId}/cleanup`;
    for (let i = 0; i < 2; i++) {
      const retry = await post(url);
      expect(retry.status, JSON.stringify(retry.body)).to.equal(409);
      const failures = retry.body.data.resources.filter((r) => r.cleanup === 'failed');
      expect(failures).to.have.length(1);
      expect(failures[0].error).to.include('policy rule references');
      expect(await manager().query('SELECT name FROM ipobj WHERE id = ?', [id])).to.deep.equal([
        { name: 'Recycled' },
      ]);
    }
    await manager().query('DELETE FROM policy_r__ipobj WHERE rule = ?', [rule]);
    await manager().query('DELETE FROM ipobj WHERE id = ?', [id]);
    expect((await post(url)).body.data.state).to.equal('rolled_back');
  });

  it('does not acquire another worker’s operation or clean up a different cloud', async () => {
    await save();
    const other = db.getSource().createQueryRunner();
    const lock = `rp:apply:${cloud.id}`;
    try {
      await other.query('SELECT GET_LOCK(?, 0)', [lock]);
      expect((await apply()).status).to.eq(409);
      expect((await get(applications()).expect(200)).body.data).to.be.empty;
    } finally {
      await other.query('SELECT RELEASE_LOCK(?)', [lock]);
      await other.release();
    }
    const first = await apply('merge');
    expect(first.status).to.eq(200);
    const second = await apply('merge');
    expect(second.status).to.eq(200);
    const original = first.body.data.application;
    expect(second.body.data.application.operationId).not.to.eq(original.operationId);
    for (const created of original.resources.filter((r) => r.type === 'ipobj')) {
      expect(second.body.data.application.resources).to.deep.include({
        ...created,
        creation: 'reused',
      });
    }
    const before = await snapshot();
    const otherCloud = await manager().save(FwCloud, { name: 'Other cloud', locked: false });
    user.fwClouds.push(otherCloud);
    await manager().save(User, user);
    const url = `/fwclouds/${otherCloud.id}/profile-applications/${original.operationId}`;
    await get(url).expect(404);
    expect((await post(`${url}/cleanup`)).status).to.eq(404);
    expect(await snapshot()).to.deep.equal(before);
  });

  function simulateEasyRsa() {
    return sandbox.stub(Ca, 'runEasyRsaCmd').callsFake(async (_req, command, directory) => {
      await fs.writeFile(join(directory, 'fixture'), command);
    });
  }

  it('recovers the independent PKI checkpoint after losing the worker and the final log update', async () => {
    await save({ provision, vpnTemplate });
    const easyRsa = simulateEasyRsa();
    const before = await snapshot();
    // Let the running checkpoint persist. Lose the transaction connection and
    // reject all subsequent attempts to write a final status.
    await inject(
      'audit_logs',
      "OLD.`call` = 'profiles.apply.pending' AND NEW.status IS NOT NULL",
      'UPDATE',
    );
    easyRsa.onSecondCall().rejects(new Error('Interrupted PKI generation'));
    sandbox
      .stub(MysqlQueryRunner.prototype, 'rollbackTransaction')
      .callThrough()
      .onFirstCall()
      .rejects(new Error('Lost transaction connection'));
    const result = await apply();
    expect(result.status).to.equal(503);
    const status = failed(result);
    const directory = easyRsa.firstCall.args[2];
    await fs.access(join(directory, 'fixture'));
    expect(await snapshot()).to.deep.equal(before);
    const [checkpoint] = (await get(applications()).expect(200)).body.data;
    expect(checkpoint).to.include({
      operationId: status.operationId,
      state: 'reconciliation_required',
    });
    expect(checkpoint.resources.map((r) => r.type)).to.include.members(['ca', 'ca_directory']);
    await manager().query('DROP TRIGGER fail_replication');
    const cleanup = await post(`${applications()}/${status.operationId}/cleanup`);
    expect(cleanup.status, JSON.stringify(cleanup.body)).to.equal(200);
    expect(cleanup.body.data.state).to.equal('rolled_back');
    await expect(fs.access(directory)).to.be.rejected;
  });

  it('honors a committed application when the connection drops before acknowledging COMMIT', async () => {
    await save({ provision, vpnTemplate });
    simulateEasyRsa();
    const published = sandbox.spy(ProfileApplicationOperation.prototype, 'publish');
    const remove = sandbox.spy(ProfileApplicationFiles.prototype, 'remove');
    const subscribers = db.getSource().subscribers;
    let disconnected = false;
    const disconnect = {
      async afterTransactionCommit({ queryRunner }) {
        if (published.calledOnce && !disconnected) {
          disconnected = true;
          (await queryRunner.connect()).destroy();
          throw new Error('Lost COMMIT response');
        }
      },
    };
    subscribers.push(disconnect);
    const response = await apply().finally(() =>
      subscribers.splice(subscribers.indexOf(disconnect), 1),
    );
    expect(disconnected).to.equal(true);
    expect(response.status, JSON.stringify(response.body)).to.equal(200);
    const status = response.body.data.application;
    expect(status.state).to.eq('applied');
    expect(
      (await get(`${applications()}/${status.operationId}`).expect(200)).body.data,
    ).to.deep.equal(status);
    expect((await snapshot()).cas).to.have.length(1);
    expect(remove.called).to.eq(false);
  });

  it('rolls back the standalone VPN endpoint on a certificate write failure', async () => {
    await save({ provision, vpnTemplate });
    const easyRsa = simulateEasyRsa();
    const before = await snapshot();
    await inject('crt');
    const result = await post(`${base}/profiles/${profile.code}/latest/vpn`, {
      target: { kind: 'firewall', id: target.id },
    });
    const status = failed(result);
    expect(status.state).to.eq('rolled_back');
    expect(status.resources.map((r) => r.type)).to.include.members(['ca', 'ca_directory']);
    await expect(fs.access(easyRsa.firstCall.args[2])).to.be.rejected;
    expect(await snapshot()).to.deep.equal(before);
  });

  it('retains a published directory when a live CA depends on it and accepts manual cleanup', async () => {
    await save({ provision, vpnTemplate });
    simulateEasyRsa();
    // Fail the final write after promotion, before the SQL commit.
    await inject('audit_logs', "NEW.status = 200 AND NEW.`call` = 'profiles.apply'", 'UPDATE');
    const remove = sandbox.stub(ProfileApplicationFiles.prototype, 'remove').callThrough();
    remove.onFirstCall().rejects(new Error('Directory busy'));
    const status = failed(await apply());
    expect(status.state).to.eq('reconciliation_required');
    const caId = status.resources.find((r) => r.type === 'ca_directory').id;
    if (typeof caId !== 'number') throw new Error('Expected a numeric CA ID.');
    const directory = join(
      testSuite.app.config.get('pki').data_dir,
      String(cloud.id),
      String(caId),
    );
    await fs.access(join(directory, 'fixture'));
    await manager().query("INSERT INTO ca (id,fwcloud,cn,days) VALUES (?,?,'Replacement CA',365)", [
      caId,
      cloud.id,
    ]);
    const url = `${applications()}/${status.operationId}/cleanup`;
    const inUse = await post(url);
    expect(inUse.status).to.eq(409);
    expect(inUse.body.data.resources.find((r) => r.type === 'ca_directory').error).to.include(
      'depends on',
    );
    await fs.access(join(directory, 'fixture'));
    await manager().query('DELETE FROM ca WHERE id=?', [caId]);
    await fs.rm(directory, { recursive: true });
    expect((await post(url)).body.data.state).to.eq('rolled_back');
  });

  it('persists failed file cleanup across sessions, blocks reapplication and allows only authorized, idempotent retries', async () => {
    await save({ provision, vpnTemplate });
    const easyRsa = simulateEasyRsa();
    const remove = sandbox.stub(ProfileApplicationFiles.prototype, 'remove').callThrough();
    remove.onFirstCall().rejects(new Error('Injected cleanup failure'));
    const before = await snapshot();
    await inject('policy_r');
    const status = failed(await apply());
    expect(status.state).to.equal('reconciliation_required');
    const pending = status.resources.filter((r) => r.cleanup === 'failed');
    expect(pending).to.have.length(1);
    expect(pending[0]).to.include({ type: 'ca_directory', error: 'Injected cleanup failure' });
    expect(status.resources.map((r) => r.type)).to.include.members([
      'ca',
      'crt',
      'interface',
      'ipobj',
    ]);
    expect(await snapshot()).to.deep.equal(before);
    const directory = easyRsa.firstCall.args[2];
    await fs.access(join(directory, 'fixture'));
    const url = `${applications()}/${status.operationId}`;
    cookie = attachSession(generateSession(user));
    expect((await get(applications()).expect(200)).body.data).to.deep.equal([status]);
    const forbidden = attachSession(generateSession(await createUser({ role: 0 })));
    await get(url, forbidden).expect(401);
    expect((await post(`${url}/cleanup`, {}, forbidden)).status).to.eq(401);
    const attempts = easyRsa.callCount;
    const blocked = await apply();
    expect(blocked.status).to.equal(409);
    expect(blocked.body.errors.application).to.deep.equal(status);
    expect(easyRsa.callCount).to.equal(attempts);
    const cleaned = await post(`${url}/cleanup`);
    expect(cleaned.status).to.equal(200);
    expect(cleaned.body.data.state).to.equal('rolled_back');
    expect(cleaned.body.data.resources.every((r) => r.cleanup !== 'failed')).to.equal(true);
    await expect(fs.access(directory)).to.be.rejected;
    expect((await post(`${url}/cleanup`)).body.data).to.deep.equal(cleaned.body.data);
    expect(remove.callCount).to.eq(2);
    expect((await get(applications()).expect(200)).body.data).to.be.empty;
    await manager().query('DROP TRIGGER fail_replication');
    const success = await apply();
    expect(success.status, JSON.stringify(success.body)).to.eq(200);
    expect(success.body.data.application.operationId).not.to.eq(status.operationId);
    expect(success.body.data.application.state).to.eq('applied');
    const after = await snapshot();
    expect(after.cas).to.have.length(1);
    await fs.access(
      join(
        testSuite.app.config.get('pki').data_dir,
        String(cloud.id),
        String(after.cas[0].id),
        'fixture',
      ),
    );
    await post(`${applications()}/${success.body.data.application.operationId}/cleanup`);
    expect(remove.callCount).to.eq(2);
    expect(await snapshot()).to.deep.equal(after);
  });
});
