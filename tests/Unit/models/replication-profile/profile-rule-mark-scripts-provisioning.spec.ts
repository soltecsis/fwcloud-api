import sinon from 'sinon';
import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import db from '../../../../src/database/database-manager';
import { FwCloudFactory, FwCloudProduct } from '../../../utils/fwcloud-factory';
import { makeReplicationSide } from '../../../utils/replication-profile-fixtures';
import { Firewall, FireWallOptMask } from '../../../../src/models/firewall/Firewall';
import { Mark } from '../../../../src/models/ipobj/Mark';
import { DefaultPolicyRuleComments, PolicyRule } from '../../../../src/models/policy/PolicyRule';
import { PolicyTypesMap } from '../../../../src/models/policy/PolicyType';
import { Tree } from '../../../../src/models/tree/Tree';
import StringHelper from '../../../../src/utils/string.helper';
import { PolicyReplicationService } from '../../../../src/models/replication-profile/policy-replication.service';
import {
  getProfileProvisioning,
  PolicyReplicationApplicationMode,
  PolicyReplicationMode,
} from '../../../../src/models/replication-profile/policy-replication.types';

const MARK = { code: 4100, name: 'secondary-wan', comment: 'Policy routing through WAN 2' };
const BEFORE = 'logger -t fwcloud "before the rule"';
const AFTER = 'logger -t fwcloud "after the rule"';

/** Every combination the issue lists, in both families; two rules share one mark. */
const RULES = [
  { chain: 'forward', inRole: 'lan', outRole: 'wan', comment: 'Only mark', mark: MARK },
  { chain: 'input', inRole: 'lan', comment: 'Only run_before', run_before: BEFORE },
  { chain: 'output', ipVersion: 6, comment: 'Only run_after', run_after: AFTER },
  {
    chain: 'forward',
    ipVersion: 6,
    comment: 'All three',
    mark: MARK,
    run_before: BEFORE,
    run_after: AFTER,
  },
  { chain: 'forward', inRole: 'lan', outRole: 'wan', comment: 'Neither' },
];

const model = (rules: object[] = RULES, catchAllRules?: object[]) => ({
  provision: {
    interfaces: [
      { name: 'eth0', role: 'wan' },
      { name: 'eth1', role: 'lan' },
    ],
    rules,
    ...(catchAllRules ? { catchAllRules } : {}),
  },
});

interface RuleRow {
  id: number;
  comment: string;
  special: number;
  mark: number | null;
  code: number | null;
  run_before: string | null;
  run_after: string | null;
}

