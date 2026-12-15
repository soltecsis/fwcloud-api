/*!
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

import { EntityManager } from 'typeorm';
import { Repository } from '../../../database/repository';
import {
  CrowdSecBouncerSetupState,
  CrowdSecInstallation,
  CrowdSecInstallationMode,
} from './crowdsec-installation.model';
import {
  Firewall,
  FirewallInstallCommunication,
  FirewallInstallProtocol,
} from '../../firewall/Firewall';

export type CrowdSecInstallationRestore = Pick<
  CrowdSecInstallation,
  | 'mode'
  | 'centralFirewallId'
  | 'lapiUrl'
  | 'machineName'
  | 'localRemediation'
  | 'bouncerSetupState'
  | 'bouncerConfiguredBackend'
  | 'machineConnectivityPending'
  | 'centralLapiEnabled'
  | 'consoleEnrollmentConfirmed'
> & {
  firewallId: number;
};

export type CrowdSecMachineInstallation = {
  firewallId: number;
  centralFirewallId: number | null;
  lapiUrl: string;
  machineName: string;
  localRemediation: boolean;
  machineConnectivityPending?: boolean;
  bouncerSetupState?: CrowdSecBouncerSetupState;
  bouncerConfiguredBackend?: 'iptables' | 'nftables' | null;
};

export type CrowdSecBouncerSetup = {
  bouncerSetupState: CrowdSecBouncerSetupState;
  bouncerConfiguredBackend: 'iptables' | 'nftables' | null;
};

/** Only an explicit agent confirmation marks the Bouncer as active. */
export function crowdSecBouncerSetup(
  localRemediation: boolean,
  backend: 'iptables' | 'nftables',
  response: Record<string, unknown>,
): CrowdSecBouncerSetup {
  if (!localRemediation) {
    return {
      bouncerSetupState: CrowdSecBouncerSetupState.NotApplicable,
      bouncerConfiguredBackend: null,
    };
  }
  const steps = Array.isArray(response.steps) ? response.steps : [];
  const confirmed =
    response.bouncer_configured === true ||
    steps.some(
      (step) =>
        step &&
        typeof step === 'object' &&
        step.step === 'firewall_bouncer' &&
        step.status === 'completed',
    );
  return {
    bouncerSetupState: confirmed
      ? CrowdSecBouncerSetupState.Configured
      : CrowdSecBouncerSetupState.Pending,
    bouncerConfiguredBackend: confirmed ? backend : null,
  };
}

export class CrowdSecInstallationRepository extends Repository<CrowdSecInstallation> {
  constructor(manager?: EntityManager) {
    super(CrowdSecInstallation, manager);
  }

  public async saveLapiInstallation(
    firewallId: number,
    bouncer?: CrowdSecBouncerSetup,
  ): Promise<CrowdSecInstallation> {
    return this.saveInstallation({
      firewallId,
      mode: CrowdSecInstallationMode.Lapi,
      centralFirewallId: null,
      lapiUrl: null,
      machineName: null,
      localRemediation: true,
      bouncerSetupState: bouncer?.bouncerSetupState ?? CrowdSecBouncerSetupState.Pending,
      bouncerConfiguredBackend: bouncer?.bouncerConfiguredBackend ?? null,
      machineConnectivityPending: false,
      centralLapiEnabled: false,
      consoleEnrollmentConfirmed: false,
    });
  }

  public async saveMachineInstallation(
    installation: CrowdSecMachineInstallation,
  ): Promise<CrowdSecInstallation> {
    return this.saveInstallation({
      ...installation,
      bouncerSetupState: installation.localRemediation
        ? (installation.bouncerSetupState ?? CrowdSecBouncerSetupState.Pending)
        : CrowdSecBouncerSetupState.NotApplicable,
      bouncerConfiguredBackend: installation.localRemediation
        ? (installation.bouncerConfiguredBackend ?? null)
        : null,
      mode: CrowdSecInstallationMode.Machine,
      machineConnectivityPending: installation.machineConnectivityPending ?? false,
      centralLapiEnabled: false,
      consoleEnrollmentConfirmed: false,
    });
  }

  public async saveExternalMachineInstallation(
    installation: Omit<CrowdSecMachineInstallation, 'centralFirewallId'>,
  ): Promise<CrowdSecInstallation> {
    return this.saveMachineInstallation({
      ...installation,
      centralFirewallId: null,
    });
  }

  public async restoreInstallation(
    installation: CrowdSecInstallationRestore,
  ): Promise<CrowdSecInstallation> {
    return this.saveInstallation(installation);
  }

  public async setBouncerSetup(
    firewallId: number,
    setup: CrowdSecBouncerSetup,
  ): Promise<CrowdSecInstallation> {
    return this.saveInstallation({ firewallId, ...setup });
  }

