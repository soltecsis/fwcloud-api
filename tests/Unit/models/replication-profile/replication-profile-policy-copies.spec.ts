import { describeName, expect } from '../../../mocha/global-setup';
import {
  getProfilePolicyCopyDifferences,
  REPLICATION_PROFILE_POLICY_MISMATCH,
} from '../../../../src/models/replication-profile/replication-profile-policy-copies';
import { validateReplicationProfilePayload } from '../../../../src/models/replication-profile/replication-profile-validation.service';

type Rule = Record<string, unknown>;

const INTERFACES = [
  { name: 'eth0', role: 'wan' },
  { name: 'eth1', role: 'lan' },
];
const WEB: Rule = {
  chain: 'forward',
  ipVersion: 4,
  action: 'accept',
  inRole: 'lan',
  outRole: 'wan',
  destination: [{ kind: 'network', value: '198.51.100.0/24' }],
  service: [{ protocol: 'tcp', port: 443 }],
  comment: 'Web',
};
const ACCEPT_ANY: Rule = { chain: 'forward', action: 'accept' };
const DENY_RESTRICTED: Rule = {
  chain: 'forward',
  action: 'deny',
  destination: [{ kind: 'network', value: '192.0.2.0/24' }],
};

function policy(rules: unknown[] = [WEB], extra: Record<string, unknown> = {}) {
  return JSON.parse(JSON.stringify({ interfaces: INTERFACES, rules, ...extra }));
}

/** Where the editor structure differs from provision. */
function differences(provision: unknown, policyStructure: unknown, limit?: number): string[] {
  return getProfilePolicyCopyDifferences({ provision, policyStructure }, limit).map(
    ({ path }) => path,
  );
}

function withRule(changes: Rule): ReturnType<typeof policy> {
  return policy([{ ...WEB, ...changes }]);
}

function validate(model: Record<string, unknown>) {
  return validateReplicationProfilePayload({ targetKind: 'firewall', model });
}

