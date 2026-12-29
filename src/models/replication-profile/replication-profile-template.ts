/*
    Copyright 2026 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
    https://soltecsis.com
    info@soltecsis.com


    This file is part of FWCloud (https://fwcloud.net).

    FWCloud is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    FWCloud is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/

import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app, logger } from '../../fonaments/abstract-application';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import type { ErrorPayload } from '../../fonaments/http/response-builder';
import { assertProfileDefinitionHasNoSecrets } from './replication-profile-secret.guard';
import {
  asReplicationProfileRecord,
  isReplicationProfileOwnerId,
  isReplicationProfilePositiveInteger,
  isReplicationProfileStringValue,
  REPLICATION_PROFILE_TARGET_KINDS,
  REPLICATION_PROFILE_VERSION_SLOTS,
  type ReplicationProfileTargetKind,
  type ReplicationProfileVersionSlot,
} from './replication-profile.constants';
import { REPLICATION_PROFILE_NAME_PATTERN } from './replication-profile-name';
import {
  validateReplicationProfilePayload,
  type ReplicationProfileValidationError,
} from './replication-profile-validation.service';
import type { ReplicationProfileFirewallSettings } from './replication-profile-firewall-settings';

/**
 * Replication profile templates are JSON files: no database table lists them.
 * Each file holds one template, with the metadata and model of its latest
 * version and of the previous one, so every change rewrites one file at once.
 *
 * Built-in templates are version-controlled in `replication_profiles.builtin_dir`
 * (`config/templates`). The custom templates of each user are stored in the
 * user's own directory, `<user>/`, below `replication_profiles.data_dir`
 * (`DATA/templates` by default), which backups include. A file is named after
 * the code of its template.
 *
 * A template holds no database reference, such as the id of an object it was
 * taken from: the same file serves every FWCloud. Every read, write and
 * removal of a template goes through this module.
 */

export type ReplicationProfileModel = Record<string, unknown> & {
  firewallSettings?: ReplicationProfileFirewallSettings;
};
export { REPLICATION_PROFILE_VERSION_SLOTS, type ReplicationProfileVersionSlot };

export const REPLICATION_PROFILE_TEMPLATE_FORMAT = 'fwcloud-replication-profile-template';
export const REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION = 1;
/** Built-in templates use the ids below this one, so a custom template never takes theirs. */
export const FIRST_CUSTOM_REPLICATION_PROFILE_TEMPLATE_ID = 1000;
/** The highest template id: like the other ids of FWCloud, they fit a 32-bit signed integer. */
export const MAX_REPLICATION_PROFILE_TEMPLATE_ID = 2147483647;

/** One version of a template: its deployment metadata and its model. */
export interface ReplicationProfileTemplateVersion {
  /** Internal revision, never reused within the template: a preview confirms only its version. */
  revision: number;
  name: string;
  description: string | null;
  category: string | null;
  targetKind: ReplicationProfileTargetKind;
  updatedAt: string;
  model: ReplicationProfileModel;
}

/** Content of a template file. */
export interface ReplicationProfileTemplateDocument {
  format: typeof REPLICATION_PROFILE_TEMPLATE_FORMAT;
  formatVersion: typeof REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION;
  /** Stable identity of the template, shared by both of its versions. */
  templateId: number;
  code: string;
  createdAt: string;
  versions: {
    latest: ReplicationProfileTemplateVersion;
    previous?: ReplicationProfileTemplateVersion;
  };
}

/** A template file as read from its directory. */
export interface StoredReplicationProfileTemplate {
  /** Owner of a custom template; null for a built-in one. */
  userId: number | null;
  /** The file, for messages: `default.json` or `<user>/<file>`. */
  path: string;
  document: ReplicationProfileTemplateDocument;
}

export type ReplicationProfileTemplateErrorReason =
  | 'invalid_path'
  | 'unreadable'
  | 'invalid_json'
  | 'invalid_template'
  | 'invalid_model'
  | 'unwritable';

const TEMPLATE_EXTENSION = '.json';
/**
 * Names of template files: a code without dots, or a digest. Other files, such
 * as the `<code>.latest.json` ones of former versions, are not templates.
 */
const TEMPLATE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/;
/** Marks the file names made from a digest of their code. */
const DIGEST_FILE_PREFIX = 'legacy-';
/** Codes saved before codes lost their dots remain valid stored codes. */
const STORED_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A broken template file is a server-side fault. */
export class ReplicationProfileTemplateException extends HttpException {
  constructor(
    public readonly reason: ReplicationProfileTemplateErrorReason,
    message: string,
    public readonly validationErrors: ReplicationProfileValidationError[] = [],
  ) {
    super(message, 500);
  }

