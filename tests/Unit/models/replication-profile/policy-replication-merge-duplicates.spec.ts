import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import { Application } from '../../../../src/Application';
import db from '../../../../src/database/database-manager';
import { FwCloudFactory, FwCloudProduct } from '../../../utils/fwcloud-factory';
import { Firewall } from '../../../../src/models/firewall/Firewall';
import StringHelper from '../../../../src/utils/string.helper';
import {
  PolicyReplicationService,
  type ProvisionOptions,
} from '../../../../src/models/replication-profile/policy-replication.service';
import {
  getProfileProvisioning,
  PolicyReplicationMode,
} from '../../../../src/models/replication-profile/policy-replication.types';

type TemplateRule = Record<string, unknown>;

const A = { kind: 'network', value: '10.1.0.0/24' };
const B = { kind: 'network', value: '10.2.0.0/24' };
const C = { kind: 'address', value: '203.0.113.10' };
/** Predefined FWCloud group "rfc1918-nets". */
const GROUP = { kind: 'stdGroup', id: 1 };
const WAN = { kind: 'interfaceRole', role: 'wan' };
const LAN = { kind: 'interfaceRole', role: 'lan' };
const HTTPS = { protocol: 'tcp', port: 443 };
const SSH = { protocol: 'tcp', port: 22 };

const rule = (overrides: TemplateRule = {}): TemplateRule => ({
  chain: 'forward',
  action: 'accept',
  source: [A],
  destination: [B],
  services: [HTTPS],
  ...overrides,
});

