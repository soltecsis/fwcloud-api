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

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { app } from '../fonaments/abstract-application';
import { FwCloudError } from '../fonaments/exceptions/error';
import { FireWallOptMask } from '../models/firewall/Firewall';
import {
  ProgressErrorPayload,
  ProgressInfoPayload,
  ProgressNoticePayload,
} from '../sockets/messages/socket-message';
import sshTools from '../utils/ssh';
import {
  CCDHash,
  Communication,
  CrowdSecAlertsQuery,
  CrowdSecCollectionAcquisition,
  CrowdSecCollectionAcquisitionParserSelection,
  CrowdSecCollectionAcquisitionUpdate,
  CrowdSecConsoleEnrollment,
  CrowdSecDecisionsQuery,
  CrowdSecBouncers,
  CrowdSecFirewallBackend,
  CrowdSecFirewallBouncerStatisticsSamples,
  CrowdSecFirewallBouncerStatisticsSamplingConfig,
  CrowdSecLapiConnectivityCheck,
  CrowdSecMachineActivation,
  CrowdSecMachineCredentials,
  CrowdSecMachineInstall,
  CrowdSecLapiMachines,
  CrowdSecMachineReauthentication,
  CrowdSecTransitionActivation,
  CrowdSecTransitionPrepare,
  CurrentPolicyComparison,
  FwcAgentInfo,
  OpenVPNHistoryRecord,
  OpenVPNStatusSamplingAgentState,
  PluginInstallOptions,
  PolicyInstallationBackup,
  PolicyInstallationError,
  PolicyScriptComparison,
  PolicyScriptContent,
  PolicyScriptHistoryEntry,
  TEMPORARY_POLICY_SCRIPT_NAME,
} from './communication';
const config = require('../config/config');
const fwcError = require('../utils/error_table');

type SSHConnectionData = {
  host: string;
  port: number;
  username: string;
  password: string;
  options: any;
};

const OPENVPN_2FA_CHECK_SCRIPT_NAME = 'check_2fa.sh';
const OPENVPN_2FA_REMOTE_SCRIPT_DIR = '/etc/openvpn/bin';
const OPENVPN_2FA_REMOTE_SCRIPT_PATH = `${OPENVPN_2FA_REMOTE_SCRIPT_DIR}/${OPENVPN_2FA_CHECK_SCRIPT_NAME}`;

const OPENVPN_2FA_ENABLE_COMMAND = `
if [ -r /etc/os-release ]; then
  . /etc/os-release
fi

case "$ID $ID_LIKE" in
  *rhel*|*centos*|*rocky*|*fedora*)
    yum install -y epel-release
    yum install -y oathtool
    ;;
  *)
    apt-get install -y oathtool
    ;;
esac

mkdir -p /etc/openvpn
mkdir -p /etc/openvpn/bin
mkdir -p /etc/openvpn/google-authenticator
chmod 755 /etc/openvpn/bin
chmod 755 /etc/openvpn/google-authenticator
`.trim();

const OPENVPN_2FA_DISABLE_COMMAND = `
rm -f ${OPENVPN_2FA_REMOTE_SCRIPT_PATH}
rmdir /etc/openvpn/bin 2>/dev/null || true
rm -rf /etc/openvpn/google-authenticator

if [ -r /etc/os-release ]; then
  . /etc/os-release
fi

case "$ID $ID_LIKE" in
  *rhel*|*centos*|*rocky*|*fedora*)
    yum remove -y oathtool
    ;;
  *)
    apt-get remove -y oathtool
    ;;
esac
`.trim();

const getOpenVPN2FADisableCommand = (serverCN?: string): string => {
  if (!serverCN) {
    return OPENVPN_2FA_DISABLE_COMMAND;
  }

  const escapedServerCN = serverCN.replace(/'/g, `'\\''`);
  return `
rm -rf '/etc/openvpn/google-authenticator/${escapedServerCN}'
rmdir /etc/openvpn/google-authenticator 2>/dev/null || true
`.trim();
};

const getOpenVPN2FACheckScriptPath = (): string => {
  const candidatePaths = [
    path.join(app().path, 'dist', 'src', 'config', 'openvpn', OPENVPN_2FA_CHECK_SCRIPT_NAME),
    path.join(app().path, 'src', 'config', 'openvpn', OPENVPN_2FA_CHECK_SCRIPT_NAME),
  ];

  for (const candidatePath of candidatePaths) {
    if (fs.existsSync(candidatePath)) {
      return candidatePath;
    }
  }

  throw new Error(`OpenVPN 2FA check script not found: ${candidatePaths.join(', ')}`);
};

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const backupPathOutputMarker = '__FWCLOUD_BACKUP_PATH__=';
const policyScriptOutputMarker = '__FWCLOUD_POLICY_SCRIPT__=';
const policyScriptCleanupMarker = '__FWCLOUD_POLICY_CLEANUP__=';
const policyScriptBackupName = /^fwcloud-\d{14}\.sh$/;
export const buildPolicyScriptCleanupCommand = (
  directories: string[],
  scriptName: string,
  cutoff: string,
): string =>
  `
LC_ALL=C
export LC_ALL
deleted=0
for directory in ${directories.map(shellQuote).join(' ')}; do
  [ -e "$directory" ] || continue
  [ -d "$directory" ] && [ -r "$directory" ] && [ -x "$directory" ] || exit 1
  checked_directory="$directory"
  while [ "$checked_directory" != / ]; do
    [ ! -L "$checked_directory" ] || exit 1
    checked_directory="$(dirname "$checked_directory")"
  done
  for file in "$directory"/fwcloud-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9].sh; do
    [ "$file" != "$directory"/${shellQuote(scriptName)} ] || continue
    [ ! -L "$file" ] && [ -f "$file" ] || continue
    name="\${file##*/}"
    timestamp="\${name#fwcloud-}"
    timestamp="\${timestamp%.sh}"
    year="\${timestamp%??????????}"
    rest="\${timestamp#????}"
    month="\${rest%????????}"
    rest="\${rest#??}"
    day="\${rest%??????}"
    rest="\${rest#??}"
    hour="\${rest%????}"
    rest="\${rest#??}"
    minute="\${rest%??}"
    second="\${rest#??}"
    year=$((1$year - 10000))
    month=$((1$month - 100))
    day=$((1$day - 100))
    hour=$((1$hour - 100))
    minute=$((1$minute - 100))
    second=$((1$second - 100))
    [ "$month" -ge 1 ] && [ "$month" -le 12 ] || continue
    [ "$hour" -le 23 ] && [ "$minute" -le 59 ] && [ "$second" -le 60 ] || continue
    case "$month" in
      4|6|9|11) max_day=30 ;;
      2)
        max_day=28
        if [ $((year % 4)) -eq 0 ] && { [ $((year % 100)) -ne 0 ] || [ $((year % 400)) -eq 0 ]; }; then
          max_day=29
        fi ;;
      *) max_day=31 ;;
    esac
    [ "$day" -ge 1 ] && [ "$day" -le "$max_day" ] || continue
    [ "$timestamp" \\< ${shellQuote(cutoff)} ] || continue
    if rm -- "$file" </dev/null 2>/dev/null; then deleted=$((deleted + 1)); fi
  done
