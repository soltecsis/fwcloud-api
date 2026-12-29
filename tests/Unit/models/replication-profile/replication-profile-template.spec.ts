import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import {
  createReplicationProfileTemplate,
  findReplicationProfileTemplate,
  getCustomReplicationProfileTemplatesDirectory,
  getReplicationProfileModelHash,
  getReplicationProfileTemplatesDirectory,
  getUserReplicationProfileTemplatesDirectory,
  listCustomReplicationProfileTemplateIds,
  listReplicationProfileTemplateOwners,
  listReplicationProfileTemplates,
  loadReplicationProfileTemplateModel,
  readReplicationProfileTemplateModel,
  removeReplicationProfileTemplate,
  removeUserReplicationProfileTemplates,
  replaceReplicationProfileTemplate,
  replicationProfileTemplateFileName,
  ReplicationProfileTemplateException,
  withoutDatabaseReferences,
  type ReplicationProfileTemplateDocument,
  type StoredReplicationProfileTemplate,
} from '../../../../src/models/replication-profile/replication-profile-template';
import { REPLICATION_PROFILE_POLICY_MISMATCH } from '../../../../src/models/replication-profile/replication-profile-policy-copies';
import { expectThrownAs } from '../../../utils/assertions';
import {
  readShippedReplicationProfileTemplate,
  replicationProfileTemplateFile,
  SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY,
  writeRawReplicationProfileTemplate,
} from '../../../utils/replication-profile-fixtures';
import { createHash } from 'crypto';
import fs = require('fs');
import * as path from 'path';
import sinon from 'sinon';

