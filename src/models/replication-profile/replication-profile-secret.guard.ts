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

/**
 * Guard against persisting credentials inside replication profile
 * definitions. Access credentials may only exist as transient runtime input
 * of the wizard flow: they must never be stored in the profile/preset model
 * nor in any persisted profile metadata.
 */

const SECRET_KEY_PATTERNS = [
  'password',
  'passcode',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'api_key',
  'accesskey',
  'access_key',
  'privatekey',
  'private_key',
  'sshkey',
  'ssh_key',
  'credential',
  'otp',
];

export function isSecretLikeKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return SECRET_KEY_PATTERNS.some((pattern) => normalized.includes(pattern));
}

/** The secret key patterns as words: `api_key` is api followed by key. */
const SECRET_WORDS = new Set(SECRET_KEY_PATTERNS.map((pattern) => pattern.replace(/_/g, '')));

/**
 * Whether a variable, option or key named in a script holds a secret. Unlike isSecretLikeKey(),
 * whole words count (TOKEN, api-key, privateKey, PASSWORDS), so BOOTPROTO is no OTP. A name
 * ending in FILE or PATH says where the secret is kept, which is how a script should use one.
 */
function isSecretScriptName(name: string): boolean {
  const words = name
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean);
  const isSecret = (word: string) =>
    SECRET_WORDS.has(word) || SECRET_WORDS.has(word.replace(/s$/, ''));
  if (['file', 'path'].includes(words[words.length - 1]?.replace(/s$/, ''))) return false;
  return words.some((word, index) => isSecret(word) || isSecret(word + (words[index + 1] ?? '')));
}

/**
 * Inline rule code has no JSON keys for the usual secret check to inspect. Reject common
 * literal credentials and sensitive local paths without evaluating shell code or opening files.
 * The diagnostic may name a setting, but never a matched value.
 */
export function profileScriptPortabilityError(script: string): string | null {
  if (
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(script) ||
    /:\/\/[^\s/:@]+:[^\s/@]+@/.test(script) ||
    /\bAuthorization:\s*(?:Basic|Bearer)\s+[^\s$"']+/i.test(script)
  )
    return 'contains embedded credentials that cannot be stored in a template.';

  // Shell assignments, key/value arguments and URL query parameters, JSON keys ("token":), HTTP
  // headers (X-Api-Key:) and command-line options. A colon after a plain word, as in the prose
  // "token: rotated", sets nothing. A variable or command substitution, such as
  // TOKEN="$RUNTIME_TOKEN" or TOKEN=$(cat /etc/fwcloud/token), does not carry the secret, but
  // ${TOKEN:-default} does. The value is only looked ahead at, as it can hold another setting:
  // --header "X-Api-Key: value".
  const settings =
    /(?:^|[\s;?&"'])(?:([\w-]+)(?:[ \t]*=|["'][ \t]*:|:(?<=-\w+:))|(--[\w-]+)(?=[ \t]))(?=[ \t]*["']?([^\s"';?&]+))/g;
  for (const [, key, option, value] of script.matchAll(settings)) {
    const name = key ?? option;
    if (isSecretScriptName(name) && !/^\$(?:\w|\{\w+\}|\()/.test(value)) {
      return `sets ${name} to a literal value, but credentials cannot be stored in a template.`;
    }
  }
  if (
    /(?:^|[\s"'`=<>/])\.\.\//.test(script) ||
    /\/(?:etc\/(?:shadow\b|gshadow\b|ssl\/private\/|ssh\/ssh_host_)|\.ssh\/|run\/secrets\/)/.test(
      script,
    )
  )
    return 'references an unsafe or installation-specific path.';

  return null;
}

/**
 * Returns the dotted paths of every secret-like key found inside the value,
 * scanning nested objects and arrays.
 */
export function findSecretLikePaths(value: unknown, basePath: string = ''): string[] {
  if (value === null || typeof value !== 'object') {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      findSecretLikePaths(item, basePath ? `${basePath}[${index}]` : `[${index}]`),
    );
  }

  return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
    const path = basePath ? `${basePath}.${key}` : key;
    return isSecretLikeKey(key) ? [path] : findSecretLikePaths(item, path);
  });
}

export class ProfileSecretPersistenceError extends Error {
  constructor(public readonly secretPaths: string[]) {
    super(
      `Replication profile definitions must not contain credentials or secrets. Offending fields: ${secretPaths.join(', ')}`,
    );
    Object.setPrototypeOf(this, ProfileSecretPersistenceError.prototype);
  }
}

/** Throws when the profile definition contains any secret-like field. */
export function assertProfileDefinitionHasNoSecrets(definition: unknown): void {
  const secretPaths = findSecretLikePaths(definition);

  if (secretPaths.length > 0) {
    throw new ProfileSecretPersistenceError(secretPaths);
  }
}