done
printf '${policyScriptCleanupMarker}%s\\n' "$deleted"
`.trim();
export const validatePolicyScriptDates = `
has_policy_script_dates() {
  [ ! -L "$1" ] || return 1
  [ -f "$1" ] || return 1
  policy_dir="$(dirname "$1")"
  while [ "$policy_dir" != / ]; do
    [ ! -L "$policy_dir" ] || return 1
    policy_dir="$(dirname "$policy_dir")"
  done
  header="$(head -n 25 "$1")" || return 1
  compilation_date="$(printf '%s\\n' "$header" | sed -n 's/^FWCLOUD_COMPILATION_DATE="\\(.*\\)"$/\\1/p' | head -n 1)"
  installation_date="$(printf '%s\\n' "$header" | sed -n 's/^FWCLOUD_INSTALLATION_DATE="\\(.*\\)"$/\\1/p' | head -n 1)"
  [ -n "$compilation_date" ] && [ -n "$installation_date" ]
}
`.trim();

export class SSHCommunication extends Communication<SSHConnectionData> {
  private async policyPhase<T>(
    phase: string,
    events: EventEmitter,
    action: (phaseEvents: EventEmitter) => Promise<T>,
    forwardOutput = true,
  ): Promise<T> {
    const phaseId = uuidv4();
    const phaseEvents = new EventEmitter();
    if (forwardOutput) {
      phaseEvents.on('message', (message) =>
        events.emit('message', Object.assign(message, { phase_id: phaseId, phase })),
      );
    }
    phaseEvents.on('policy_stream_unconfirmed', () => events.emit('policy_stream_unconfirmed'));
    events.emit('policy_phase_start', { phase_id: phaseId, phase });
    try {
      const result = await action(phaseEvents);
      events.emit('policy_phase_end', { phase_id: phaseId, phase, status: 'success' });
      return result;
    } catch (error) {
      events.emit('policy_phase_end', { phase_id: phaseId, phase, status: 'failed' });
      throw error;
    }
  }

  getOpenVPNHistoryFile(filepath: string): Promise<OpenVPNHistoryRecord[]> {
    throw new Error('Method not implemented.');
  }

  syncOpenVPNStatusSampling(): Promise<void> {
    throw new Error('Method not implemented.');
  }

  getOpenVPNStatusSamplingState(): Promise<OpenVPNStatusSamplingAgentState> {
    throw new Error('Method not implemented.');
  }

  async installFirewallPolicy(
    scriptPath: string,
    eventEmitter: EventEmitter = new EventEmitter(),
    _crowdSecBackend?: CrowdSecFirewallBackend,
  ): Promise<string> {
    await this.installPolicy(scriptPath, eventEmitter);
    return 'DONE';
  }

  async installCoordinatedFirewallPolicy(
    scriptPath: string,
    backupName: string,
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<PolicyInstallationBackup | null> {
    if (!/^fwcloud-[0-9]{14}\.sh$/.test(backupName)) {
      throw new Error('Invalid policy backup name');
    }
    return this.installPolicy(scriptPath, eventEmitter, backupName);
  }

  private async installPolicy(
    scriptPath: string,
    eventEmitter: EventEmitter,
    backupName?: string,
  ): Promise<PolicyInstallationBackup | null> {
    let backupPath = '';
    let installedScriptPath = '';
    let shDebug = '';
    let sudo = '';
    let failedAction = 'installation';
    let backupChecked = false;

    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const scriptName = config.get('policy').script_name;
      const uploadedScriptPath = `./${scriptName}`;
      const standardScriptPath = `/etc/fwcloud/${scriptName}`;
      const edgeOSScriptPath = `/config/scripts/post-config.d/${scriptName}`;
      eventEmitter.emit(
        'message',
        new ProgressInfoPayload(`Uploading firewall script (${this.connectionData.host})`),
      );
      await sshTools.uploadFile(this.connectionData, scriptPath, scriptName);

      // Enable sh debug if it is selected in firewalls/cluster options.
      shDebug = this.connectionData.options & FireWallOptMask.DEBUG ? '-x' : '';

      sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      eventEmitter.emit('message', new ProgressInfoPayload('Checking previous firewall script'));
      const backupCommand = `