describe(describeName('Replication Profile Template Unit Tests'), () => {
  let userId: number;
  let code: string;
  let builtinCodes: string[];

  const version = (model: unknown = { replicate: {}, options: {} }) => ({
    revision: 1,
    name: 'Template test profile',
    description: null,
    category: null,
    targetKind: 'firewall' as const,
    updatedAt: '2026-01-01T00:00:00.000Z',
    model: model as Record<string, unknown>,
  });
  const document = (
    model?: unknown,
    overrides: Partial<ReplicationProfileTemplateDocument> = {},
  ): ReplicationProfileTemplateDocument => ({
    format: 'fwcloud-replication-profile-template',
    formatVersion: 1,
    templateId: 1_500_000,
    code,
    createdAt: '2026-01-01T00:00:00.000Z',
    versions: { latest: version(model) },
    ...overrides,
  });
  /** A file as it could be found on disk, written without any check. */
  const writeRaw = (content: unknown, owner: number | null = userId, fileCode = code): void => {
    if (owner === null) builtinCodes.push(fileCode);
    writeRawReplicationProfileTemplate(
      { userId: owner, code: fileCode },
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  };
  const catchTemplateError = (call: () => unknown): ReplicationProfileTemplateException =>
    expectThrownAs(call, ReplicationProfileTemplateException);
  const templatePath = () => `${userId}/${code}.json`;

  before(async () => {
    await testSuite.resetDatabaseData();
  });

  beforeEach(() => {
    // An owner no other test writes for: the store does not need the user to exist.
    userId = 900_000 + Math.round(Math.random() * 99_999);
    code = `rp-template-${Date.now()}-${Math.round(Math.random() * 100000)}`;
    builtinCodes = [];
  });

  afterEach(() => {
    fs.rmSync(getUserReplicationProfileTemplatesDirectory(userId), {
      recursive: true,
      force: true,
    });
    for (const builtinCode of builtinCodes) {
      fs.rmSync(replicationProfileTemplateFile({ userId: null, code: builtinCode }), {
        force: true,
      });
    }
  });

  it('should preserve validity strings and offsets verbatim through saving, loading and editing', () => {
    const periods = [
      { time_start: '2026-10-01T08:15:30+02:00', time_end: '2026-10-31T19:45:59+01:00' },
      { time_start: '2026-10-01T08:15:30.000Z' },
      { time_end: '2026-10-31T19:45:59.000Z' },
      { time_start: null, time_end: null },
      {},
    ];
    const model = {
      provision: {
        rules: periods.map((period) => ({
          chain: 'forward',
          comment: 'Temporary access',
          ...period,
        })),
      },
    };
    const saved = createReplicationProfileTemplate(userId, document(model));
    const loaded = loadReplicationProfileTemplateModel(saved, 'latest');
    expect(loaded).to.deep.eq(model);

    const edited = JSON.parse(JSON.stringify(loaded));
    edited.provision.rules[0].comment = 'Edited access';
    const replaced = replaceReplicationProfileTemplate(userId, document(edited));
    expect(loadReplicationProfileTemplateModel(replaced, 'latest')).to.deep.eq(edited);

    const json = JSON.parse(
      fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8'),
    );
    expect(
      json.versions.latest.model.provision.rules.map(({ time_start, time_end }) => ({
        time_start,
        time_end,
      })),
    ).to.deep.eq(
      model.provision.rules.map(({ time_start, time_end }) => ({ time_start, time_end })),
    );
  });

  it('should flag invalid validity periods of a stored model when it is read', () => {
    writeRaw(
      document({
        provision: {
          rules: [
            {
              chain: 'forward',
              time_start: '2026-11-01T00:00:00Z',
              time_end: '2026-10-01T00:00:00Z',
            },
          ],
        },
      }),
    );

    const { model, error } = readReplicationProfileTemplateModel(
      findReplicationProfileTemplate(userId, code),
      'latest',
    );
    expect(model).to.be.null;
    expect(error.reason).to.eq('invalid_model');
    expect(error.validationErrors.some(({ code }) => code === 'invalid_rule_validity')).to.be.true;
  });

  describe('replicationProfileTemplateFileName()', () => {
    it('should name the file after the code, with both versions in it', () => {
      expect(replicationProfileTemplateFileName('default')).to.eq('default.json');
      expect(replicationProfileTemplateFileName('Office_LAN-2')).to.eq('Office_LAN-2.json');
      // "Office - previous" becomes the code office-previous, never the previous version of office.
      expect(replicationProfileTemplateFileName('office-previous')).to.eq('office-previous.json');
    });

    it('should name the file after a digest of a code that cannot name it', () => {
      const digest = (value: string) =>
        `legacy-${createHash('sha256').update(value).digest('hex')}.json`;

      for (const digested of ['office.v2', 'legacy-office', 'a'.repeat(231)]) {
        expect(replicationProfileTemplateFileName(digested), digested).to.eq(digest(digested));
      }
      expect(replicationProfileTemplateFileName('a'.repeat(230))).to.eq(`${'a'.repeat(230)}.json`);
    });

    it('should reject codes that could reach files outside the templates directory', () => {
      for (const unsafe of [
        '../test',
        'custom/../../test',
        'users/12/office',
        '/etc/passwd',
        'C:\\fwcloud\\default',
        '.hidden',
        '-office',
        '',
        'a'.repeat(256),
        null,
      ]) {
        expect(() => replicationProfileTemplateFileName(unsafe), String(unsafe))
          .to.throw('Invalid replication profile template identity.')
          .with.property('status', 422);
        expect(findReplicationProfileTemplate(userId, unsafe), String(unsafe)).to.be.null;
      }
    });
  });

  describe('directories', () => {
    it('should keep built-in templates apart from the directories of the users', () => {
      expect(getReplicationProfileTemplatesDirectory()).to.eq(
        path.resolve(testSuite.app.config.get('replication_profiles').builtin_dir),
      );
      expect(getUserReplicationProfileTemplatesDirectory(12)).to.eq(
        path.join(getCustomReplicationProfileTemplatesDirectory(), '12'),
      );
    });

    it('should reject owners that are not user ids', () => {
      for (const owner of [0, -1, 1.5, Number.NaN]) {
        expect(() => listReplicationProfileTemplates(owner), String(owner))
          .to.throw('Invalid replication profile template identity.')
          .with.property('status', 422);
      }
    });
  });

  describe('reading', () => {
    it('should read the default built-in template as it is shipped', () => {
      const template = findReplicationProfileTemplate(null, 'default');

      expect(template).to.deep.include({ userId: null, path: 'default.json' });
      expect(template.document).to.deep.eq(readShippedReplicationProfileTemplate());
      expect(loadReplicationProfileTemplateModel(template, 'latest')).to.deep.eq(
        readShippedReplicationProfileTemplate().versions.latest.model,
      );
    });

    it('should find a valid template for every shipped file', () => {
      const shipped = fs
        .readdirSync(SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY)
        .filter((fileName) => fileName.endsWith('.json'));

      expect(shipped).to.include('default.json');
      for (const fileName of shipped) {
        const { code: shippedCode, versions } = JSON.parse(
          fs.readFileSync(
            path.join(SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY, fileName),
            'utf8',
          ),
        );
        const template = findReplicationProfileTemplate(null, shippedCode);
        expect(template?.path, fileName).to.eq(fileName);
        for (const slot of Object.keys(versions)) {
          expect(
            () => loadReplicationProfileTemplateModel(template, slot as 'latest'),
            fileName,
          ).not.to.throw();
        }
      }
    });

    it('should find a template whatever the case of its code', () => {
      createReplicationProfileTemplate(userId, document());

      expect(findReplicationProfileTemplate(userId, code.toUpperCase())?.document.code).to.eq(code);
      expect(findReplicationProfileTemplate(userId, `${code}-other`)).to.be.null;
      expect(findReplicationProfileTemplate(userId + 1, code)).to.be.null;
    });

    it('should find a template stored under a digest by its code', () => {
      code = `${code}.v2`;
      const saved = createReplicationProfileTemplate(userId, document());

      expect(path.basename(saved.path)).to.match(/^legacy-[0-9a-f]{64}\.json$/);
      expect(findReplicationProfileTemplate(userId, code)?.document.templateId).to.eq(1_500_000);
      expect(findReplicationProfileTemplate(userId, code.toUpperCase())?.path).to.eq(saved.path);
    });

    it('should report a template file that cannot be read', () => {
      const file = replicationProfileTemplateFile({ userId, code });
      // A directory where the template should be makes reading it fail.
      fs.mkdirSync(file, { recursive: true });

      const error = catchTemplateError(() => findReplicationProfileTemplate(userId, code));
      expect(error.reason).to.eq('unreadable');
      expect(error.status).to.eq(500);
      expect(error.message).to.eq(`Template "${templatePath()}" could not be read (EISDIR).`);
      expect(listReplicationProfileTemplates(userId)).to.deep.eq([]);
    });

    it('should report a template that is not valid JSON and leave it out of the listing', () => {
      writeRaw('{ "format": ');

      const error = catchTemplateError(() => findReplicationProfileTemplate(userId, code));
      expect(error.reason).to.eq('invalid_json');
      expect(error.message).to.match(
        new RegExp(`^Template "${templatePath()}" is not valid JSON: `),
      );
      expect(listReplicationProfileTemplates(userId)).to.deep.eq([]);
    });

    it('should report a file that is not a template, such as a bare model of the former format', () => {
      for (const content of ['[]', '"model"', 'null', '{}', { replicate: {}, options: {} }]) {
        writeRaw(content);
        const error = catchTemplateError(() => findReplicationProfileTemplate(userId, code));

        expect(error.reason, JSON.stringify(content)).to.eq('invalid_template');
        expect(error.message).to.eq(
          `Template "${templatePath()}" is not a fwcloud-replication-profile-template version 1 file.`,
        );
      }
    });

    it('should report a template with an invalid field', () => {
      const latest = version();
      for (const [content, detail] of [
        [document(undefined, { templateId: 0 }), 'has an invalid templateId.'],
        [document(undefined, { templateId: 1.5 }), 'has an invalid templateId.'],
        [document(undefined, { templateId: 2 ** 31 }), 'has an invalid templateId.'],
        [document(undefined, { createdAt: 'yesterday' }), 'has an invalid createdAt.'],
        [document(undefined, { versions: undefined }), 'has no versions.'],
        [document(undefined, { versions: {} as never }), 'has no latest version.'],
        [
          document(undefined, { versions: { latest: { ...latest, revision: 0 } } }),
          'has an invalid latest revision.',
        ],
        [
          document(undefined, { versions: { latest: { ...latest, name: ' ' } } }),
          'has an invalid latest name.',
        ],
        [
          document(undefined, {
            versions: { latest: { ...latest, targetKind: 'gateway' as never } },
          }),
          'has an invalid latest targetKind.',
        ],
        [
          document(undefined, { versions: { latest: { ...latest, model: [] as never } } }),
          'has no latest model.',
        ],
        [
          document(undefined, {
            versions: { latest, previous: { ...latest, category: 7 as never } },
          }),
          'has an invalid previous category.',
        ],
      ] as const) {
        writeRaw(content);
        const error = catchTemplateError(() => findReplicationProfileTemplate(userId, code));

        expect(error.reason, detail).to.eq('invalid_template');
        expect(error.message).to.eq(`Template "${templatePath()}" ${detail}`);
      }
    });

    it('should report a template that holds another code than its file name says', () => {
      writeRaw(document(undefined, { code: `${code}-other` }));

      const error = catchTemplateError(() => findReplicationProfileTemplate(userId, code));
      expect(error.reason).to.eq('invalid_template');
      expect(error.message).to.eq(
        `Template "${templatePath()}" holds replication profile ${code}-other, which is not named after this file.`,
      );
    });

    it('should keep the ids of custom templates out of the built-in ones', () => {
      writeRaw(document(undefined, { templateId: 1000 }), null);

      const error = catchTemplateError(() => findReplicationProfileTemplate(null, code));
      expect(error.reason).to.eq('invalid_template');
      expect(error.message).to.contain(
        'needs a templateId below 1000, as every built-in template.',
      );
    });

    it('should keep the ids of built-in templates out of the custom ones', () => {
      writeRaw(document(undefined, { templateId: 1 }));

      const error = catchTemplateError(() => findReplicationProfileTemplate(userId, code));
      expect(error.reason).to.eq('invalid_template');
      expect(error.message).to.eq(
        `Template "${templatePath()}" needs a templateId of at least 1000, as every custom template.`,
      );
    });

    it('should report a model whose structure is invalid for its template', () => {
      writeRaw(document({ compatibility: { target_kinds: ['cluster'] } }));

      const { error } = readReplicationProfileTemplateModel(
        findReplicationProfileTemplate(userId, code),
        'latest',
      );
      expect(error.reason).to.eq('invalid_model');
      expect(error.message).to.eq(
        `Template "${templatePath()}" of replication profile ${code} (latest) does not contain a valid replication profile model.`,
      );
      expect(error.validationErrors).not.to.be.empty;
      expect(error.toResponse().errors).to.deep.eq({ template: error.validationErrors });
    });

    it('should report a version that the template does not keep', () => {
      const saved = createReplicationProfileTemplate(userId, document());

      const { error } = readReplicationProfileTemplateModel(saved, 'previous');
      expect(error.reason).to.eq('invalid_template');
      expect(error.message).to.eq(
        `Template "${templatePath()}" has no previous version of replication profile ${code}.`,
      );
    });

    it('should never read a link in place of a template file, wherever it leads', () => {
      const target = createReplicationProfileTemplate(
        userId,
        document(undefined, { code: `${code}-target` }),
      );
      const file = replicationProfileTemplateFile({ userId, code });
      for (const destination of [
        replicationProfileTemplateFile({ userId, code: `${code}-target` }),
        path.resolve('config', 'test.json'),
      ]) {
        fs.rmSync(file, { force: true });
        fs.symlinkSync(destination, file);

        const error = catchTemplateError(() => findReplicationProfileTemplate(userId, code));
        expect(error.reason, destination).to.eq('invalid_path');
        expect(error.message).to.eq(`Template "${templatePath()}" is a link, not a template file.`);
        expect(listReplicationProfileTemplates(userId)).to.deep.eq([target]);
      }
    });

    it('should not read the templates of another user through a link to their directory', () => {
      const other = getUserReplicationProfileTemplatesDirectory(userId + 1);
      fs.mkdirSync(other, { recursive: true });
      fs.symlinkSync(other, getUserReplicationProfileTemplatesDirectory(userId));
      writeRaw(document(), userId + 1);

      try {
        const error = catchTemplateError(() => listReplicationProfileTemplates(userId));
        expect(error.reason).to.eq('invalid_path');
        expect(error.message).to.eq(
          `Template "${userId}/" resolves outside its templates directory.`,
        );
        expect(listReplicationProfileTemplateOwners()).not.to.include(userId);
      } finally {
        fs.rmSync(getUserReplicationProfileTemplatesDirectory(userId), { force: true });
        fs.rmSync(other, { recursive: true, force: true });
      }
    });

    it('should list only template files, never former version files or unfinished writes', () => {
      const saved = createReplicationProfileTemplate(userId, document());
      const directory = getUserReplicationProfileTemplatesDirectory(userId);
      for (const fileName of [
        `${code}.latest.json`,
        `${code}.previous.json`,
        `${code}.json.0f7c.tmp`,
        '.0f7c4e21.tmp',
        '.hidden.json',
        'notes.txt',
      ]) {
        fs.writeFileSync(path.join(directory, fileName), JSON.stringify(document()));
      }

      expect(listReplicationProfileTemplates(userId)).to.deep.eq([saved]);
    });
  });

  describe('writing', () => {
    it('should create a template that reads back the same, and never replace one', () => {
      const saved = createReplicationProfileTemplate(userId, document());

      expect(saved).to.deep.eq({ userId, path: templatePath(), document: document() });
      expect(findReplicationProfileTemplate(userId, code)).to.deep.eq(saved);
      expect(fs.readdirSync(getUserReplicationProfileTemplatesDirectory(userId))).to.deep.eq([
        `${code}.json`,
      ]);
      expect(() => createReplicationProfileTemplate(userId, document({ options: {} })))
        .to.throw('A template file with this code already exists for this user.')
        .with.property('status', 409);
      expect(findReplicationProfileTemplate(userId, code)).to.deep.eq(saved);
    });

    it('should not create a template where a broken file has its name', () => {
      writeRaw('{ "format": ');

      expect(() => createReplicationProfileTemplate(userId, document()))
        .to.throw('A template file with this code already exists for this user.')
        .with.property('status', 409);
      expect(fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8')).to.eq(
        '{ "format": ',
      );
    });

    it('should not write a template that would not read back', () => {
      for (const invalid of [
        document(undefined, { templateId: 0 }),
        document(undefined, { versions: { latest: { ...version(), name: '' } } }),
      ]) {
        const error = catchTemplateError(() => createReplicationProfileTemplate(userId, invalid));
        expect(error.reason).to.eq('invalid_template');
      }
      expect(fs.existsSync(replicationProfileTemplateFile({ userId, code }))).to.be.false;
    });

    it('should create a template where hard links are not supported, still never replacing one', () => {
      const link = sinon
        .stub(fs, 'linkSync')
        .throws(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));

      try {
        const saved = createReplicationProfileTemplate(userId, document());

        expect(findReplicationProfileTemplate(userId, code)).to.deep.eq(saved);
        expect(() => createReplicationProfileTemplate(userId, document({ options: {} })))
          .to.throw('A template file with this code already exists for this user.')
          .with.property('status', 409);
        expect(findReplicationProfileTemplate(userId, code)).to.deep.eq(saved);
        expect(fs.readdirSync(getUserReplicationProfileTemplatesDirectory(userId))).to.deep.eq([
          `${code}.json`,
        ]);
      } finally {
        link.restore();
      }
    });

    it('should not write to the directory of another user through a link', () => {
      const other = getUserReplicationProfileTemplatesDirectory(userId + 1);
      fs.mkdirSync(other, { recursive: true });
      fs.symlinkSync(other, getUserReplicationProfileTemplatesDirectory(userId));

      try {
        const error = catchTemplateError(() =>
          createReplicationProfileTemplate(userId, document()),
        );
        expect(error.reason).to.eq('invalid_path');
        expect(error.message).to.eq(
          `Template "${templatePath()}" resolves outside its templates directory.`,
        );
        expect(fs.readdirSync(other)).to.deep.eq([]);
      } finally {
        fs.rmSync(getUserReplicationProfileTemplatesDirectory(userId), { force: true });
        fs.rmSync(other, { recursive: true, force: true });
      }
    });

    it('should not write through a user directory linked outside the templates directory', () => {
      const outside = fs.mkdtempSync(path.join(path.resolve('tests', '.tmp'), 'rp-outside-'));
      const directory = getUserReplicationProfileTemplatesDirectory(userId);
      fs.mkdirSync(path.dirname(directory), { recursive: true });
      fs.symlinkSync(outside, directory);

      try {
        const error = catchTemplateError(() =>
          createReplicationProfileTemplate(userId, document()),
        );
        expect(error.reason).to.eq('invalid_path');
        expect(fs.readdirSync(outside)).to.deep.eq([]);
      } finally {
        fs.rmSync(directory, { force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  describe('database references', () => {
    const capturedAt = '2026-01-01T00:00:00.000Z';
    /** A model as a capture or an older file holds it, with the ids of its database. */
    const withIds = () => ({
      replicate: {},
      options: {},
      sourceRef: { kind: 'firewall', id: 42, name: 'office-fw', capturedAt },
      objectReferences: [
        {
          referenceId: 'group-office',
          objectType: 'addressGroup',
          sourceObjectId: 1234,
          sourceName: 'office',
          snapshot: { id: 1234, type: 20, name: 'office', members: [{ id: 7, name: 'lan' }] },
          locations: ['model.provision.rules[0].source[0]'],
        },
      ],
    });
    const withoutIds = () => ({
      replicate: {},
      options: {},
      sourceRef: { kind: 'firewall', name: 'office-fw', capturedAt },
      objectReferences: [
        {
          referenceId: 'group-office',
          objectType: 'addressGroup',
          sourceName: 'office',
          snapshot: { type: 20, name: 'office', members: [{ name: 'lan' }] },
          locations: ['model.provision.rules[0].source[0]'],
        },
      ],
    });

    it('should keep no database id in the file of a template, in either version', () => {
      const saved = createReplicationProfileTemplate(
        userId,
        document(withIds(), {
          versions: { latest: version(withIds()), previous: version(withIds()) },
        }),
      );

      const stored = JSON.parse(
        fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8'),
      );
      for (const versions of [saved.document.versions, stored.versions]) {
        expect(versions.latest.model).to.deep.eq(withoutIds());
        expect(versions.previous.model).to.deep.eq(withoutIds());
      }
    });

    it('should read a template written with database ids without them', () => {
      writeRaw(document(withIds()));

      expect(
        findReplicationProfileTemplate(userId, code).document.versions.latest.model,
      ).to.deep.eq(withoutIds());
    });

    it('should leave the model it is given untouched', () => {
      const model = withIds();

      expect(withoutDatabaseReferences(model)).to.deep.eq(withoutIds());
      expect(model).to.deep.eq(withIds());
    });
  });

  describe('listCustomReplicationProfileTemplateIds()', () => {
    it('should keep taken the id of a template file the reader refuses', () => {
      writeRaw(
        document(undefined, {
          templateId: 1_500_007,
          versions: { latest: { ...version(), name: ' ' } },
        }),
      );

      expect(listReplicationProfileTemplates(userId)).to.deep.eq([]);
      expect(listCustomReplicationProfileTemplateIds()).to.include(1_500_007);
    });

    it('should leave out a file whose id cannot be read, without failing', () => {
      createReplicationProfileTemplate(userId, document());
      writeRaw('{ "format": ', userId, `${code}-broken`);

      expect(listCustomReplicationProfileTemplateIds()).to.include(1_500_000);
    });
  });

  describe('copies of the policy', () => {
    const accept = { chain: 'forward', action: 'accept' };
    const contradictory = () => ({
      provision: { rules: [accept] },
      policyStructure: {
        rules: [
          {
            chain: 'forward',
            action: 'deny',
            destination: [{ kind: 'network', value: '192.0.2.0/24' }],
          },
        ],
      },
    });

    it('should flag a stored contradictory template on every read, never repairing it', () => {
      writeRaw(document(contradictory()));
      const content = fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8');

      for (let read = 0; read < 2; read++) {
        const { error } = readReplicationProfileTemplateModel(
          findReplicationProfileTemplate(userId, code),
          'latest',
        );

        expect(error.reason).to.eq('invalid_model');
        expect(error.validationErrors.map(({ code, path }) => [code, path])).to.deep.eq([
          [REPLICATION_PROFILE_POLICY_MISMATCH, 'model.policyStructure.rules[0].action'],
          [REPLICATION_PROFILE_POLICY_MISMATCH, 'model.policyStructure.rules[0].destination'],
        ]);
      }
      expect(fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8')).to.eq(
        content,
      );
    });

    it('should read legacy templates with one copy or equivalent copies as stored', () => {
      for (const model of [
        { policyStructure: { rules: [accept] } },
        {
          provision: { rules: [accept] },
          policyStructure: { rules: [{ ...accept, active: true }] },
        },
      ]) {
        writeRaw(document(model));
        const content = fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8');

        expect(
          loadReplicationProfileTemplateModel(
            findReplicationProfileTemplate(userId, code),
            'latest',
          ),
        ).to.deep.eq(model);
        expect(fs.readFileSync(replicationProfileTemplateFile({ userId, code }), 'utf8')).to.eq(
          content,
        );
      }
    });
  });

  describe('getReplicationProfileModelHash()', () => {
    it('should fingerprint the content of a model, whatever the order of its keys', () => {
      const model = { provision: { rules: [{ chain: 'forward', action: 'accept' }] }, options: {} };
      const hash = getReplicationProfileModelHash(model);

      expect(hash).to.match(/^[0-9a-f]{64}$/);
      expect(
        getReplicationProfileModelHash({
          options: {},
          provision: { rules: [{ action: 'accept', chain: 'forward' }] },
        }),
      ).to.eq(hash);
      for (const changed of [
        { ...model, provision: { rules: [{ chain: 'forward', action: 'deny' }] } },
        { ...model, provision: { rules: [] } },
        { ...model, options: { description: 'Edited' } },
        { ...model, policyStructure: model.provision },
      ]) {
        expect(getReplicationProfileModelHash(changed), JSON.stringify(changed)).not.to.eq(hash);
      }
      expect(getReplicationProfileModelHash({ list: [1, 2] })).not.to.eq(
        getReplicationProfileModelHash({ list: [2, 1] }),
      );
      expect(getReplicationProfileModelHash({ value: '1' })).not.to.eq(
        getReplicationProfileModelHash({ value: 1 }),
      );
    });
  });

  describe('removeReplicationProfileTemplate()', () => {
    it('should remove the template and accept one that is already gone', () => {
      const saved = createReplicationProfileTemplate(userId, document());

      removeReplicationProfileTemplate(saved);

      expect(findReplicationProfileTemplate(userId, code)).to.be.null;
      expect(() => removeReplicationProfileTemplate(saved)).not.to.throw();
    });

    it('should never remove a link in place of a template, nor what it leads to', () => {
      const target = createReplicationProfileTemplate(
        userId,
        document(undefined, { code: `${code}-target` }),
      );
      const file = replicationProfileTemplateFile({ userId, code });
      fs.symlinkSync(replicationProfileTemplateFile({ userId, code: `${code}-target` }), file);

      removeReplicationProfileTemplate({ ...target, path: templatePath() });

      expect(fs.existsSync(file)).to.be.false;
      expect(findReplicationProfileTemplate(userId, `${code}-target`)).to.deep.eq(target);
    });

    it('should never remove a built-in template', () => {
      const builtin: StoredReplicationProfileTemplate = findReplicationProfileTemplate(
        null,
        'default',
      );

      expect(() => removeReplicationProfileTemplate(builtin))
        .to.throw('Built-in replication profile templates cannot be removed.')
        .with.property('status', 403);
      expect(findReplicationProfileTemplate(null, 'default')).to.deep.eq(builtin);
    });
  });

  describe('removeUserReplicationProfileTemplates()', () => {
    it('should remove every template of a user, and accept a user without any', () => {
      createReplicationProfileTemplate(userId, document());
      createReplicationProfileTemplate(
        userId,
        document(undefined, { code: `${code}-2`, templateId: 1_500_001 }),
      );

      removeUserReplicationProfileTemplates(userId);

      expect(fs.existsSync(getUserReplicationProfileTemplatesDirectory(userId))).to.be.false;
      expect(listReplicationProfileTemplateOwners()).not.to.include(userId);
      expect(() => removeUserReplicationProfileTemplates(userId)).not.to.throw();
    });

    it('should remove a link in place of the directory of a user, never what it leads to', () => {
      const outside = fs.mkdtempSync(path.join(path.resolve('tests', '.tmp'), 'rp-outside-'));
      fs.writeFileSync(path.join(outside, 'keep.json'), '{}');
      fs.mkdirSync(getCustomReplicationProfileTemplatesDirectory(), { recursive: true });
      fs.symlinkSync(outside, getUserReplicationProfileTemplatesDirectory(userId));

      try {
        removeUserReplicationProfileTemplates(userId);

        expect(
          fs.lstatSync(getUserReplicationProfileTemplatesDirectory(userId), {
            throwIfNoEntry: false,
          }),
        ).to.be.undefined;
        expect(fs.readdirSync(outside)).to.deep.eq(['keep.json']);
      } finally {
        fs.rmSync(getUserReplicationProfileTemplatesDirectory(userId), { force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });
});
