import { describeName, expect } from '../../../mocha/global-setup';
import {
  isBuiltinReplicationProfile,
  replicationProfileFromTemplate,
} from '../../../../src/models/replication-profile/replication-profile.model';
import type { StoredReplicationProfileTemplate } from '../../../../src/models/replication-profile/replication-profile-template';

describe(describeName('Replication Profile Model Unit Tests'), () => {
  const version = (revision: number, name: string) => ({
    revision,
    name,
    description: `${name} description`,
    category: 'Custom',
    targetKind: 'cluster' as const,
    updatedAt: `2026-0${revision}-02T00:00:00.000Z`,
    model: { replicate: {}, options: {} },
  });
  const stored = (previous = true): StoredReplicationProfileTemplate => ({
    userId: 7,
    path: '7/office.json',
    document: {
      format: 'fwcloud-replication-profile-template',
      formatVersion: 1,
      templateId: 1003,
      code: 'office',
      createdAt: '2026-01-01T00:00:00.000Z',
      versions: previous
        ? { latest: version(3, 'Office'), previous: version(2, 'Old office') }
        : { latest: version(3, 'Office') },
    },
  });

  describe('replicationProfileFromTemplate()', () => {
    it('should give both versions the identity of their template', () => {
      expect(replicationProfileFromTemplate(stored(), 'latest')).to.deep.eq({
        id: 1003,
        code: 'office',
        version: 3,
        versionSlot: 'latest',
        name: 'Office',
        description: 'Office description',
        category: 'Custom',
        targetKind: 'cluster',
        userId: 7,
        path: '7/office.json',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-03-02T00:00:00.000Z',
      });
      expect(replicationProfileFromTemplate(stored(), 'previous')).to.include({
        id: 1003,
        version: 2,
        versionSlot: 'previous',
        name: 'Old office',
        updatedAt: '2026-02-02T00:00:00.000Z',
      });
    });

    it('should return null for a version the template does not keep', () => {
      expect(replicationProfileFromTemplate(stored(false), 'previous')).to.be.null;
    });
  });

  describe('isBuiltinReplicationProfile()', () => {
    it('should tell built-in templates by their missing owner', () => {
      expect(isBuiltinReplicationProfile({ userId: null })).to.be.true;
      expect(isBuiltinReplicationProfile({ userId: 7 })).to.be.false;
    });
  });
});