if [ -f ${shellQuote(standardScriptPath)} ]; then
  installed_script_path=${shellQuote(standardScriptPath)}
elif [ -f ${shellQuote(edgeOSScriptPath)} ]; then
  installed_script_path=${shellQuote(edgeOSScriptPath)}
else
  exit 0
fi
backup_path="$(dirname "$installed_script_path")/${backupName ?? 'fwcloud-$(date +%Y%m%d%H%M%S).sh'}"
[ ! -e "$backup_path" ] && [ ! -L "$backup_path" ] || exit 1
mv "$installed_script_path" "$backup_path" || exit 1
printf '${backupPathOutputMarker}%s\\n' "$backup_path"
`.trim();
      const backupOutput = (
        await this.policyPhase(
          'backup',
          eventEmitter,
          (phaseEvents) =>
            sshTools.runCommand(
              this.connectionData,
              `${sudo} sh -c ${shellQuote(backupCommand)}`,
              phaseEvents,
            ),
          false,
        )
      ).trim();
      const backupPathLine = backupOutput
        .split(/\r?\n/)
        .find((line) => line.includes(backupPathOutputMarker));
      backupPath = backupPathLine
        ? backupPathLine.slice(
            backupPathLine.indexOf(backupPathOutputMarker) + backupPathOutputMarker.length,
          )
        : '';
      backupChecked = true;
      if (backupPath) {
        installedScriptPath = path.posix.join(path.posix.dirname(backupPath), scriptName);
        eventEmitter.emit('message', new ProgressInfoPayload('Previous firewall script backed up'));
      }

      eventEmitter.emit('message', new ProgressInfoPayload('Installing firewall script'));
      await this.policyPhase(
        'install',
        eventEmitter,
        (phaseEvents) =>
          sshTools.runCommand(
            this.connectionData,
            `${sudo} sh ${shDebug} ${shellQuote(uploadedScriptPath)} install`,
            phaseEvents,
          ),
        false,
      );

      eventEmitter.emit('message', new ProgressInfoPayload('Loading firewall policy'));
      failedAction = 'loading';
      const cmd = `${sudo} sh ${shDebug} -c ${shellQuote(`if [ -f ${shellQuote(standardScriptPath)} ]; then
  sh ${shDebug} ${shellQuote(standardScriptPath)} start
else
  sh ${shDebug} ${shellQuote(edgeOSScriptPath)} start
fi`)}`;
      await this.policyPhase('start', eventEmitter, (phaseEvents) =>
        sshTools.runCommand(this.connectionData, cmd, phaseEvents),
      );

      return backupPath
        ? { backupName: path.posix.basename(backupPath), scriptPath: installedScriptPath }
        : null;
    } catch (error) {
      if (backupPath) {
        try {
          eventEmitter.emit(
            'message',
            new ProgressErrorPayload(
              `Firewall policy ${failedAction} failed. Restoring previous firewall script`,
            ),
          );
          await new Promise<void>((resolve) => setTimeout(resolve, 1000));
          const restoreCommand = [
            `rm -f ${shellQuote(`./${config.get('policy').script_name}`)} ${shellQuote(installedScriptPath)}`,
            `mv ${shellQuote(backupPath)} ${shellQuote(installedScriptPath)}`,
          ].join('\n');
          await this.policyPhase(
            'restore',
            eventEmitter,
            (phaseEvents) =>
              sshTools.runCommand(
                this.connectionData,
                `${sudo} sh -c ${shellQuote(restoreCommand)}`,
                phaseEvents,
              ),
            false,
          );
          eventEmitter.emit(
            'message',
            new ProgressInfoPayload('Restoring previous firewall policy'),
          );
          await this.policyPhase('restore_start', eventEmitter, (phaseEvents) =>
            sshTools.runCommand(
              this.connectionData,
              `${sudo} sh ${shDebug} ${shellQuote(installedScriptPath)} start`,
              phaseEvents,
            ),
          );
          eventEmitter.emit('message', new ProgressInfoPayload('Previous policy restored'));
        } catch (recoveryError) {
          throw new PolicyInstallationError(
            `Firewall policy installation failed and the previous policy could not be restored: ${recoveryError.message}`,
            'failed',
            recoveryError,
          );
        }
      }
      if (backupName || backupChecked) {
        throw new PolicyInstallationError(
          error.message,
          backupPath ? 'restored' : backupChecked ? 'unavailable' : 'unknown',
          error,
        );
      }
      this.handleRequestException(error, eventEmitter);
    }
  }

  async recoverFirewallPolicy(
    backup: PolicyInstallationBackup,
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    if (!app().config.get('firewall_communication.ssh_enable'))
      throw fwcError.SSH_COMMUNICATION_DISABLE;
    if (
      !/^fwcloud-[0-9]{14}\.sh$/.test(backup.backupName) ||
      !this.getPolicyScriptInstallationDirectories().includes(
        path.posix.dirname(backup.scriptPath),
      ) ||
      path.posix.basename(backup.scriptPath) !== config.get('policy').script_name
    ) {
      throw new Error('Invalid policy backup');
    }
    const backupPath = path.posix.join(path.posix.dirname(backup.scriptPath), backup.backupName);
    const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
    const debug = this.connectionData.options & FireWallOptMask.DEBUG ? '-x' : '';
    const command = `[ -f ${shellQuote(backupPath)} ] && [ ! -L ${shellQuote(backupPath)} ] || exit 1\nmv -f ${shellQuote(backupPath)} ${shellQuote(backup.scriptPath)}`;
    await this.policyPhase(
      'restore',
      eventEmitter,
      (phaseEvents) =>
        sshTools.runCommand(
          this.connectionData,
          `${sudo} sh -c ${shellQuote(command)}`,
          phaseEvents,
        ),
      false,
    );
    eventEmitter.emit('message', new ProgressInfoPayload('Restoring previous firewall policy'));
    await this.policyPhase('restore_start', eventEmitter, (phaseEvents) =>
      sshTools.runCommand(
        this.connectionData,
        `${sudo} sh ${debug} ${shellQuote(backup.scriptPath)} start`,
        phaseEvents,
      ),
    );
    eventEmitter.emit('message', new ProgressInfoPayload('Previous policy restored'));
  }

  async cleanupFirewallPolicyScripts(cutoff: Date): Promise<number> {
    if (!(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime())) {
      throw new Error('Invalid policy script cleanup cutoff');
    }
    const formattedCutoff = cutoff.toISOString().replace(/\.\d{3}Z$/, 'Z');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(formattedCutoff)) {
      throw new Error('Invalid policy script cleanup cutoff');
    }

    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const command = buildPolicyScriptCleanupCommand(
        this.getPolicyScriptInstallationDirectories(),
        config.get('policy').script_name,
        formattedCutoff.replace(/[-:TZ]/g, ''),
      );
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
      const output = await sshTools.runCommand(
        this.connectionData,
        `${sudo} sh -c ${shellQuote(command)}`,
      );
      const matches = output
        .split(/\r?\n/)
        .filter((line) => line.startsWith(policyScriptCleanupMarker));
      if (
        matches.length !== 1 ||
        !/^\d+$/.test(matches[0].slice(policyScriptCleanupMarker.length))
      ) {
        throw new Error('Unexpected policy script cleanup response');
      }
      const deleted = Number(matches[0].slice(policyScriptCleanupMarker.length));
      if (!Number.isSafeInteger(deleted))
        throw new Error('Unexpected policy script cleanup response');
      return deleted;
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async getFirewallPolicyScriptHistory(): Promise<PolicyScriptHistoryEntry[]> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }

      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
      const scriptName = config.get('policy').script_name;
      const installationDirectories = this.getPolicyScriptInstallationDirectories();
      const timestampPattern =
        '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]';
      const listCommand = `
