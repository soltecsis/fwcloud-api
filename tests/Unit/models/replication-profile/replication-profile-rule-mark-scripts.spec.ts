import { describeName, expect } from '../../../mocha/global-setup';
import { PolicyReplicationService } from '../../../../src/models/replication-profile/policy-replication.service';
import { getProfileProvisioning } from '../../../../src/models/replication-profile/policy-replication.types';
import { getProfileCatchAllRuleErrors } from '../../../../src/models/replication-profile/replication-profile-catch-all';
import { portableProfileModel } from '../../../../src/models/replication-profile/replication-profile-portable';
import {
  captureProfileRuleMarkScripts,
  getProfileRuleMarkScriptErrors,
  profileRuleMarkScriptKey,
} from '../../../../src/models/replication-profile/replication-profile-rule-mark-scripts';
import { validateReplicationProfilePayload } from '../../../../src/models/replication-profile/replication-profile-validation.service';

const STRUCTURE_FIELDS = ['provision', 'policyStructure', 'policy_structure'];
const MARK = { code: 100, name: 'secondary-wan', comment: 'Policy routing through WAN 2' };
const BEFORE = 'logger -t fwcloud "loading rule"\n\tipset -exist create blocked hash:ip';
const AFTER = '# después de la regla\necho done';

/** Every combination the issue lists, in both families: the rule settings are kept verbatim. */
const RULES = [
  { comment: 'Only mark', chain: 'forward', ipVersion: 4, mark: MARK },
  { comment: 'Only run_before', chain: 'input', ipVersion: 4, run_before: BEFORE },
  { comment: 'Only run_after', chain: 'output', ipVersion: 6, run_after: AFTER },
  {
    comment: 'All three',
    chain: 'forward',
    ipVersion: 6,
    mark: { code: 7, name: 'qos' },
    run_before: BEFORE,
    run_after: AFTER,
  },
  { comment: 'Neither', chain: 'snat', ipVersion: 4 },
  {
    comment: 'Explicitly none',
    chain: 'input',
    ipVersion: 6,
    mark: null,
    run_before: null,
    run_after: '',
  },
];

const errorFields = (rule: object) => getProfileRuleMarkScriptErrors(rule).map((e) => e.field);