  public toResponse(): ErrorPayload {
    const response = super.toResponse();

    if (this.validationErrors.length > 0) {
      response.errors = {
        template: this.validationErrors,
      };
    }

    return response;
  }
}

/** Version-controlled templates of the built-in profiles. */
export function getReplicationProfileTemplatesDirectory(): string {
  return path.resolve(app().config.get('replication_profiles').builtin_dir);
}

/** Templates of the custom profiles, one directory per owning user. */
export function getCustomReplicationProfileTemplatesDirectory(): string {
  return path.resolve(app().config.get('replication_profiles').data_dir);
}

/** Where the `<user>/` templates of one user are stored. */
export function getUserReplicationProfileTemplatesDirectory(userId: number): string {
  return path.join(getCustomReplicationProfileTemplatesDirectory(), String(userId));
}

/**
 * File name of a template, derived from its code. A code too long for a file
 * name, one with dots and one that could pass for a digest are replaced by a
 * digest of the code: the code stored in the file stays authoritative.
 */
export function replicationProfileTemplateFileName(code: string): string {
  if (!isStoredCode(code)) {
    throw new HttpException('Invalid replication profile template identity.', 422);
  }
  const base =
    code.length > 230 || code.includes('.') || code.startsWith(DIGEST_FILE_PREFIX)
      ? `${DIGEST_FILE_PREFIX}${createHash('sha256').update(code).digest('hex')}`
      : code;

  return `${base}${TEMPLATE_EXTENSION}`;
}

/** Codes are unique in their directory whatever their case, as they were in the database. */
export function isSameReplicationProfileCode(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** Every template of one directory: the built-in ones, or those of a user. Broken files are logged and left out. */
export function listReplicationProfileTemplates(
  userId: number | null,
): StoredReplicationProfileTemplate[] {
  const templates: StoredReplicationProfileTemplate[] = [];

  for (const fileName of templateFileNames(userId)) {
    const template = readListedTemplate(userId, fileName);
    if (template) templates.push(template);
  }

  return templates;
}

/**
 * The template of one directory with this code, whatever its case, or null.
 * A broken file named after the code is reported, not taken as missing.
 */
export function findReplicationProfileTemplate(
  userId: number | null,
  code: string,
): StoredReplicationProfileTemplate | null {
  if (!isStoredCode(code)) return null;
  const exactName = replicationProfileTemplateFileName(code);
  const exact = readTemplateFile(userId, exactName);
  if (exact && isSameReplicationProfileCode(exact.document.code, code)) return exact;

  const key = code.toLowerCase();
  for (const fileName of templateFileNames(userId)) {
    if (fileName === exactName) continue;
    const base = fileName.slice(0, -TEMPLATE_EXTENSION.length);
    if (base.toLowerCase() === key) {
      const template = readTemplateFile(userId, fileName);
      if (template && isSameReplicationProfileCode(template.document.code, code)) return template;
    } else if (base.startsWith(DIGEST_FILE_PREFIX)) {
      // Only reading these files tells which code they hold.
      const template = readListedTemplate(userId, fileName);
      if (template && isSameReplicationProfileCode(template.document.code, code)) return template;
    }
  }

  return null;
}

/** Users with a directory of custom templates; a link in place of one is no directory. */
export function listReplicationProfileTemplateOwners(): number[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(getCustomReplicationProfileTemplatesDirectory(), {
      withFileTypes: true,
    });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new ReplicationProfileTemplateException(
      'unreadable',
      `The templates directory could not be listed (${errorCode(error)}).`,
    );
  }

  return entries
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => ({ name, userId: Number(name) }))
    .filter(({ name, userId }) => isReplicationProfileOwnerId(userId) && String(userId) === name)
    .map(({ userId }) => userId)
    .sort((left, right) => left - right);
}

/**
 * Ids of the custom templates of every user, as their files hold them, so a
 * new template never takes one: not even the id of a file the reader refuses.
 * Only a file that cannot be read or parsed is left out, and logged.
 */