print_policy_script() {
  script_path="$1"
  has_policy_script_dates "$script_path" || return
  printf '${policyScriptOutputMarker}%s\\t%s\\t%s\\n' "$script_path" "$compilation_date" "$installation_date"
}

{
  for installation_dir in ${installationDirectories.map(shellQuote).join(' ')}; do
    active_script_path="$installation_dir"/${shellQuote(scriptName)}
    if [ -f "$active_script_path" ]; then
      print_policy_script "$active_script_path"
    fi

    for script_path in "$installation_dir"/fwcloud-${timestampPattern}.sh; do
      [ -f "$script_path" ] || continue
      print_policy_script "$script_path"
    done
  done
} | LC_ALL=C sort -r
`.trim();
      const output = await sshTools.runCommand(
        this.connectionData,
        `${sudo} sh -c ${shellQuote(`${validatePolicyScriptDates}\n${listCommand}`)}`,
      );

      return output
        .split(/\r?\n/)
        .filter((line) => line.startsWith(policyScriptOutputMarker))
        .map((line) => line.slice(policyScriptOutputMarker.length).split('\t'))
        .filter(
          ([scriptPath, compilationDate, installationDate]) =>
            scriptPath !== undefined && compilationDate !== '' && installationDate !== '',
        )
        .map(([scriptPath, compilationDate, installationDate]) => ({
          path: scriptPath,
          compilation_date: compilationDate,
          installation_date: installationDate,
        }));
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async getFirewallPolicyScriptContent(file: string): Promise<PolicyScriptContent> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }

      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
      const scriptPath = this.getValidPolicyScriptPath(file);
      const content = await sshTools.runCommand(
        this.connectionData,
        `${sudo} sh -c ${shellQuote(`${validatePolicyScriptDates}\nhas_policy_script_dates ${shellQuote(scriptPath)} || exit 1\ncat ${shellQuote(scriptPath)}`)}`,
      );

      return { content };
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async compareFirewallPolicyScripts(
    file1: string,
    file2: string,
  ): Promise<PolicyScriptComparison> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }

      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
      const scriptPath1 = this.getValidPolicyScriptPath(file1, true);
      const scriptPath2 = this.getValidPolicyScriptPath(file2, true);
      const validateFile = (file: string): string =>
        [TEMPORARY_POLICY_SCRIPT_NAME, config.get('policy').script_name].includes(
          path.posix.basename(file),
        )
          ? `safe_policy_file ${shellQuote(file)}`
          : `has_policy_script_dates ${shellQuote(file)}`;
      const comparisonCommand = `
${validatePolicyScriptDates}
safe_policy_file() {
  [ ! -L "$1" ] && [ -f "$1" ] || return 1
  policy_dir="$(dirname "$1")"
  while [ "$policy_dir" != / ]; do
    [ ! -L "$policy_dir" ] || return 1
    policy_dir="$(dirname "$policy_dir")"
  done
}
${validateFile(scriptPath1)} || exit 1
${validateFile(scriptPath2)} || exit 1
if diff ${shellQuote(scriptPath1)} ${shellQuote(scriptPath2)}; then
  exit 0
else
  status=$?
fi

