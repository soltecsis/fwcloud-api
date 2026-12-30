import { captureAndConfirmProfile } from '../../../utils/replication-profile-capture';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import request = require('supertest');
import { Application } from '../../../../src/Application';
import { PolicyCompiler } from '../../../../src/compiler/policy/PolicyCompiler';
import db from '../../../../src/database/database-manager';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { Firewall, FirewallInstallCommunication } from '../../../../src/models/firewall/Firewall';
import { Interface } from '../../../../src/models/interface/Interface';
import { IPObj } from '../../../../src/models/ipobj/IPObj';
import { Mark } from '../../../../src/models/ipobj/Mark';
import { PolicyRule } from '../../../../src/models/policy/PolicyRule';
import { PolicyTypesMap } from '../../../../src/models/policy/PolicyType';
import { PolicyRuleService } from '../../../../src/policy-rule/policy-rule.service';
import { getProvisionRulePositions } from '../../../../src/models/replication-profile/policy-replication.service';
import { User } from '../../../../src/models/user/User';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import {
  loadStoredReplicationProfileModel,
  makeReplicationSide,
  removeReplicationProfileFixtures,
  replicationProfileTemplateFile,
  type ReplicationSide,
  storedReplicationProfileCodes,
  storedReplicationProfileModel,
  templateExists,
} from '../../../utils/replication-profile-fixtures';
import { attachSession, createUser, generateSession } from '../../../utils/utils';

const FORWARD = PolicyTypesMap.get('IPv4:FORWARD');
const OUTPUT6 = PolicyTypesMap.get('IPv6:OUTPUT');
const POSITIONS = getProvisionRulePositions(4, 'forward');
const STD_HTTPS = 20029;
const MARK = { code: 4100, name: 'secondary-wan', comment: 'Policy routing through WAN 2' };
const BEFORE = 'logger -t fwcloud "custom before script"';
const AFTER = 'logger -t fwcloud "custom after script"';
const FIELDS = ['mark', 'run_before', 'run_after'];

