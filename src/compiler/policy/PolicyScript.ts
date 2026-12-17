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
 * Property Model to manage compilation process
 *
 * @property RuleCompileModel
 * @type /models/compile/
 */
import { Firewall, FireWallOptMask, PolicyCompilationMode } from '../../models/firewall/Firewall';
import { ProgressNoticePayload, ProgressPayload } from '../../sockets/messages/socket-message';
import { AvailablePolicyCompilers, PolicyCompiler } from './PolicyCompiler';
import { crowdSecBlockingNftCounter, RuleCompilationResult } from './PolicyCompilerTools';
import { PolicyTypesMap } from '../../models/policy/PolicyType';
import { PolicyRule } from '../../models/policy/PolicyRule';
import { RoutingCompiled, RoutingCompiler } from '../routing/RoutingCompiler';
import fs from 'fs';
import { finished } from 'stream/promises';
import {
  RouteData,
  RoutingTableService,
} from '../../models/routing/routing-table/routing-table.service';
import { app } from '../../fonaments/abstract-application';
import { RoutingTable } from '../../models/routing/routing-table/routing-table.model';
import { RouteItemForCompiler, RoutingRuleItemForCompiler } from '../../models/routing/shared';
import {
  RoutingRulesData,
  RoutingRuleService,
} from '../../models/routing/routing-rule/routing-rule.service';
import { EventEmitter } from 'typeorm/platform/PlatformTools';
import * as path from 'path';
import { mkdirpSync } from 'fs-extra';
import { typeMap } from '../../config/policy/dangerousRules';

const config = require('../../config/config');
const fwcError = require('../../utils/error_table');

const formatLocalDate = (date: Date): string =>
  `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, '0')}-${date
    .getDate()
    .toString()
    .padStart(2, '0')} ${date.getHours().toString().padStart(2, '0')}:${date
    .getMinutes()
    .toString()
    .padStart(2, '0')}:${date.getSeconds().toString().padStart(2, '0')}`;

export class PolicyScript {
  private routingCompiler: RoutingCompiler;
  private policyCompiler: AvailablePolicyCompilers;
  private policyCompilationMode: PolicyCompilationMode;
  private restoreExecutions: Map<string, number> = new Map();
  private restoreFilterPolicies: Set<string> = new Set();
  private path: string;
  private stream: any;

  constructor(
    private dbCon: any,
    private fwcloud: number,
    private firewall: number,
    private channel: EventEmitter = new EventEmitter(),
  ) {
    this.routingCompiler = new RoutingCompiler();
    this.buildPath();
  }

  public getScriptPath(): string {
    return this.path;
  }

  private buildPath(): void {
    this.path = path.join(
      config.get('policy').data_dir,
      this.fwcloud.toString(),
      this.firewall.toString(),
      config.get('policy').script_name,
    );

    mkdirpSync(path.dirname(this.path));
  }

  private greetingMessage(): Promise<void> {
    this.stream.write(
      'greeting_msg() {\n' +
        '  log "FWCloud.net - Loading firewall policy compiled at $FWCLOUD_COMPILATION_DATE (UTC: $FWCLOUD_COMPILATION_DATE_UTC)"\n' +
        '}\n',
    );
    return;
  }

  private async dumpFirewallOptions(): Promise<void> {
    const options = await Firewall.getFirewallOptions(this.fwcloud, this.firewall);

    this.stream.write(
      'options_load() {\n' + '  echo\n' + '  echo "OPTIONS"\n' + '  echo "-------"\n',
    );

    // IPv4 packet forwarding
    const ipv4ForwardingAction = options & FireWallOptMask.IPv4_FORWARDING ? '1' : '0';
    this.stream.write(
      '  if [ -z "$SYSCTL" ]; then\n' +
        `    echo ${ipv4ForwardingAction} > /proc/sys/net/ipv4/ip_forward\n` +
        '  else\n' +
        `    $SYSCTL -w net.ipv4.conf.all.forwarding=${ipv4ForwardingAction}\n` +
        '  fi\n\n',
    );

    // IPv6 packet forwarding
    const ipv6ForwardingAction = options & FireWallOptMask.IPv6_FORWARDING ? '1' : '0';
    this.stream.write(`  $SYSCTL -w net.ipv6.conf.all.forwarding=${ipv6ForwardingAction}\n`);

    if (options & FireWallOptMask.DOCKER_COMPAT) this.stream.write('\n  DOCKER_COMPATIBILITY=1\n');

    this.stream.write('}\n\n');

    this.channel.emit(
      'message',
      new ProgressNoticePayload(
        `--- STATE${options & FireWallOptMask.STATEFUL ? 'FUL' : 'LESS'} FIREWALL ---`,
        true,
      ),
    );
    return;
  }

