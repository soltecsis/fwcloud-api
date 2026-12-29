import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import type { ReplicationProfile } from '../../../../src/models/replication-profile/replication-profile.model';
import {
  ProfileSecretPersistenceError,
  assertProfileDefinitionHasNoSecrets,
  findSecretLikePaths,
  isSecretLikeKey,
} from '../../../../src/models/replication-profile/replication-profile-secret.guard';
import { ReplicationProfileTemplateException } from '../../../../src/models/replication-profile/replication-profile-template';
import { expectThrownAs } from '../../../utils/assertions';
import {
  loadStoredReplicationProfileModel,
  makeReplicationProfileFixture,
  removeReplicationProfileFixture,
  replicationProfileTemplateFile,
  SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY,
  templateExists,
  writeRawReplicationProfileModel,
  writeStoredReplicationProfileModel,
} from '../../../utils/replication-profile-fixtures';
import * as fs from 'fs';
import * as path from 'path';

describe(describeName('Replication Profile Secret Guard Unit Tests'), () => {
  before(async () => {
    testSuite.app;
    await testSuite.resetDatabaseData();
  });

  describe('isSecretLikeKey()', () => {
    it('should detect the forbidden persisted field names', () => {
      for (const key of ['password', 'token', 'apiKey', 'privateKey', 'sshKey', 'secret']) {
        expect(isSecretLikeKey(key), key).to.be.true;
      }
    });

    it('should detect case and separator variants', () => {
      for (const key of ['PASSWORD', 'api_key', 'Access_Key', 'clientSecret', 'ssh_key', 'OTP']) {
        expect(isSecretLikeKey(key), key).to.be.true;
      }
    });

    it('should not flag regular profile definition keys', () => {
      for (const key of ['name', 'interfaces', 'policyRules', 'overwriteExisting', 'targetKind']) {
        expect(isSecretLikeKey(key), key).to.be.false;
      }
    });
  });

  describe('findSecretLikePaths()', () => {
    it('should find secret-like keys nested in objects and arrays', () => {
      const paths = findSecretLikePaths({
        replicate: { firewall: { interfaces: true } },
        options: { credentials: { user: 'x' } },
        hosts: [{ name: 'fw1', sshKey: '---' }],
      });

      expect(paths).to.have.members(['options.credentials', 'hosts[0].sshKey']);
    });

    it('should return an empty list for plain values and clean definitions', () => {
      expect(findSecretLikePaths(null)).to.deep.eq([]);
      expect(findSecretLikePaths('password')).to.deep.eq([]);
      expect(findSecretLikePaths({ replicate: {}, options: {} })).to.deep.eq([]);
    });
  });

  describe('assertProfileDefinitionHasNoSecrets()', () => {
    it('should throw a readable error listing the offending fields', () => {
      expect(() =>
        assertProfileDefinitionHasNoSecrets({ options: { password: 'x', apiKey: 'y' } }),
      ).to.throw(
        ProfileSecretPersistenceError,
        /must not contain credentials or secrets.*options\.password.*options\.apiKey/,
      );
    });
  });

  describe('shipped definitions', () => {
    it('should not contain secret-like fields in the shipped templates', () => {
      const templates = fs
        .readdirSync(SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY)
        .filter((fileName) => fileName.endsWith('.json'));

      expect(templates).to.include('default.json');
      for (const fileName of templates) {
        const file = path.join(SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY, fileName);
        expect(findSecretLikePaths(JSON.parse(fs.readFileSync(file, 'utf8'))), fileName).to.deep.eq(
          [],
        );
      }
    });
  });

  describe('profile templates', () => {
    let code: string;

    const makeProfile = (model: Record<string, unknown>): Promise<ReplicationProfile> =>
      makeReplicationProfileFixture({ code, name: 'Secret guard test profile', model });

    beforeEach(() => {
      code = `secret-guard-${Date.now()}-${Math.round(Math.random() * 100000)}`;
    });

    afterEach(() => {
      removeReplicationProfileFixture({ userId: 1, code });
    });

    it('should reject writing a template whose definition contains secrets', async () => {
      await expect(makeProfile({ options: { password: 'super-secret' } })).to.be.rejectedWith(
        ProfileSecretPersistenceError,
      );
      expect(templateExists({ userId: 1, code })).to.be.false;
    });

    it('should reject overwriting a template with secret-like fields', async () => {
      const profile = await makeProfile({ replicate: {}, options: {} });

      expect(() =>
        writeStoredReplicationProfileModel(profile, {
          options: { sshKey: '-----BEGIN OPENSSH PRIVATE KEY-----' },
        }),
      ).to.throw(ProfileSecretPersistenceError);

      const template = fs.readFileSync(replicationProfileTemplateFile(profile), 'utf8');
      expect(template).not.to.contain('OPENSSH PRIVATE KEY');
      expect(loadStoredReplicationProfileModel(profile)).to.deep.eq({ replicate: {}, options: {} });
    });

    it('should keep accepting clean profile definitions', async () => {
      const profile = await makeProfile({
        replicate: { firewall: { policyRules: true } },
        options: {},
      });

      expect(profile.id).to.be.a('number');
      expect(loadStoredReplicationProfileModel(profile)).to.deep.eq({
        replicate: { firewall: { policyRules: true } },
        options: {},
      });
    });

    it('should reject loading a template edited to contain secrets', async () => {
      const profile = await makeProfile({ replicate: {}, options: {} });
      writeRawReplicationProfileModel(profile, { replicate: {}, options: { apiKey: 'leaked' } });

      const error = expectThrownAs(
        () => loadStoredReplicationProfileModel(profile),
        ReplicationProfileTemplateException,
      );
      expect(error.reason).to.be.eq('invalid_model');
    });
  });
});