describe(describeName('Replication profile policy copies Unit Tests'), () => {
  describe('getProfilePolicyCopyDifferences()', () => {
    it('should find nothing to compare in a model with one copy of the policy or none', () => {
      for (const model of [
        {},
        { provision: policy() },
        { policyStructure: policy() },
        { policy_structure: policy() },
        { provision: policy(), policyStructure: null },
      ]) {
        expect(getProfilePolicyCopyDifferences(model), JSON.stringify(model)).to.deep.eq([]);
      }
    });

    it('should compare every other copy with the one applied', () => {
      expect(
        getProfilePolicyCopyDifferences({
          provision: policy(),
          policyStructure: withRule({ action: 'deny' }),
          templateStructure: policy(),
        }),
      ).to.deep.eq([
        { field: 'policyStructure', canonicalField: 'provision', path: 'rules[0].action' },
      ]);
      // A legacy model without provision applies its first structure spelling.
      expect(
        getProfilePolicyCopyDifferences({
          policy_structure: withRule({ action: 'deny' }),
          policyStructure: policy(),
        }),
      ).to.deep.eq([
        { field: 'policy_structure', canonicalField: 'policyStructure', path: 'rules[0].action' },
      ]);
    });

    it('should find equal two copies an application reads the same, whatever their spelling', () => {
      const structure = {
        // Interfaces are created by role, in any order; one only referenced is created alike.
        interfaces: [{ name: 'eth1', role: 'lan' }, { name: 'eth0', role: 'wan' }, 'ignored'],
        rules: [
          {
            chain: 'FORWARD',
            action: 'accept',
            inRoles: ['lan'],
            outRoles: ['wan'],
            destination: { kind: 'network', value: '198.51.100.0/24' },
            services: 'tcp/443',
            comment: 'Web',
            active: true,
            options: 0,
            negate: '',
            time_start: '',
            time_end: null,
            mark: null,
            run_before: '',
            run_after: null,
          },
        ],
        routing: { tables: [], rules: [] },
        objects: [{ id: 'editor-only' }],
      };

      expect(differences(policy(), structure)).to.deep.eq([]);
    });

    it('should tell ACCEPT ANY from a DENY restricted to 192.0.2.0/24, without their values', () => {
      for (const [applied, edited] of [
        [ACCEPT_ANY, DENY_RESTRICTED],
        [DENY_RESTRICTED, ACCEPT_ANY],
      ]) {
        const paths = differences({ rules: [applied] }, { rules: [edited] });

        expect(paths).to.deep.eq(['rules[0].action', 'rules[0].destination']);
        expect(paths.join(' ')).not.to.include('192.0.2');
      }
    });

    it('should tell rules apart by their order, never by their number alone', () => {
      const block = { ...WEB, action: 'deny', comment: 'Block' };

      expect(differences(policy([WEB, block]), policy([block, WEB]))).to.deep.eq([
        'rules[0].action',
        'rules[0].comment',
        'rules[1].action',
        'rules[1].comment',
      ]);
      expect(differences(policy([WEB]), policy([WEB, WEB]))).to.deep.eq(['rules']);
      expect(differences(policy([WEB]), policy([]))).to.deep.eq(['rules']);
    });

    for (const [label, applied, edited, expected] of [
      [
        'objects',
        {},
        { destination: [{ kind: 'network', value: '203.0.113.0/24' }] },
        ['rules[0].destination[0].value'],
      ],
      [
        'object kinds',
        {},
        { destination: [{ kind: 'host', value: '198.51.100.0/24' }] },
        ['rules[0].destination[0].kind'],
      ],
      [
        'services',
        {},
        { service: [{ protocol: 'tcp', port: 444 }] },
        ['rules[0].services[0].port'],
      ],
      ['inbound interfaces', {}, { inRole: 'wan' }, ['rules[0].inRoles[0]']],
      ['outbound interfaces', {}, { outRole: ['wan', 'lan'] }, ['rules[0].outRoles']],
      ['negations', { negate: '2 1' }, { negate: '1' }, ['rules[0].negate']],
      ['states', {}, { active: false }, ['rules[0].active']],
      ['options (LOG, STATELESS)', { options: 0 }, { options: 1 }, ['rules[0].options']],
      [
        'validity periods',
        { time_start: '2026-01-01T00:00:00Z' },
        { time_start: '2026-01-02T00:00:00Z' },
        ['rules[0].time_start'],
      ],
      ['cluster nodes', {}, { nodeRole: 'primary' }, ['rules[0].nodeRole']],
      ['chains', {}, { chain: 'input' }, ['rules[0].chain']],
      [
        'IP families',
        {},
        { ipVersion: 6, destination: [{ kind: 'network', value: '2001:db8::/64' }] },
        ['rules[0].destination[0].value', 'rules[0].ipVersion'],
      ],
      ['comments, omitted or empty', { comment: undefined }, { comment: '' }, ['rules[0].comment']],
      [
        'marks',
        { mark: { code: 1, name: 'm' } },
        { mark: { code: 2, name: 'm' } },
        ['rules[0].mark.code'],
      ],
      ['scripts', { run_after: 'echo a' }, { run_after: 'echo b' }, ['rules[0].run_after']],
      [
        'translations',
        { chain: 'snat' },
        { chain: 'snat', translatedSource: [{ kind: 'address', value: '198.51.100.1' }] },
        ['rules[0].translatedSource'],
      ],
    ] as [string, Rule, Rule, string[]][]) {
      it(`should tell rules apart by their ${label}`, () => {
        expect(differences(withRule(applied), withRule(edited))).to.deep.eq(expected);
        expect(differences(withRule(edited), withRule(applied))).to.deep.eq(expected);
      });
    }

    for (const [label, applied, edited] of [
      ['an omitted state and an enabled one', {}, { active: true }],
      ['omitted options and no option', {}, { options: 0 }],
      ['the same negated positions in another order', { negate: '2 1' }, { negate: ' 1  2 ' }],
      ['no negation, null and an empty one', { negate: null }, { negate: '' }],
      [
        'the same instant in another time zone',
        { time_start: '2026-01-01T00:00:00Z' },
        { time_start: '2026-01-01T01:00:00+01:00' },
      ],
      ['no validity period, null and empty', { time_end: null }, { time_end: '' }],
      ['no mark and a null one', {}, { mark: null }],
      [
        'the same mark without a comment',
        { mark: { code: 1, name: 'm' } },
        { mark: { name: 'm', code: 1, comment: '' } },
      ],
      ['no script, null and an empty one', { run_before: null }, { run_before: '' }],
    ] as [string, Rule, Rule][]) {
      it(`should find equal ${label}`, () => {
        expect(differences(withRule(applied), withRule(edited))).to.deep.eq([]);
      });
    }

    it('should tell interfaces apart by role, name and addresses', () => {
      const withAddress = (value: string) =>
        policy([WEB], {
          interfaces: [
            { name: 'eth0', role: 'wan', addresses: [{ name: 'WAN IP', value }] },
            INTERFACES[1],
          ],
        });

      expect(differences(withAddress('198.51.100.1'), withAddress('198.51.100.2'))).to.deep.eq([
        'interfaces.wan.addresses[0].value',
      ]);
      expect(
        differences(
          policy(),
          policy([WEB], { interfaces: [{ ...INTERFACES[0], name: 'eth9' }, INTERFACES[1]] }),
        ),
      ).to.deep.eq(['interfaces.wan.name']);
      expect(
        differences(
          policy(),
          policy([WEB], { interfaces: [...INTERFACES, { name: 'eth2', role: 'dmz' }] }),
        ),
      ).to.deep.eq(['interfaces.dmz']);
    });

    it('should tell catch-all rules apart by policy, keeping an omitted setting apart from null', () => {
      const input = { chain: 'input', ipVersion: 4, action: 'deny', run_before: '' };
      const forward = { chain: 'forward', ipVersion: 6, action: 'accept', comment: 'Allowed' };

      expect(
        differences(
          policy([WEB], { catchAllRules: [input, forward] }),
          policy([WEB], { catchAllRules: [forward, { ...input, run_before: null }] }),
        ),
      ).to.deep.eq([]);
      // Omitted, the destination keeps its own mark; null removes it.
      expect(
        differences(
          policy([WEB], { catchAllRules: [input] }),
          policy([WEB], { catchAllRules: [{ ...input, mark: null }] }),
        ),
      ).to.deep.eq(['catchAllRules["INPUT IPv4"].mark']);
      expect(
        differences(
          policy([WEB], { catchAllRules: [input, forward] }),
          policy([WEB], { catchAllRules: [input] }),
        ),
      ).to.deep.eq(['catchAllRules["FORWARD IPv6"]']);
    });

    it('should tell routing and system services apart', () => {
      const dhcp = (maxLease: number) =>
        policy([WEB], {
          system: { dhcp: [{ network: { kind: 'network', value: '192.0.2.0/24' }, maxLease }] },
        });

      expect(differences(dhcp(3600), dhcp(7200))).to.deep.eq(['system.dhcp[0].maxLease']);
      expect(
        differences(
          policy([WEB], { routing: { tables: [{ key: 'isp', number: 10, name: 'ISP' }] } }),
          policy([WEB], { routing: { tables: [{ key: 'isp', number: 11, name: 'ISP' }] } }),
        ),
      ).to.deep.eq(['routing.tables[0].number']);
    });

    it('should report at most the requested number of places per copy', () => {
      const changed = withRule({
        action: 'deny',
        active: false,
        options: 1,
        comment: 'Changed',
        inRole: 'wan',
      });

      expect(differences(policy(), changed, 2)).to.deep.eq(['rules[0].action', 'rules[0].active']);
      expect(differences(policy(), changed, 0)).to.deep.eq([]);
      expect(differences(policy(), changed)).to.have.length(5);
    });
  });

  describe('validation', () => {
    it('should report the first ten differences for each copy in policy order', () => {
      const rules = Array(11).fill(ACCEPT_ANY);
      const edited = { rules: Array(11).fill({ ...ACCEPT_ANY, action: 'deny' }) };
      const errors = validate({
        provision: { rules },
        templateStructure: edited,
        policyStructure: edited,
      });

      expect(errors.map(({ path }) => path)).to.deep.eq(
        ['policyStructure', 'templateStructure'].flatMap((field) =>
          Array.from({ length: 10 }, (_, index) => `model.${field}.rules[${index}].action`),
        ),
      );
    });

    it('should allow a blank chain only in editor copies and still check the IP version', () => {
      const errors = validate({
        provision: { rules: [{ chain: '  ' }] },
        policyStructure: { rules: [{ chain: '  ', ipVersion: 5 }] },
      });

      expect(errors.map(({ code, path }) => [code, path])).to.deep.eq([
        ['invalid_rule_chain', 'model.provision.rules[0].chain'],
        ['invalid_rule_ip_version', 'model.policyStructure.rules[0].ipVersion'],
      ]);
    });

    it('should reject a template with ACCEPT ANY in one copy and DENY 192.0.2.0/24 in the other', () => {
      for (const [applied, edited] of [
        [ACCEPT_ANY, DENY_RESTRICTED],
        [DENY_RESTRICTED, ACCEPT_ANY],
      ]) {
        const errors = validate({
          provision: { rules: [applied] },
          policyStructure: { rules: [edited] },
        });

        expect(errors).to.deep.eq(
          ['rules[0].action', 'rules[0].destination'].map((path) => ({
            code: REPLICATION_PROFILE_POLICY_MISMATCH,
            message: `model.policyStructure and model.provision describe different policies: they differ at ${path}.`,
            path: `model.policyStructure.${path}`,
            severity: 'error',
          })),
        );
        expect(JSON.stringify(errors)).not.to.include('192.0.2');
      }
    });

    it('should accept a template with one copy of the policy, or equivalent copies', () => {
      for (const model of [
        { provision: policy() },
        { policyStructure: policy() },
        { provision: policy(), policyStructure: policy(), policy_structure: policy() },
        {
          provision: policy(),
          templateStructure: { ...policy(), rules: [{ ...WEB, active: true }] },
        },
      ]) {
        expect(validate(model), JSON.stringify(Object.keys(model))).to.deep.eq([]);
      }
    });

    it('should never prefer a populated structure to the empty provision applied', () => {
      for (const provision of [{}, { rules: [] }]) {
        expect(
          validate({ provision, policyStructure: { rules: [DENY_RESTRICTED] } }).map(
            ({ code, path }) => [code, path],
          ),
        ).to.deep.eq([[REPLICATION_PROFILE_POLICY_MISMATCH, 'model.policyStructure.rules']]);
      }
      expect(
        validate({ provision: { rules: [DENY_RESTRICTED] }, policyStructure: {} }).map(
          ({ path }) => path,
        ),
      ).to.deep.eq(['model.policyStructure.rules']);
    });

    it('should validate the editor structure as provision is, before comparing them', () => {
      const errors = validate({
        // A role declared only in provision cannot satisfy a reference in the editor's copy.
        provision: policy([WEB], { interfaces: [...INTERFACES, { name: 'eth2', role: 'dmz' }] }),
        policyStructure: policy([
          { ...WEB, action: 'reject' },
          { ...WEB, inRole: 'dmz' },
          { ...WEB, destination: [{ kind: 'network', value: 'not-an-ip' }] },
          { ...WEB, service: [{ protocol: 'icmp', port: 1 }] },
          'not a rule',
        ]),
      });

      // Copies are only compared once valid, so no mismatch is reported yet.
      expect(errors.map(({ code, path }) => [code, path])).to.deep.eq([
        ['invalid_rule_action', 'model.policyStructure.rules[0].action'],
        ['invalid_rule_role', 'model.policyStructure.rules[1].inRole'],
        ['invalid_rule_object', 'model.policyStructure.rules[2].destination[0].value'],
        ['invalid_protocol', 'model.policyStructure.rules[3].service[0].protocol'],
        ['invalid_rule', 'model.policyStructure.rules[4]'],
      ]);
    });

    it('should reject a structure that is not an object instead of ignoring it', () => {
      for (const policyStructure of ['policy', [], 0]) {
        expect(
          validate({ provision: policy(), policyStructure }).map(({ code, path }) => [code, path]),
          JSON.stringify(policyStructure),
        ).to.deep.eq([['invalid_policy_structure', 'model.policyStructure']]);
      }
    });

    it('should read structure interfaces as the editor and an application read them', () => {
      const structure = policy([WEB], {
        interfaces: [
          // A role defaults to the name, and an empty editor row creates nothing.
          { name: 'wan' },
          { name: 'eth1', role: 'lan' },
          { name: '', description: 'Unused' },
        ],
      });

      expect(validate({ policyStructure: structure })).to.deep.eq([]);
      expect(
        validate({ provision: policy(), policyStructure: structure }).map(({ path }) => path),
      ).to.deep.eq(['model.policyStructure.interfaces.wan.name']);
      // provision has always declared its roles.
      expect(
        validate({ provision: structure }).map(({ code, path }) => [code, path]),
      ).to.deep.include(['invalid_interface_role', 'model.provision.interfaces[0].role']);
    });
  });
});