  private async dumpCompilation(
    type: number,
    options: { plain?: boolean } = {},
  ): Promise<RuleCompilationResult[]> {
    const rulesCompiled = await this.compileRules(type);

    const dangerous: Array<RuleCompilationResult> = [];

    if (this.useOptimizedPolicyCompilation() && !options.plain) {
      let optimized = '';
      let optimizedBuffer = '';
      let optimizedRuleLabels: string[] = [];

      const flushOptimizedBuffer = () => {
        if (!optimizedBuffer) return;
        optimized += this.renderOptimizedPolicyCommands(optimizedBuffer);
        if (optimizedRuleLabels.length > 0) {
          optimized += `${optimizedRuleLabels.join('\n')}\n`;
        }
        optimizedBuffer = '';
        optimizedRuleLabels = [];
      };

      for (let i = 0; i < rulesCompiled.length; i++) {
        const rule = rulesCompiled[i];
        if (rule.dangerousRuleData) dangerous.push(rule);
        if (!rule.active) continue;

        if (this.isOptimizedScriptRule(rule.cs)) {
          flushOptimizedBuffer();
          optimized = optimized.replace(/\n*$/, '\n\n');
          optimized += `echo "Rule ${i + 1} (ID: ${rule.id})"\n`;
          optimized += this.formatOptimizedScriptRule(rule.cs);
          continue;
        }

        optimizedBuffer += `# Rule ${i + 1} (ID: ${rule.id})\n`;
        optimizedBuffer += rule.cs;
        if (!rule.cs.endsWith('\n')) optimizedBuffer += '\n';
        optimizedRuleLabels.push(`echo "Rule ${i + 1} (ID: ${rule.id})"`);
      }

      flushOptimizedBuffer();
      optimized = optimized.replace(/\n+$/, '\n');
      this.stream.write(optimized);
      return dangerous;
    }

    let cs = '';
    for (let i = 0; i < rulesCompiled.length; i++) {
      const rule = rulesCompiled[i];
      if (options.plain) {
        if (rule.comment) cs += `# ${rule.comment.replace(/\n/g, '\n# ')}\n`;
        if (rule.active)
          cs += this.useOptimizedPolicyCompilation()
            ? this.renderOptimizedPolicyCommands(rule.cs)
            : rule.cs;
      } else {
        cs += `\necho "Rule ${i + 1} (ID: ${rule.id})${!rule.active ? ' [DISABLED]' : ''}"\n`;
        if (rule.comment) cs += `# ${rule.comment.replace(/\n/g, '\n# ')}\n`;
        if (rule.active)
          cs += this.useOptimizedPolicyCompilation()
            ? this.renderOptimizedPolicyCommands(rule.cs)
            : rule.cs;
      }
      if (rule.dangerousRuleData) dangerous.push(rule);
    }
    this.stream.write(cs);
    return dangerous;
  }

  private async compileRules(type: number): Promise<RuleCompilationResult[]> {
    const rulesData: any = await PolicyRule.getPolicyData(
      'compiler',
      this.dbCon,
      this.fwcloud,
      this.firewall,
      type,
      null,
      null,
    );

    return PolicyCompiler.compile(this.policyCompiler, rulesData, this.channel);
  }

  private async dumpVyOSPolicy(): Promise<RuleCompilationResult[]> {
    type ProgressNoticeConfig = { text: string; highlight?: boolean };
    type VyOSChainConfig = {
      title: string;
      underline: string;
      type: number;
      progress?: ProgressNoticeConfig[];
    };
    type VyOSSectionConfig = {
      banner: string[];
      progress?: ProgressNoticeConfig[];
      chains: VyOSChainConfig[];
    };

    let dangerous: Array<RuleCompilationResult> = [];

    const sections: VyOSSectionConfig[] = [
      {
        banner: [
          'echo',
          'echo "***********************"',
          'echo "* FILTER TABLE (IPv4) *"',
          'echo "***********************"',
        ],
        progress: [{ text: 'FILTER TABLE (IPv4):', highlight: true }],
        chains: [
          {
            title: 'INPUT CHAIN',
            underline: '-----------',
            type: PolicyTypesMap.get('IPv4:INPUT'),
            progress: [{ text: 'INPUT CHAIN:', highlight: true }],
          },
          {
            title: 'OUTPUT CHAIN',
            underline: '------------',
            type: PolicyTypesMap.get('IPv4:OUTPUT'),
            progress: [{ text: 'OUTPUT CHAIN:', highlight: true }],
          },
          {
            title: 'FORWARD CHAIN',
            underline: '-------------',
            type: PolicyTypesMap.get('IPv4:FORWARD'),
            progress: [{ text: 'FORWARD CHAIN:', highlight: true }],
          },
        ],
      },
      {
        banner: [
          'echo',
          'echo "********************"',
          'echo "* NAT TABLE (IPv4) *"',
          'echo "********************"',
        ],
        progress: [{ text: 'NAT TABLE (IPv4):', highlight: true }],
        chains: [
          {
            title: 'SNAT',
            underline: '----',
            type: PolicyTypesMap.get('IPv4:SNAT'),
            progress: [{ text: 'SNAT:', highlight: true }],
          },
          {
            title: 'DNAT',
            underline: '----',
            type: PolicyTypesMap.get('IPv4:DNAT'),
            progress: [{ text: 'DNAT:', highlight: true }],
          },
        ],
      },
      {
        banner: [
          'echo',
          'echo "***********************"',
          'echo "* FILTER TABLE (IPv6) *"',
          'echo "***********************"',
        ],
        progress: [{ text: '' }, { text: '' }, { text: 'FILTER TABLE (IPv6):', highlight: true }],
        chains: [
          {
            title: 'INPUT CHAIN',
            underline: '-----------',
            type: PolicyTypesMap.get('IPv6:INPUT'),
            progress: [{ text: 'INPUT CHAIN:', highlight: true }],
          },
          {
            title: 'OUTPUT CHAIN',
            underline: '------------',
            type: PolicyTypesMap.get('IPv6:OUTPUT'),
            progress: [{ text: 'OUTPUT CHAIN:', highlight: true }],
          },
          {
            title: 'FORWARD CHAIN',
            underline: '-------------',
            type: PolicyTypesMap.get('IPv6:FORWARD'),
            progress: [{ text: 'FORWARD CHAIN:', highlight: true }],
          },
        ],
      },
      {
        banner: [
          'echo',
          'echo "********************"',
          'echo "* NAT TABLE (IPv6) *"',
          'echo "********************"',
        ],
        progress: [{ text: 'NAT TABLE (IPv6):', highlight: true }],
        chains: [
          {
            title: 'SNAT',
            underline: '----',
            type: PolicyTypesMap.get('IPv6:SNAT'),
            progress: [{ text: 'SNAT:', highlight: true }],
          },
          {
            title: 'DNAT',
            underline: '----',
            type: PolicyTypesMap.get('IPv6:DNAT'),
            progress: [{ text: 'DNAT:', highlight: true }],
          },
        ],
      },
    ];

    let firstSection = true;
    for (const section of sections) {
      this.stream.write(firstSection ? '\n' : '\n\n');
      firstSection = false;
      for (const line of section.banner) this.stream.write(`${line}\n`);
      this.emitProgressNotices(section.progress);

      for (const chain of section.chains) {
        this.stream.write('\n\n');
        this.stream.write(`echo "${chain.title}"\n`);
        this.stream.write(`echo "${chain.underline}"\n`);
        this.emitProgressNotices(chain.progress);
        dangerous = dangerous.concat(await this.dumpVyOSRules(chain.type));
      }
    }

    return dangerous;
  }

