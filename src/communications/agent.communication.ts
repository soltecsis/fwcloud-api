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
import {
  CCDHash,
  Communication,
  CrowdSecAlertsQuery,
  CrowdSecBouncer,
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
  CrowdSecTransitionTarget,
  CurrentPolicyComparison,
  FwcAgentInfo,
  OpenVPNHistoryRecord,
  OpenVPNStatusSamplingAgentConfig,
  OpenVPNStatusSamplingAgentState,
  PluginInstallOptions,
  PolicyInstallationBackup,
  PolicyInstallationError,
  PolicyScriptCleanupUnavailableError,
  PolicyScriptComparison,
  PolicyScriptContent,
  PolicyScriptHistoryEntry,
  TEMPORARY_POLICY_SCRIPT_NAME,
  SystemCtlInfo,
} from './communication';
import axios, { AxiosRequestConfig, AxiosResponse, CancelTokenSource } from 'axios';
import {
  ProgressErrorPayload,
  ProgressInfoPayload,
  ProgressSuccessPayload,
  ProgressPayload,
  ProgressSSHCmdPayload,
  ProgressWarningPayload,
} from '../sockets/messages/socket-message';
import * as fs from 'fs';
import FormData from 'form-data';
import * as path from 'path';
import * as https from 'https';
import { HttpException } from '../fonaments/exceptions/http/http-exception';
import { ErrorPayload } from '../fonaments/http/response-builder';
import { app } from '../fonaments/abstract-application';
import WebSocket from 'ws';
import { validate as isUuid } from 'uuid';

interface PolicyAgentProgress {
  id: string;
  waitForCompletion(): Promise<boolean>;
  cancel(): void;
}

function rejectsPolicyParameter(error: unknown): boolean {
  return (
    axios.isAxiosError(error) &&
    error.response?.status === 400 &&
    error.response?.data?.message === 'Not allowed parameter in request'
  );
}

function policyProgressText(message: string): string {
  return message.replace(/\.(\s*)$/, '$1');
}

/** Tracks one policy request; completion never implies that the HTTP operation succeeded. */
export function openPolicyAgentProgress(
  socket: WebSocket,
  events: EventEmitter,
  timeoutMs: number,
): Promise<PolicyAgentProgress> {
  return new Promise((resolve, reject) => {
    let streamId: string;
    let settled = false;
    let protocol: 'unknown' | 'legacy' | 'structured' = 'unknown';
    let resolveCompletion: (confirmed: boolean) => void;
    const completion = new Promise<boolean>((complete) => (resolveCompletion = complete));
    const handshakeTimer = setTimeout(() => {
      socket.terminate();
      reject(new Error('Agent policy progress connection timed out'));
    }, timeoutMs);
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      resolveCompletion(confirmed);
    };

    socket.on('message', (data) => {
      const message = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8');
      if (!streamId) {
        if (!isUuid(message)) {
          clearTimeout(handshakeTimer);
          socket.terminate();
          reject(new Error('Invalid agent policy progress stream identifier'));
          return;
        }
        streamId = message;
        clearTimeout(handshakeTimer);
        resolve({
          id: streamId,
          cancel: () => socket.terminate(),
          waitForCompletion: async () => {
            let timer: NodeJS.Timeout;
            const confirmed = await Promise.race([
              completion,
              new Promise<boolean>((complete) => {
                timer = setTimeout(() => complete(false), timeoutMs);
              }),
            ]);
            clearTimeout(timer);
            if (!confirmed) socket.terminate();
            return confirmed;
          },
        });
        return;
      }
      if (settled) return;
      let frame: any;
      try {
        frame = JSON.parse(message);
      } catch {
        frame = undefined;
      }
      if (frame?.fwcloud_policy_progress === true) {
        if (protocol === 'legacy' || frame.stream_id !== streamId) {
          finish(false);
          return;
        }
        protocol = 'structured';
        if (frame.kind === 'phase_start' || frame.kind === 'phase_end') {
          events.emit(`policy_${frame.kind}`, {
            phase: frame.phase,
            phase_id: frame.phase_id,
            status: frame.status,
          });
        }
        if (frame.kind === 'stream_end') {
          finish(true);
        } else if (typeof frame.message === 'string') {
          const payload =
            frame.kind === 'output'
              ? new ProgressSSHCmdPayload(frame.message)
              : frame.kind === 'info'
                ? new ProgressInfoPayload(policyProgressText(frame.message))
                : frame.kind === 'success'
                  ? new ProgressSuccessPayload(frame.message)
                  : frame.kind === 'warning'
                    ? new ProgressWarningPayload(frame.message)
                    : frame.kind === 'error'
                      ? new ProgressErrorPayload(policyProgressText(frame.message))
                      : undefined;
          if (payload) {
            events.emit(
              'message',
              Object.assign(payload, {
                stream_id: streamId,
                phase_id: frame.phase_id,
                phase: frame.phase,
              }),
            );
          }
        }
      } else if (protocol === 'structured') {
        finish(false);
      } else {
        protocol = 'legacy';
        const payload = parseAgentProgressMessage(message);
        if (payload.type === 'info' || payload.type === 'error') {
          events.emit('message', {
            ...payload,
            message: policyProgressText(payload.message),
          });
        } else {
          events.emit('message', payload);
        }
      }
    });
    socket.on('close', () => {
      clearTimeout(handshakeTimer);
      if (!streamId)
        reject(new Error('Agent policy progress connection closed before identification'));
      finish(protocol !== 'structured');
    });
    socket.on('error', (error) => {
      clearTimeout(handshakeTimer);
      if (!streamId) reject(error);
      finish(false);
    });
  });
}

type AgentCommunicationData = {
  protocol: 'https' | 'http';
  host: string;
  port: number;
  apikey: string;
};

type AgentProgressMessage = {
  fwcloud_agent_progress: true;
  type: 'error' | 'info';
  message: string;
};

type CrowdSecFirewallBouncerStatisticsSamplingResponse = {
  enabled: boolean;
  sampling_interval: number;
  request_max_samples: number;
  cache_max_size: number;
};

type CrowdSecCollectionAcquisitionResponse = {
  collection: string;
  file_path: string;
  state: 'ready' | 'automatic_configuration_unavailable' | 'manual_review_required';
  label_type?: string;
  candidate_label_types: string[];
  log_paths: string[];
  message: string;
};

type CrowdSecCollectionAcquisitionPathConflict = {
  path: string;
  conflicting_file_path: string;
};

type CrowdSecFirewallBouncerStatisticsSamplesResponse = {
  state: 'available' | 'unavailable';
  samples: {
    collected_at: string;
    policy_generation: number;
    ipv4_input: { packets: number; bytes: number };
    ipv4_forward: { packets: number; bytes: number };
    ipv6_input: { packets: number; bytes: number };
    ipv6_forward: { packets: number; bytes: number };
    addresses: { address: string; packets: number; bytes: number }[];
  }[];
};

const CROWDSEC_AGENT_ERROR_RESPONSES: Record<string, { message: string; status: number }> = {
  CROWDSEC_UNSUPPORTED_SYSTEM: {
    message: 'CrowdSec is not supported on this system',
    status: 422,
  },
  CROWDSEC_NOT_INSTALLED: {
    message: 'CrowdSec is not installed',
    status: 409,
  },
  CROWDSEC_LAPI_UNAVAILABLE: {
    message: 'CrowdSec Local API is unavailable',
    status: 422,
  },
  CROWDSEC_LAPI_UNREACHABLE: {
    message: 'CrowdSec Local API is unreachable',
    status: 422,
  },
  CROWDSEC_LAPI_INVALID: {
    message: 'CrowdSec Local API configuration is invalid',
    status: 422,
  },
  CROWDSEC_LAPI_HOST_UNRESOLVABLE: {
    message: 'CrowdSec Local API host cannot be resolved',
    status: 422,
  },
  CROWDSEC_LAPI_CONNECTION_REFUSED: {
    message: 'CrowdSec Local API connection was refused',
    status: 422,
  },
  CROWDSEC_LAPI_CONNECTION_TIMEOUT: {
    message: 'CrowdSec Local API connection timed out',
    status: 504,
  },
  CROWDSEC_LAPI_CONNECTION_FAILED: {
    message: 'CrowdSec Local API connection failed',
    status: 422,
  },
  CROWDSEC_MACHINE_CONFLICT: {
    message: 'CrowdSec machine already exists',
    status: 409,
  },
  CROWDSEC_MACHINE_INVALID: {
    message: 'CrowdSec machine configuration is invalid',
    status: 422,
  },
  CROWDSEC_MACHINE_NOT_FOUND: {
    message: 'CrowdSec machine was not found',
    status: 404,
  },
  CROWDSEC_MACHINE_PROTECTED: {
    message: 'The local CrowdSec LAPI Machine cannot be removed',
    status: 409,
  },
  CROWDSEC_MACHINE_REAUTHENTICATION_REQUIRED: {
    message: 'CrowdSec machine must be registered and validated again',
    status: 409,
  },
  CROWDSEC_TRANSITION_INVALID: {
    message: 'CrowdSec transition is invalid',
    status: 422,
  },
  CROWDSEC_TRANSITION_CONFLICT: {
    message: 'CrowdSec transition conflicts with the current configuration',
    status: 409,
  },
  CROWDSEC_TRANSITION_FAILED: {
    message: 'CrowdSec transition failed',
    status: 502,
  },
  CROWDSEC_TRANSITION_RECOVERY_REQUIRED: {
    message: 'CrowdSec transition requires recovery before retrying',
    status: 409,
  },
  CROWDSEC_TRANSITION_UNSUPPORTED: {
    message: 'CrowdSec transition is not supported by the agent',
    status: 422,
  },
  CROWDSEC_FIREWALL_INTEGRATION_INVALID: {
    message: 'CrowdSec firewall integration is invalid',
    status: 409,
  },
  CROWDSEC_UNINSTALL_CONFIRMATION_REQUIRED: {
    message: 'CrowdSec uninstall confirmation is required',
    status: 422,
  },
  CROWDSEC_OPERATION_TIMEOUT: {
    message: 'CrowdSec operation timed out',
    status: 504,
  },
  CROWDSEC_COMMAND_FAILED: {
    message: 'CrowdSec agent command failed',
    status: 502,
  },
  CROWDSEC_BOUNCER_CONFLICT: {
    message: 'CrowdSec Firewall Bouncer configuration conflicts with FWCloud',
    status: 409,
  },
  CROWDSEC_BOUNCER_INVALID: {
    message: 'CrowdSec Firewall Bouncer configuration is invalid',
    status: 422,
  },
  CROWDSEC_COLLECTION_TAINTED: {
    message: 'CrowdSec collection is tainted',
    status: 409,
  },
  CROWDSEC_COLLECTION_INVALID: {
    message: 'CrowdSec collection acquisition is invalid',
    status: 422,
  },
  CROWDSEC_CONSOLE_INVALID_ENROLLMENT: {
    message: 'CrowdSec Console enrollment request is invalid',
    status: 422,
  },
};