describe(describeName('Replication profile rule marks and scripts provisioning Unit Tests'), () => {
  let service: PolicyReplicationService;
  let fwc: FwCloudProduct;
  let target: Firewall;

  before(async () => {
    await testSuite.resetDatabaseData();
  });

  beforeEach(async () => {
    service = await testSuite.app.getService<PolicyReplicationService>(
      PolicyReplicationService.name,
    );
    fwc = await new FwCloudFactory().make();
    target = await db
      .getSource()
      .manager.getRepository(Firewall)
      .save({ name: StringHelper.randomize(10), fwCloudId: fwc.fwcloud.id });
  });

  afterEach(() => sinon.restore());

  const query = <T = any>(sql: string, params: unknown[] = []): Promise<T[]> =>
    db.getSource().query(sql, params);

  const apply = (
    mode: PolicyReplicationMode,
    template: object = model(),
    previewMode?: PolicyReplicationApplicationMode,
  ) =>
    service.provisionPolicyFromProfile(
      { kind: 'firewall', id: target.id },
      getProfileProvisioning(JSON.parse(JSON.stringify(template))),
      fwc.fwcloud.id,
      mode,
      { previewMode },
    );

  const rules = (special = 0): Promise<RuleRow[]> =>
    query(
      `SELECT R.id, R.comment, R.special, R.mark, M.code, R.run_before, R.run_after
       FROM policy_r R LEFT JOIN mark M ON M.id = R.mark
       WHERE R.firewall = ? AND R.special = ? ORDER BY R.type, R.rule_order`,
      [target.id, special],
    );

  const marksWithCode = (code: number) =>
    query('SELECT id, code, name, comment FROM mark WHERE fwcloud = ? AND code = ?', [
      fwc.fwcloud.id,
      code,
    ]);

  const settings = (row: RuleRow) => [row.comment, row.code, row.run_before, row.run_after];

  it('should create every rule with its own mark and scripts, creating a missing mark once', async () => {
    await Tree.createAllTreeCloud(fwc.fwcloud);

    const result = await apply('replace_defaults');

    expect(result.errors).to.deep.eq([]);
    expect(result.applied).to.eq(true);
    const [mark] = await marksWithCode(MARK.code);
    expect(await marksWithCode(MARK.code)).to.deep.eq([{ id: mark.id, ...MARK }]);
    const created = await rules();
    expect(created.map(settings)).to.have.deep.members([
      ['Only run_before', null, BEFORE, null],
      ['Only mark', MARK.code, null, null],
      ['Neither', null, null, null],
      ['Only run_after', null, null, AFTER],
      ['All three', MARK.code, BEFORE, AFTER],
    ]);
    // Both rules reference the one mark, never a mark of another FWCloud.
    expect(created.filter((row) => row.mark !== null).map((row) => row.mark)).to.deep.eq([
      mark.id,
      mark.id,
    ]);
    // The created mark is placed in the objects tree, as the mark API places it.
    const [node] = await query(
      `SELECT N.name, N.obj_type, P.name AS folder FROM fwc_tree N INNER JOIN fwc_tree P ON P.id = N.id_parent
       WHERE N.fwcloud = ? AND N.node_type = 'MRK' AND N.id_obj = ?`,
      [fwc.fwcloud.id, mark.id],
    );
    expect(node).to.deep.eq({ name: MARK.name, obj_type: 30, folder: 'Iptables Marks' });
    expect(result.warnings).to.include.members([
      `Mark ${MARK.code} ("${MARK.name}") does not exist in the destination FWCloud: it was created for Rule 1, Rule 4.`,
      `Mark ${MARK.code} ("${MARK.name}"), set by Rule 1, Rule 4: no routing rule of the destination firewall uses it, so the traffic it marks is not routed by its mark there.`,
    ]);
  });

  it("should use the destination FWCloud's mark with the same code, whatever its name, on every application", async () => {
    const template = model([
      { chain: 'forward', comment: 'Existing mark', mark: { code: fwc.mark.code, name: 'other' } },
    ]);

    for (const attempt of [1, 2]) {
      const result = await apply('replace_defaults', template);

      expect(result.errors, `application ${attempt}`).to.deep.eq([]);
      expect(result.warnings).to.include(
        `Mark ${fwc.mark.code} ("${fwc.mark.name}"): the template names it "other"; the destination FWCloud's mark with that code is used for Rule 1.`,
      );
      expect(result.warnings.some((warning) => warning.includes('does not exist'))).to.eq(false);
    }
    expect(await marksWithCode(fwc.mark.code)).to.have.length(1);
    expect((await rules()).map((row) => row.mark)).to.deep.eq([fwc.mark.id, fwc.mark.id]);
  });

  it('should preview the marks it would create without writing anything', async () => {
    const result = await apply('dry_run');

    expect(result.errors).to.deep.eq([]);
    expect(result.applied).to.eq(false);
    expect(result.createdRules.map((rule) => rule.comment)).to.have.members(
      RULES.map((rule) => rule.comment),
    );
    expect(result.warnings).to.include(
      `Mark ${MARK.code} ("${MARK.name}") does not exist in the destination FWCloud: the application creates it for Rule 1, Rule 4.`,
    );
    expect(await marksWithCode(MARK.code)).to.deep.eq([]);
    expect(await rules()).to.deep.eq([]);
  });

  it('should not promise rule creation when the preview cannot resolve a mark', async () => {
    sinon.stub(db.getSource().manager.getRepository(Mark), 'findOneBy').rejects();
    const result = await apply('dry_run');

    expect(result.errors).to.deep.eq([
      `Rule 1: could not resolve mark ${MARK.code} in the destination FWCloud.`,
    ]);
    expect(result.createdRules).to.deep.eq([]);
    expect(result.warnings.join(' ')).not.to.include('would be provisioned');
    expect(await rules()).to.deep.eq([]);
  });

  it('should report and roll back earlier writes when a required mark cannot be created', async () => {
    // A default rule of a policy the template fills, which a successful application drops.
    const defaultRuleId = await PolicyRule.insertPolicy_r({
      firewall: target.id,
      type: PolicyTypesMap.get('IPv4:INPUT'),
      rule_order: 1,
      action: 1,
      comment: DefaultPolicyRuleComments.USEFUL_ICMP,
    });
    sinon.stub(Mark, 'createMark').rejects();
    const result = await apply('replace_defaults', model([RULES[1], RULES[0], RULES[2]]));

    expect(result.applied).to.eq(false);
    expect(result.errors).to.deep.eq([
      `Rule 2: could not resolve mark ${MARK.code} in the destination FWCloud.`,
    ]);
    const saved = (await rules()).filter((row) => row.id !== defaultRuleId);
    expect(saved).to.be.empty;
    expect(result.createdRules).to.have.length(1);
    expect(result.application.state).to.equal('rolled_back');
    expect(result.application.resources).to.deep.include({
      type: 'policy_r',
      id: result.createdRules[0].targetRuleId,
      creation: 'created',
      cleanup: 'removed',
    });
    expect(result.removedDefaultRules).to.deep.eq([]);
    expect((await rules()).map((row) => row.id)).to.include(defaultRuleId);
    expect(await marksWithCode(MARK.code)).to.deep.eq([]);
  });

  it('should report a failed script write without exposing the SQL or script', async () => {
    sinon
      .stub(PolicyRule, 'insertPolicy_r')
      .rejects(new Error(`INSERT INTO policy_r ... ${AFTER}`));
    const result = await apply('replace_defaults', model([RULES[2]]));

    expect(result.applied).to.eq(false);
    expect(result.errors).to.deep.eq(['Rule 1: could not save the policy rule with run_after.']);
    expect(result.createdRules).to.deep.eq([]);
    expect(await rules()).to.deep.eq([]);
  });

  it('should roll back a rule and its links when an object reference cannot be saved', async () => {
    sinon.stub(service as any, 'insertRuleSide').rejects(new Error(`INSERT ... ${AFTER}`));
    const scripted = { ...RULES[4], comment: 'Scripts', run_before: BEFORE, run_after: AFTER };
    const result = await apply('replace_defaults', model([scripted, RULES[1]]));

    expect(await rules()).to.be.empty;
    expect(result.createdRules).to.have.length(1);
    const ruleId = result.createdRules[0].targetRuleId;
    expect(await query('SELECT interface FROM policy_r__interface WHERE rule = ?', [ruleId])).to.be
      .empty;
    expect(result.application.state).to.eq('rolled_back');
    expect(
      result.application.resources.filter(
        (r) => r.type === 'policy_r__interface' && r.cleanup === 'removed',
      ),
    ).to.have.length(2);
    expect(result.applied).to.eq(false);
    expect(result.errors).to.deep.eq([
      'Rule 1: the destination rule references could not be saved.',
    ]);
  });

  it('should reject the scripts a VyOS firewall would never run, but not its marks', async () => {
    const VYOS_COMPILER = 0x2000;
    await db.getSource().manager.getRepository(Firewall).update(target.id, {
      options: VYOS_COMPILER,
    });
    const unsupported = (rule: number, scripts: string) =>
      `Rule ${rule}: the VyOS compiler only runs the code of hook script rules, so ${scripts} cannot be preserved.`;

    for (const mode of ['dry_run', 'replace_defaults'] as const) {
      const result = await apply(mode);
      expect(result.errors, mode).to.deep.eq([
        unsupported(2, 'run_before'),
        unsupported(3, 'run_after'),
        unsupported(4, 'run_before and run_after'),
      ]);
      expect(result.createdRules).to.deep.eq([]);
    }
    expect(await rules()).to.deep.eq([]);
    expect(await marksWithCode(MARK.code)).to.deep.eq([]);

    // Like IPTables and NFTables, VyOS marks IPv4 traffic and ignores the marks of IPv6 rules.
    const ipv6 = { chain: 'output', ipVersion: 6, comment: 'IPv6 mark', mark: MARK };
    const result = await apply('replace_defaults', model([RULES[0], ipv6]));
    expect(result.errors).to.deep.eq([]);
    expect((await rules()).map(settings)).to.deep.eq([
      ['Only mark', MARK.code, null, null],
      ['IPv6 mark', MARK.code, null, null],
    ]);
  });

  it('should keep every other setting of a marked and scripted rule, its cluster node included', async () => {
    const cluster = await makeReplicationSide(
      fwc.fwcloud.id,
      'cluster',
      StringHelper.randomize(10),
    );
    const rule = {
      chain: 'forward',
      comment: 'Every setting',
      nodeRole: 'backup',
      active: false,
      options: 0x0002 | 0x0004, // STATELESS and LOG
      time_start: '2027-01-01T08:00:00.000Z',
      time_end: '2027-12-31T20:00:00.000Z',
      mark: MARK,
      run_before: BEFORE,
      run_after: AFTER,
    };

    const result = await service.provisionPolicyFromProfile(
      { kind: 'cluster', id: cluster.id },
      getProfileProvisioning(model([rule])),
      fwc.fwcloud.id,
      'replace_defaults',
      { nodeRoleMapping: { master: cluster.master.id, backup: cluster.backup.id } },
    );

    expect(result.errors).to.deep.eq([]);
    const [row] = await query(
      `SELECT R.fw_apply_to, R.active, R.options, R.time_start, R.time_end, M.code, R.run_before, R.run_after
       FROM policy_r R LEFT JOIN mark M ON M.id = R.mark WHERE R.firewall = ? AND R.special = 0`,
      [cluster.master.id],
    );
    expect({
      ...row,
      time_start: row.time_start.toISOString(),
      time_end: row.time_end.toISOString(),
    }).to.deep.eq({
      fw_apply_to: cluster.backup.id,
      active: 0,
      options: rule.options,
      time_start: rule.time_start,
      time_end: rule.time_end,
      code: MARK.code,
      run_before: BEFORE,
      run_after: AFTER,
    });
  });

  it('should only take a rule with the same mark and the same scripts for an equivalent one in merge mode', async () => {
    await apply('replace_defaults');
    const [before] = await marksWithCode(MARK.code);

    const same = await apply('merge');

    expect(same.errors).to.deep.eq([]);
    expect(same.createdRules).to.deep.eq([]);
    expect(same.conflicts.map((conflict) => conflict.type)).to.deep.eq(
      RULES.map(() => 'duplicated_rule'),
    );

    // Another mark code, another script, or the same script on the other side are different rules.
    const changed = await apply(
      'merge',
      model([
        { ...RULES[0], mark: { ...MARK, code: MARK.code + 1 } },
        { ...RULES[1], run_before: `${BEFORE} # edited` },
        { ...RULES[2], run_after: undefined, run_before: AFTER },
        RULES[3],
        RULES[4],
      ]),
    );

    expect(changed.errors).to.deep.eq([]);
    expect(changed.createdRules.map((rule) => rule.comment)).to.deep.eq([
      'Only mark',
      'Only run_before',
      'Only run_after',
    ]);
    expect(changed.conflicts).to.have.length(2);
    expect(await marksWithCode(MARK.code)).to.deep.eq([before]);
    expect(await marksWithCode(MARK.code + 1)).to.have.length(1);
    const swapped = (await rules()).filter((row) => row.comment === 'Only run_after');
    expect(swapped.map((row) => [row.run_before, row.run_after])).to.have.deep.members([
      [null, AFTER],
      [AFTER, null],
    ]);
  });

  async function addRoutingRule(active: number, nodeId: number | null = null) {
    const table = await query(
      'INSERT INTO routing_table (firewall, number, name) VALUES (?, 2, ?)',
      [target.id, 'WAN 2'],
    );
    const routingRule = await query(
      'INSERT INTO routing_r (routing_table, rule_order, active, fw_apply_to) VALUES (?, 1, ?, ?)',
      [(table as any).insertId, active, nodeId],
    );
    await query('INSERT INTO routing_r__mark (rule, mark, `order`) VALUES (?, ?, 1)', [
      (routingRule as any).insertId,
      fwc.mark.id,
    ]);
  }

  it('should not warn about a mark a routing rule of the destination firewall uses', async () => {
    await addRoutingRule(1);

    const result = await apply(
      'replace_defaults',
      model([
        { chain: 'forward', comment: 'Routed', mark: { code: fwc.mark.code, name: fwc.mark.name } },
        { chain: 'forward', comment: 'Not routed', mark: MARK },
      ]),
    );

    expect(result.errors).to.deep.eq([]);
    const routing = result.warnings.filter((warning) => warning.includes('no routing rule'));
    expect(routing).to.deep.eq([
      `Mark ${MARK.code} ("${MARK.name}"), set by Rule 2: no routing rule of the destination firewall uses it, so the traffic it marks is not routed by its mark there.`,
    ]);
  });

  it('should warn in preview and application if only a disabled routing rule uses the mark', async () => {
    await addRoutingRule(0);
    const template = model([
      { chain: 'forward', mark: { code: fwc.mark.code, name: fwc.mark.name } },
    ]);
    for (const mode of ['dry_run', 'replace_defaults'] as const) {
      const result = await apply(mode, template);
      expect(result.errors).to.deep.eq([]);
      expect(result.warnings.join(' ')).to.include('set by Rule 1: no routing rule');
    }
  });

  it('should warn for rules on cluster nodes without an active route for a shared mark', async () => {
    const cluster = await makeReplicationSide(
      fwc.fwcloud.id,
      'cluster',
      StringHelper.randomize(10),
    );
    target = cluster.master;
    await addRoutingRule(1, cluster.backup.id);
    const marked = { chain: 'forward', mark: { code: fwc.mark.code, name: fwc.mark.name } };
    const result = await service.provisionPolicyFromProfile(
      { kind: 'cluster', id: cluster.id },
      getProfileProvisioning(
        model([{ ...marked, nodeRole: 'master' }, { ...marked, nodeRole: 'backup' }, marked]),
      ),
      fwc.fwcloud.id,
      'dry_run',
      { nodeRoleMapping: { master: target.id, backup: cluster.backup.id } },
    );
    expect(result.errors).to.deep.eq([]);
    expect(result.warnings.join(' ')).to.include('set by Rule 1, Rule 3: active routing rules');
  });

  describe('catch-all rules', () => {
    const OUTPUT4 = PolicyTypesMap.get('IPv4:OUTPUT');
    const FORWARD4 = PolicyTypesMap.get('IPv4:FORWARD');
    const INPUT4 = PolicyTypesMap.get('IPv4:INPUT');

    const catchAll = async (type: number): Promise<RuleRow> =>
      (
        await query(
          `SELECT R.id, R.comment, R.special, R.mark, M.code, R.run_before, R.run_after
           FROM policy_r R LEFT JOIN mark M ON M.id = R.mark
           WHERE R.firewall = ? AND R.special = 2 AND R.type = ?`,
          [target.id, type],
        )
      )[0];

    beforeEach(async () => {
      // FWCloud B's defaults, with a customized OUTPUT catch-all and a script on the INPUT one.
      await PolicyRule.insertDefaultPolicy(target.id, null, FireWallOptMask.STATEFUL);
      await query(
        'UPDATE policy_r SET mark = ?, run_before = ? WHERE firewall = ? AND special = 2 AND type = ?',
        [fwc.mark.id, BEFORE, target.id, OUTPUT4],
      );
      await query(
        'UPDATE policy_r SET run_after = ? WHERE firewall = ? AND special = 2 AND type = ?',
        [AFTER, target.id, INPUT4],
      );
    });

    /** FORWARD gets a mark and a script; INPUT keeps the destination's; OUTPUT removes both. */
    const CATCH_ALL_RULES = [
      { chain: 'input', ipVersion: 4, action: 'deny' },
      { chain: 'output', ipVersion: 4, action: 'accept', mark: null, run_before: '' },
      { chain: 'forward', ipVersion: 4, action: 'deny', mark: MARK, run_after: AFTER },
    ];

    it('should report attempted catch-all changes and restore the original rules when mark resolution fails', async () => {
      const before = await Promise.all([INPUT4, OUTPUT4, FORWARD4].map(catchAll));
      sinon.stub(Mark, 'createMark').rejects();
      const result = await apply('replace_defaults', model([], CATCH_ALL_RULES));

      expect(result.applied).to.eq(false);
      expect(result.errors).to.deep.eq([
        `Catch-all rule of FORWARD IPv4: could not resolve mark ${MARK.code} in the destination FWCloud.`,
      ]);
      expect(result.catchAllRules.map(({ chain, changed }) => [chain, changed])).to.deep.eq([
        ['input', false],
        ['output', true],
      ]);
      expect(result.application.state).to.equal('rolled_back');
      expect(await Promise.all([INPUT4, OUTPUT4, FORWARD4].map(catchAll))).to.deep.equal(before);
    });

    it('should stop at a catch-all rule it could not save, without exposing why', async () => {
      const source = db.getSource();
      const original = source.query.bind(source);
      const before = await Promise.all([INPUT4, OUTPUT4, FORWARD4].map(catchAll));

      // No row updated (the rule was removed meanwhile) or a database error.
      for (const fail of [
        () => Promise.resolve({ affectedRows: 0 }),
        () => Promise.reject(new Error(`UPDATE policy_r ... ${AFTER}`)),
      ]) {
        const stub = sinon
          .stub(source, 'query')
          .callsFake((sql: string, params?: unknown[]) =>
            sql.startsWith('UPDATE policy_r SET action') ? fail() : original(sql, params),
          );
        const result = await apply('replace_defaults', model([], CATCH_ALL_RULES));
        stub.restore();

        expect(result.applied).to.eq(false);
        expect(result.errors).to.deep.eq([
          'Catch-all rule of OUTPUT IPv4: could not save the policy rule.',
        ]);
        expect(result.catchAllRules.map(({ chain }) => chain)).to.deep.eq(['input']);
        expect(await Promise.all([INPUT4, OUTPUT4, FORWARD4].map(catchAll))).to.deep.eq(before);
      }
    });

    it('should set, keep and remove marks and scripts of the destination catch-all rules', async () => {
      const preview = await apply('dry_run', model([], CATCH_ALL_RULES));
      const result = await apply('replace_defaults', model([], CATCH_ALL_RULES));

      expect(result.errors).to.deep.eq([]);
      expect(preview.catchAllRules).to.deep.eq(result.catchAllRules);
      expect(result.warnings).to.include.members([
        'Catch-all rule of OUTPUT IPv4: mark ' + fwc.mark.code + ' -> none, run_before removed.',
        `Catch-all rule of FORWARD IPv4: mark none -> ${MARK.code}, run_after added.`,
      ]);
      expect(settings(await catchAll(INPUT4)).slice(1)).to.deep.eq([null, null, AFTER]);
      expect(settings(await catchAll(OUTPUT4)).slice(1)).to.deep.eq([null, null, null]);
      expect(settings(await catchAll(FORWARD4)).slice(1)).to.deep.eq([MARK.code, null, AFTER]);
      const [forward] = result.catchAllRules.filter((change) => change.chain === 'forward');
      expect(forward.previous).to.deep.eq({
        action: 'deny',
        active: true,
        options: 0,
        comment: 'Catch-all rule.',
      });
      expect(forward.next).to.deep.eq({
        action: 'deny',
        active: true,
        options: 0,
        comment: 'Catch-all rule.',
        mark: MARK,
        run_after: AFTER,
      });
    });

    it('should reject the catch-all scripts of a VyOS firewall only where the mode writes them', async () => {
      await db.getSource().manager.getRepository(Firewall).update(target.id, { options: 0x2000 });

      for (const mode of ['dry_run', 'replace_defaults'] as const) {
        expect((await apply(mode, model([], CATCH_ALL_RULES))).errors, mode).to.deep.eq([
          'Catch-all rule of FORWARD IPv4: the VyOS compiler only runs the code of hook script rules, so run_after cannot be preserved.',
        ]);
      }
      // Merge mode leaves every catch-all rule as it is and reports the difference instead.
      const preview = await apply('dry_run', model([], CATCH_ALL_RULES), 'merge');
      const merge = await apply('merge', model([], CATCH_ALL_RULES));
      expect(preview.errors).to.deep.eq([]);
      expect(preview.effectiveCatchAllRules).to.deep.eq(merge.effectiveCatchAllRules);
      expect(preview.conflicts).to.deep.eq(merge.conflicts);
      expect(merge.errors).to.deep.eq([]);
      expect(merge.conflicts.map(({ type }) => type)).to.deep.eq([
        'different_catch_all_rule',
        'different_catch_all_rule',
      ]);
    });

    it('should match a catch-all-only template by mark code and keep the destination settings', async () => {
      const mark = { code: fwc.mark.code, name: 'Template mark' };
      const template = {
        provision: {
          catchAllRules: [{ chain: 'output', ipVersion: 4, action: 'accept', mark, run_after: '' }],
        },
      };
      const before = await catchAll(OUTPUT4);
      const preview = await apply('dry_run', template, 'merge');
      const result = await apply('merge', template);

      expect(preview.effectiveCatchAllRules).to.deep.eq(result.effectiveCatchAllRules);
      for (const response of [preview, result]) {
        expect(response.errors).to.be.empty;
        expect(response.conflicts).to.be.empty;
        expect(response.createdRules).to.be.empty;
      }
      const [output] = result.effectiveCatchAllRules;
      expect(output.differs).to.be.false;
      expect(output.requested.mark).to.deep.eq(mark);
      expect(output.effective.mark.name).to.eq(fwc.mark.name);
      expect(output.effective.run_before).to.eq(BEFORE);
      expect(output.effective).not.to.have.property('run_after');
      expect(await catchAll(OUTPUT4)).to.deep.eq(before);
    });

    it('should report the different mark and scripts in merge mode and change nothing', async () => {
      const before = await Promise.all([INPUT4, OUTPUT4, FORWARD4].map(catchAll));

      const result = await apply('merge', model([], CATCH_ALL_RULES));

      const [input, output, forward] = result.effectiveCatchAllRules;
      expect(input.differs).to.be.false;
      expect(input.requested).to.deep.eq({ action: 'deny' });
      expect(input.effective.run_after).to.eq(AFTER);
      expect(output.requested).to.deep.eq({ action: 'accept', mark: null, run_before: '' });
      expect(output.effective.mark).to.include({ code: fwc.mark.code, name: fwc.mark.name });
      expect(output.effective.run_before).to.eq(BEFORE);
      expect(forward.requested).to.deep.include({ mark: MARK, run_after: AFTER });
      expect(forward.effective).not.to.have.property('mark');
      expect(forward.effective).not.to.have.property('run_after');
      expect(result.conflicts.map((conflict) => conflict.message)).to.deep.eq([
        `Catch-all rule of OUTPUT IPv4: merge mode keeps the destination's catch-all rule; the template sets mark ${fwc.mark.code} -> none, run_before removed.`,
        `Catch-all rule of FORWARD IPv4: merge mode keeps the destination's catch-all rule; the template sets mark none -> ${MARK.code}, run_after added.`,
      ]);
      expect(await Promise.all([INPUT4, OUTPUT4, FORWARD4].map(catchAll))).to.deep.eq(before);
      expect(await marksWithCode(MARK.code)).to.deep.eq([]);
    });
  });
});