  private emitProgressNotices(notices?: { text: string; highlight?: boolean }[]): void {
    if (!notices) return;
    for (const notice of notices) {
      this.channel.emit(
        'message',
        new ProgressNoticePayload(notice.text, notice.highlight ?? false),
      );
    }
  }

  private async dumpVyOSRules(type: number): Promise<RuleCompilationResult[]> {
    const rules = await this.compileRules(type);
    const dangerous: Array<RuleCompilationResult> = [];

    let cs = '';
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (!rule.active) continue;

      cs += `\n# Rule ${i + 1} (ID: ${rule.id})\n`;
      if (rule.comment) cs += `# ${rule.comment.replace(/\n/g, '\n# ')}\n`;
      cs += rule.cs;
      if (rule.dangerousRuleData) dangerous.push(rule);
    }

    if (cs) this.stream.write(cs);

    return dangerous;
  }

  private validatePolicyCompilationMode(): void {
    if (this.policyCompilationMode !== 'optimized') return;

    if (!this.useOptimizedIptablesRestore() && !this.useOptimizedNftablesFile()) {
      throw fwcError.other(
        'Optimized policy compilation is only supported for IPTables and NFTables firewalls',
      );
    }
  }

  private useOptimizedIptablesRestore(): boolean {
    return this.policyCompiler === 'IPTables' && this.policyCompilationMode === 'optimized';
  }

  private useOptimizedNftablesFile(): boolean {
    return this.policyCompiler === 'NFTables' && this.policyCompilationMode === 'optimized';
  }

  private useOptimizedPolicyCompilation(): boolean {
    return this.useOptimizedIptablesRestore() || this.useOptimizedNftablesFile();
  }

  private stripShellComments(line: string): string {
    let inSingleQuote = false;
    let inDoubleQuote = false;
    let result = '';

    for (let i = 0; i < line.length; i++) {
      const char = line[i];

      if (char === "'" && !inDoubleQuote) {
        inSingleQuote = !inSingleQuote;
        result += char;
        continue;
      }

      if (char === '"' && !inSingleQuote) {
        inDoubleQuote = !inDoubleQuote;
        result += char;
        continue;
      }

      if (char === '#' && !inSingleQuote && !inDoubleQuote) {
        break;
      }

      result += char;
    }

    return result;
  }

  private normalizeIptablesRestoreQuotes(command: string): string {
    return command.replace(/'([^']*)'/g, (_match, content) => {
      return `"${content.replace(/(["\\])/g, '\\$1')}"`;
    });
  }

  private parseIptablesRestoreLine(
    line: string,
  ): { restoreCommand: string; table: string; restoreLine: string } | null {
    const commandMatch = line.trim().match(/^(\$IPTABLES|\$IP6TABLES)\s+(.+)$/);
    if (!commandMatch) return null;

    const restoreCommand =
      commandMatch[1] === '$IPTABLES' ? '$IPTABLES_RESTORE' : '$IP6TABLES_RESTORE';

    let command = commandMatch[2];
    command = this.stripShellComments(command).trim();
    command = this.normalizeIptablesRestoreQuotes(command);
    let table = 'filter';

    const tableMatch = command.match(/^-t\s+(\S+)\s+(.+)$/);
    if (tableMatch) {
      table = tableMatch[1];
      command = tableMatch[2];
    }

    if (!command.startsWith('-A ') && !command.startsWith('-N ')) return null;

    return { restoreCommand, table, restoreLine: command };
  }

  private parseNftablesFileLine(
    line: string,
  ): { family: string; table: string; chain: string; fileLine: string } | null {
    const commandMatch = line.trim().match(/^\$NFT\s+(.+)$/);
    if (!commandMatch) return null;

    const command = this.normalizeNftablesFileQuotes(
      this.stripShellComments(commandMatch[1]).trim(),
    );
    const ruleMatch = command.match(/^add\s+rule\s+(ip|ip6)\s+(filter|nat|mangle)\s+(\S+)\s+(.+)$/);
    if (!ruleMatch) return null;

    return {
      family: ruleMatch[1],
      table: ruleMatch[2],
      chain: ruleMatch[3],
      fileLine: command,
    };
  }

  private normalizeNftablesFileQuotes(command: string): string {
    // Shell comparisons are escaped in per-command scripts, but nft -f reads raw operators.
    return command
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'")
      .replace(/\\([<>])/g, '$1');
  }

  private flushIptablesRestoreBuffer(
    restoreBuffer: { restoreCommand: string; table: string; lines: string[] } | null,
  ): string {
    if (!restoreBuffer || restoreBuffer.lines.length === 0) return '';

    const executions = this.restoreExecutions.get(restoreBuffer.restoreCommand) ?? 0;
    this.restoreExecutions.set(restoreBuffer.restoreCommand, executions + 1);
    const chainPolicies = this.getIptablesRestoreChainPolicies(restoreBuffer);

    return (
      `cat <<'FWC_IPTABLES_RESTORE' | ${restoreBuffer.restoreCommand}` +
      `${executions > 0 ? ' --noflush' : ''}\n` +
      `*${restoreBuffer.table}\n\n` +
      `${chainPolicies.length > 0 ? `${chainPolicies.join('\n')}\n\n` : ''}` +
      `${restoreBuffer.lines.join('\n')}\n\n` +
      'COMMIT\n' +
      'FWC_IPTABLES_RESTORE\n'
    );
  }

  private flushNftablesFileBuffer(
    nftBuffer: { family: string; table: string; chain: string; lines: string[] } | null,
  ): string {
    if (!nftBuffer || nftBuffer.lines.length === 0) return '';

    return this.renderNftablesFileCommands(nftBuffer.lines);
  }

  private renderNftablesFileCommands(lines: string[]): string {
    if (lines.length === 0) return '';

    // Previous rules cleanup belongs to policy_empty/reset_nft;
    // partial nft -f blocks must not flush.
    return "cat <<'FWC_NFT_RULES' | $NFT -f -\n" + `${lines.join('\n')}\n` + 'FWC_NFT_RULES\n';
  }

  private getIptablesRestoreChainPolicies(restoreBuffer: {
    restoreCommand: string;
    table: string;
  }): string[] {
    if (restoreBuffer.table !== 'filter') return [];
    if (this.restoreFilterPolicies.has(restoreBuffer.restoreCommand)) return [];

    this.restoreFilterPolicies.add(restoreBuffer.restoreCommand);
    return [':INPUT DROP [0:0]', ':OUTPUT DROP [0:0]', ':FORWARD DROP [0:0]'];
  }

  private formatOptimizedScriptRule(cs: string): string {
    const formattedRule = cs.endsWith('\n') ? cs : `${cs}\n`;

    return `${formattedRule}\n`;
  }

  private renderOptimizedIptablesCommands(cs: string): string {
    let optimized = '';
    let restoreBuffer: { restoreCommand: string; table: string; lines: string[] } | null = null;
    let pendingRuleLabel: string | null = null;

    const flushRestoreBuffer = () => {
      optimized += this.flushIptablesRestoreBuffer(restoreBuffer);
      restoreBuffer = null;
    };

    for (const rawLine of cs.split('\n')) {
      const trimmedLine = rawLine.trim();

      if (trimmedLine.match(/^# Rule \d+ \(ID: \d+\)$/)) {
        pendingRuleLabel = trimmedLine;
        continue;
      }

      if (trimmedLine.startsWith('if [')) {
        flushRestoreBuffer();
        if (pendingRuleLabel) {
          optimized = optimized.replace(/\n+$/, '\n');
          optimized += `\n${pendingRuleLabel}\n`;
          pendingRuleLabel = null;
        }
        optimized += `${rawLine}\n`;
        continue;
      }

      if (trimmedLine === 'fi') {
        flushRestoreBuffer();
        optimized += `${rawLine}\n\n`;
        continue;
      }

      // Skip shell comment lines completely - they are handled separately in dumpCompilation
      if (trimmedLine.startsWith('#')) {
        continue;
      }

      const parsedLine = this.parseIptablesRestoreLine(rawLine);

      if (!parsedLine) {
        flushRestoreBuffer();
        if (pendingRuleLabel) {
          optimized += `${pendingRuleLabel}\n`;
          pendingRuleLabel = null;
        }
        optimized += rawLine.length > 0 ? `${rawLine}\n` : '\n';
        continue;
      }

      if (
        !restoreBuffer ||
        restoreBuffer.restoreCommand !== parsedLine.restoreCommand ||
        restoreBuffer.table !== parsedLine.table
      ) {
        flushRestoreBuffer();
        restoreBuffer = {
          restoreCommand: parsedLine.restoreCommand,
          table: parsedLine.table,
          lines: [],
        };
      }

      if (pendingRuleLabel) {
        if (restoreBuffer.lines.length > 0) {
          restoreBuffer.lines.push('');
        }
        restoreBuffer.lines.push(pendingRuleLabel);
        pendingRuleLabel = null;
      }

      restoreBuffer.lines.push(parsedLine.restoreLine);
    }

    flushRestoreBuffer();

    if (pendingRuleLabel) {
      optimized += `${pendingRuleLabel}\n`;
    }

    return optimized;
  }

  private renderOptimizedNftablesCommands(cs: string): string {
    let optimized = '';
    let nftBuffer: { family: string; table: string; chain: string; lines: string[] } | null = null;
    let pendingRuleLabel: string | null = null;

    const flushNftBuffer = () => {
      optimized += this.flushNftablesFileBuffer(nftBuffer);
      nftBuffer = null;
    };

    for (const rawLine of cs.split('\n')) {
      const trimmedLine = rawLine.trim();

      if (trimmedLine.match(/^# Rule \d+ \(ID: \d+\)$/)) {
        pendingRuleLabel = trimmedLine;
        continue;
      }

      if (trimmedLine.startsWith('if [')) {
        flushNftBuffer();
        if (pendingRuleLabel) {
          optimized = optimized.replace(/\n+$/, '\n');
          optimized += `\n${pendingRuleLabel}\n`;
          pendingRuleLabel = null;
        }
        optimized += `${rawLine}\n`;
        continue;
      }

      if (trimmedLine === 'fi') {
        flushNftBuffer();
        optimized += `${rawLine}\n\n`;
        continue;
      }

      // Skip shell comment lines completely - they are handled separately in dumpCompilation
      if (trimmedLine.startsWith('#')) {
        continue;
      }

      const parsedLine = this.parseNftablesFileLine(rawLine);

      if (!parsedLine) {
        flushNftBuffer();
        if (pendingRuleLabel) {
          optimized += `${pendingRuleLabel}\n`;
          pendingRuleLabel = null;
        }
        optimized += rawLine.length > 0 ? `${rawLine}\n` : '\n';
        continue;
      }

      if (
        !nftBuffer ||
        nftBuffer.family !== parsedLine.family ||
        nftBuffer.table !== parsedLine.table ||
        nftBuffer.chain !== parsedLine.chain
      ) {
        flushNftBuffer();
        nftBuffer = {
          family: parsedLine.family,
          table: parsedLine.table,
          chain: parsedLine.chain,
          lines: [],
        };
      }

      if (pendingRuleLabel) {
        if (nftBuffer.lines.length > 0) {
          nftBuffer.lines.push('');
        }
        nftBuffer.lines.push(pendingRuleLabel);
        pendingRuleLabel = null;
      }

      nftBuffer.lines.push(parsedLine.fileLine);
    }

    flushNftBuffer();

    if (pendingRuleLabel) {
      optimized += `${pendingRuleLabel}\n`;
    }

    return optimized;
  }

  private renderOptimizedPolicyCommands(cs: string): string {
    return this.useOptimizedIptablesRestore()
      ? this.renderOptimizedIptablesCommands(cs)
      : this.renderOptimizedNftablesCommands(cs);
  }

  private isOptimizedScriptRule(cs: string): boolean {
    return cs.includes('# Hook script rule code:');
  }

  public dump(): Promise<Array<RuleCompilationResult>> {
    return new Promise(async (resolve, reject) => {
      this.stream = fs.createWriteStream(this.path);
      this.stream
        .on('open', async () => {
          try {
            // Array of dangerous rules
            let dangerous: Array<RuleCompilationResult> = [];

            /* Generate the policy script. */
            this.policyCompiler = await Firewall.getFirewallCompiler(this.fwcloud, this.firewall);
            this.policyCompilationMode = await Firewall.getPolicyCompilationMode(
              this.fwcloud,
              this.firewall,
            );
            this.validatePolicyCompilationMode();
            const policyConfig = config.get('policy');
            const headerFilePath =
              this.policyCompiler === 'VyOS' && policyConfig.vyos_header_file
                ? policyConfig.vyos_header_file
                : policyConfig.header_file;
            const isVyOS = this.policyCompiler === 'VyOS';
            const header = fs.readFileSync(headerFilePath, 'utf8');
            const compilationDate = new Date();
            const compilationDateLocal = formatLocalDate(compilationDate);
            const compilationDateUtc = compilationDate.toISOString().replace(/\.\d{3}Z$/, 'Z');
            const lifecycleHeader = [
              `FWCLOUD_COMPILATION_DATE="${compilationDateLocal}"`,
              `FWCLOUD_COMPILATION_DATE_UTC="${compilationDateUtc}"`,
              'FWCLOUD_INSTALLATION_DATE=""',
              'FWCLOUD_INSTALLATION_DATE_UTC=""',
            ].join('\n');
            this.stream.write(
              isVyOS
                ? header
                : header.includes('__FWCLOUD_COMPILATION_DATE__')
                  ? header
                      .replace('__FWCLOUD_COMPILATION_DATE_UTC__', compilationDateUtc)
                      .replace('__FWCLOUD_COMPILATION_DATE__', compilationDateLocal)
                  : `${header}\n${lifecycleHeader}\n`,
            );

            if (!isVyOS) {
              this.stream.write(`\nPOLICY_COMPILER="${this.policyCompiler}"\n\n`);
              this.stream.write(`POLICY_COMPILATION_MODE="${this.policyCompilationMode}"\n\n`);
              await this.greetingMessage();
              await this.dumpFirewallOptions();

              this.stream.write('policy_load() {\n');

              if (this.policyCompiler == 'NFTables') {
                this.stream.write('\n\n# What happens when you mix Iptables and Nftables?\n');
                this.stream.write('# How do they interact?\n');
                this.stream.write(
                  '#    nft       Empty     Accept  Accept      Block        Blank\n',
                );
                this.stream.write(
                  '#    iptables  Empty     Empty   Block       Accept       Accept\n',
                );
                this.stream.write(
                  '#    Results   Pass      Pass    Unreachable Unreachable  Pass \n',
                );
                this.stream.write(
                  '# For this reason, if we have Nftables policy we must allow pass all through Iptables.\n',
                );
                this.stream.write('iptables_default_filter_policy ACCEPT\n');
                await this.dumpNFTablesStd(); // Create the standard NFTables tables and chains.
              }

              if (await PolicyRule.firewallWithMarkRules(this.dbCon, this.firewall))
                await this.dumpMangeTableRules(); // Generate default rules for mangle table

              this.stream.write('\n\necho\n');
              this.stream.write('echo "***********************"\n');
              this.stream.write('echo "* FILTER TABLE (IPv4) *"\n');
              this.stream.write('echo "***********************"\n');
              this.channel.emit('message', new ProgressNoticePayload('FILTER TABLE (IPv4):', true));
              this.stream.write('\n\necho "INPUT CHAIN"\n');
              this.stream.write('echo "-----------"\n');
              this.channel.emit('message', new ProgressNoticePayload('INPUT CHAIN:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv4:INPUT')),
              );

              this.stream.write('\n\necho\n');
              this.stream.write('echo "OUTPUT CHAIN"\n');
              this.stream.write('echo "------------"\n');
              this.channel.emit('message', new ProgressNoticePayload('OUTPUT CHAIN:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv4:OUTPUT')),
              );

              this.stream.write('\n\necho\n');
              this.stream.write('echo "FORWARD CHAIN"\n');
              this.stream.write('echo "-------------"\n');
              this.channel.emit('message', new ProgressNoticePayload('FORWARD CHAIN:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv4:FORWARD')),
              );

              this.stream.write('\n\necho\n');
              this.stream.write('echo "********************"\n');
              this.stream.write('echo "* NAT TABLE (IPv4) *"\n');
              this.stream.write('echo "********************"\n');
              this.channel.emit('message', new ProgressNoticePayload('NAT TABLE (IPv4):', true));
              this.stream.write('\n\necho "SNAT"\n');
              this.stream.write('echo "----"\n');
              this.channel.emit('message', new ProgressNoticePayload('SNAT:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv4:SNAT')),
              );

              this.stream.write('\n\necho\n');
              this.stream.write('echo "DNAT"\n');
              this.stream.write('echo "----"\n');
              this.channel.emit('message', new ProgressNoticePayload('DNAT:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv4:DNAT')),
              );

              this.stream.write('\n\n');

              this.stream.write('\n\necho\n');
              this.stream.write('echo\n');
              this.stream.write('echo "***********************"\n');
              this.stream.write('echo "* FILTER TABLE (IPv6) *"\n');
              this.stream.write('echo "***********************"\n');
              this.channel.emit('message', new ProgressNoticePayload(''));
              this.channel.emit('message', new ProgressNoticePayload(''));
              this.channel.emit('message', new ProgressNoticePayload('FILTER TABLE (IPv6):', true));
              this.stream.write('\n\necho "INPUT CHAIN"\n');
              this.stream.write('echo "-----------"\n');
              this.channel.emit('message', new ProgressNoticePayload('INPUT CHAIN:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv6:INPUT')),
              );

              this.stream.write('\n\necho\n');
              this.stream.write('echo "OUTPUT CHAIN"\n');
              this.stream.write('echo "------------"\n');
              this.channel.emit('message', new ProgressNoticePayload('OUTPUT CHAIN:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv6:OUTPUT')),
              );

              this.stream.write('\n\necho\n');
              this.stream.write('echo "FORWARD CHAIN"\n');
              this.stream.write('echo "-------------"\n');
              this.channel.emit('message', new ProgressNoticePayload('FORWARD CHAIN:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv6:FORWARD')),
              );

              this.stream.write('\n\necho\n');
              this.stream.write('echo "********************"\n');
              this.stream.write('echo "* NAT TABLE (IPv6) *"\n');
              this.stream.write('echo "********************"\n');
              this.channel.emit('message', new ProgressNoticePayload('NAT TABLE (IPv6):', true));
              this.stream.write('\n\necho "SNAT"\n');
              this.stream.write('echo "----"\n');
              this.channel.emit('message', new ProgressNoticePayload('SNAT:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv6:SNAT')),
              );

              this.stream.write('\n\necho\n');
              this.stream.write('echo "DNAT"\n');
              this.stream.write('echo "----"\n');
              this.channel.emit('message', new ProgressNoticePayload('DNAT:', true));
              dangerous = dangerous.concat(
                await this.dumpCompilation(PolicyTypesMap.get('IPv6:DNAT')),
              );

              if (this.policyCompiler == 'IPTables') {
                this.stream.write('\n# Default IPTables chains policy.\n');
                this.stream.write('iptables_default_filter_policy DROP\n');
              }

              this.stream.write('\n}\n\n');

              await this.dumpRouting();
            } else {
              dangerous = dangerous.concat(await this.dumpVyOSPolicy());
              this.stream.write('\n');
            }

            // Footer file.
            const footerFilePath =
              this.policyCompiler === 'VyOS' && policyConfig.vyos_footer_file
                ? policyConfig.vyos_footer_file
                : policyConfig.footer_file;
            this.stream.write(fs.readFileSync(footerFilePath, 'utf8'));

            /* Close stream. */
            this.stream.end();
            // end() queues the remaining writes; consumers must only see a complete script.
            await finished(this.stream, { cleanup: true });

            // Update firewall status flags.
            await Firewall.updateFirewallStatus(this.fwcloud, this.firewall, '&~1');
            // Update firewall compile date.
            await Firewall.updateFirewallCompileDate(this.fwcloud, this.firewall);

            this.channel.emit('message', new ProgressPayload('end', false, 'Compilation finished'));

            //console.log(`Total get data time: ${IPTablesCompiler.totalGetDataTime}ms`)
            //console.timeEnd(`Firewall compile (ID: ${req.body.firewall})`);

            resolve(dangerous);
          } catch (error) {
            reject(error);
          }
        })
        .on('error', (error) => {
          return reject(error);
        });
    });
  }

  private async dumpNFTablesStd(): Promise<void> {
    // Code for create the standard nftables tables and chain.
    this.stream.write('\n\necho\n');
    this.stream.write('echo "******************************"\n');
    this.stream.write('echo "* NFTABLES TABLES AND CHAINS *"\n');
    this.stream.write('echo "******************************"\n');
    const families = ['ip', 'ip6'];
    const firewallOptions = await Firewall.getFirewallOptions(this.fwcloud, this.firewall);
    const crowdSecCompatibility = firewallOptions & FireWallOptMask.CROWDSEC_COMPAT;
    const nftablesStdCommands: string[] = [];
    for (const family of families) {
      nftablesStdCommands.push(`add table ${family} filter`);
      nftablesStdCommands.push(
        `add chain ${family} filter INPUT { type filter hook input priority 0; policy drop; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} filter FORWARD { type filter hook forward priority 0; policy drop; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} filter OUTPUT { type filter hook output priority 0; policy drop; }`,
      );
      if (crowdSecCompatibility) {
        const setName = `crowdsec${family === 'ip6' ? '6' : ''}-blacklists`;
        const addressType = family === 'ip6' ? 'ipv6_addr' : 'ipv4_addr';
        nftablesStdCommands.push(
          `add set ${family} filter ${setName} { type ${addressType}; flags timeout; counter; }`,
        );

        for (const chain of ['INPUT', 'FORWARD']) {
          nftablesStdCommands.push(
            `add counter ${family} filter ${crowdSecBlockingNftCounter(family, chain)}`,
          );
        }
      }
      nftablesStdCommands.push(`add table ${family} nat`);
      nftablesStdCommands.push(
        `add chain ${family} nat PREROUTING { type nat hook prerouting priority - 100; policy accept; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} nat INPUT { type nat hook input priority 100; policy accept; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} nat OUTPUT { type nat hook output priority - 100; policy accept; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} nat POSTROUTING { type nat hook postrouting priority 100; policy accept; }`,
      );
      nftablesStdCommands.push(`add table ${family} mangle`);
      nftablesStdCommands.push(
        `add chain ${family} mangle PREROUTING { type filter hook prerouting priority - 150; policy accept; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} mangle INPUT { type filter hook input priority - 150; policy accept; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} mangle FORWARD { type filter hook forward priority - 150; policy accept; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} mangle OUTPUT { type route hook output priority - 150; policy accept; }`,
      );
      nftablesStdCommands.push(
        `add chain ${family} mangle POSTROUTING { type filter hook postrouting priority - 150; policy accept; }`,
      );
    }
    this.stream.write(
      this.useOptimizedNftablesFile()
        ? this.renderNftablesFileCommands(nftablesStdCommands)
        : nftablesStdCommands.map((command) => `$NFT ${command.replace(/;/g, '\\;')}`).join('\n') +
            '\n',
    );
    return;
  }

  private dumpMangeTableRules(): Promise<void> {
    this.channel.emit('message', new ProgressNoticePayload('MANGLE TABLE:', true));
    this.channel.emit('message', new ProgressNoticePayload('Automatic rules.'));
    this.stream.write('\n\necho\n');
    this.stream.write('echo "****************"\n');
    this.stream.write('echo "* MANGLE TABLE *"\n');
    this.stream.write('echo "****************"\n');
    this.stream.write('#Automatic rules for mangle table.\n');
    if (this.policyCompiler == 'IPTables') {
      const mangleRules =
        '$IPTABLES -t mangle -A PREROUTING -j CONNMARK --restore-mark\n' +
        '$IPTABLES -t mangle -A PREROUTING -m mark ! --mark 0 -j ACCEPT\n\n' +
        '$IPTABLES -t mangle -A OUTPUT -j CONNMARK --restore-mark\n' +
        '$IPTABLES -t mangle -A OUTPUT -m mark ! --mark 0 -j ACCEPT\n\n' +
        '$IPTABLES -t mangle -A POSTROUTING -j CONNMARK --restore-mark\n' +
        '$IPTABLES -t mangle -A POSTROUTING -m mark ! --mark 0 -j ACCEPT\n\n';
      this.stream.write(
        this.useOptimizedIptablesRestore()
          ? this.renderOptimizedIptablesCommands(mangleRules)
          : mangleRules,
      );
    } else {
      // NFTables
      const mangleRules = [
        'add rule ip mangle PREROUTING counter meta mark set ct mark',
        'add rule ip mangle PREROUTING mark != 0x0 counter accept',
        'add rule ip mangle OUTPUT counter meta mark set ct mark',
        'add rule ip mangle OUTPUT mark != 0x0 counter accept',
        'add rule ip mangle POSTROUTING counter meta mark set ct mark',
        'add rule ip mangle POSTROUTING mark != 0x0 counter accept',
      ];
      this.stream.write(
        this.useOptimizedNftablesFile()
          ? this.renderNftablesFileCommands(mangleRules)
          : mangleRules.map((rule) => `$NFT ${rule}`).join('\n') + '\n',
      );
    }
    return;
  }

  private async dumpRouting(): Promise<void> {
    const routingTableService = await app().getService<RoutingTableService>(
      RoutingTableService.name,
    );
    const routingRuleService = await app().getService<RoutingRuleService>(RoutingRuleService.name);
    let routes: RouteData<RouteItemForCompiler>[];
    let routesCompiled: RoutingCompiled[];
    let rules: RoutingRulesData<RoutingRuleItemForCompiler>[];
    let rulesCompiled: RoutingCompiled[];

    const routingTables: RoutingTable[] = await routingTableService.findManyInPath({
      fwCloudId: this.fwcloud,
      firewallId: this.firewall,
    });

    this.stream.write('routing_apply() {\necho -n ""\n');

    // Only dump routing compilation if we have routing tables.
    if (routingTables.length > 0) {
      this.stream.write('echo\n');
      this.stream.write('echo\n');
      this.stream.write('echo "******************"\n');
      this.stream.write('echo "* ROUTING POLICY *"\n');
      this.stream.write('echo "******************"\n');
      this.channel.emit('message', new ProgressNoticePayload(''));
      this.channel.emit('message', new ProgressNoticePayload(''));
      this.channel.emit('message', new ProgressNoticePayload('ROUTING POLICY:', true));
      // Flush all routing tables except the main table.
      this.stream.write('echo -n "Flushing routing tables and rules ... "\n');
      this.stream.write('$IP route flush cache\n');
      this.stream.write('T=1\n');
      this.stream.write('while [ $T -lt 251 ]; do\n');
      this.stream.write('  $IP route flush table $T 2>/dev/null || true\n');
      this.stream.write('  T=`expr $T + 1`\n');
      this.stream.write('done\n');
      this.stream.write('$IP rule flush\n');
      this.stream.write('$IP rule add from all lookup main pref 32766\n');
      this.stream.write('$IP rule add from all lookup default pref 32767\n');
      this.stream.write('echo "DONE"\n\n');

      // Compile and dump all routing tables.
      for (let i = 0; i < routingTables.length; i++) {
        this.stream.write('echo\n');
        const msg = `ROUTING TABLE: ${routingTables[i].number} (${routingTables[i].name})`;
        this.stream.write(`echo "${msg}"\n`);
        // If the main table exists in our firewall, then flush it before loading its routes.
        if (routingTables[i].number === 254)
          this.stream.write('$IP route flush scope global table main\n');
        this.channel.emit('message', new ProgressNoticePayload(msg, true));

        routes = await routingTableService.getRoutingTableData<RouteItemForCompiler>(
          'compiler',
          this.fwcloud,
          this.firewall,
          routingTables[i].id,
        );
        if (routes.length > 0) {
          routesCompiled = this.routingCompiler.compile('Route', routes, this.channel);

          let cs = '';
          for (let j = 0; j < routesCompiled.length; j++) {
            cs += `echo "Route ${j + 1} (ID: ${routesCompiled[j].id})${!routesCompiled[j].active ? ' [DISABLED]' : ''}"\n`;
            if (routesCompiled[j].comment)
              cs += `# ${routesCompiled[j].comment.replace(/\n/g, '\n# ')}\n`;
            if (routesCompiled[j].active) cs += routesCompiled[j].cs;
          }
          this.stream.write(cs);
        }
      }

      // Compile and dump routing policy.
      rules = await routingRuleService.getRoutingRulesData<RoutingRuleItemForCompiler>(
        'compiler',
        this.fwcloud,
        this.firewall,
      );
      if (rules.length > 0) {
        rulesCompiled = this.routingCompiler.compile('Rule', rules, this.channel);

        this.stream.write(`\necho\necho "ROUTING RULES:"n`);
        this.channel.emit('message', new ProgressNoticePayload('ROUTING RULES:', true));
        let cs = '';
        for (let j = 0; j < rulesCompiled.length; j++) {
          cs += `\necho "Routing rule ${j + 1} (ID: ${rulesCompiled[j].id})${!rulesCompiled[j].active ? ' [DISABLED]' : ''}"\n`;
          if (rulesCompiled[j].comment)
            cs += `# ${rulesCompiled[j].comment.replace(/\n/g, '\n# ')}\n`;
          if (rulesCompiled[j].active) cs += rulesCompiled[j].cs;
        }
        this.stream.write(cs);
      }
    }

    this.stream.write('\n}\n\n');
    return;
  }
}