export function listCustomReplicationProfileTemplateIds(): number[] {
  const ids: number[] = [];
  const unknown = (error: unknown): void => {
    if (!(error instanceof ReplicationProfileTemplateException)) throw error;
    logger()?.warn(`${error.message} Its template id is unknown: a new template can take it.`);
  };
  for (const userId of listReplicationProfileTemplateOwners()) {
    let fileNames: string[] = [];
    try {
      fileNames = templateFileNames(userId);
    } catch (error) {
      unknown(error);
    }
    for (const fileName of fileNames) {
      try {
        const templatePath = templatePathOf(userId, fileName);
        const content = readTemplateContent(userId, fileName, templatePath);
        if (content === null) continue;
        const templateId = asReplicationProfileRecord(
          parseTemplateJson(content, templatePath),
        )?.templateId;
        if (isReplicationProfilePositiveInteger(templateId)) ids.push(templateId);
      } catch (error) {
        unknown(error);
      }
    }
  }
  return ids;
}

/**
 * Publishes a new custom template. It never replaces a file, not even one
 * that cannot be read: a taken file name is a conflict.
 */
export function createReplicationProfileTemplate(
  userId: number,
  document: ReplicationProfileTemplateDocument,
): StoredReplicationProfileTemplate {
  return writeTemplate(userId, document, 'create');
}

/** Replaces the content of a custom template in a single rename. */
export function replaceReplicationProfileTemplate(
  userId: number,
  document: ReplicationProfileTemplateDocument,
): StoredReplicationProfileTemplate {
  return writeTemplate(userId, document, 'replace');
}

/** Removes a custom template; a template already gone is not an error. */
export function removeReplicationProfileTemplate(template: StoredReplicationProfileTemplate): void {
  if (!isReplicationProfileOwnerId(template.userId)) {
    throw new HttpException('Built-in replication profile templates cannot be removed.', 403);
  }

  try {
    const directory = realUserDirectory(template.userId, template.path);
    // A link in place of the file is removed, never followed.
    if (directory) fs.rmSync(path.join(directory, path.basename(template.path)), { force: true });
  } catch (error) {
    if (error instanceof ReplicationProfileTemplateException) throw error;
    throw templateError('unwritable', template.path, `could not be removed (${errorCode(error)}).`);
  }
}

/**
 * Removes every template of a user, who is gone. A link in place of the
 * user's directory is removed, never followed.
 */
export function removeUserReplicationProfileTemplates(userId: number): void {
  const directory = getUserReplicationProfileTemplatesDirectory(ownerToChange(userId));
  try {
    const stats = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stats) return;
    if (stats.isDirectory()) realUserDirectory(userId, templatePathOf(userId, ''));
    fs.rmSync(directory, { recursive: stats.isDirectory(), force: true });
  } catch (error) {
    if (error instanceof ReplicationProfileTemplateException) throw error;
    throw new ReplicationProfileTemplateException(
      'unwritable',
      `The templates of user ${userId} could not be removed (${errorCode(error)}).`,
    );
  }
}

/** Outcome of reading a template model where a broken one must not stop the caller. */
export type ReplicationProfileTemplateRead =
  | { model: ReplicationProfileModel; error: null }
  | { model: null; error: ReplicationProfileTemplateException };

/**
 * The model of one version of a template, checked by the current validator:
 * a stored model can predate a stricter one.
 */
export function readReplicationProfileTemplateModel(
  template: StoredReplicationProfileTemplate,
  slot: ReplicationProfileVersionSlot,
): ReplicationProfileTemplateRead {
  const version = template.document.versions[slot];
  if (!version) {
    return {
      model: null,
      error: templateError(
        'invalid_template',
        template.path,
        `has no ${slot} version of replication profile ${template.document.code}.`,
      ),
    };
  }

  const validationErrors = validateReplicationProfilePayload({
    targetKind: version.targetKind,
    model: version.model,
  });
  if (validationErrors.length > 0) {
    return {
      model: null,
      error: templateError(
        'invalid_model',
        template.path,
        `of replication profile ${template.document.code} (${slot}) does not contain a valid replication profile model.`,
        validationErrors,
      ),
    };
  }

  return { model: version.model, error: null };
}

/** Like readReplicationProfileTemplateModel(), but throws the template error. */
export function loadReplicationProfileTemplateModel(
  template: StoredReplicationProfileTemplate,
  slot: ReplicationProfileVersionSlot,
): ReplicationProfileModel {
  const read = readReplicationProfileTemplateModel(template, slot);
  if (read.error) throw read.error;
  return read.model;
}

/**
 * Canonical SHA-256 fingerprint, independent of object key order. Preview
 * confirmations include the logical identity and revision alongside the model.
 */