  public async findByFirewallId(firewallId: number): Promise<CrowdSecInstallation | null> {
    return this.findOne({
      where: { firewallId },
      relations: { firewall: true, centralFirewall: true },
    });
  }

  public async findCentralCandidates(
    fwcloudId: number,
    remoteFirewallIds: number[],
  ): Promise<CrowdSecInstallation[]> {
    return this.createQueryBuilder('installation')
      .innerJoinAndSelect('installation.firewall', 'firewall')
      .where('installation.mode = :mode', { mode: CrowdSecInstallationMode.Lapi })
      .andWhere('firewall.fwcloud = :fwcloudId', { fwcloudId })
      .andWhere('firewall.id NOT IN (:...remoteFirewallIds)', { remoteFirewallIds })
      .andWhere('firewall.install_communication = :communication', {
        communication: FirewallInstallCommunication.Agent,
      })
      .andWhere('firewall.install_protocol = :protocol', {
        protocol: FirewallInstallProtocol.HTTPS,
      })
      .orderBy('firewall.name', 'ASC')
      .getMany();
  }

  public async hasMachineDependents(centralFirewallId: number): Promise<boolean> {
    const centralFirewallIds = await this.centralLapiFirewallIds(centralFirewallId);
    return (
      (await this.createQueryBuilder('installation')
        .where('installation.central_firewall IN (:...centralFirewallIds)', {
          centralFirewallIds,
        })
        .andWhere('installation.mode = :mode', { mode: CrowdSecInstallationMode.Machine })
        .getCount()) > 0
    );
  }

  public async hasOtherMachineDependents(
    centralFirewallId: number,
    firewallId: number,
  ): Promise<boolean> {
    const centralFirewallIds = await this.centralLapiFirewallIds(centralFirewallId);
    return (
      (await this.createQueryBuilder('installation')
        .where('installation.central_firewall IN (:...centralFirewallIds)', {
          centralFirewallIds,
        })
        .andWhere('installation.mode = :mode', { mode: CrowdSecInstallationMode.Machine })
        .andWhere('installation.firewall != :firewallId', { firewallId })
        .getCount()) > 0
    );
  }

  public async hasMachineDependentsExcept(
    centralFirewallId: number,
    firewallIds: number[],
  ): Promise<boolean> {
    const centralFirewallIds = await this.centralLapiFirewallIds(centralFirewallId);
    return (
      (await this.createQueryBuilder('installation')
        .where('installation.central_firewall IN (:...centralFirewallIds)', {
          centralFirewallIds,
        })
        .andWhere('installation.mode = :mode', { mode: CrowdSecInstallationMode.Machine })
        .andWhere('installation.firewall NOT IN (:...firewallIds)', { firewallIds })
        .getCount()) > 0
    );
  }

  public async setCentralLapiEnabled(
    firewallId: number,
    enabled: boolean,
  ): Promise<CrowdSecInstallation> {
    return this.saveInstallation({
      firewallId,
      centralLapiEnabled: enabled,
    });
  }

  public async setMachineConnectivityPending(
    firewallId: number,
    pending: boolean,
  ): Promise<CrowdSecInstallation> {
    return this.saveInstallation({
      firewallId,
      machineConnectivityPending: pending,
    });
  }

  public async setConsoleEnrollmentConfirmed(
    firewallId: number,
    confirmed: boolean,
  ): Promise<CrowdSecInstallation> {
    return this.saveInstallation({
      firewallId,
      consoleEnrollmentConfirmed: confirmed,
    });
  }

  public async removeByFirewallId(firewallId: number): Promise<void> {
    await this.delete({ firewallId });
  }

  private async centralLapiFirewallIds(centralFirewallId: number): Promise<number[]> {
    const firewallRepository = this.manager.getRepository(Firewall);
    const centralFirewall = await firewallRepository.findOne({
      where: { id: centralFirewallId },
    });
    if (!centralFirewall || !centralFirewall.clusterId) {
      return [centralFirewallId];
    }

    return (
      await firewallRepository.find({
        where: {
          clusterId: centralFirewall.clusterId,
          fwCloudId: centralFirewall.fwCloudId,
        },
      })
    ).map((firewall) => firewall.id);
  }

  public async removeMachineInstallation(
    centralFirewallId: number,
    machineName: string,
  ): Promise<void> {
    await this.delete({
      centralFirewallId,
      machineName,
      mode: CrowdSecInstallationMode.Machine,
    });
  }

  private async saveInstallation(
    installation: Partial<CrowdSecInstallation> & { firewallId: number },
  ): Promise<CrowdSecInstallation> {
    const current = await this.findOne({ where: { firewallId: installation.firewallId } });

    return this.save({
      ...current,
      ...installation,
    });
  }
}