class CrowdSecCollectionAcquisitionPathConflictException extends HttpException {
  constructor(
    private readonly path: string,
    private readonly conflictingFilePath: string,
  ) {
    super('CrowdSec acquisition path is already declared in another acquisition file', 409);
  }

  public toResponse(): ErrorPayload {
    return {
      ...super.toResponse(),
      errors: {
        path: this.path,
        conflicting_file_path: this.conflictingFilePath,
      },
    };
  }
}

export function crowdSecAgentErrorToHttpException(
  code: unknown,
  conflict?: CrowdSecCollectionAcquisitionPathConflict,
  commandFailureMessage?: unknown,
): HttpException {
  if (code === 'CROWDSEC_COLLECTION_ACQUISITION_PATH_CONFLICT' && conflict) {
    return new CrowdSecCollectionAcquisitionPathConflictException(
      conflict.path,
      conflict.conflicting_file_path,
    );
  }

  if (
    code === 'CROWDSEC_COMMAND_FAILED' &&
    isCrowdSecPackageCommandFailureMessage(commandFailureMessage)
  ) {
    return new HttpException(commandFailureMessage, 502);
  }

  const response = typeof code === 'string' ? CROWDSEC_AGENT_ERROR_RESPONSES[code] : undefined;

  return response
    ? new HttpException(response.message, response.status)
    : new HttpException('CrowdSec agent request failed', 502);
}

function isCrowdSecPackageCommandFailureMessage(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('CrowdSec package installation failed') &&
    value.length <= 256 &&
    !/[\r\n]/.test(value)
  );
}

export function sanitizeCrowdSecProgressMessage(message: string): string {
  return message.replace(
    /((?:"?(?:(?:api|enrollment)[ _-]?key)"?\s*[:=]\s*))(?:(?:"[^"]*")|(?:'[^']*')|[^\s,}\]]+)/gi,
    '$1[REDACTED]',
  );
}

export type CrowdSecProgressMessageType = 'info' | 'success' | 'warning' | 'error';

export type CrowdSecProgressMessage = {
  message_type: CrowdSecProgressMessageType;
  message: string;
};

const CROWDSEC_PROGRESS_MESSAGE_TYPES: ReadonlySet<CrowdSecProgressMessageType> = new Set([
  'info',
  'success',
  'warning',
  'error',
]);

function crowdSecCollectionAcquisitionPathConflict(
  data: unknown,
): CrowdSecCollectionAcquisitionPathConflict | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return undefined;
  }

  const response = data as Record<string, unknown>;
  return typeof response.path === 'string' && typeof response.conflicting_file_path === 'string'
    ? {
        path: response.path,
        conflicting_file_path: response.conflicting_file_path,
      }
    : undefined;
}

export function parseCrowdSecProgressMessage(message: string): CrowdSecProgressMessage | undefined {
  try {
    const value: unknown = JSON.parse(message);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return undefined;
    }

    const progress = value as Record<string, unknown>;
    if (
      typeof progress.message_type !== 'string' ||
      !CROWDSEC_PROGRESS_MESSAGE_TYPES.has(progress.message_type as CrowdSecProgressMessageType) ||
      typeof progress.message !== 'string' ||
      progress.message.length === 0
    ) {
      return undefined;
    }

    return {
      message_type: progress.message_type as CrowdSecProgressMessageType,
      message: sanitizeCrowdSecProgressMessage(progress.message),
    };
  } catch {
    return undefined;
  }
}

export function crowdSecProgressPayload(message: string): ProgressPayload {
  const progressMessage = parseCrowdSecProgressMessage(message);

  return progressMessage
    ? new ProgressPayload(progressMessage.message_type, false, progressMessage.message)
    : new ProgressSSHCmdPayload(sanitizeCrowdSecProgressMessage(message));
}

export function parseAgentProgressMessage(
  message: string,
  allowCrowdSecProgress = false,
): ProgressPayload {
  let progressMessage: AgentProgressMessage;
  try {
    progressMessage = JSON.parse(message);
  } catch {
    return new ProgressPayload('ssh_cmd_output', false, message);
  }

  if (
    progressMessage?.fwcloud_agent_progress === true &&
    typeof progressMessage.message === 'string'
  ) {
    return progressMessage.type === 'error'
      ? new ProgressErrorPayload(progressMessage.message)
      : new ProgressInfoPayload(progressMessage.message);
  }

  if (allowCrowdSecProgress) {
    const crowdSecProgress = parseCrowdSecProgressMessage(message);
    if (crowdSecProgress) {
      return new ProgressPayload(crowdSecProgress.message_type, false, crowdSecProgress.message);
    }
  }

  return new ProgressPayload('ssh_cmd_output', false, message);
}

export class AgentCommunication extends Communication<AgentCommunicationData> {
  protected readonly url: string;
  protected readonly ws_url: string;
  protected readonly headers: Record<string, unknown>;
  protected readonly config: AxiosRequestConfig;
  protected readonly cancel_token: CancelTokenSource;

  protected WSisClosed: boolean = false;
  protected eventEmitterWSClose: EventEmitter = new EventEmitter();

  constructor(connectionData: AgentCommunicationData) {
    super(connectionData);

    if (connectionData.apikey === null || connectionData.apikey === undefined) {
      throw new Error('Cannot connect to agent without apikey');
    }

    this.url = `${this.connectionData.protocol}://${this.connectionData.host}:${this.connectionData.port}`;
    this.ws_url = this.url.replace('http://', 'ws://').replace('https://', 'wss://');
    this.cancel_token = axios.CancelToken.source();
    this.config = {
      timeout: app().config.get('openvpn.agent.timeout'),
      headers: {
        'X-API-Key': this.connectionData.apikey,
      },
      cancelToken: this.cancel_token.token,
    };

    if (this.connectionData.protocol === 'https') {
      this.config.httpsAgent = new https.Agent({
        rejectUnauthorized: false,
      });
    }
  }

  public getUrl(): string {
    return this.url;
  }

  protected createPolicyWebSocket(eventEmitter: EventEmitter): Promise<PolicyAgentProgress> {
    const socket = new WebSocket(`${this.ws_url}/api/v1/ws`, {
      headers: { 'X-API-Key': this.connectionData.apikey },
      rejectUnauthorized: false,
    });
    return openPolicyAgentProgress(socket, eventEmitter, app().config.get('openvpn.agent.timeout'));
  }

  private async withPolicyProgress<T>(
    eventEmitter: EventEmitter,
    request: (streamId: string) => Promise<T>,
    skipRejectedParameter = false,
  ): Promise<T> {
    const stream = await this.createPolicyWebSocket(eventEmitter);
    let rejectedParameter = false;
    try {
      return await request(stream.id);
    } catch (error) {
      rejectedParameter = skipRejectedParameter && rejectsPolicyParameter(error);
      if (rejectedParameter) stream.cancel();
      throw error;
    } finally {
      if (!rejectedParameter && !(await stream.waitForCompletion())) {
        eventEmitter.emit('policy_stream_unconfirmed');
        eventEmitter.emit(
          'message',
          new ProgressWarningPayload('Policy progress output could not be confirmed'),
        );
      }
    }
  }