describe(describeName('Replication profile rule marks and scripts E2E Tests'), () => {
  let app: Application;
  let owner: User;
  let importer: User;
  let ownerCookie: string;
  let importerCookie: string;
  let sourceCloud: FwCloud;
  let destinationCloud: FwCloud;
  let code: string;
  /** A script that would leave this file behind if anything ran it. */
  let marker: string;

  const manager = () => db.getSource().manager;
  const catalog = (cloud: FwCloud) => `/fwclouds/${cloud.id}/profiles`;
  const slot = (userId: number, versionSlot: 'latest' | 'previous') => ({
    userId,
    code,
    versionSlot,
  });
  const markAndScripts = (rule: object) =>
    Object.fromEntries(Object.entries(rule).filter(([field]) => FIELDS.includes(field)));
  const byComment = (rules: { comment?: string }[]) =>
    new Map(rules.map((rule) => [rule.comment, markAndScripts(rule)]));
  const marksOf = (cloud: FwCloud) =>
    manager().query('SELECT id, code, name, comment FROM mark WHERE fwcloud = ? ORDER BY id', [
      cloud.id,
    ]);
  const policyRules = (firewall: Firewall) =>
    manager().query(
      `SELECT R.id, R.type, R.comment, R.action, R.active, R.options, R.negate, R.time_start, R.time_end,
              R.mark, M.code AS mark_code, M.fwcloud AS mark_fwcloud, R.run_before, R.run_after
       FROM policy_r R LEFT JOIN mark M ON M.id = R.mark
       WHERE R.firewall = ? AND R.special = 0 ORDER BY R.type, R.rule_order`,
      [firewall.id],
    );

  beforeEach(async () => {
    app = testSuite.app;
    owner = await createUser({ role: 1 });
    importer = await createUser({ role: 1 });
    ownerCookie = attachSession(generateSession(owner));
    importerCookie = attachSession(generateSession(importer));
    code = `marks-scripts-${Date.now()}-${Math.round(Math.random() * 100000)}`;
    marker = path.join(os.tmpdir(), `${code}.executed`);
    [sourceCloud, destinationCloud] = await manager()
      .getRepository(FwCloud)
      .save([
        { name: `${code}-A`, locked: false },
        { name: `${code}-B`, locked: false },
      ]);
  });

  afterEach(async () => {
    removeReplicationProfileFixtures(owner.id);
    removeReplicationProfileFixtures(importer.id);
  });

  const makeSide = (cloud: FwCloud, kind: 'firewall' | 'cluster', label: string) =>
    makeReplicationSide(cloud.id, kind, `${code}-${label}`);

  /**
   * The issue's two rules (traffic from the LAN marked for the secondary WAN, and HTTPS from the
   * LAN to the WAN with scripts), every other combination, and one more rule with the same mark.
   */
  async function makeSourcePolicy(source: ReplicationSide): Promise<Map<string, object>> {
    const mark = await manager()
      .getRepository(Mark)
      .save({ ...MARK, fwCloudId: sourceCloud.id });
    const [wan, lan] = await manager()
      .getRepository(Interface)
      .save(
        [
          { name: 'eth0', labelName: 'wan' },
          { name: 'eth1', labelName: 'lan' },
        ].map((iface) => ({
          ...iface,
          type: '10',
          interface_type: '10',
          firewallId: source.master.id,
        })),
      );
    const [lanNetwork, wanNetwork] = await manager()
      .getRepository(IPObj)
      .save(
        [
          ['LAN', '192.168.10.0'],
          ['WAN', '198.51.100.0'],
        ].map(([name, address]) => ({
          name: `${code}-${name}`,
          address,
          netmask: '/24',
          ipObjTypeId: 7,
          ip_version: 4,
          fwCloudId: sourceCloud.id,
        })),
      );
    const executable = `touch ${marker}`;
    const forward: [string, Record<string, unknown>, number[]][] = [
      ['Route traffic through secondary WAN', { mark: mark.id }, []],
      [
        'Custom firewall rule',
        { run_before: `${BEFORE}\n${executable}`, run_after: AFTER },
        [wanNetwork.id, STD_HTTPS],
      ],
      ['Only run_before', { run_before: BEFORE }, [wanNetwork.id]],
      ['Only run_after', { run_after: executable }, [wanNetwork.id]],
      ['Neither mark nor scripts', {}, [wanNetwork.id, STD_HTTPS]],
      ['Also marked', { mark: mark.id, options: 4 }, [wanNetwork.id]],
      [
        'Every other setting too',
        {
          mark: mark.id,
          run_before: BEFORE,
          run_after: AFTER,
          active: 0,
          options: 0x0002 | 0x0004, // STATELESS and LOG
          negate: String(POSITIONS.source),
          time_start: new Date('2027-01-01T08:00:00Z'),
          time_end: new Date('2027-12-31T20:00:00Z'),
        },
        [wanNetwork.id, STD_HTTPS],
      ],
    ];
    for (const [index, [comment, values, [destination, service]]] of forward.entries()) {
      const id = await PolicyRule.insertPolicy_r({
        firewall: source.master.id,
        type: FORWARD,
        rule_order: index + 1,
        action: 1,
        active: 1,
        special: 0,
        options: 0,
        comment,
        ...values,
      });
      await manager().query(
        'INSERT INTO policy_r__interface (rule, interface, position, position_order) VALUES (?, ?, ?, 1)',
        [id, lan.id, POSITIONS.in],
      );
      if (destination) {
        await manager().query(
          'INSERT INTO policy_r__interface (rule, interface, position, position_order) VALUES (?, ?, ?, 1)',
          [id, wan.id, POSITIONS.out],
        );
      }
      for (const [ipobjId, position] of [
        [lanNetwork.id, POSITIONS.source],
        [destination, POSITIONS.destination],
        [service, POSITIONS.service],
      ]) {
        if (ipobjId) {
          await manager().query(
            'INSERT INTO policy_r__ipobj (rule, ipobj, ipobj_g, interface, position, position_order) VALUES (?, ?, -1, -1, ?, 1)',
            [id, ipobjId, position],
          );
        }
      }
    }
    await PolicyRule.insertPolicy_r({
      firewall: source.master.id,
      type: OUTPUT6,
      rule_order: 1,
      action: 2,
      active: 1,
      special: 0,
      options: 0,
      comment: 'IPv6 marked and scripted',
      mark: mark.id,
      run_before: BEFORE,
      run_after: AFTER,
    });

    return new Map<string, object>([
      ['Route traffic through secondary WAN', { mark: MARK }],
      ['Custom firewall rule', { run_before: `${BEFORE}\n${executable}`, run_after: AFTER }],
      ['Only run_before', { run_before: BEFORE }],
      ['Only run_after', { run_after: executable }],
      ['Neither mark nor scripts', {}],
      ['Also marked', { mark: MARK }],
      ['Every other setting too', { mark: MARK, run_before: BEFORE, run_after: AFTER }],
      ['IPv6 marked and scripted', { mark: MARK, run_before: BEFORE, run_after: AFTER }],
    ]);
  }

  /** Compiled rules by comment, with the ids that differ between firewalls normalized. */
  async function compiled(cloud: FwCloud, firewall: Firewall, type: number) {
    const rules = await PolicyRule.getPolicyData(
      'compiler',
      db.getQuery(),
      cloud.id,
      firewall.id,
      type,
      null,
      null,
    );
    const result = await PolicyCompiler.compile('IPTables', rules);
    return new Map(
      result.map((rule) => [
        rule.comment,
        rule.cs.replace(/FWCRULE\d+/g, 'FWCRULE<ID>').replace(/RULE ID \d+/g, 'RULE ID <ID>'),
      ]),
    );
  }

  it('reports both scripts that VyOS cannot apply without running or quoting them', async () => {
    const source = await makeSide(sourceCloud, 'firewall', 'source');
    await manager().query('UPDATE firewall SET options = ? WHERE id = ?', [0x2000, source.id]);
    const script = `touch ${marker}`;
    const id = await PolicyRule.insertPolicy_r({
      firewall: source.id,
      type: FORWARD,
      rule_order: 1,
      action: 1,
      active: 1,
      special: 0,
      run_before: script,
      run_after: script,
    });
    const url = `${catalog(sourceCloud)}/from-source`;
    const { data } = (
      await request(app.express)
        .post(url)
        .set('Cookie', [ownerCookie])
        .send({ source: { kind: 'firewall', id: source.id }, code, name: 'Compiler limitations' })
        .expect(200)
    ).body;
    expect(data).to.include({ valid: true, complete: false });
    expect(data.warnings.map(({ code, path }) => [code, path])).to.deep.eq([
      ['incompatible_rule_script', `source.policy_r[${id}].run_before`],
      ['incompatible_rule_script', `source.policy_r[${id}].run_after`],
    ]);
    expect(JSON.stringify(data.warnings)).not.to.include(marker);
    expect(templateExists({ userId: owner.id, code })).to.eq(false);
    expect(fs.existsSync(marker)).to.eq(false);
    await request(app.express)
      .post(`${url}/confirm`)
      .set('Cookie', [ownerCookie])
      .send({ captureId: data.captureId, acceptWarnings: true })
      .expect(201);
    expect(storedReplicationProfileModel(slot(owner.id, 'latest')).provision.rules[0]).to.include({
      run_before: script,
      run_after: script,
    });
    expect(fs.existsSync(marker)).to.eq(false);
  });

  it('rejects a nonportable script at capture without saving, running or disclosing it', async () => {
    const source = await makeSide(sourceCloud, 'firewall', 'source');
    const id = await PolicyRule.insertPolicy_r({
      firewall: source.id,
      type: FORWARD,
      rule_order: 1,
      action: 1,
      active: 1,
      special: 0,
      run_before: `touch ${marker}\nexport API_TOKEN=private-value`,
      run_after: 'cat /etc/shadow',
    });
    const response = await request(app.express)
      .post(`${catalog(sourceCloud)}/from-source`)
      .set('Cookie', [ownerCookie])
      .send({ source: { kind: 'firewall', id: source.id }, code, name: 'Unsafe scripts' })
      .expect(422);
    expect(response.text)
      .to.include(`[id ${id}]`)
      .and.include('run_before')
      .and.include('run_after');
    expect(response.text).not.to.include('private-value');
    expect(templateExists({ userId: owner.id, code })).to.eq(false);
    expect(fs.existsSync(marker)).to.eq(false);
  });

  it('checks both slots on import and previews the compiler that each version would use', async () => {
    const source = await makeSide(sourceCloud, 'firewall', 'source');
    await makeSourcePolicy(source);
    const capture = await captureAndConfirmProfile(
      app,
      `${catalog(sourceCloud)}/from-source`,
      [ownerCookie],
      { source: { kind: 'firewall', id: source.id }, code, name: 'Compiler settings' },
    );
    const model = capture.body.data.model;
    model.firewallSettings.options = 0x2000;
    const editedRule = {
      chain: 'output',
      ipVersion: 6,
      mark: { ...MARK, code: 123 },
      run_before: 'echo edited',
      run_after: AFTER,
    };
    model.provision.rules = [editedRule];
    model.provision.catchAllRules = [
      { chain: 'input', ipVersion: 4, action: 'deny', run_after: AFTER },
    ];
    await request(app.express)
      .post(`${catalog(sourceCloud)}/${code}/versions`)
      .set('Cookie', [ownerCookie])
      .send({ name: 'Compiler settings', targetKind: 'firewall', model })
      .expect(201);
    const exported = await request(app.express)
      .get(`${catalog(sourceCloud)}/${code}/export`)
      .set('Cookie', [ownerCookie])
      .expect(200);
    const { latest, previous } = exported.body.versions;
    expect(latest.model.provision.rules).to.deep.eq([editedRule]);
    expect(previous.model.provision.rules.find((rule) => rule.ipVersion === 6)).to.deep.include({
      mark: MARK,
      run_before: BEFORE,
      run_after: AFTER,
    });

    for (const version of ['latest', 'previous']) {
      const invalid = structuredClone(exported.body);
      invalid.versions[version].model.provision.rules[0].run_after = { id: 1 };
      const response = await request(app.express)
        .post(`${catalog(destinationCloud)}/import`)
        .set('Cookie', [importerCookie])
        .send(invalid)
        .expect(422);
      expect(response.text).to.include('rules[0].run_after');
      expect(storedReplicationProfileCodes(importer.id)).to.deep.eq([]);
    }
    await request(app.express)
      .post(`${catalog(destinationCloud)}/import`)
      .set('Cookie', [importerCookie])
      .send(exported.body)
      .expect(201);
    const destination = await makeSide(destinationCloud, 'firewall', 'destination');
    await manager().getRepository(Firewall).update(destination.id, {
      install_communication: FirewallInstallCommunication.SSH,
      options: 0,
    });
    const apply = (version: string, mode: string) =>
      request(app.express)
        .post(`${catalog(destinationCloud)}/${code}/${version}/apply`)
        .set('Cookie', [importerCookie])
        .send({ target: { kind: 'firewall', id: destination.id }, mode });
    for (const mode of ['dry_run', 'replace_defaults']) {
      const response = await apply('latest', mode).expect(422);
      const result = response.body.data;
      expect(result.applied).to.eq(false);
      expect(result.createdRules).to.deep.eq([]);
      expect(result.errors).to.deep.eq([
        'Rule 1: the VyOS compiler only runs the code of hook script rules, so run_before and run_after cannot be preserved.',
        'Catch-all rule of INPUT IPv4: the VyOS compiler only runs the code of hook script rules, so run_after cannot be preserved.',
      ]);
      expect(await Firewall.getFirewallOptions(destinationCloud.id, destination.id)).to.eq(0);
      expect(await policyRules(destination.master)).to.deep.eq([]);
      expect(await marksOf(destinationCloud)).to.deep.eq([]);
    }
    const preview = await apply('previous', 'dry_run').expect(200);
    expect(
      preview.body.data.createdRules.find((rule) => rule.policyTypeId === OUTPUT6),
    ).to.deep.include({ mark: MARK, run_before: BEFORE, run_after: AFTER });
    expect(fs.existsSync(marker)).to.eq(false);
  });

  for (const sourceKind of ['firewall', 'cluster'] as const) {
    for (const targetKind of ['firewall', 'cluster'] as const) {
      it(`should keep marks and scripts from a ${sourceKind} of FWCloud A through the template to a ${targetKind} of FWCloud B`, async () => {
        const source = await makeSide(sourceCloud, sourceKind, 'source');
        const expected = await makeSourcePolicy(source);
        const sourceRulesBefore = await policyRules(source.master);
        const [sourceMark] = await marksOf(sourceCloud);

        // Capture: the mark travels as its code, name and comment, and each script as it is.
        const captured = await captureAndConfirmProfile(
          app,
          `${catalog(sourceCloud)}/from-source`,
          [ownerCookie],
          {
            source: { kind: sourceKind, id: source.id },
            name: 'Marks and scripts',
            code,
          },
        );
        expect(captured.body.data.warnings.map(({ code }) => code)).to.deep.eq([
          'inactive_ipv6_mark',
        ]);
        const stored = storedReplicationProfileModel(slot(owner.id, 'latest'));
        expect(byComment(stored.provision.rules)).to.deep.eq(expected);
        expect(stored).not.to.have.property('policyStructure');
        expect(JSON.stringify(stored)).not.to.include(`"mark":${sourceMark.id}`);

        // The editor loads it and saves a new version: latest and previous both keep them.
        const detail = await request(app.express)
          .get(`${catalog(destinationCloud)}/${code}/latest`)
          .set('Cookie', [ownerCookie])
          .expect(200);
        expect(byComment(detail.body.data.model.provision.rules)).to.deep.eq(expected);
        await request(app.express)
          .post(`${catalog(destinationCloud)}/${code}/versions`)
          .set('Cookie', [ownerCookie])
          .send({
            name: 'Marks and scripts',
            targetKind: sourceKind,
            category: 'Custom',
            model: { ...detail.body.data.model, options: { description: 'Edited' } },
          })
          .expect(201);
        for (const version of ['latest', 'previous'] as const) {
          const model = loadStoredReplicationProfileModel(slot(owner.id, version));
          expect(model.provision, version).to.deep.eq(stored.provision);
          expect(model, version).not.to.have.property('policyStructure');
        }

        // Another user imports its export.
        const exported = await request(app.express)
          .get(`${catalog(destinationCloud)}/${code}/export`)
          .set('Cookie', [ownerCookie])
          .expect(200);
        for (const version of ['latest', 'previous']) {
          expect(byComment(exported.body.versions[version].model.provision.rules)).to.deep.eq(
            expected,
          );
        }
        await request(app.express)
          .post(`${catalog(destinationCloud)}/import`)
          .set('Cookie', [importerCookie])
          .send(exported.body)
          .expect(201);
        expect(storedReplicationProfileModel(slot(importer.id, 'latest')).provision).to.deep.eq(
          stored.provision,
        );

        const destination = await makeSide(destinationCloud, targetKind, 'destination');
        const marked = stored.provision.rules.flatMap((rule, index) =>
          rule.mark ? [`Rule ${index + 1}`] : [],
        );
        const apply = (mode: 'dry_run' | 'replace_defaults') =>
          request(app.express)
            .post(`${catalog(destinationCloud)}/${code}/latest/apply`)
            .set('Cookie', [importerCookie])
            .send({
              target: { kind: targetKind, id: destination.id },
              mode,
              ...(sourceKind === 'cluster' && targetKind === 'cluster'
                ? {
                    nodeRoleMapping: {
                      master: destination.master.id,
                      backup: destination.backup!.id,
                    },
                  }
                : {}),
            })
            .expect((response) => {
              expect(response.status, JSON.stringify(response.body)).to.eq(200);
            });

        // The preview plans every rule and the mark it creates, and writes nothing.
        const preview = await apply('dry_run');
        expect(preview.body.data.errors).to.deep.eq([]);
        expect(preview.body.data.createdRules.map((rule) => rule.comment)).to.have.members([
          ...expected.keys(),
        ]);
        expect(byComment(preview.body.data.createdRules)).to.deep.eq(expected);
        expect(preview.body.data.warnings).to.include(
          `Mark ${MARK.code} ("${MARK.name}") does not exist in the destination FWCloud: the application creates it for ${marked.join(', ')}.`,
        );
        expect(await marksOf(destinationCloud)).to.deep.eq([]);
        expect(await policyRules(destination.master)).to.deep.eq([]);

        // The application creates FWCloud B's own mark once and every rule with its settings.
        const applied = await apply('replace_defaults');
        expect(applied.body.data.errors).to.deep.eq([]);
        expect(applied.body.data.applied).to.eq(true);
        expect(applied.body.data.warnings).to.include.members([
          `Mark ${MARK.code} ("${MARK.name}") does not exist in the destination FWCloud: it was created for ${marked.join(', ')}.`,
          `Mark ${MARK.code} ("${MARK.name}"), set by ${marked.join(', ')}: no routing rule of the destination firewall uses it, so the traffic it marks is not routed by its mark there.`,
        ]);
        const [destinationMark] = await marksOf(destinationCloud);
        expect(await marksOf(destinationCloud)).to.deep.eq([{ ...MARK, id: destinationMark.id }]);
        expect(destinationMark.id).not.to.eq(sourceMark.id);
        const rules = await policyRules(destination.master);
        const recreated = new Map(
          rules.map((row) => [
            row.comment,
            {
              ...(row.mark_code !== null
                ? { mark: { code: row.mark_code, name: MARK.name, comment: MARK.comment } }
                : {}),
              ...(row.run_before ? { run_before: row.run_before } : {}),
              ...(row.run_after ? { run_after: row.run_after } : {}),
            },
          ]),
        );
        expect(recreated).to.deep.eq(expected);
        for (const row of rules.filter((rule) => rule.mark !== null)) {
          expect(row, row.comment).to.include({
            mark: destinationMark.id,
            mark_fwcloud: destinationCloud.id,
          });
        }
        // Nothing else about the rules changed: state, LOG and stateless options, negation and
        // validity period included.
        const settings = (rows: typeof rules) =>
          rows.map(({ type, comment, action, active, options, negate, time_start, time_end }) => [
            type,
            comment,
            action,
            active,
            options,
            negate,
            time_start,
            time_end,
          ]);
        expect(settings(rules)).to.deep.eq(settings(sourceRulesBefore));

        // The compiled rules mark and run scripts as FWCloud A's do.
        for (const type of [FORWARD, OUTPUT6]) {
          expect(await compiled(destinationCloud, destination.master, type)).to.deep.eq(
            await compiled(sourceCloud, source.master, type),
          );
        }
        const policies = await app.getService<PolicyRuleService>(PolicyRuleService.name);
        await policies.compile(destinationCloud.id, destination.master.id);
        const script = await policies.content(destinationCloud.id, destination.master.id);
        expect(script).to.include(`MARK --set-mark ${MARK.code}`);
        expect(script).to.include(`# Before rule load code:\n${BEFORE}\n`);
        expect(script).to.include(`# After rule load code:\n${AFTER}\n`);

        // Capturing, previewing, applying and compiling ran no script, and changed no source.
        expect(fs.existsSync(marker)).to.eq(false);
        expect(await policyRules(source.master)).to.deep.eq(sourceRulesBefore);
        expect(await marksOf(sourceCloud)).to.deep.eq([sourceMark]);
      });
    }
  }
});