[ "$status" -eq 1 ] && exit 0
exit "$status"
`.trim();
      const diff = await sshTools.runCommand(
        this.connectionData,
        `${sudo} sh -c ${shellQuote(comparisonCommand)}`,
      );

      return { diff };
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  private getPolicyScriptInstallationDirectories(): string[] {
    return ['/etc/fwcloud', '/config/scripts/post-config.d'];
  }

  private getValidPolicyScriptPath(file: string, allowTemporary = false): string {
    const scriptName = config.get('policy').script_name;
    const directory = path.posix.dirname(file);
    const filename = path.posix.basename(file);
    const isExpectedDirectory = this.getPolicyScriptInstallationDirectories().includes(directory);
    const isActiveScript = filename === scriptName;

    if (
      !isExpectedDirectory ||
      (!isActiveScript &&
        !policyScriptBackupName.test(filename) &&
        !(allowTemporary && filename === TEMPORARY_POLICY_SCRIPT_NAME))
    ) {
      throw new Error('Invalid policy script path');
    }

    return file;
  }

  async compareCurrentFirewallPolicy(sourcePath: string): Promise<CurrentPolicyComparison> {
    const scriptName: string = config.get('policy').script_name;
    const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
    let temporaryPath: string;
    let uploadAttempted = false;
    let result: CurrentPolicyComparison;
    const cleanupErrors: string[] = [];
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      if (
        scriptName === TEMPORARY_POLICY_SCRIPT_NAME ||
        path.posix.basename(scriptName) !== scriptName
      ) {
        throw new Error('Invalid installed policy script name');
      }
      const candidates = this.getPolicyScriptInstallationDirectories().map((directory) =>
        path.posix.join(directory, scriptName),
      );
      const marker = '__FWCLOUD_ACTIVE_POLICY__=';
      const check =
        candidates
          .map(
            (file) =>
              `[ -f ${shellQuote(file)} ] && { printf '${marker}%s\\n' ${shellQuote(file)}; exit 0; }`,
          )
          .join('\n') + '\nexit 0';
      const output = await sshTools.runCommand(
        this.connectionData,
        `${sudo} sh -c ${shellQuote(check)}`,
      );
      const installed = output
        .split(/\r?\n/)
        .find((line) => line.startsWith(marker))
        ?.slice(marker.length);
      if (!installed) return { status: 'installed_script_missing' };
      if (!candidates.includes(installed)) throw new Error('Invalid installed policy script path');
      temporaryPath = path.posix.join(path.posix.dirname(installed), TEMPORARY_POLICY_SCRIPT_NAME);
      uploadAttempted = true;
      const directoryChecks = `d=${shellQuote(path.posix.dirname(temporaryPath))}; while [ "$d" != / ]; do [ ! -L "$d" ] || exit 1; d="$(dirname "$d")"; done`;
      const upload = `${directoryChecks}; [ ! -L ${shellQuote(temporaryPath)} ] && { [ ! -e ${shellQuote(temporaryPath)} ] || [ -f ${shellQuote(temporaryPath)} ]; } && rm -f -- ${shellQuote(temporaryPath)} && umask 077 && set -C && cat > ${shellQuote(temporaryPath)}`;
      await sshTools.uploadFileWithCommand(this.connectionData, sourcePath, upload, !!sudo);
      const comparison = await this.compareFirewallPolicyScripts(installed, temporaryPath);
      result = { status: 'compared', diff: comparison.diff, cleanupError: null };
    } catch (error) {
      result = {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        cleanupError: null,
      };
    } finally {
      if (uploadAttempted) {
        if (temporaryPath) {
          try {
            const directoryChecks = `d=${shellQuote(path.posix.dirname(temporaryPath))}; while [ "$d" != / ]; do [ ! -L "$d" ] || exit 1; d="$(dirname "$d")"; done`;
            const remove = `${directoryChecks}; [ ! -L ${shellQuote(temporaryPath)} ] && { [ ! -e ${shellQuote(temporaryPath)} ] || [ -f ${shellQuote(temporaryPath)} ]; } && rm -f -- ${shellQuote(temporaryPath)}`;
            await sshTools.runCommand(this.connectionData, `${sudo} sh -c ${shellQuote(remove)}`);
          } catch (error) {
            cleanupErrors.push(error instanceof Error ? error.message : String(error));
          }
        }
      }
    }
    return { ...result, cleanupError: cleanupErrors.join('; ') || null };
  }

  async installOpenVPNServerConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter?: EventEmitter,
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      const existsDir = await sshTools.runCommand(
        this.connectionData,
        `if [ -d "${dir}" ]; then echo -n 1; else echo -n 0; fi`,
      );
      if (existsDir === '0') {
        eventEmitter.emit('message', new ProgressNoticePayload(`Creating install directory.\n`));
        await sshTools.runCommand(this.connectionData, `${sudo} mkdir "${dir}"`);
        await sshTools.runCommand(this.connectionData, `${sudo} chown root:root "${dir}"`);
        await sshTools.runCommand(this.connectionData, `${sudo} chmod 755 "${dir}"`);
      }

      for (const config of configs) {
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(
            `Uploading OpenVPN configuration file '${dir}/${config.name}' to: (${this.connectionData.host})\n`,
          ),
        );
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(`Installing OpenVPN configuration file.\n`),
        );
        await sshTools.uploadStringToFile(this.connectionData, config.content, config.name);
        await sshTools.runCommand(this.connectionData, `${sudo} mv ${config.name} ${dir}/`);
        eventEmitter.emit('message', new ProgressNoticePayload(`Setting up file permissions.\n\n`));
        await sshTools.runCommand(
          this.connectionData,
          `${sudo} chown root:root ${dir}/${config.name}`,
        );
        const isOpenVPN2FAUsersFile =
          dir === '/etc/openvpn' && config.name.endsWith('_2fa_users.txt');
        const isOpenVPN2FASecretFile = dir.startsWith('/etc/openvpn/google-authenticator');
        const fileMode = isOpenVPN2FAUsersFile || isOpenVPN2FASecretFile ? '644' : '600';
        await sshTools.runCommand(
          this.connectionData,
          `${sudo} chmod ${fileMode} ${dir}/${config.name}`,
        );
      }

      return;
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async installOpenVPNClientConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      const existsDir = await sshTools.runCommand(
        this.connectionData,
        `if [ -d "${dir}" ]; then echo -n 1; else echo -n 0; fi`,
      );
      if (existsDir === '0') {
        eventEmitter.emit('message', new ProgressNoticePayload(`Creating install directory.\n`));
        await sshTools.runCommand(this.connectionData, `${sudo} mkdir "${dir}"`);
        await sshTools.runCommand(this.connectionData, `${sudo} chown root:root "${dir}"`);
        await sshTools.runCommand(this.connectionData, `${sudo} chmod 755 "${dir}"`);
      }

      for (const config of configs) {
        eventEmitter.emit(
          'message',
          new ProgressInfoPayload(
            `Uploading CCD configuration file '${dir}/${config.name}' to: (${this.connectionData.host})\n`,
          ),
        );
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(`Installing OpenVPN configuration file.\n`),
        );
        await sshTools.uploadStringToFile(this.connectionData, config.content, config.name);
        await sshTools.runCommand(this.connectionData, `${sudo} mv ${config.name} ${dir}/`);
        eventEmitter.emit('message', new ProgressNoticePayload(`Setting up file permissions.\n\n`));
        await sshTools.runCommand(
          this.connectionData,
          `${sudo} chown root:root ${dir}/${config.name}`,
        );
        await sshTools.runCommand(this.connectionData, `${sudo} chmod 644 ${dir}/${config.name}`);
      }

      return;
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async readOpenVPNFile(dir: string, name: string): Promise<string> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo ';
      const remotePath = `${dir}/${name}`;
      const cmd = `${sudo}cat '${remotePath.replace(/'/g, "'\\''")}'`;
      const content = await sshTools.runCommand(this.connectionData, cmd);
      return content;
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async uninstallOpenVPNConfigs(
    dir: string,
    files: string[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      for (const file of files) {
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(
            `Removing OpenVPN configuration file '${dir}/${file}' from: (${this.connectionData.host})\n`,
          ),
        );

        await sshTools.runCommand(this.connectionData, `${sudo} rm -f "${dir}/${file}"`);
      }

      return;
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async ensureOpenVPNClientConfigDir(
    dir: string,
    group: string,
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      eventEmitter.emit(
        'message',
        new ProgressNoticePayload(`Preparing OpenVPN client configuration directory.\n`),
      );

      await sshTools.runCommand(this.connectionData, `${sudo} mkdir -p ${shellQuote(dir)}`);
      await sshTools.runCommand(
        this.connectionData,
        `${sudo} chown ${shellQuote(`root:${group}`)} ${shellQuote(dir)}`,
      );
      await sshTools.runCommand(this.connectionData, `${sudo} chmod 750 ${shellQuote(dir)}`);

      return;
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async removeOpenVPNClientConfigDirIfEmpty(
    dir: string,
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      eventEmitter.emit(
        'message',
        new ProgressNoticePayload(`Removing OpenVPN client configuration directory if empty.\n`),
      );

      await sshTools.runCommand(
        this.connectionData,
        `${sudo} rmdir ${shellQuote(dir)} 2>/dev/null || true`,
      );

      return;
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async installWireGuardServerConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter?: EventEmitter,
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      const existsDir = await sshTools.runCommand(
        this.connectionData,
        `if [ -d "${dir}" ]; then echo -n 1; else echo -n 0; fi`,
      );
      if (existsDir === '0') {
        eventEmitter.emit('message', new ProgressNoticePayload(`Creating install directory.\n`));
        await sshTools.runCommand(this.connectionData, `${sudo} mkdir "${dir}"`);
        await sshTools.runCommand(this.connectionData, `${sudo} chown root:root "${dir}"`);
        await sshTools.runCommand(this.connectionData, `${sudo} chmod 755 "${dir}"`);
      }

      for (const config of configs) {
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(
            `Uploading WireGuard configuration file '${dir}/${config.name}' to: (${this.connectionData.host})\n`,
          ),
        );
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(`Installing WireGuard configuration file.\n`),
        );
        await sshTools.uploadStringToFile(this.connectionData, config.content, config.name);
        await sshTools.runCommand(this.connectionData, `${sudo} mv ${config.name} ${dir}/`);
        eventEmitter.emit('message', new ProgressNoticePayload(`Setting up file permissions.\n\n`));
        await sshTools.runCommand(
          this.connectionData,
          `${sudo} chown root:root ${dir}/${config.name}`,
        );
        await sshTools.runCommand(this.connectionData, `${sudo} chmod 600 ${dir}/${config.name}`);
      }

      return;
    } catch (error) {
      console.log('Error ssh: ', error);
      this.handleRequestException(error, eventEmitter);
    }
  }

  async uninstallWireGuardConfigs(
    dir: string,
    files: string[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      for (const file of files) {
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(
            `Removing WireGuard configuration file '${dir}/${file}' from: (${this.connectionData.host})\n`,
          ),
        );

        await sshTools.runCommand(this.connectionData, `${sudo} rm -f "${dir}/${file}"`);
      }

      return;
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async installIPSecServerConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter?: EventEmitter,
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      const existsDir = await sshTools.runCommand(
        this.connectionData,
        `if [ -d "${dir}" ]; then echo -n 1; else echo -n 0; fi`,
      );
      if (existsDir === '0') {
        eventEmitter.emit('message', new ProgressNoticePayload(`Creating install directory.\n`));
        await sshTools.runCommand(this.connectionData, `${sudo} mkdir "${dir}"`);
        await sshTools.runCommand(this.connectionData, `${sudo} chown root:root "${dir}"`);
        await sshTools.runCommand(this.connectionData, `${sudo} chmod 755 "${dir}"`);
      }

      for (const config of configs) {
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(
            `Uploading IPSec configuration file '${dir}/${config.name}' to: (${this.connectionData.host})\n`,
          ),
        );
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(`Installing IPSec configuration file.\n`),
        );
        await sshTools.uploadStringToFile(this.connectionData, config.content, config.name);
        await sshTools.runCommand(this.connectionData, `${sudo} mv ${config.name} ${dir}/`);
        eventEmitter.emit('message', new ProgressNoticePayload(`Setting up file permissions.\n\n`));
        await sshTools.runCommand(
          this.connectionData,
          `${sudo} chown root:root ${dir}/${config.name}`,
        );
        await sshTools.runCommand(this.connectionData, `${sudo} chmod 600 ${dir}/${config.name}`);
      }

      return;
    } catch (error) {
      console.log('Error ssh: ', error);
      this.handleRequestException(error, eventEmitter);
    }
  }

  async uninstallIPSecConfigs(
    dir: string,
    files: string[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      for (const file of files) {
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(
            `Removing IPSec configuration file '${dir}/${file}' from: (${this.connectionData.host})\n`,
          ),
        );

        await sshTools.runCommand(this.connectionData, `${sudo} rm -f "${dir}/${file}"`);
      }

      return;
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async getFirewallInterfaces(): Promise<string> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
      const data: any = await sshTools.runCommand(this.connectionData, `${sudo} ip a`);

      // Before answer, parse data to see if we have get a valid answer.

      return data;
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async getFirewallIptablesSave(): Promise<string[]> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
      const data: string = await sshTools.runCommand(this.connectionData, `${sudo} iptables-save`);
      let iptablesSaveOutput: string[] = data.split('\r\n');

      if (iptablesSaveOutput[0].startsWith('[sudo]')) iptablesSaveOutput.shift();
      if (iptablesSaveOutput[iptablesSaveOutput.length - 1] === '')
        iptablesSaveOutput = iptablesSaveOutput.slice(0, -1);

      return iptablesSaveOutput;
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async ccdHashList(
    dir: string,
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<CCDHash[]> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      eventEmitter.emit(
        'message',
        new ProgressInfoPayload(`Comparing files with OpenVPN client configurations.\n`),
      );

      const commandResult: string = await sshTools.runCommand(
        this.connectionData,
        `${sudo} mkdir -p ${dir}; echo "file,sha256"; find ${dir} -maxdepth 1 -type f -exec sh -c "basename -z {}; echo -n ','; grep -v '^#' {} | sha256sum" \\; | awk '{print $1}'`,
      );

      return commandResult
        .split('\n')
        .filter((item) => item !== '' && item !== '\r')
        .slice(1) // Remove "file,sha256" line
        .map((item) => ({
          filename: item.split(',')[0].replace('\x00', ''),
          hash: item.split(',')[1].replace('\r', ''),
        }));
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async getRealtimeStatus(statusFilepath: string): Promise<string> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';
      const data = await sshTools.runCommand(
        this.connectionData,
        `${sudo} cat "${statusFilepath}"`,
      );
      // Remove the first line ()
      const lines = data.split('\n');
      if (lines[0].startsWith('[sudo] password for ')) {
        lines.splice(0, 1);
      }
      return lines.join('\n');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async ping(): Promise<void> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }

      const sudo = this.connectionData.username === 'root' ? '' : 'sudo ';
      await sshTools.runCommand(this.connectionData, `${sudo}true`);
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  info(): Promise<FwcAgentInfo> {
    throw new Error('Method not implemented.');
  }

  async systemctlManagement(
    command: string,
    service: string,
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<string> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }
      const sudo = this.connectionData.username === 'root' ? '' : 'sudo';

      const response = await sshTools.runCommand(
        this.connectionData,
        `${sudo} systemctl ${command === 'status' ? '--no-pager' : ''} ${command} ${service}`,
      );

      return response;
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
      return '';
    }
  }

  async installPlugin(
    name: string,
    enabled: boolean,
    eventEmitter: EventEmitter = new EventEmitter(),
    options?: PluginInstallOptions,
  ): Promise<string> {
    try {
      if (!app().config.get('firewall_communication.ssh_enable')) {
        throw fwcError.SSH_COMMUNICATION_DISABLE;
      }

      if (name !== 'openvpn-2fa') {
        throw new Error('Method not implemented.');
      }

      const sudo = this.connectionData.username === 'root' ? '' : 'sudo ';
      const remoteCommand = enabled
        ? OPENVPN_2FA_ENABLE_COMMAND
        : getOpenVPN2FADisableCommand(options?.serverCN);

      eventEmitter.emit(
        'message',
        new ProgressNoticePayload(
          `${enabled ? 'Installing' : 'Removing'} OpenVPN 2FA plugin (${this.connectionData.host})`,
        ),
      );

      await sshTools.runCommand(
        this.connectionData,
        `${sudo}sh -c '${remoteCommand.replace(/'/g, `'\\''`)}'`,
        eventEmitter,
      );

      if (enabled) {
        eventEmitter.emit(
          'message',
          new ProgressNoticePayload(
            `Uploading OpenVPN 2FA check script (${this.connectionData.host})`,
          ),
        );

        await sshTools.uploadFile(
          this.connectionData,
          getOpenVPN2FACheckScriptPath(),
          OPENVPN_2FA_CHECK_SCRIPT_NAME,
        );
        await sshTools.runCommand(
          this.connectionData,
          `${sudo}mv ${OPENVPN_2FA_CHECK_SCRIPT_NAME} ${OPENVPN_2FA_REMOTE_SCRIPT_PATH}`,
          eventEmitter,
        );
        await sshTools.runCommand(
          this.connectionData,
          `${sudo}chown root:root ${OPENVPN_2FA_REMOTE_SCRIPT_PATH}`,
          eventEmitter,
        );
        await sshTools.runCommand(
          this.connectionData,
          `${sudo}chmod 755 ${OPENVPN_2FA_REMOTE_SCRIPT_PATH}`,
          eventEmitter,
        );
      }

      return '';
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  getCrowdSecStatus(): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  installCrowdSec(
    _eventEmitter?: EventEmitter,
    _backend?: CrowdSecFirewallBackend,
    _managedBouncerName?: string,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  installCrowdSecBouncer(
    _eventEmitter?: EventEmitter,
    _managedBouncerName?: string,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  uninstallCrowdSec(
    _confirm: boolean,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecCollections(_installed?: boolean): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecCollectionAcquisition(_name: string): Promise<CrowdSecCollectionAcquisition> {
    throw new Error('Method not implemented.');
  }

  updateCrowdSecCollectionAcquisition(
    _acquisition: CrowdSecCollectionAcquisitionUpdate,
  ): Promise<CrowdSecCollectionAcquisition> {
    throw new Error('Method not implemented.');
  }

  selectCrowdSecCollectionAcquisitionParser(
    _selection: CrowdSecCollectionAcquisitionParserSelection,
  ): Promise<CrowdSecCollectionAcquisition> {
    throw new Error('Method not implemented.');
  }

  installCrowdSecCollection(_name: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  removeCrowdSecCollection(_name: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  updateCrowdSecCollections(): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecConsoleStatus(): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  enrollCrowdSecConsole(_enrollment: CrowdSecConsoleEnrollment): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecDecisions(_query?: CrowdSecDecisionsQuery): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  deleteCrowdSecDecision(_id: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  flushCrowdSecDecisions(_confirm: boolean): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecAlerts(_query?: CrowdSecAlertsQuery): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecBouncers(): Promise<CrowdSecBouncers> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecFirewallBouncerStatistics(): Promise<CrowdSecFirewallBouncerStatisticsSamples> {
    throw new Error('Method not implemented.');
  }

  takeCrowdSecFirewallBouncerStatistics(): Promise<CrowdSecFirewallBouncerStatisticsSamples> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecFirewallBouncerStatisticsSampling(): Promise<CrowdSecFirewallBouncerStatisticsSamplingConfig> {
    throw new Error('Method not implemented.');
  }

  updateCrowdSecFirewallBouncerStatisticsSampling(
    _config: CrowdSecFirewallBouncerStatisticsSamplingConfig,
  ): Promise<void> {
    throw new Error('Method not implemented.');
  }

  registerCrowdSecBouncer(_name: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  removeCrowdSecBouncer(_name: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  uninstallCrowdSecBouncer(
    _confirm: boolean,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  configureCrowdSecCentralLapi(_listenUri: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  checkCrowdSecLapiConnectivity(_lapiUrl: string): Promise<CrowdSecLapiConnectivityCheck> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecLapiReplicationReadiness(): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  exportCrowdSecMachineCredentials(_name: string): Promise<CrowdSecMachineCredentials> {
    throw new Error('Method not implemented.');
  }

  replicateCrowdSecLapiMachine(_name: string, _password: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  replicateCrowdSecLapiBouncer(_name: string, _apiKey: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  getCrowdSecLapiMachines(): Promise<CrowdSecLapiMachines> {
    throw new Error('Method not implemented.');
  }

  validateCrowdSecLapiMachine(_name: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  removeCrowdSecLapiMachine(_name: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  installCrowdSecMachine(
    _installation: CrowdSecMachineInstall,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  activateCrowdSecMachine(
    _activation: CrowdSecMachineActivation,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  reauthenticateCrowdSecMachine(
    _reauthentication: CrowdSecMachineReauthentication,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  resumeCrowdSecMachine(
    _machineName: string,
    _localRemediation: boolean,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  preflightCrowdSecTransition(
    _transition: CrowdSecTransitionPrepare,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  prepareCrowdSecTransition(
    _transition: CrowdSecTransitionPrepare,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  activateCrowdSecTransition(
    _transition: CrowdSecTransitionActivation,
    _eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  recoverCrowdSecTransition(_transitionId: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  finalizeCrowdSecTransition(_transitionId: string): Promise<Record<string, unknown>> {
    throw new Error('Method not implemented.');
  }

  installDHCPConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<string> {
    throw new Error('Method not implemented.');
  }

  installKeepalivedConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter?: EventEmitter,
  ): Promise<string> {
    throw new Error('Method not implemented.');
  }

  installHAPRoxyConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter?: EventEmitter,
  ): Promise<string> {
    throw new Error('Method not implemented.');
  }
}