  async installFirewallPolicy(
    scriptPath: string,
    eventEmitter: EventEmitter = new EventEmitter(),
    resetCrowdSecStatistics = false,
  ): Promise<string> {
    try {
      const pathUrl: string = this.url + '/api/v1/fwcloud_script/upload';

      const upload = (includeStatistics: boolean) =>
        this.withPolicyProgress(
          eventEmitter,
          async (streamId) => {
            const form = new FormData();
            form.append('dst_dir', './tmp');
            form.append('perms', 700);
            form.append('upload', fs.createReadStream(scriptPath));
            if (includeStatistics) form.append('crowdsec_reset_statistics', 'true');
            form.append('ws_id', streamId);
            eventEmitter.emit(
              'message',
              new ProgressInfoPayload(`Uploading firewall policy (${this.connectionData.host})`),
            );
            const config: AxiosRequestConfig = {
              ...this.config,
              timeout: 0,
              headers: {
                ...this.config.headers,
                ...form.getHeaders(),
                'X-FWCloud-Policy-Progress': 'structured',
              },
            };
            const response: AxiosResponse<string | { crowdsec?: { statistics_reset?: string } }> =
              await axios.post(pathUrl, form, config);
            if (typeof response.data === 'string' && response.data) {
              response.data
                .split('\n')
                .forEach((item) => eventEmitter.emit('message', new ProgressSSHCmdPayload(item)));
            }
            if (
              includeStatistics &&
              (typeof response.data !== 'object' ||
                response.data === null ||
                response.data.crowdsec?.statistics_reset !== 'completed')
            ) {
              eventEmitter.emit(
                'message',
                new ProgressWarningPayload(
                  'The firewall policy was installed, but CrowdSec statistics could not be reset or confirmed',
                ),
              );
            }
          },
          includeStatistics,
        );

      try {
        await upload(resetCrowdSecStatistics);
      } catch (error) {
        if (!resetCrowdSecStatistics || !rejectsPolicyParameter(error)) throw error;
        await upload(false);
        eventEmitter.emit('policy_legacy_installation');
        eventEmitter.emit(
          'message',
          new ProgressWarningPayload(
            'The firewall policy was installed, but CrowdSec statistics were not reset by the legacy agent',
          ),
        );
      }

      return 'DONE';
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.data?.recovery_status : undefined;
      if (status === 'restored' || status === 'failed' || status === 'unavailable') {
        const message = error.response?.data?.message || error.message;
        throw new PolicyInstallationError(message, status, error);
      }
      this.handleRequestException(error, eventEmitter);
    }
  }

  async enableAndRestartCrowdSecBouncer(): Promise<void> {
    const response = await axios.post(
      `${this.url}/api/v1/crowdsec/bouncer/enable-restart`,
      {},
      this.config,
    );
    if (
      response.status !== 200 ||
      response.data?.message !== 'CrowdSec Firewall Bouncer enabled and restarted'
    ) {
      throw new Error('Unexpected CrowdSec Firewall Bouncer activation response');
    }
  }

  async installCoordinatedFirewallPolicy(
    scriptPath: string,
    backupName: string,
    eventEmitter: EventEmitter = new EventEmitter(),
    resetCrowdSecStatistics = false,
  ): Promise<PolicyInstallationBackup | null> {
    if (!/^fwcloud-[0-9]{14}\.sh$/.test(backupName)) {
      throw new Error('Invalid policy backup name');
    }
    try {
      const upload = (coordinated: boolean, includeStatistics: boolean) =>
        this.withPolicyProgress(
          eventEmitter,
          async (streamId) => {
            const form = new FormData();
            form.append('dst_dir', './tmp');
            form.append('perms', 700);
            if (coordinated) form.append('backup_name', backupName);
            if (coordinated && includeStatistics) form.append('crowdsec_reset_statistics', 'true');
            form.append('upload', fs.createReadStream(scriptPath));
            form.append('ws_id', streamId);
            eventEmitter.emit(
              'message',
              new ProgressInfoPayload(`Uploading firewall policy (${this.connectionData.host})`),
            );
            const config: AxiosRequestConfig = {
              ...this.config,
              timeout: 0,
              headers: {
                ...this.config.headers,
                ...form.getHeaders(),
                'X-FWCloud-Policy-Progress': 'structured',
              },
            };
            return axios.post(`${this.url}/api/v1/fwcloud_script/upload`, form, config);
          },
          coordinated,
        );
      let response: AxiosResponse;
      let statisticsRequested = resetCrowdSecStatistics;
      try {
        response = await upload(true, statisticsRequested);
      } catch (error) {
        if (!rejectsPolicyParameter(error)) throw error;
        let coordinatedRetry: AxiosResponse | undefined;
        if (statisticsRequested) {
          try {
            coordinatedRetry = await upload(true, false);
            statisticsRequested = false;
            eventEmitter.emit('policy_legacy_crowdsec');
            eventEmitter.emit(
              'message',
              new ProgressWarningPayload(
                'The firewall policy was installed, but CrowdSec statistics were not reset by the legacy agent',
              ),
            );
          } catch (retryError) {
            if (!rejectsPolicyParameter(retryError)) throw retryError;
          }
        }
        if (coordinatedRetry) {
          response = coordinatedRetry;
        } else {
          try {
            await upload(false, false);
          } catch (retryError) {
            if (
              axios.isAxiosError(retryError) &&
              retryError.response?.status === 500 &&
              retryError.response?.data?.message === 'Command exit status not 0'
            ) {
              throw new PolicyInstallationError(
                retryError.response.data.message,
                'unavailable',
                retryError,
                'failed',
              );
            }
            throw retryError;
          }
          eventEmitter.emit('policy_legacy_installation');
          if (resetCrowdSecStatistics) {
            eventEmitter.emit(
              'message',
              new ProgressWarningPayload(
                'The firewall policy was installed, but CrowdSec statistics were not reset by the legacy agent',
              ),
            );
          }
          return null;
        }
      }
      const result = response.data;
      if (statisticsRequested && result?.crowdsec?.statistics_reset !== 'completed') {
        eventEmitter.emit(
          'message',
          new ProgressWarningPayload(
            'The firewall policy was installed, but CrowdSec statistics could not be reset or confirmed',
          ),
        );
      }
      if (result?.backup_name === null && result?.script_path === null) return null;
      if (result?.backup_name !== backupName || typeof result?.script_path !== 'string') {
        throw new Error('Unexpected coordinated policy installation response');
      }
      return { backupName, scriptPath: result.script_path };
    } catch (error) {
      if (error instanceof PolicyInstallationError) throw error;
      const status = axios.isAxiosError(error) ? error.response?.data?.recovery_status : undefined;
      const recoveryStatus =
        status === 'restored' || status === 'failed' || status === 'unavailable'
          ? status
          : 'unknown';
      throw new PolicyInstallationError(error.message, recoveryStatus, error);
    }
  }