export function getReplicationProfileModelHash(model: unknown): string {
  const canonicalJson = (value: unknown): string => {
    if (Array.isArray(value)) {
      return `[${value.map(canonicalJson).join(',')}]`;
    }
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
        .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
  };

  return createHash('sha256').update(canonicalJson(model)).digest('hex');
}

function isStoredCode(code: unknown): code is string {
  return typeof code === 'string' && code.length <= 255 && STORED_CODE_PATTERN.test(code);
}

/** The owner whose templates a read lists or opens: any other id is an invalid identity. */
function ownerToRead(userId: number): number {
  if (!isReplicationProfileOwnerId(userId)) {
    throw new HttpException('Invalid replication profile template identity.', 422);
  }
  return userId;
}

/**
 * The real directory of a user's templates, or null while there is none. It
 * is the user's own: neither a link nor reached through one, not even to the
 * directory of another user.
 */
function realUserDirectory(userId: number, templatePath: string): string | null {
  let real: string;
  try {
    real = fs.realpathSync(getUserReplicationProfileTemplatesDirectory(userId));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const expected = path.join(
    fs.realpathSync(getCustomReplicationProfileTemplatesDirectory()),
    String(userId),
  );
  if (real !== expected) {
    throw templateError('invalid_path', templatePath, 'resolves outside its templates directory.');
  }
  return real;
}

/** The directory to read the templates of an owner from, or null while there is none. */
function readableDirectory(userId: number | null, templatePath: string): string | null {
  return userId === null
    ? getReplicationProfileTemplatesDirectory()
    : realUserDirectory(ownerToRead(userId), templatePath);
}

function templatePathOf(userId: number | null, fileName: string): string {
  return userId === null ? fileName : `${userId}/${fileName}`;
}

/**
 * Template files of a directory: regular files only, without the temporary
 * files of an ongoing write.
 */
function templateFileNames(userId: number | null): string[] {
  const templatePath = templatePathOf(userId, '');
  try {
    const directory = readableDirectory(userId, templatePath);
    if (directory === null) return [];
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && TEMPLATE_FILE_NAME.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (error instanceof HttpException) throw error;
    if (error?.code === 'ENOENT') return [];
    throw new ReplicationProfileTemplateException(
      'unreadable',
      `Templates directory "${templatePath}" could not be listed (${errorCode(error)}).`,
    );
  }
}

/** The content of a template file, or null when there is no such file. A link is no template. */
function readTemplateContent(
  userId: number | null,
  fileName: string,
  templatePath: string,
): string | null {
  try {
    const directory = readableDirectory(userId, templatePath);
    if (directory === null) return null;
    // Neither a link nor a pipe that would never be written to.
    const descriptor = fs.openSync(
      path.join(directory, fileName),
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const stats = fs.fstatSync(descriptor);
      if (!stats.isFile()) {
        const reason = stats.isDirectory() ? 'EISDIR' : 'not a file';
        throw templateError('unreadable', templatePath, `could not be read (${reason}).`);
      }
      return fs.readFileSync(descriptor, 'utf8');
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (error) {
    if (error instanceof HttpException) throw error;
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'ELOOP') {
      throw templateError('invalid_path', templatePath, 'is a link, not a template file.');
    }
    throw templateError('unreadable', templatePath, `could not be read (${errorCode(error)}).`);
  }
}

/** A file found by listing its directory: when it is broken, it is logged and skipped. */
function readListedTemplate(
  userId: number | null,
  fileName: string,
): StoredReplicationProfileTemplate | null {
  try {
    return readTemplateFile(userId, fileName);
  } catch (error) {
    if (!(error instanceof ReplicationProfileTemplateException)) throw error;
    logger()?.warn(error.message);
    return null;
  }
}

/** Reads and checks a template file; null when there is no such file. */
function readTemplateFile(
  userId: number | null,
  fileName: string,
): StoredReplicationProfileTemplate | null {
  const templatePath = templatePathOf(userId, fileName);
  const content = readTemplateContent(userId, fileName, templatePath);
  if (content === null) return null;

  const document = parseTemplateDocument(
    parseTemplateJson(content, templatePath),
    userId,
    templatePath,
  );
  if (replicationProfileTemplateFileName(document.code) !== fileName) {
    throw templateError(
      'invalid_template',
      templatePath,
      `holds replication profile ${document.code}, which is not named after this file.`,
    );
  }

  return { userId, path: templatePath, document };
}

function parseTemplateJson(content: string, templatePath: string): unknown {
  try {
    return JSON.parse(content);
  } catch (error) {
    throw templateError('invalid_json', templatePath, `is not valid JSON: ${error.message}`);
  }
}

function parseTemplateDocument(
  value: unknown,
  userId: number | null,
  templatePath: string,
): ReplicationProfileTemplateDocument {
  const invalid = (detail: string) => templateError('invalid_template', templatePath, detail);
  const root = asReplicationProfileRecord(value);
  if (
    !root ||
    root.format !== REPLICATION_PROFILE_TEMPLATE_FORMAT ||
    root.formatVersion !== REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION
  ) {
    throw invalid(
      `is not a ${REPLICATION_PROFILE_TEMPLATE_FORMAT} version ${REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION} file.`,
    );
  }

  const { templateId, code, createdAt } = root;
  if (
    !isReplicationProfilePositiveInteger(templateId) ||
    templateId > MAX_REPLICATION_PROFILE_TEMPLATE_ID ||
    (userId === null && templateId >= FIRST_CUSTOM_REPLICATION_PROFILE_TEMPLATE_ID)
  ) {
    throw invalid(
      userId === null
        ? `needs a templateId below ${FIRST_CUSTOM_REPLICATION_PROFILE_TEMPLATE_ID}, as every built-in template.`
        : 'has an invalid templateId.',
    );
  }
  // Custom ids never take one of a built-in template, nor the bindings recorded with it.
  if (userId !== null && templateId < FIRST_CUSTOM_REPLICATION_PROFILE_TEMPLATE_ID) {
    throw invalid(
      `needs a templateId of at least ${FIRST_CUSTOM_REPLICATION_PROFILE_TEMPLATE_ID}, as every custom template.`,
    );
  }
  if (!isStoredCode(code)) throw invalid('has an invalid code.');
  if (!isTimestamp(createdAt)) throw invalid('has an invalid createdAt.');

  const versions = asReplicationProfileRecord(root.versions);
  if (!versions) throw invalid('has no versions.');
  const latest = parseTemplateVersion(versions.latest, 'latest', invalid);
  const previous =
    versions.previous == null
      ? undefined
      : parseTemplateVersion(versions.previous, 'previous', invalid);

  return {
    format: REPLICATION_PROFILE_TEMPLATE_FORMAT,
    formatVersion: REPLICATION_PROFILE_TEMPLATE_FORMAT_VERSION,
    templateId,
    code,
    createdAt,
    versions: previous ? { latest, previous } : { latest },
  };
}

function parseTemplateVersion(
  value: unknown,
  slot: ReplicationProfileVersionSlot,
  invalid: (detail: string) => ReplicationProfileTemplateException,
): ReplicationProfileTemplateVersion {
  const version = asReplicationProfileRecord(value);
  if (!version) throw invalid(`has no ${slot} version.`);

  const { revision, name, targetKind, updatedAt } = version;
  const description = version.description ?? null;
  const category = version.category ?? null;
  if (!isReplicationProfilePositiveInteger(revision)) {
    throw invalid(`has an invalid ${slot} revision.`);
  }
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 255 ||
    !REPLICATION_PROFILE_NAME_PATTERN.test(name)
  ) {
    throw invalid(`has an invalid ${slot} name.`);
  }
  if (!isNullableString(description)) {
    throw invalid(`has an invalid ${slot} description.`);
  }
  if (!isNullableString(category) || (category?.length ?? 0) > 255) {
    throw invalid(`has an invalid ${slot} category.`);
  }
  if (!isReplicationProfileStringValue(targetKind, REPLICATION_PROFILE_TARGET_KINDS)) {
    throw invalid(`has an invalid ${slot} targetKind.`);
  }
  if (!isTimestamp(updatedAt)) throw invalid(`has an invalid ${slot} updatedAt.`);
  const model = asReplicationProfileRecord(version.model);
  if (!model) throw invalid(`has no ${slot} model.`);

  return {
    revision,
    name,
    description,
    category,
    targetKind,
    updatedAt,
    model: removeDatabaseReferences(model) as ReplicationProfileModel,
  };
}

/**
 * A model without the ids of the database it was saved in: those of the
 * objects its references were taken from, and of the firewall or cluster it
 * was captured from. Such an id finds nothing, or another object, in any other
 * FWCloud; the name and snapshot of a reference describe its object anywhere.
 */
export function withoutDatabaseReferences<T>(model: T): T {
  return asReplicationProfileRecord(model)
    ? removeDatabaseReferences(JSON.parse(JSON.stringify(model)))
    : model;
}

/** Removes them from a model in place: one parsed for this purpose, that nothing else holds. */
function removeDatabaseReferences<T extends Record<string, unknown>>(model: T): T {
  if (Array.isArray(model.objectReferences)) {
    for (const value of model.objectReferences) {
      const reference = asReplicationProfileRecord(value);
      if (!reference) continue;
      delete reference.sourceObjectId;
      deleteIds(reference.snapshot);
    }
  }
  const sourceRef = asReplicationProfileRecord(model.sourceRef);
  if (sourceRef) delete sourceRef.id;
  return model;
}

/** Snapshots name their fields as the objects API does: every `id` is a database id. */
function deleteIds(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(deleteIds);
    return;
  }
  const record = asReplicationProfileRecord(value);
  if (!record) return;
  delete record.id;
  Object.values(record).forEach(deleteIds);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/**
 * Written aside and then linked or renamed, so a template is never read half
 * written. The service validates the models it saves: a version kept as it was
 * stored may predate a stricter validator. Secrets never reach the disk.
 */
function writeTemplate(
  userId: number,
  document: ReplicationProfileTemplateDocument,
  mode: 'create' | 'replace',
): StoredReplicationProfileTemplate {
  const fileName = replicationProfileTemplateFileName(document.code);
  const templatePath = templatePathOf(userId, fileName);
  // The document as a file stores it, with the checks a read applies.
  const stored = parseTemplateDocument(
    JSON.parse(JSON.stringify(document)),
    ownerToChange(userId),
    templatePath,
  );
  for (const version of Object.values(stored.versions)) {
    assertProfileDefinitionHasNoSecrets(version.model);
  }

  let temporaryFile: string | null = null;
  try {
    fs.mkdirSync(getUserReplicationProfileTemplatesDirectory(userId), { recursive: true });
    const directory = realUserDirectory(userId, templatePath)!;
    const file = path.join(directory, fileName);
    // Hidden and short: never listed, and within the name limit whatever the code.
    temporaryFile = path.join(directory, `.${randomUUID()}.tmp`);
    const descriptor = fs.openSync(temporaryFile, 'wx');
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify(stored, null, 2)}\n`);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    if (mode === 'create') publishNewFile(temporaryFile, file);
    else fs.renameSync(temporaryFile, file);
  } catch (error) {
    if (error instanceof ReplicationProfileTemplateException) throw error;
    if (mode === 'create' && error?.code === 'EEXIST') {
      throw new HttpException('A template file with this code already exists for this user.', 409);
    }
    throw templateError('unwritable', templatePath, `could not be written (${errorCode(error)}).`);
  } finally {
    if (temporaryFile) removeTemporaryFile(temporaryFile, templatePath);
  }

  return { userId, path: templatePath, document: stored };
}

/** Error codes of file systems without hard links. */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/**
 * Publishes a written file under a name no file has, all at once. Without
 * hard links, the owner lock every writer holds keeps the name free until the
 * rename, against every writer but an external one.
 */
function publishNewFile(temporaryFile: string, file: string): void {
  try {
    fs.linkSync(temporaryFile, file);
  } catch (error) {
    if (!NO_HARD_LINKS.has(error?.code)) throw error;
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
      throw Object.assign(new Error('file exists'), { code: 'EEXIST' });
    }
    fs.renameSync(temporaryFile, file);
  }
}

function removeTemporaryFile(temporaryFile: string, templatePath: string): void {
  try {
    fs.rmSync(temporaryFile, { force: true });
  } catch (error) {
    logger()?.warn(
      `Template "${templatePath}" left a temporary file behind (${errorCode(error)}).`,
    );
  }
}

/** The owner whose templates a change writes or removes: without one, no user manages them. */
function ownerToChange(userId: number): number {
  if (!isReplicationProfileOwnerId(userId)) {
    throw new HttpException('A user is required to manage custom replication profiles.', 403);
  }
  return userId;
}

/** Every message names the template file the same way. */
function templateError(
  reason: ReplicationProfileTemplateErrorReason,
  templatePath: string,
  detail: string,
  validationErrors: ReplicationProfileValidationError[] = [],
): ReplicationProfileTemplateException {
  return new ReplicationProfileTemplateException(
    reason,
    `Template "${templatePath}" ${detail}`,
    validationErrors,
  );
}

function errorCode(error: any): string {
  return error?.code ?? error?.message ?? 'unknown error';
}