describe(describeName('Replication profile rule marks and scripts Unit Tests'), () => {
  describe('validation', () => {
    it('should accept every combination of a mark and scripts, and their absence', () => {
      for (const rule of RULES) {
        expect(getProfileRuleMarkScriptErrors(rule), rule.comment).to.deep.eq([]);
      }
      // The mark API's own optional comment: absent, null and empty are all accepted.
      for (const comment of [undefined, null, '']) {
        expect(errorFields({ mark: { code: 1, name: 'm', comment } })).to.deep.eq([]);
      }
    });

    it('should reject a mark the mark API would not create, naming the field at fault', () => {
      const cases: [unknown, string[]][] = [
        [100, ['mark']],
        ['secondary-wan', ['mark']],
        [[MARK], ['mark']],
        [{ name: 'no code' }, ['mark.code']],
        [{ code: 0, name: 'zero' }, ['mark.code']],
        [{ code: -1, name: 'negative' }, ['mark.code']],
        [{ code: 1.5, name: 'fraction' }, ['mark.code']],
        [{ code: '100', name: 'string code' }, ['mark.code']],
        [{ code: 2 ** 31, name: 'beyond the INT column' }, ['mark.code']],
        [{ code: 100 }, ['mark.name']],
        [{ code: 100, name: '' }, ['mark.name']],
        [{ code: 100, name: 'x'.repeat(65) }, ['mark.name']],
        [{ code: 100, name: 'm', comment: 'x'.repeat(255) }, ['mark.comment']],
        [{ id: 12, code: 100, name: 'source id' }, ['mark.id']],
      ];
      for (const [mark, fields] of cases) {
        expect(errorFields({ chain: 'forward', mark }), JSON.stringify(mark)).to.deep.eq(fields);
      }
      expect(
        getProfileRuleMarkScriptErrors({ mark: { id: 12, code: 100, name: 'm' } })[0].message,
      ).to.eq('mark cannot have id: a template keeps the code, name and comment of a mark.');
    });

    it('should reject a mark on a NAT rule, as the policy rule API does', () => {
      for (const chain of ['snat', 'dnat', ' DNAT ']) {
        expect(getProfileRuleMarkScriptErrors({ chain, mark: MARK })).to.deep.eq([
          {
            field: 'mark',
            message:
              'mark cannot be set on a NAT rule: FWCloud only marks INPUT, OUTPUT and FORWARD traffic.',
          },
        ]);
        // No mark is no error, in any chain.
        expect(errorFields({ chain, mark: null })).to.deep.eq([]);
      }
      // The chain of a rule without one is FORWARD, as when it is applied.
      expect(errorFields({ mark: MARK })).to.deep.eq([]);
    });

    it('should reject scripts the policy rule API would not store, each on its own', () => {
      for (const script of [5, true, {}, ['echo'], 'x'.repeat(65536), 'echo €', 'echo \u0000']) {
        expect(errorFields({ run_before: script }), JSON.stringify(script).slice(0, 20)).to.deep.eq(
          ['run_before'],
        );
        expect(errorFields({ run_after: script })).to.deep.eq(['run_after']);
      }
      expect(errorFields({ run_before: 'x'.repeat(65535), run_after: 'ü\r\n\f\v' })).to.deep.eq([]);
    });
  });

  describe('capture', () => {
    const row = (values: object) => ({
      mark_code: null,
      mark_name: null,
      mark_comment: null,
      run_before: null,
      run_after: null,
      ...values,
    });

    it('should keep what a rule has, and nothing for what it has not', () => {
      expect(captureProfileRuleMarkScripts(row({}))).to.deep.eq({});
      expect(captureProfileRuleMarkScripts(row({ run_before: '', run_after: '' }))).to.deep.eq({});
      expect(
        captureProfileRuleMarkScripts(
          row({ mark_code: 100, mark_name: MARK.name, mark_comment: MARK.comment }),
        ),
      ).to.deep.eq({ mark: MARK });
      expect(
        captureProfileRuleMarkScripts(row({ mark_code: 7, mark_name: 'qos', mark_comment: '' })),
      ).to.deep.eq({ mark: { code: 7, name: 'qos' } });
      expect(captureProfileRuleMarkScripts(row({ run_before: BEFORE }))).to.deep.eq({
        run_before: BEFORE,
      });
      expect(captureProfileRuleMarkScripts(row({ run_after: AFTER }))).to.deep.eq({
        run_after: AFTER,
      });
      expect(
        captureProfileRuleMarkScripts(
          row({ mark_code: 7, mark_name: 'qos', run_before: BEFORE, run_after: AFTER }),
        ),
      ).to.deep.eq({ mark: { code: 7, name: 'qos' }, run_before: BEFORE, run_after: AFTER });
    });
  });

  describe('merge comparison', () => {
    it('should tell rules apart by mark code and by each script, never by an empty value', () => {
      const none = profileRuleMarkScriptKey(undefined, {});
      expect(profileRuleMarkScriptKey(null, { run_before: '', run_after: null })).to.eq(none);
      expect(profileRuleMarkScriptKey(100, {})).not.to.eq(none);
      expect(profileRuleMarkScriptKey(100, {})).not.to.eq(profileRuleMarkScriptKey(101, {}));
      // The same script before and after the rule are different rules.
      expect(profileRuleMarkScriptKey(null, { run_before: 'echo' })).not.to.eq(
        profileRuleMarkScriptKey(null, { run_after: 'echo' }),
      );
      expect(profileRuleMarkScriptKey(null, { run_before: 'a|', run_after: '' })).not.to.eq(
        profileRuleMarkScriptKey(null, { run_before: 'a', run_after: '|' }),
      );
    });
  });

  describe('templates', () => {
    for (const field of STRUCTURE_FIELDS) {
      it(`${field}: should keep every mark and script through JSON, export and parsing, and leave absent fields absent`, () => {
        const model = JSON.parse(JSON.stringify({ [field]: { rules: RULES } }));
        const before = JSON.stringify(model);

        expect(validateReplicationProfilePayload({ targetKind: 'firewall', model })).to.deep.eq([]);
        for (const reloaded of [model, portableProfileModel(model)]) {
          const rules = getProfileProvisioning(JSON.parse(JSON.stringify(reloaded))).rules;
          rules.forEach((rule, index) => {
            for (const key of ['mark', 'run_before', 'run_after']) {
              expect(rule[key], `${RULES[index].comment}: ${key}`).to.deep.eq(RULES[index][key]);
              expect(Object.prototype.hasOwnProperty.call(rule, key)).to.eq(
                Object.prototype.hasOwnProperty.call(RULES[index], key),
              );
            }
          });
        }
        expect(JSON.stringify(model)).to.eq(before);
      });

      it(`${field}: should report invalid marks and scripts by path without changing them`, () => {
        const rules = [
          { chain: 'dnat', mark: MARK },
          { chain: 'forward', mark: { code: '100', name: 'm' }, run_after: 42 },
        ];
        const model = { [field]: { rules } };
        const before = JSON.stringify(model);

        const errors = validateReplicationProfilePayload({ targetKind: 'firewall', model });

        expect(errors.map(({ code, path }) => [code, path])).to.deep.eq([
          ['invalid_rule_mark', `model.${field}.rules[0].mark`],
          ['invalid_rule_mark', `model.${field}.rules[1].mark.code`],
          ['invalid_rule_script', `model.${field}.rules[1].run_after`],
        ]);
        expect(errors[0].message).to.match(/^Rule mark cannot be set on a NAT rule/);
        expect(JSON.stringify(model)).to.eq(before);
        // Application reads them as saved, so its own checks report them too.
        const parsed = getProfileProvisioning(JSON.parse(before)).rules;
        expect(parsed.map((rule) => [rule.mark, rule.run_after])).to.deep.eq([
          [MARK, undefined],
          [{ code: '100', name: 'm' }, 42],
        ]);
      });
    }

    it('should check the editor copy of the rules even when provision is applied', () => {
      const errors = validateReplicationProfilePayload({
        targetKind: 'firewall',
        model: {
          provision: { rules: [{ chain: 'forward', mark: MARK }] },
          policyStructure: { rules: [{ chain: 'forward', run_before: 'echo €' }] },
        },
      });

      expect(errors.map((error) => error.path)).to.deep.eq([
        'model.policyStructure.rules[0].run_before',
      ]);
    });

    for (const mode of ['replace_defaults', 'merge', 'dry_run'] as const) {
      it(`${mode}: should reject invalid marks and scripts before accessing or modifying a target`, async () => {
        // No database access is possible here: reaching the target would throw.
        const service = Object.create(
          PolicyReplicationService.prototype,
        ) as PolicyReplicationService;
        const provision = getProfileProvisioning({
          provision: {
            rules: [
              { chain: 'forward', mark: MARK, run_before: BEFORE },
              { chain: 'snat', mark: MARK },
              { chain: 'input', run_after: 'echo €' },
            ],
          },
        });

        const result = await service.provisionPolicyFromProfile(
          { kind: 'firewall', id: 1 },
          provision,
          1,
          mode,
        );

        expect(result.applied).to.eq(false);
        expect(result.createdRules).to.deep.eq([]);
        expect(result.errors).to.have.length(2);
        expect(result.errors[0]).to.match(/^Rule 2: mark cannot be set on a NAT rule/);
        expect(result.errors[1]).to.match(/^Rule 3: run_after must be null or a script/);
      });
    }
  });

  describe('catch-all rules', () => {
    const catchAll = { chain: 'forward', ipVersion: 4, action: 'deny' };

    it('should accept the mark and scripts of a catch-all rule, and their removal', () => {
      expect(
        getProfileCatchAllRuleErrors([
          { ...catchAll, mark: MARK, run_before: BEFORE, run_after: AFTER },
          { ...catchAll, ipVersion: 6, mark: null, run_before: null, run_after: '' },
        ]),
      ).to.deep.eq([]);
    });

    it('should reject an invalid mark or script of a catch-all rule by field', () => {
      const errors = getProfileCatchAllRuleErrors([
        { ...catchAll, mark: { code: 0, name: 'm' }, run_after: 1 },
      ]);

      expect(errors.map(({ index, field, message }) => [index, field, message])).to.deep.eq([
        [0, 'mark.code', 'Catch-all rule mark code must be an integer from 1 to 2147483647.'],
        [
          0,
          'run_after',
          'Catch-all rule run_after must be null or a script FWCloud accepts: at most 65535 printable ASCII or Latin-1 characters, tabs and line breaks.',
        ],
      ]);
      for (const field of STRUCTURE_FIELDS) {
        const paths = validateReplicationProfilePayload({
          targetKind: 'firewall',
          model: { [field]: { catchAllRules: [{ ...catchAll, mark: { code: 0, name: 'm' } }] } },
        }).map((error) => error.path);
        expect(paths).to.deep.eq([`model.${field}.catchAllRules[0].mark.code`]);
      }
    });
  });
});