  async recoverFirewallPolicy(
    backup: PolicyInstallationBackup,
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      const response = await this.withPolicyProgress(eventEmitter, (streamId) =>
        axios.post(
          `${this.url}/api/v1/fwcloud_script/recover`,
          {
            backup_name: backup.backupName,
            script_path: backup.scriptPath,
            ws_id: streamId,
          },
          {
            ...this.config,
            timeout: 0,
            headers: { ...this.config.headers, 'X-FWCloud-Policy-Progress': 'structured' },
          },
        ),
      );
      if (typeof response.data === 'string' && response.data) {
        response.data
          .split('\n')
          .forEach((line) => eventEmitter.emit('message', new ProgressSSHCmdPayload(line)));
      }
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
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
      const response: AxiosResponse<{ deleted_count: number }> = await axios.post(
        `${this.url}/api/v1/fwcloud_script/cleanup`,
        { cutoff: formattedCutoff },
        this.config,
      );
      if (
        response.status !== 200 ||
        !Number.isSafeInteger(response.data?.deleted_count) ||
        response.data.deleted_count < 0
      ) {
        throw new Error('Unexpected policy script cleanup response');
      }
      return response.data.deleted_count;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) {
        throw new PolicyScriptCleanupUnavailableError(error);
      }
      this.handleRequestException(error);
    }
  }

  async getFirewallPolicyScriptHistory(): Promise<PolicyScriptHistoryEntry[]> {
    try {
      const pathUrl: string = this.url + '/api/v1/fwcloud_script/history';
      const response: AxiosResponse<PolicyScriptHistoryEntry[]> = await axios.get(
        pathUrl,
        this.config,
      );

      if (response.status === 200) {
        return response.data;
      }

      throw new Error('Unexpected policy script history response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async getFirewallPolicyScriptContent(file: string): Promise<PolicyScriptContent> {
    try {
      const pathUrl: string = this.url + '/api/v1/fwcloud_script/content';
      const response: AxiosResponse<PolicyScriptContent> = await axios.post(
        pathUrl,
        { file },
        this.config,
      );

      if (response.status === 200) {
        return response.data;
      }

      throw new Error('Unexpected policy script content response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async compareFirewallPolicyScripts(
    file1: string,
    file2: string,
  ): Promise<PolicyScriptComparison> {
    try {
      const pathUrl: string = this.url + '/api/v1/fwcloud_script/diff';
      const response: AxiosResponse<PolicyScriptComparison> = await axios.post(
        pathUrl,
        { file1, file2 },
        this.config,
      );

      if (response.status === 200) {
        return response.data;
      }

      throw new Error('Unexpected policy script comparison response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async compareCurrentFirewallPolicy(sourcePath: string): Promise<CurrentPolicyComparison> {
    let temporaryPath: string;
    let result: CurrentPolicyComparison;
    let cleanupError: string | null = null;
    let uploadAttempted = false;
    try {
      const script = await fs.promises.readFile(sourcePath);
      uploadAttempted = true;
      const response = await axios.post<{ path: string }>(
        `${this.url}/api/v1/fwcloud_script/temporary`,
        script,
        {
          ...this.config,
          headers: { ...this.config.headers, 'Content-Type': 'application/octet-stream' },
        },
      );
      temporaryPath = response.data?.path;
      if (
        response.status !== 200 ||
        typeof temporaryPath !== 'string' ||
        !path.posix.isAbsolute(temporaryPath) ||
        path.posix.basename(temporaryPath) !== TEMPORARY_POLICY_SCRIPT_NAME
      ) {
        throw new Error('Unexpected temporary policy upload response');
      }
      const scriptName: string = require('../config/config').get('policy').script_name;
      if (
        !scriptName ||
        scriptName === '.' ||
        scriptName === '..' ||
        scriptName === TEMPORARY_POLICY_SCRIPT_NAME ||
        path.posix.basename(scriptName) !== scriptName
      ) {
        throw new Error('Invalid installed policy script name');
      }
      const installedPath = path.posix.join(path.posix.dirname(temporaryPath), scriptName);
      const comparison = await this.compareFirewallPolicyScripts(installedPath, temporaryPath);
      result = { status: 'compared', diff: comparison.diff, cleanupError: null };
    } catch (error) {
      if (
        axios.isAxiosError(error) &&
        error.response?.status === 400 &&
        error.response.data?.message === 'Installed policy script not found'
      ) {
        return { status: 'installed_script_missing' };
      }
      result = {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        cleanupError: null,
      };
    } finally {
      if (temporaryPath && path.posix.basename(temporaryPath) === TEMPORARY_POLICY_SCRIPT_NAME) {
        try {
          await axios.delete(`${this.url}/api/v1/fwcloud_script/temporary`, {
            ...this.config,
            data: { file: temporaryPath },
          });
        } catch (error) {
          cleanupError = error instanceof Error ? error.message : String(error);
        }
      } else if (uploadAttempted && result?.status === 'failed') {
        cleanupError = 'Unable to determine the temporary policy path for cleanup';
      }
    }
    return { ...result, cleanupError };
  }

  async installOpenVPNServerConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter?: EventEmitter,
  ): Promise<void> {
    try {
      const pathUrl: string = this.url + '/api/v1/openvpn/files/upload';
      const form = new FormData();
      form.append('dst_dir', dir);
      const applies2FAPermissions =
        dir.startsWith('/etc/openvpn/google-authenticator') ||
        (dir === '/etc/openvpn' &&
          configs.every((config) => config.name.endsWith('_2fa_users.txt')));
      form.append('perms', applies2FAPermissions ? 644 : 600);

      configs.forEach((config) => {
        eventEmitter.emit(
          'message',
          new ProgressInfoPayload(
            `Uploading OpenVPN configuration file '${dir}/${config.name}' to: (${this.connectionData.host})\n`,
          ),
        );
        form.append('data', config.content, config.name);
      });

      const requestConfig: AxiosRequestConfig = Object.assign({}, this.config);
      requestConfig.headers = Object.assign({}, requestConfig.headers, form.getHeaders());

      await axios.post(pathUrl, form, requestConfig);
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
      const pathUrl: string = this.url + '/api/v1/openvpn/files/upload';
      const form = new FormData();

      const requestConfig: AxiosRequestConfig = this.obtainRequestConfig(
        form,
        dir,
        configs,
        eventEmitter,
      );

      await axios.post(pathUrl, form, requestConfig);
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async uninstallOpenVPNConfigs(
    dir: string,
    files: string[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      files.forEach((file) => {
        eventEmitter.emit(
          'message',
          new ProgressInfoPayload(
            `Removing OpenVPN configuration file '${dir}/${file}' from: (${this.connectionData.host})\n`,
          ),
        );
      });

      const pathUrl: string = this.url + '/api/v1/openvpn/files/remove';

      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.data = {
        dir: dir,
        files: files,
      };

      await axios.delete(pathUrl, config);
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
      eventEmitter.emit(
        'message',
        new ProgressInfoPayload(
          `Preparing OpenVPN client configuration directory '${dir}' on: (${this.connectionData.host})\n`,
        ),
      );

      const pathUrl: string = this.url + '/api/v1/openvpn/dirs/ensure';
      await axios.put(
        pathUrl,
        {
          dir,
          owner: 'root',
          group,
          mode: '750',
        },
        this.config,
      );
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async removeOpenVPNClientConfigDirIfEmpty(
    dir: string,
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      eventEmitter.emit(
        'message',
        new ProgressInfoPayload(
          `Removing OpenVPN client configuration directory '${dir}' if empty from: (${this.connectionData.host})\n`,
        ),
      );

      const pathUrl: string = this.url + '/api/v1/openvpn/dirs/remove-empty';
      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.data = { dir };

      await axios.delete(pathUrl, config);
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
      const pathUrl: string = this.url + '/api/v1/wireguard/files/upload';
      const form = new FormData();
      form.append('dst_dir', dir);
      form.append('perms', 600);

      configs.forEach((config) => {
        eventEmitter.emit(
          'message',
          new ProgressInfoPayload(
            `Uploading WireGuard configuration file '${dir}/${config.name}' to: (${this.connectionData.host})\n`,
          ),
        );
        form.append('data', config.content, config.name);
      });

      const requestConfig: AxiosRequestConfig = Object.assign({}, this.config);
      requestConfig.headers = Object.assign({}, requestConfig.headers, form.getHeaders());

      await axios.post(pathUrl, form, requestConfig);
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async uninstallWireGuardConfigs(
    dir: string,
    files: string[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      files.forEach((file) => {
        eventEmitter.emit(
          'message',
          new ProgressInfoPayload(
            `Removing Wireguard configuration file '${dir}/${file}' from: (${this.connectionData.host})\n`,
          ),
        );
      });

      const pathUrl: string = this.url + '/api/v1/wireguard/files/remove';

      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.data = {
        dir: dir,
        files: files,
      };

      await axios.delete(pathUrl, config);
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
      const pathUrl: string = this.url + '/api/v1/ipsec/files/upload';
      const form = new FormData();
      form.append('dst_dir', dir);
      form.append('perms', 600);

      configs.forEach((config) => {
        eventEmitter.emit(
          'message',
          new ProgressInfoPayload(
            `Uploading IPSec configuration file '${dir}/${config.name}' to: (${this.connectionData.host})\n`,
          ),
        );
        form.append('data', config.content, config.name);
      });

      const requestConfig: AxiosRequestConfig = Object.assign({}, this.config);
      requestConfig.headers = Object.assign({}, requestConfig.headers, form.getHeaders());

      await axios.post(pathUrl, form, requestConfig);
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async uninstallIPSecConfigs(
    dir: string,
    files: string[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<void> {
    try {
      files.forEach((file) => {
        eventEmitter.emit(
          'message',
          new ProgressInfoPayload(
            `Removing IPSec configuration file '${dir}/${file}' from: (${this.connectionData.host})\n`,
          ),
        );
      });

      const pathUrl: string = this.url + '/api/v1/ipsec/files/remove';

      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.data = {
        dir: dir,
        files: files,
      };

      await axios.delete(pathUrl, config);
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async getFirewallInterfaces(): Promise<string> {
    try {
      const pathUrl: string = this.url + '/api/v1/interfaces/info';

      const response: AxiosResponse<string> = await axios.get(pathUrl, this.config);

      if (response.status === 200) {
        return response.data;
      }

      throw new Error('Unexpected getInterfaces response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async getFirewallIptablesSave(): Promise<string[]> {
    try {
      const pathUrl: string = this.url + '/api/v1/iptables-save/data';

      const response: AxiosResponse<string> = await axios.get(pathUrl, this.config);

      if (response.status === 200) {
        return response.data.split('\n');
      }

      throw new Error('Unexpected getInterfaces response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async readOpenVPNFile(dir: string, name: string): Promise<string> {
    try {
      const pathUrl: string = this.url + '/api/v1/openvpn/files/read';

      const requestConfig: AxiosRequestConfig = Object.assign({}, this.config);
      requestConfig.headers = Object.assign({}, requestConfig.headers, {
        'Content-Type': 'application/json',
      });

      const response: AxiosResponse<string> = await axios.put(
        pathUrl,
        {
          dir: dir,
          files: [name],
        },
        requestConfig,
      );

      if (response.status === 200) {
        return response.data;
      }

      throw new Error('Unexpected readOpenVPNFile response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async ccdHashList(dir: string, channel?: EventEmitter): Promise<CCDHash[]> {
    try {
      const pathUrl: string = this.url + '/api/v1/openvpn/files/sha256';

      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.headers['Content-Type'] = 'application/json';

      const response: AxiosResponse<string> = await axios.put(
        pathUrl,
        {
          dir: dir,
          files: [],
        },
        config,
      );

      if (response.status === 200) {
        return response.data
          .split('\n')
          .filter((item) => item !== '')
          .slice(1)
          .map((item) => ({
            filename: item.split(',')[0],
            hash: item.split(',')[1],
          }));
      }

      throw new Error('Unexpected ccdHashList response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async ping(): Promise<void> {
    try {
      const pathUrl: string = this.url + '/api/v1/ping';

      await axios.put(pathUrl, '', this.config);

      return;
    } catch (error) {
      return this.handleRequestException(error);
    }
  }

  async info(): Promise<FwcAgentInfo> {
    try {
      const pathUrl: string = this.url + '/api/v1/info';

      const response: AxiosResponse<FwcAgentInfo> = await axios.get(pathUrl, this.config);

      if (response.status === 200) {
        return response.data;
      }

      throw new Error('Unexpected FWCloud-Agent info response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async installPlugin(
    name: string,
    enabled: boolean,
    eventEmitter: EventEmitter = new EventEmitter(),
    options?: PluginInstallOptions,
  ): Promise<string> {
    try {
      const pathUrl: string = this.url + '/api/v1/plugin';

      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.headers['Content-Type'] = 'application/json';

      const params = {
        name: name,
        action: enabled ? 'enable' : 'disable',
        ws_id: await this.createPluginWebSocket(eventEmitter),
        server_cn: options?.serverCN ?? null,
        plugin_params: options?.pluginParams ?? null,
      };

      const requestConfig: AxiosRequestConfig = Object.assign({}, this.config);

      // Disable timeout and manage it from the WebSocket events.
      requestConfig.timeout = 0;

      await axios
        .post(pathUrl, params, requestConfig)
        .then((_) => {
          const endMessage: ProgressPayload = new ProgressPayload(
            'end',
            false,
            'Plugin action finished',
          );

          this.WSisClosed
            ? eventEmitter.emit('message', endMessage)
            : this.eventEmitterWSClose.on('close', () => eventEmitter.emit('message', endMessage));
        })
        .catch((err) => {
          this.handleRequestException(err, eventEmitter);
        });

      return '';
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  protected createWebSocket(
    eventEmitter: EventEmitter,
    allowCrowdSecProgress = false,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const pathUrl: string = this.ws_url + '/api/v1/ws';
      const ws = new WebSocket(pathUrl, {
        headers: {
          ['X-API-Key']: this.connectionData.apikey,
        },
        rejectUnauthorized: false,
      });
      let waiting_for_websocket_id = true;

      const timer = setTimeout(() => {
        ws.close();
        this.cancel_token.cancel('FWCloud-Agent communication timeout');
      }, app().config.get('openvpn.agent.plugins_timeout'));

      ws.on('message', (data) => {
        timer.refresh();

        const message =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Array.isArray(data)
                ? Buffer.concat(data).toString('utf8')
                : Buffer.from(data).toString('utf8');

        if (waiting_for_websocket_id) {
          waiting_for_websocket_id = false;
          resolve(message);
        } else {
          eventEmitter.emit('message', parseAgentProgressMessage(message, allowCrowdSecProgress));
        }
      });

      ws.on('close', () => {
        this.eventEmitterWSClose.emit('close');
        this.WSisClosed = true;
        clearTimeout(timer);
        ws.close();
        resolve('');
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        console.log(`WebSocket error: ${err}`);
        ws.close();
        reject(err);
      });
    });
  }

  protected createPluginWebSocket(eventEmitter: EventEmitter): Promise<string> {
    return new Promise((resolve, reject) => {
      const pathUrl: string = this.ws_url + '/api/v1/ws';
      const ws = new WebSocket(pathUrl, {
        headers: {
          ['X-API-Key']: this.connectionData.apikey,
        },
        rejectUnauthorized: false,
      });
      let waiting_for_websocket_id = true;

      const timer = setTimeout(() => {
        ws.close();
        this.cancel_token.cancel('FWCloud-Agent communication timeout');
      }, app().config.get('openvpn.agent.plugins_timeout'));

      ws.on('message', (data) => {
        timer.refresh();

        const message =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Array.isArray(data)
                ? Buffer.concat(data).toString('utf8')
                : Buffer.from(data).toString('utf8');

        if (waiting_for_websocket_id) {
          waiting_for_websocket_id = false;
          resolve(message);
        } else if (message !== 'ENABLED' && message !== 'DISABLED') {
          eventEmitter.emit('message', new ProgressPayload('ssh_cmd_output', false, message));
        }
      });

      ws.on('close', () => {
        this.eventEmitterWSClose.emit('close');
        this.WSisClosed = true;
        clearTimeout(timer);
        ws.close();
        resolve('');
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  protected createCrowdSecWebSocket(eventEmitter: EventEmitter): Promise<string> {
    return new Promise((resolve, reject) => {
      const pathUrl: string = this.ws_url + '/api/v1/ws';
      const ws = new WebSocket(pathUrl, {
        headers: {
          ['X-API-Key']: this.connectionData.apikey,
        },
        rejectUnauthorized: false,
      });
      let waitingForWebsocketId = true;
      let websocketClosed = false;

      const timer = setTimeout(() => {
        if (!websocketClosed) {
          ws.close();
        }

        if (waitingForWebsocketId) {
          reject(new HttpException('CrowdSec progress connection timed out', 504));
        } else {
          eventEmitter.emit(
            'message',
            new ProgressErrorPayload('ERROR: CrowdSec progress connection timed out\n'),
          );
        }
      }, app().config.get('openvpn.agent.plugins_timeout'));

      ws.on('message', (data) => {
        timer.refresh();

        const message =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Array.isArray(data)
                ? Buffer.concat(data).toString('utf8')
                : Buffer.from(data).toString('utf8');

        if (waitingForWebsocketId) {
          waitingForWebsocketId = false;
          resolve(message);
        } else {
          eventEmitter.emit('message', crowdSecProgressPayload(message));
        }
      });

      ws.on('close', () => {
        websocketClosed = true;
        clearTimeout(timer);

        if (waitingForWebsocketId) {
          reject(new HttpException('CrowdSec progress connection closed unexpectedly', 502));
        }
      });

      ws.on('error', () => {
        clearTimeout(timer);

        if (waitingForWebsocketId) {
          reject(new HttpException('CrowdSec progress connection failed', 502));
        } else {
          eventEmitter.emit(
            'message',
            new ProgressErrorPayload('ERROR: CrowdSec progress connection failed\n'),
          );
        }
      });
    });
  }

  async getRealtimeStatus(statusFilepath: string): Promise<string> {
    try {
      const urlPath: string = this.url + '/api/v1/openvpn/get/status/rt';
      const dir: string = path.dirname(statusFilepath);
      const filename: string = path.basename(statusFilepath);

      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.headers['Content-Type'] = 'application/json';

      const response: AxiosResponse<string> = await axios.put(
        urlPath,
        {
          dir: dir,
          files: [filename],
        },
        config,
      );

      if (response.status === 200) {
        return response.data;
      }

      throw new Error('Unexpected getRealtimeStatus response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async getOpenVPNHistoryFile(filepath: string): Promise<OpenVPNHistoryRecord[]> {
    try {
      const filename: string = path.basename(filepath);
      const dir: string = path.dirname(filepath);
      const pathUrl: string = this.url + '/api/v1/openvpn/get/status';

      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.headers['Content-Type'] = 'application/json';

      const response: AxiosResponse<string> = await axios.put(
        pathUrl,
        {
          dir,
          files: [filename],
        },
        config,
      );

      if (response.status === 200) {
        return response.data
          .split('\n')
          .filter((item) => item !== '')
          .slice(1)
          .map((item) => ({
            timestamp: parseInt(item.split(',')[0]),
            name: item.split(',')[1],
            address: item.split(',')[2],
            bytesReceived: parseInt(item.split(',')[3]),
            bytesSent: parseInt(item.split(',')[4]),
            connectedAtTimestampInSeconds: parseInt(item.split(',')[5]),
          }));
      }

      throw new Error('Unexpected getOpenVPNHistoryFile response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async syncOpenVPNStatusSampling(configData: OpenVPNStatusSamplingAgentConfig): Promise<void> {
    try {
      const pathUrl: string = this.url + '/api/v1/openvpn/status/sampling';

      const config: AxiosRequestConfig = Object.assign({}, this.config);
      config.headers['Content-Type'] = 'application/json';

      const response: AxiosResponse<{ accepted: boolean }> = await axios.put(
        pathUrl,
        {
          status_files: configData.statusFiles.map((statusFile) => ({
            path: statusFile.path,
            sampling_interval: statusFile.samplingInterval,
            request_max_lines: statusFile.requestMaxLines,
            cache_max_size: statusFile.cacheMaxSize,
          })),
        },
        config,
      );

      if (response.status === 200 && response.data.accepted) {
        return;
      }

      throw new Error('Unexpected syncOpenVPNStatusSampling response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async getOpenVPNStatusSamplingState(): Promise<OpenVPNStatusSamplingAgentState> {
    try {
      const pathUrl: string = this.url + '/api/v1/openvpn/status/sampling';
      const response: AxiosResponse<{
        accepted: boolean;
        status_files: {
          path: string;
          sampling_interval: number;
          request_max_lines: number;
          cache_max_size: number;
        }[];
      }> = await axios.get(pathUrl, this.config);

      if (response.status === 200 && response.data.accepted) {
        return {
          accepted: response.data.accepted,
          statusFiles: response.data.status_files.map((statusFile) => ({
            path: statusFile.path,
            samplingInterval: statusFile.sampling_interval,
            requestMaxLines: statusFile.request_max_lines,
            cacheMaxSize: statusFile.cache_max_size,
          })),
        };
      }

      throw new Error('Unexpected getOpenVPNStatusSamplingState response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async systemctlManagement(command: string, service: string): Promise<string> {
    try {
      const pathUrl: string = this.url + '/api/v1/systemctl';

      const systemCtlInfo: SystemCtlInfo = {
        command: command,
        service: service,
      };
      const response: AxiosResponse<string> = await axios.post(pathUrl, systemCtlInfo, this.config);
      if (response.status === 200) {
        return response.data;
      }
      throw new Error('Unexpected FWCloud-Agent info response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  async getCrowdSecStatus(): Promise<Record<string, unknown>> {
    try {
      const pathUrl: string = this.url + '/api/v1/crowdsec/status';
      const response: AxiosResponse<Record<string, unknown>> = await axios.get(
        pathUrl,
        this.config,
      );

      if (response.status === 200 && response.data && !Array.isArray(response.data)) {
        return response.data;
      }

      throw new Error('Unexpected CrowdSec status response');
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecCollections(installed?: boolean): Promise<Record<string, unknown>> {
    try {
      const params = installed === undefined ? undefined : { installed };
      return await this.runCrowdSecGetOperation('/api/v1/crowdsec/collections', params);
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecCollectionAcquisition(name: string): Promise<CrowdSecCollectionAcquisition> {
    try {
      const response = await axios.get<CrowdSecCollectionAcquisitionResponse>(
        this.url + '/api/v1/crowdsec/collections/acquisition',
        { ...this.config, params: { name } },
      );
      return this.crowdSecCollectionAcquisitionResponse(response);
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async updateCrowdSecCollectionAcquisition(
    acquisition: CrowdSecCollectionAcquisitionUpdate,
  ): Promise<CrowdSecCollectionAcquisition> {
    try {
      const response = await axios.put<CrowdSecCollectionAcquisitionResponse>(
        this.url + '/api/v1/crowdsec/collections/acquisition',
        {
          name: acquisition.name,
          log_paths: acquisition.logPaths,
        },
        this.config,
      );
      return this.crowdSecCollectionAcquisitionResponse(response);
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async selectCrowdSecCollectionAcquisitionParser(
    selection: CrowdSecCollectionAcquisitionParserSelection,
  ): Promise<CrowdSecCollectionAcquisition> {
    try {
      const response = await axios.put<CrowdSecCollectionAcquisitionResponse>(
        this.url + '/api/v1/crowdsec/collections/acquisition/parser',
        {
          name: selection.name,
          label_type: selection.labelType,
        },
        this.config,
      );
      return this.crowdSecCollectionAcquisitionResponse(response);
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async installCrowdSecCollection(name: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/collections/install', {
        name,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async removeCrowdSecCollection(name: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/collections/remove', {
        name,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async updateCrowdSecCollections(): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/collections/update', {});
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecConsoleStatus(): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecGetOperation('/api/v1/crowdsec/console/status');
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async enrollCrowdSecConsole(
    enrollment: CrowdSecConsoleEnrollment,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/console/enroll', {
        enrollment_key: enrollment.enrollmentKey,
        name: enrollment.name,
        tags: enrollment.tags,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecDecisions(query?: CrowdSecDecisionsQuery): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecGetOperation('/api/v1/crowdsec/decisions', {
        limit: query?.limit,
        scope: query?.scope,
        value: query?.value,
        decision_type: query?.decisionType,
        origin: query?.origin,
        scenario: query?.scenario,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async deleteCrowdSecDecision(id: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecDeleteOperation(
        `/api/v1/crowdsec/decisions/${encodeURIComponent(id)}`,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async flushCrowdSecDecisions(confirm: boolean): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/decisions/flush', {
        confirm,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecAlerts(query?: CrowdSecAlertsQuery): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecGetOperation('/api/v1/crowdsec/alerts', {
        limit: query?.limit,
        since: query?.since,
        until: query?.until,
        scenario: query?.scenario,
        type: query?.decisionType,
        scope: query?.scope,
        value: query?.value,
        ip: query?.ip,
        range: query?.range,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecBouncers(): Promise<CrowdSecBouncers> {
    try {
      return this.crowdSecBouncersResponse(
        await this.runCrowdSecGetOperation('/api/v1/crowdsec/bouncers'),
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecFirewallBouncerStatistics(): Promise<CrowdSecFirewallBouncerStatisticsSamples> {
    try {
      const response: AxiosResponse<CrowdSecFirewallBouncerStatisticsSamplesResponse> =
        await axios.get(this.url + '/api/v1/crowdsec/bouncer/statistics', this.config);

      return this.crowdSecFirewallBouncerStatisticsSamplesResponse(response);
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async takeCrowdSecFirewallBouncerStatistics(): Promise<CrowdSecFirewallBouncerStatisticsSamples> {
    try {
      const response: AxiosResponse<CrowdSecFirewallBouncerStatisticsSamplesResponse> =
        await axios.put(this.url + '/api/v1/crowdsec/bouncer/statistics/samples', {}, this.config);

      return this.crowdSecFirewallBouncerStatisticsSamplesResponse(response);
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecFirewallBouncerStatisticsSampling(): Promise<CrowdSecFirewallBouncerStatisticsSamplingConfig> {
    try {
      const response: AxiosResponse<CrowdSecFirewallBouncerStatisticsSamplingResponse> =
        await axios.get(this.url + '/api/v1/crowdsec/bouncer/statistics/sampling', this.config);

      if (response.status === 200 && response.data) {
        return {
          enabled: response.data.enabled,
          samplingInterval: response.data.sampling_interval,
          requestMaxSamples: response.data.request_max_samples,
          cacheMaxSize: response.data.cache_max_size,
        };
      }

      throw new Error('Unexpected CrowdSec Firewall Bouncer statistics sampling response');
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async updateCrowdSecFirewallBouncerStatisticsSampling(
    sampling: CrowdSecFirewallBouncerStatisticsSamplingConfig,
  ): Promise<void> {
    try {
      const response = await axios.put(
        this.url + '/api/v1/crowdsec/bouncer/statistics/sampling',
        {
          enabled: sampling.enabled,
          sampling_interval: sampling.samplingInterval,
          request_max_samples: sampling.requestMaxSamples,
          cache_max_size: sampling.cacheMaxSize,
        },
        this.config,
      );

      if (response.status === 200) {
        return;
      }

      throw new Error('Unexpected CrowdSec Firewall Bouncer statistics sampling update response');
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async registerCrowdSecBouncer(name: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/bouncers/register', {
        name,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async removeCrowdSecBouncer(name: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecDeleteOperation(
        `/api/v1/crowdsec/bouncers/${encodeURIComponent(name)}`,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async installCrowdSec(
    eventEmitter?: EventEmitter,
    backend?: CrowdSecFirewallBackend,
    managedBouncerName?: string,
  ): Promise<Record<string, unknown>> {
    try {
      const pathUrl: string = this.url + '/api/v1/crowdsec/install';
      const response = await this.runCrowdSecOperation(
        pathUrl,
        {
          ...(backend === undefined ? {} : { backend }),
          ...(managedBouncerName === undefined ? {} : { managed_bouncer_name: managedBouncerName }),
        },
        eventEmitter,
      );

      return response;
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async installCrowdSecBouncer(
    eventEmitter?: EventEmitter,
    managedBouncerName?: string,
  ): Promise<Record<string, unknown>> {
    try {
      const pathUrl: string = this.url + '/api/v1/crowdsec/bouncer/install';
      const response = await this.runCrowdSecOperation(
        pathUrl,
        managedBouncerName === undefined ? {} : { managed_bouncer_name: managedBouncerName },
        eventEmitter,
      );

      return response;
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async uninstallCrowdSec(
    confirm: boolean,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    try {
      const pathUrl: string = this.url + '/api/v1/crowdsec/uninstall';
      const response = await this.runCrowdSecOperation(pathUrl, { confirm }, eventEmitter);

      return response;
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async uninstallCrowdSecBouncer(
    confirm: boolean,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    try {
      const pathUrl: string = this.url + '/api/v1/crowdsec/bouncer/uninstall';
      return await this.runCrowdSecOperation(pathUrl, { confirm }, eventEmitter);
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async configureCrowdSecCentralLapi(listenUri: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/lapi/central/configure', {
        listen_uri: listenUri,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async checkCrowdSecLapiConnectivity(lapiUrl: string): Promise<CrowdSecLapiConnectivityCheck> {
    try {
      return (await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/lapi/connectivity', {
        lapi_url: lapiUrl,
      })) as CrowdSecLapiConnectivityCheck;
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecLapiReplicationReadiness(): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecGetOperation('/api/v1/crowdsec/lapi/replication/readiness');
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async exportCrowdSecMachineCredentials(name: string): Promise<CrowdSecMachineCredentials> {
    try {
      return (await this.runCrowdSecOperation(
        this.url + '/api/v1/crowdsec/machines/' + encodeURIComponent(name) + '/credentials/export',
        {},
      )) as CrowdSecMachineCredentials;
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async replicateCrowdSecLapiMachine(
    name: string,
    password: string,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + '/api/v1/crowdsec/lapi/machines/replicate',
        {
          name,
          password,
        },
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async replicateCrowdSecLapiBouncer(
    name: string,
    apiKey: string,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + '/api/v1/crowdsec/lapi/bouncers/replicate',
        { name, api_key: apiKey },
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async getCrowdSecLapiMachines(): Promise<CrowdSecLapiMachines> {
    try {
      return (await this.runCrowdSecGetOperation(
        '/api/v1/crowdsec/lapi/machines',
      )) as CrowdSecLapiMachines;
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async validateCrowdSecLapiMachine(name: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + `/api/v1/crowdsec/lapi/machines/${encodeURIComponent(name)}/validate`,
        {},
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async removeCrowdSecLapiMachine(name: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecDeleteOperation(
        `/api/v1/crowdsec/lapi/machines/${encodeURIComponent(name)}`,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async installCrowdSecMachine(
    installation: CrowdSecMachineInstall,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + '/api/v1/crowdsec/install',
        {
          mode: 'machine',
          machine_name: installation.machineName,
          lapi_url: installation.lapiUrl,
          ...(installation.localRemediation === undefined
            ? {}
            : { local_remediation: installation.localRemediation }),
          ...(installation.backend === undefined ? {} : { backend: installation.backend }),
          ...(installation.bouncerApiKey === undefined
            ? {}
            : { bouncer_api_key: installation.bouncerApiKey }),
          ...(installation.continueWithoutLapiConnectivity === true
            ? { continue_without_lapi_connectivity: true }
            : {}),
        },
        eventEmitter,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async activateCrowdSecMachine(
    activation: CrowdSecMachineActivation,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + '/api/v1/crowdsec/lapi/machines/activate',
        {
          machine_name: activation.machineName,
          local_remediation: activation.localRemediation,
          backend: activation.backend,
          ...(activation.bouncerApiKey === undefined
            ? {}
            : { bouncer_api_key: activation.bouncerApiKey }),
        },
        eventEmitter,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async reauthenticateCrowdSecMachine(
    reauthentication: CrowdSecMachineReauthentication,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + '/api/v1/crowdsec/lapi/machines/reauthenticate',
        {
          machine_name: reauthentication.machineName,
          lapi_url: reauthentication.lapiUrl,
        },
        eventEmitter,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async resumeCrowdSecMachine(
    machineName: string,
    localRemediation: boolean,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + '/api/v1/crowdsec/lapi/machines/resume',
        {
          machine_name: machineName,
          local_remediation: localRemediation,
        },
        eventEmitter,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async preflightCrowdSecTransition(
    transition: CrowdSecTransitionPrepare,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    return this.runCrowdSecTransitionOperation(
      '/api/v1/crowdsec/transitions/preflight',
      transition,
      eventEmitter,
    );
  }

  async prepareCrowdSecTransition(
    transition: CrowdSecTransitionPrepare,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    return this.runCrowdSecTransitionOperation(
      '/api/v1/crowdsec/transitions/prepare',
      transition,
      eventEmitter,
    );
  }

  async activateCrowdSecTransition(
    transition: CrowdSecTransitionActivation,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + '/api/v1/crowdsec/transitions/activate',
        {
          transition_id: transition.transitionId,
          ...(transition.bouncerApiKey === undefined
            ? {}
            : { bouncer_api_key: transition.bouncerApiKey }),
        },
        eventEmitter,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  async finalizeCrowdSecTransition(transitionId: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/transitions/finalize', {
        transition_id: transitionId,
        confirm: true,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  async recoverCrowdSecTransition(transitionId: string): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(this.url + '/api/v1/crowdsec/transitions/recover', {
        transition_id: transitionId,
        confirm: true,
      });
    } catch (error) {
      this.handleCrowdSecRequestException(error);
    }
  }

  private async runCrowdSecTransitionOperation(
    path: string,
    transition: CrowdSecTransitionPrepare,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.runCrowdSecOperation(
        this.url + path,
        {
          transition_id: transition.transitionId,
          confirm: transition.confirm,
          expected: this.crowdSecTransitionTarget(transition.expected),
          target: this.crowdSecTransitionTarget(transition.target),
          authority_changed: transition.authorityChanged,
          ...(transition.backend === undefined ? {} : { backend: transition.backend }),
          ...(transition.managedBouncerName === undefined
            ? {}
            : { managed_bouncer_name: transition.managedBouncerName }),
          ...(transition.machineConnectivityPending ? { machine_connectivity_pending: true } : {}),
        },
        eventEmitter,
      );
    } catch (error) {
      this.handleCrowdSecRequestException(error, eventEmitter);
    }
  }

  private crowdSecTransitionTarget(target: CrowdSecTransitionTarget) {
    return {
      mode: target.mode,
      local_remediation: target.localRemediation,
      ...(target.machineName === undefined ? {} : { machine_name: target.machineName }),
      ...(target.lapiUrl === undefined ? {} : { lapi_url: target.lapiUrl }),
    };
  }

  private async runCrowdSecGetOperation(
    path: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestConfig: AxiosRequestConfig = Object.assign({}, this.config, { params });
    const response: AxiosResponse<Record<string, unknown>> = await axios.get(
      this.url + path,
      requestConfig,
    );

    return this.crowdSecOperationResponse(response);
  }

  private async runCrowdSecDeleteOperation(path: string): Promise<Record<string, unknown>> {
    const response: AxiosResponse<Record<string, unknown>> = await axios.delete(
      this.url + path,
      this.config,
    );

    return this.crowdSecOperationResponse(response);
  }

  private async runCrowdSecOperation(
    pathUrl: string,
    params: Record<string, unknown>,
    eventEmitter?: EventEmitter,
  ): Promise<Record<string, unknown>> {
    const requestParams = { ...params };
    const requestConfig: AxiosRequestConfig = Object.assign({}, this.config);

    if (eventEmitter) {
      requestParams.ws_id = await this.createCrowdSecWebSocket(eventEmitter);
      requestConfig.timeout = 0;
    }

    const response: AxiosResponse<Record<string, unknown>> = await axios.post(
      pathUrl,
      requestParams,
      requestConfig,
    );

    return this.crowdSecOperationResponse(response);
  }

  private crowdSecOperationResponse(
    response: AxiosResponse<Record<string, unknown>>,
  ): Record<string, unknown> {
    if (response.status === 200 && response.data && !Array.isArray(response.data)) {
      return response.data;
    }

    throw new Error('Unexpected CrowdSec operation response');
  }

  private crowdSecBouncersResponse(response: Record<string, unknown>): CrowdSecBouncers {
    if (!Array.isArray(response.bouncers)) {
      throw new Error('Unexpected CrowdSec Bouncers response');
    }

    return {
      bouncers: response.bouncers.map((value): CrowdSecBouncer => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('Unexpected CrowdSec Bouncer response');
        }
        const bouncer = value as Record<string, unknown>;
        if (typeof bouncer.name !== 'string' || typeof bouncer.revoked !== 'boolean') {
          throw new Error('Unexpected CrowdSec Bouncer response');
        }

        return {
          name: bouncer.name,
          type: this.optionalCrowdSecBouncerString(bouncer.type),
          ip_address: this.optionalCrowdSecBouncerString(bouncer.ip_address),
          os: this.optionalCrowdSecBouncerString(bouncer.os),
          revoked: bouncer.revoked,
          last_pull: this.optionalCrowdSecBouncerString(bouncer.last_pull),
        };
      }),
    };
  }

  private optionalCrowdSecBouncerString(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
  }

  private crowdSecFirewallBouncerStatisticsSamplesResponse(
    response: AxiosResponse<CrowdSecFirewallBouncerStatisticsSamplesResponse>,
  ): CrowdSecFirewallBouncerStatisticsSamples {
    if (response.status === 200 && response.data && Array.isArray(response.data.samples)) {
      return {
        state: response.data.state,
        samples: response.data.samples.map((sample) => ({
          collectedAt: sample.collected_at,
          policyGeneration: sample.policy_generation,
          ipv4Input: sample.ipv4_input,
          ipv4Forward: sample.ipv4_forward,
          ipv6Input: sample.ipv6_input,
          ipv6Forward: sample.ipv6_forward,
          addresses: sample.addresses,
        })),
      };
    }

    throw new Error('Unexpected CrowdSec Firewall Bouncer statistics response');
  }

  private crowdSecCollectionAcquisitionResponse(
    response: AxiosResponse<CrowdSecCollectionAcquisitionResponse>,
  ): CrowdSecCollectionAcquisition {
    const acquisition = response.data;
    const validState = [
      'ready',
      'automatic_configuration_unavailable',
      'manual_review_required',
    ].includes(acquisition?.state);
    const validStringArray = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((entry) => typeof entry === 'string');

    if (
      response.status === 200 &&
      acquisition &&
      typeof acquisition.collection === 'string' &&
      typeof acquisition.file_path === 'string' &&
      validState &&
      (acquisition.label_type === undefined || typeof acquisition.label_type === 'string') &&
      validStringArray(acquisition.candidate_label_types) &&
      validStringArray(acquisition.log_paths) &&
      typeof acquisition.message === 'string'
    ) {
      return {
        collection: acquisition.collection,
        filePath: acquisition.file_path,
        state: acquisition.state,
        ...(acquisition.label_type === undefined ? {} : { labelType: acquisition.label_type }),
        candidateLabelTypes: acquisition.candidate_label_types,
        logPaths: acquisition.log_paths,
        message: acquisition.message,
      };
    }

    throw new Error('Unexpected CrowdSec collection acquisition response');
  }

  private handleCrowdSecRequestException(error: unknown, eventEmitter?: EventEmitter): never {
    let exception: HttpException;

    if (error instanceof HttpException) {
      exception = error;
    } else if (axios.isAxiosError(error)) {
      const responseData = error.response?.data;
      const code = responseData?.code;
      if (code) {
        exception = crowdSecAgentErrorToHttpException(
          code,
          crowdSecCollectionAcquisitionPathConflict(responseData),
          responseData?.message,
        );
      } else if (error.code === 'ECONNABORTED') {
        exception = new HttpException('CrowdSec agent request timed out', 504);
      } else if (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET') {
        exception = new HttpException('CrowdSec agent is unavailable', 503);
      } else {
        exception = crowdSecAgentErrorToHttpException(null);
      }
    } else {
      exception = crowdSecAgentErrorToHttpException(null);
    }

    eventEmitter?.emit('message', new ProgressErrorPayload(`ERROR: ${exception.message}\n`));

    throw exception;
  }

  async checkVPNReloadSupport(): Promise<void> {
    try {
      const { status } = await axios.get(`${this.url}/api/v1/systemctl/vpn/reload`, this.config);
      if (status !== 204) throw new HttpException('Checked VPN reload is unavailable', 501);
    } catch (error) {
      if (axios.isAxiosError(error) && [404, 405].includes(error.response?.status)) {
        throw new HttpException('Checked VPN reload is unavailable', 501);
      }
      this.handleRequestException(error);
    }
  }

  async reloadVPNService(service: string): Promise<void> {
    try {
      const { status } = await axios.post(
        `${this.url}/api/v1/systemctl/vpn/reload`,
        { service },
        this.config,
      );
      if (status !== 204) throw new Error('Unconfirmed VPN reload response');
    } catch (error) {
      this.handleRequestException(error);
    }
  }

  protected handleRequestException(error: Error, eventEmitter?: EventEmitter) {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNABORTED' && new RegExp(/timeout/).test(error.message)) {
        eventEmitter?.emit('message', new ProgressErrorPayload(`ERROR: Timeout\n`));
        throw new HttpException(`ECONNABORTED: Timeout`, 400);
      }

      if (error.code === 'ERR_BAD_REQUEST') {
        eventEmitter?.emit(
          'message',
          new ProgressErrorPayload(`ERROR: Bad Request: ${error.response.data.message}\n`),
        );
        throw new HttpException(`ERR_BAD_REQUEST: ${error.response.data.message}\n`, 400);
      }

      if (error.code === 'ERR_BAD_REQUEST') {
        eventEmitter?.emit(
          'message',
          new ProgressErrorPayload(`ERROR: Bad Request: ${error.response.data.message}\n`),
        );
        throw new HttpException(`ERR_BAD_REQUEST: ${error.response.data.message}\n`, 400);
      }

      if (error.response?.data?.message) {
        eventEmitter?.emit(
          'message',
          new ProgressErrorPayload(`ERROR: ${error.response.data.message}\n`),
        );
        let message = error.response.data.message;

        if (error.response.data.message === 'API key not found') {
          message = `ApiKeyNotFound: ${error.response.data.message}`;
        }

        if (error.response.data.message === 'Invalid API key') {
          message = `ApiKeyNotValid: ${error.response.data.message}`;
        }

        if (
          error.response.data.message === 'Authorization error, access from your IP is not allowed'
        ) {
          message = `NotAllowedIP: ${error.response.data.message}`;
        }

        if (error.response.data.message === 'Directory not found') {
          message = `DirNotFound: ${error.response.data.message}`;
        }

        throw new HttpException(message, error.response.status);
      }
    }

    return super.handleRequestException(error, eventEmitter);
  }

  async installHAPRoxyConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<string> {
    try {
      const pathUrl: string = this.url + '/api/v1/daemon/config/upload';
      const form: FormData = new FormData();

      const requestConfig: AxiosRequestConfig = this.obtainRequestConfig(
        form,
        dir,
        configs,
        eventEmitter,
      );

      requestConfig.timeout = 0;

      requestConfig.headers = Object.assign({}, requestConfig.headers, form.getHeaders());

      const response: AxiosResponse<string> = await axios.post(pathUrl, form, requestConfig);

      response.data
        .split('\n')
        .forEach((item) => eventEmitter.emit('message', new ProgressSSHCmdPayload(item)));

      return 'DONE';
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async installDHCPConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter: EventEmitter = new EventEmitter(),
  ): Promise<string> {
    try {
      const pathUrl: string = this.url + '/api/v1/daemon/config/upload';
      const form: FormData = new FormData();

      const requestConfig: AxiosRequestConfig = this.obtainRequestConfig(
        form,
        dir,
        configs,
        eventEmitter,
      );

      requestConfig.timeout = 0;

      requestConfig.headers = Object.assign({}, requestConfig.headers, form.getHeaders());

      const response: AxiosResponse<string> = await axios.post(pathUrl, form, requestConfig);

      response.data
        .split('\n')
        .forEach((item) => eventEmitter.emit('message', new ProgressSSHCmdPayload(item)));

      return 'DONE';
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  async installKeepalivedConfigs(
    dir: string,
    configs: { name: string; content: string }[],
    eventEmitter?: EventEmitter,
  ): Promise<string> {
    try {
      const pathUrl: string = this.url + '/api/v1/daemon/config/upload';

      const form: FormData = new FormData();

      const requestConfig: AxiosRequestConfig = this.obtainRequestConfig(
        form,
        dir,
        configs,
        eventEmitter,
      );

      requestConfig.timeout = 0;

      requestConfig.headers = Object.assign({}, requestConfig.headers, form.getHeaders());

      const response: AxiosResponse<string> = await axios.post(pathUrl, form, requestConfig);

      response.data
        .split('\n')
        .forEach((item) => eventEmitter.emit('message', new ProgressSSHCmdPayload(item)));

      return 'DONE';
    } catch (error) {
      this.handleRequestException(error, eventEmitter);
    }
  }

  private obtainRequestConfig(
    form: FormData,
    dir: string,
    configs: {
      name: string;
      content: string;
    }[],
    eventEmitter: EventEmitter,
  ) {
    form.append('dst_dir', dir);
    form.append('perms', 644);

    configs.forEach((config) => {
      form.append('data', config.content, config.name);
      eventEmitter.emit(
        'message',
        new ProgressInfoPayload(
          `Uploading configuration file '${dir}/${config.name}' to: (${this.connectionData.host})\n`,
        ),
      );
    });

    const requestConfig: AxiosRequestConfig = Object.assign({}, this.config);
    requestConfig.headers = Object.assign({}, requestConfig.headers, form.getHeaders());
    return requestConfig;
  }
}
