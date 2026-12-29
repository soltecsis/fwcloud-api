import * as fs from 'fs';
import * as path from 'path';
import db from '../../src/database/database-manager';
import type { SinonSandbox } from 'sinon';
import { Cluster } from '../../src/models/firewall/Cluster';
import { Firewall, FireWallOptMask } from '../../src/models/firewall/Firewall';
import { Interface } from '../../src/models/interface/Interface';
import { IPObj } from '../../src/models/ipobj/IPObj';
import { PolicyRule } from '../../src/models/policy/PolicyRule';
import {
  replicationProfileFromTemplate,
  type ReplicationProfile,
} from '../../src/models/replication-profile/replication-profile.model';
import type {
  ReplicationProfileTargetKind,
  ReplicationProfileVersionSlot,
} from '../../src/models/replication-profile/replication-profile.constants';
import {
  findReplicationProfileTemplate,
  getReplicationProfileTemplatesDirectory,
  getUserReplicationProfileTemplatesDirectory,
  listCustomReplicationProfileTemplateIds,
  listReplicationProfileTemplates,
  loadReplicationProfileTemplateModel,
  replaceReplicationProfileTemplate,
  replicationProfileTemplateFileName,
  REPLICATION_PROFILE_TEMPLATE_FORMAT,
  REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION,
  type ReplicationProfileModel,
  type ReplicationProfileTemplateDocument,
  type ReplicationProfileTemplateVersion,
  type StoredReplicationProfileTemplate,
} from '../../src/models/replication-profile/replication-profile-template';
import StringHelper from '../../src/utils/string.helper';
import { FwCloudProduct } from './fwcloud-factory';

export interface ReplicationTargetSide {
  firewall: Firewall;
  wanInterface: Interface;
  lanInterface: Interface;
  wanAddress: IPObj;
}

/** One version of a fixture template. */
export interface ReplicationProfileVersionFixture {
  /** Internal revision. */
  version?: number;
  name?: string;
  description?: string | null;
  category?: string | null;
  targetKind?: ReplicationProfileTargetKind;
  model?: ReplicationProfileModel;
}

export interface ReplicationProfileFixture extends ReplicationProfileVersionFixture {
  code: string;
  /** Owner of a custom template; the seeded administrator when not given. */
  userId?: number | null;
  /** A built-in template, without an owner. */
  isBuiltin?: boolean;
  templateId?: number;
  /** A previous version, besides the latest one the other fields describe. */
  previous?: ReplicationProfileVersionFixture;
}

/** Who can see a template: its owner, or every user for a built-in one. */
export interface ReplicationProfileTemplateOwner {
  userId: number | null;
  code: string;
}

/** An owner and code, and the version of a profile when it is one. */
type ReplicationProfileVersionOwner = ReplicationProfileTemplateOwner & {
  versionSlot?: ReplicationProfileVersionSlot;
};

/** The seeded administrator owns the custom fixtures that are not given an owner. */
const DEFAULT_FIXTURE_OWNER_ID = 1;
const FIXTURE_TIMESTAMP = '2026-01-01T00:00:00.000Z';

/** The file of a template, built-in or custom. */
export function replicationProfileTemplateFile({
  userId,
  code,
}: ReplicationProfileTemplateOwner): string {
  const directory =
    userId === null
      ? getReplicationProfileTemplatesDirectory()
      : getUserReplicationProfileTemplatesDirectory(userId);
  return path.join(directory, replicationProfileTemplateFileName(code));
}

/**
 * Writes the template of a fixture and returns its latest version. Built-in
 * fixtures go to the built-in templates directory of the tests, never to the
 * version-controlled config/templates.
 */
export async function makeReplicationProfileFixture({
  code,
  userId = DEFAULT_FIXTURE_OWNER_ID,
  isBuiltin = false,
  templateId,
  previous,
  ...latest
}: ReplicationProfileFixture): Promise<ReplicationProfile> {
  const owner = isBuiltin ? null : userId;
  const document: ReplicationProfileTemplateDocument = {
    format: REPLICATION_PROFILE_TEMPLATE_FORMAT,
    formatVersion: REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION,
    templateId: templateId ?? nextFixtureTemplateId(owner),
    code,
    createdAt: FIXTURE_TIMESTAMP,
    versions: previous
      ? { latest: fixtureVersion(latest, 2), previous: fixtureVersion(previous, 1) }
      : { latest: fixtureVersion(latest, 1) },
  };

  if (owner === null) {
    writeRawReplicationProfileTemplate({ userId: null, code }, JSON.stringify(document, null, 2));
    return replicationProfileFromTemplate(findReplicationProfileTemplate(null, code)!, 'latest');
  }
  return replicationProfileFromTemplate(
    replaceReplicationProfileTemplate(owner, document),
    'latest',
  );
}