describe(describeName('PolicyReplicationService merge duplicates Unit Tests'), () => {
  let app: Application;
  let service: PolicyReplicationService;
  let fwc: FwCloudProduct;
  let target: Firewall;

  before(async () => {
    app = testSuite.app;
    await testSuite.resetDatabaseData();
  });

  beforeEach(async () => {
    service = await app.getService<PolicyReplicationService>(PolicyReplicationService.name);
    fwc = await new FwCloudFactory().make();
    target = await db
      .getSource()
      .manager.getRepository(Firewall)
      .save({ name: StringHelper.randomize(10), fwCloudId: fwc.fwcloud.id });
  });

  async function apply(
    rules: TemplateRule[],
    mode: PolicyReplicationMode = 'merge',
    options: ProvisionOptions = {},
  ) {
    const result = await service.provisionPolicyFromProfile(
      { kind: 'firewall', id: target.id },
      getProfileProvisioning({
        provision: {
          interfaces: [
            { name: 'WAN', role: 'wan' },
            { name: 'LAN', role: 'lan' },
          ],
          rules,
        },
      }),
      fwc.fwcloud.id,
      mode,
      options,
    );
    expect(result.errors).to.be.empty;
    return result;
  }

  const duplicates = (result: Awaited<ReturnType<typeof apply>>): string[] =>
    result.conflicts
      .filter((conflict) => conflict.type === 'duplicated_rule')
      .map((conflict) => conflict.message.split(':')[0]);

  const ruleCount = async (): Promise<number> =>
    Number(
      (
        await db
          .getSource()
          .query('SELECT COUNT(*) AS total FROM policy_r WHERE firewall = ? AND special = 0', [
            target.id,
          ])
      )[0].total,
    );

  /** The addresses a rule holds in its source (7) and destination (8) positions. */
  async function direction(ruleId: number): Promise<{ source: string[]; destination: string[] }> {
    const rows = await db.getSource().query(
      `SELECT R.position, O.address FROM policy_r__ipobj R INNER JOIN ipobj O ON O.id = R.ipobj
       WHERE R.rule = ? ORDER BY R.position, R.position_order`,
      [ruleId],
    );
    const at = (position: number) =>
      rows.filter((row) => row.position === position).map((row) => row.address);
    return { source: at(7), destination: at(8) };
  }

  it('should add the rule of the opposite direction and keep its source and destination', async () => {
    const [existing] = (await apply([rule()])).createdRules;

    const merged = await apply([
      rule({ comment: 'A to B' }),
      rule({ source: [B], destination: [A], comment: 'B to A' }),
    ]);

    expect(duplicates(merged)).to.deep.eq(['Rule 1']);
    expect(merged.createdRules.map((created) => created.comment)).to.deep.eq(['B to A']);
    expect(await direction(existing.targetRuleId)).to.deep.eq({
      source: ['10.1.0.0'],
      destination: ['10.2.0.0'],
    });
    expect(await direction(merged.createdRules[0].targetRuleId)).to.deep.eq({
      source: ['10.2.0.0'],
      destination: ['10.1.0.0'],
    });
  });

  it('should not warn in a preview about the rule of the opposite direction', async () => {
    await apply([rule()]);

    const preview = await apply(
      [rule(), rule({ source: [B], destination: [A], active: false })],
      'dry_run',
    );

    expect(preview.warnings.filter((warning) => warning.includes('equivalent rule'))).to.deep.eq([
      'Rule 1: an equivalent rule already exists on the target.',
    ]);
  });

  /** Pairs of rules that hold much the same objects but match different traffic. */
  const DIFFERENT: [string, TemplateRule, TemplateRule][] = [
    [
      'several objects on reversed sides',
      rule({ source: [A, C], destination: [B, GROUP] }),
      rule({ source: [B, GROUP], destination: [A, C] }),
    ],
    [
      'an object moved to the other side',
      rule({ source: [A, C], destination: [B] }),
      rule({ source: [A], destination: [B, C] }),
    ],
    [
      'one object fewer',
      rule({ source: [A, C], destination: [B] }),
      rule({ source: [A], destination: [B] }),
    ],
    [
      'the same object on both sides or on one',
      rule({ source: [A], destination: [A] }),
      rule({ source: [A], destination: [] }),
    ],
    ['any source or any destination', rule({ source: [] }), rule({ source: [B], destination: [] })],
    [
      'a reversed object group',
      rule({ source: [GROUP], destination: [B] }),
      rule({ source: [B], destination: [GROUP] }),
    ],
    [
      'reversed interfaces as source and destination',
      rule({ source: [WAN], destination: [LAN], inRole: 'lan', outRole: 'wan' }),
      rule({ source: [LAN], destination: [WAN], inRole: 'lan', outRole: 'wan' }),
    ],
    [
      'another interface as source',
      rule({ source: [WAN], inRole: 'lan' }),
      rule({ source: [LAN], inRole: 'lan' }),
    ],
    [
      'reversed inbound and outbound interfaces',
      rule({ inRole: 'lan', outRole: 'wan' }),
      rule({ inRole: 'wan', outRole: 'lan' }),
    ],
    ['another service', rule(), rule({ services: [SSH] })],
    ['another action', rule(), rule({ action: 'deny' })],
    ['a negated source', rule(), rule({ negate: '7' })],
    ['a negated destination instead of source', rule({ negate: '7' }), rule({ negate: '8' })],
    [
      'an address as SNAT source or as its translation',
      rule({ chain: 'snat', source: [C], destination: [], services: [], translatedSource: [] }),
      rule({ chain: 'snat', source: [], destination: [], services: [], translatedSource: [C] }),
    ],
  ];

  for (const [name, first, second] of DIFFERENT) {
    it(`should keep both rules when they differ in ${name}, once each`, async () => {
      await apply([first]);

      const merged = await apply([first, second]);
      expect(duplicates(merged)).to.deep.eq(['Rule 1']);
      expect(merged.createdRules).to.have.length(1);

      const again = await apply([first, second]);
      expect(duplicates(again)).to.deep.eq(['Rule 1', 'Rule 2']);
      expect(again.createdRules).to.be.empty;
      expect(await ruleCount()).to.eq(2);
    });
  }

  it('should recognize a rule whose objects are listed in another order', async () => {
    await apply([
      rule({ source: [A, C, GROUP], destination: [B, C], services: [HTTPS, SSH], negate: '7 8' }),
    ]);

    const merged = await apply([
      rule({ source: [GROUP, C, A], destination: [C, B], services: [SSH, HTTPS], negate: '8 7' }),
    ]);

    expect(duplicates(merged)).to.deep.eq(['Rule 1']);
    expect(await ruleCount()).to.eq(1);
  });

  it('should compare the VPN clients of the rules already on the target', async () => {
    const options: ProvisionOptions = {
      vpnConfigIds: new Map([
        ['one', { id: fwc.openvpnClients.get('OpenVPN-Cli-1').id, protocol: 'openvpn' }],
        ['two', { id: fwc.openvpnClients.get('OpenVPN-Cli-2').id, protocol: 'openvpn' }],
      ]),
    };
    const one = { kind: 'vpnClient', vpnId: 'one' };
    const two = { kind: 'vpnClient', vpnId: 'two' };
    const oneToTwo = rule({ source: [one], destination: [two] });
    await apply([oneToTwo], 'merge', options);

    // The opposite direction, and any traffic to that service, are other rules.
    const rules = [
      oneToTwo,
      rule({ source: [two], destination: [one] }),
      rule({ source: [], destination: [] }),
    ];
    const merged = await apply(rules, 'merge', options);
    expect(duplicates(merged)).to.deep.eq(['Rule 1']);
    expect(merged.createdRules).to.have.length(2);

    const again = await apply(rules, 'merge', options);
    expect(duplicates(again)).to.deep.eq(['Rule 1', 'Rule 2', 'Rule 3']);
    expect(await ruleCount()).to.eq(3);
  });
});