function fixtureVersion(
  {
    version,
    name = 'Test replication profile',
    description = null,
    category = null,
    targetKind = 'firewall',
    model = { replicate: {}, options: {} },
  }: ReplicationProfileVersionFixture,
  defaultRevision: number,
): ReplicationProfileTemplateVersion {
  return {
    revision: version ?? defaultRevision,
    name,
    description,
    category,
    targetKind,
    updatedAt: FIXTURE_TIMESTAMP,
    model,
  };
}

/** Above every template id in use. */
function nextFixtureTemplateId(userId: number | null): number {
  if (userId === null) {
    return (
      listReplicationProfileTemplates(null).reduce(
        (highest, { document }) => Math.max(highest, document.templateId),
        1,
      ) + 1
    );
  }
  return (
    listCustomReplicationProfileTemplateIds().reduce((highest, id) => Math.max(highest, id), 999) +
    1
  );
}

/**
 * Makes every new query runner find taken the lock under which template ids
 * are allocated, as while another save holds it.
 */
export function holdReplicationProfileIdLock(sandbox: SinonSandbox): void {
  const source = db.getSource();
  const createRunner = source.createQueryRunner.bind(source);
  sandbox.stub(source, 'createQueryRunner').callsFake((...args) => {
    const runner = createRunner(...args);
    const query = runner.query.bind(runner);
    sandbox
      .stub(runner, 'query')
      .callsFake((sql: string, parameters?: unknown[]) =>
        sql.includes('GET_LOCK') && parameters?.[0] === 'rp:template-ids'
          ? Promise.resolve([{ acquired: 0 }])
          : query(sql, parameters),
      );
    return runner;
  });
}

/** The stored template of a code, as the API finds it. */
export function storedReplicationProfile(
  owner: ReplicationProfileTemplateOwner,
): StoredReplicationProfileTemplate {
  const stored = findReplicationProfileTemplate(owner.userId, owner.code);
  if (!stored) throw new Error(`No template ${owner.code} of ${owner.userId ?? 'built-in'}.`);
  return stored;
}

/** One version of a stored template, as the API returns it: that of a profile by default. */
export function storedReplicationProfileVersion(
  owner: ReplicationProfileVersionOwner,
  slot: ReplicationProfileVersionSlot = owner.versionSlot ?? 'latest',
): ReplicationProfile | null {
  return replicationProfileFromTemplate(storedReplicationProfile(owner), slot);
}

/** The model stored for a version, as saved and as loosely typed as JSON, without the loader checks. */
export function storedReplicationProfileModel(
  owner: ReplicationProfileVersionOwner,
  slot: ReplicationProfileVersionSlot = owner.versionSlot ?? 'latest',
): any {
  const version = storedReplicationProfile(owner).document.versions[slot];
  if (!version) throw new Error(`Template ${owner.code} has no ${slot} version.`);
  return version.model;
}

/** Codes of the templates of a user, or of the built-in ones. */
export function storedReplicationProfileCodes(userId: number | null): string[] {
  return listReplicationProfileTemplates(userId).map(({ document }) => document.code);
}

/** The model of a version, checked as the API loads it. */
export function loadStoredReplicationProfileModel(
  owner: ReplicationProfileVersionOwner,
  slot: ReplicationProfileVersionSlot = owner.versionSlot ?? 'latest',
): ReplicationProfileModel {
  return loadReplicationProfileTemplateModel(storedReplicationProfile(owner), slot);
}

/** Replaces the model of one version of a custom template, keeping the rest of it. */
export function writeStoredReplicationProfileModel(
  owner: ReplicationProfileVersionOwner,
  model: unknown,
  slot: ReplicationProfileVersionSlot = owner.versionSlot ?? 'latest',
): void {
  const { userId, document } = storedReplicationProfile(owner);
  const version = document.versions[slot];
  if (!version || userId === null) throw new Error(`Template ${owner.code} cannot be written.`);
  replaceReplicationProfileTemplate(userId, {
    ...document,
    versions: { ...document.versions, [slot]: { ...version, model } },
  });
}

/** Rewrites the model of one version as an edit by hand would, without the store's checks. */
export function writeRawReplicationProfileModel(
  owner: ReplicationProfileVersionOwner,
  model: unknown,
  slot: ReplicationProfileVersionSlot = owner.versionSlot ?? 'latest',
): void {
  const { document } = storedReplicationProfile(owner);
  const version = document.versions[slot];
  if (!version) throw new Error(`Template ${owner.code} has no ${slot} version.`);
  writeRawReplicationProfileTemplate(
    owner,
    JSON.stringify({
      ...document,
      versions: { ...document.versions, [slot]: { ...version, model } },
    }),
  );
}

/** Removes one template file. */
export function removeReplicationProfileFixture(owner: ReplicationProfileTemplateOwner): void {
  fs.rmSync(replicationProfileTemplateFile(owner), { force: true });
}

/** Whether the template exists and, for a given slot, has that version. */
export function templateExists(owner: ReplicationProfileVersionOwner): boolean {
  const stored = findReplicationProfileTemplate(owner.userId, owner.code);
  return !!stored && (!owner.versionSlot || !!stored.document.versions[owner.versionSlot]);
}

/** Puts raw content where a template is expected, skipping the writer checks. */
export function writeRawReplicationProfileTemplate(
  owner: ReplicationProfileTemplateOwner,
  content: string,
): void {
  const file = replicationProfileTemplateFile(owner);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** The version-controlled built-in templates, which global-setup copies for the tests. */
export const SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY = path.resolve('config', 'templates');

/**
 * Removes the templates of a user, or the built-in fixtures, unless `keep`
 * tells otherwise. Shipped built-in templates stay.
 */
export function removeReplicationProfileFixtures(
  userId: number | null,
  keep: (code: string) => boolean = () => false,
): void {
  for (const { document } of listReplicationProfileTemplates(userId)) {
    const file = replicationProfileTemplateFile({ userId, code: document.code });
    const shipped = path.join(SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY, path.basename(file));
    if (keep(document.code) || (userId === null && fs.existsSync(shipped))) continue;
    fs.rmSync(file, { force: true });
  }
}

/** A version-controlled template exactly as shipped, read without the loader checks. */
export function readShippedReplicationProfileTemplate(
  code: string = 'default',
): ReplicationProfileTemplateDocument {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        SHIPPED_REPLICATION_PROFILE_TEMPLATES_DIRECTORY,
        replicationProfileTemplateFileName(code),
      ),
      'utf8',
    ),
  );
}

export function makeCustomReplicationProfilePayload(
  codePrefix: string = '',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name: `${codePrefix}Basic LAN-WAN profile`,
    description: 'Creates WAN/LAN interfaces and allows LAN to WAN traffic.',
    targetKind: 'firewall',
    category: 'Custom',
    model: {
      compatibility: {
        target_kinds: ['firewall'],
      },
      uiDefaults: {
        targetKind: 'firewall',
        connectionType: 'agent',
      },
      provision: {
        interfaces: [
          { name: 'WAN', role: 'wan' },
          { name: 'LAN', role: 'lan' },
        ],
        rules: [
          {
            chain: 'forward',
            action: 'accept',
            inRole: 'lan',
            outRole: 'wan',
            service: {
              protocol: 'tcp',
              port: 80,
            },
            comment: 'Allow LAN to WAN HTTP',
          },
        ],
      },
    },
    ...overrides,
  };
}

/**
 * Creates a standalone firewall inside the product FWCloud with wan/lan
 * interfaces, an optional wan interface address and the generated default
 * policy, ready to act as a policy replication target.
 */
export async function makeReplicationTargetFirewall(
  fwc: FwCloudProduct,
  withWanAddress: boolean = true,
): Promise<ReplicationTargetSide> {
  const manager = db.getSource().manager;

  const firewall = await manager.getRepository(Firewall).save({
    name: StringHelper.randomize(10),
    fwCloudId: fwc.fwcloud.id,
  });

  const wanInterface = await manager.getRepository(Interface).save({
    name: 'ens18',
    type: '10',
    interface_type: '10',
    firewallId: firewall.id,
  });

  const lanInterface = await manager.getRepository(Interface).save({
    name: 'ens19',
    type: '10',
    interface_type: '10',
    firewallId: firewall.id,
  });

  let wanAddress: IPObj = null;
  if (withWanAddress) {
    wanAddress = await manager.getRepository(IPObj).save({
      name: 'tgt-wan-addr',
      address: '203.0.113.10',
      ipObjTypeId: 5,
      ip_version: 4,
      interfaceId: wanInterface.id,
      fwCloudId: fwc.fwcloud.id,
    });
  }

  await PolicyRule.insertDefaultPolicy(firewall.id, null, FireWallOptMask.STATEFUL);

  return { firewall, wanInterface, lanInterface, wanAddress };
}

/** A firewall, or a cluster of a master and a backup node, that a template is captured from or applied to. */
export interface ReplicationSide {
  /** The firewall, or the cluster. */
  id: number;
  /** The firewall holding the policy: the cluster master for a cluster. */
  master: Firewall;
  backup?: Firewall;
}

/** Without any policy: `<name>-a` (the master) and, for a cluster, `<name>-cluster` and `<name>-b`. */
export async function makeReplicationSide(
  fwCloudId: number,
  kind: 'firewall' | 'cluster',
  name: string,
): Promise<ReplicationSide> {
  const manager = db.getSource().manager;
  const cluster =
    kind === 'cluster'
      ? await manager.getRepository(Cluster).save({ name: `${name}-cluster`, fwCloudId })
      : undefined;
  const master = await manager.getRepository(Firewall).save({
    name: `${name}-a`,
    fwCloudId,
    ...(cluster ? { clusterId: cluster.id, fwmaster: 1 } : {}),
  });
  const backup = cluster
    ? await manager
        .getRepository(Firewall)
        .save({ name: `${name}-b`, fwCloudId, clusterId: cluster.id, fwmaster: 0 })
    : undefined;
  return { id: cluster?.id ?? master.id, master, backup };
}
