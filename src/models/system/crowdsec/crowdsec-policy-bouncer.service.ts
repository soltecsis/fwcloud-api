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

import { EventEmitter } from 'events';
import { CrowdSecFirewallBackend } from '../../../communications/communication';
import { CrowdSecBouncerSetupState, CrowdSecInstallation } from './crowdsec-installation.model';
import { CrowdSecBouncerSetup } from './crowdsec.repository';
import {
  ProgressInfoPayload,
  ProgressSuccessPayload,
  ProgressWarningPayload,
} from '../../../sockets/messages/socket-message';

type BouncerPolicyTarget = {
  firewallId: number;
  backend: CrowdSecFirewallBackend;
  installation: Pick<CrowdSecInstallation, 'bouncerConfiguredBackend'>;
  communication: { enableAndRestartCrowdSecBouncer(): Promise<void> };
  repository: {
    setBouncerSetup(firewallId: number, setup: CrowdSecBouncerSetup): Promise<unknown>;
  };
  progress: EventEmitter;
  legacy?: boolean;
};

/** A Bouncer failure must not change the outcome of an already installed policy. */
export async function activateCrowdSecBouncerAfterPolicy(
  target: BouncerPolicyTarget,
): Promise<void> {
  const { firewallId, backend, installation, communication, repository, progress } = target;
  try {
    await repository.setBouncerSetup(firewallId, {
      bouncerSetupState: CrowdSecBouncerSetupState.Pending,
      bouncerConfiguredBackend: installation.bouncerConfiguredBackend ?? null,
    });
    if (target.legacy) {
      progress.emit(
        'message',
        new ProgressWarningPayload(
          'The firewall policy was installed, but this agent cannot confirm CrowdSec Firewall Bouncer activation',
        ),
      );
      return;
    }
    if (
      installation.bouncerConfiguredBackend &&
      installation.bouncerConfiguredBackend !== backend
    ) {
      progress.emit(
        'message',
        new ProgressWarningPayload(
          'The firewall policy was installed, but the CrowdSec Firewall Bouncer uses a different firewall backend',
        ),
      );
      return;
    }
    progress.emit(
      'message',
      new ProgressInfoPayload('Enabling and restarting CrowdSec Firewall Bouncer'),
    );
    await communication.enableAndRestartCrowdSecBouncer();
    await repository.setBouncerSetup(firewallId, {
      bouncerSetupState: CrowdSecBouncerSetupState.Configured,
      bouncerConfiguredBackend: backend,
    });
    progress.emit(
      'message',
      new ProgressSuccessPayload('CrowdSec Firewall Bouncer was enabled and restarted'),
    );
  } catch {
    progress.emit(
      'message',
      new ProgressWarningPayload(
        'The firewall policy was installed, but the CrowdSec Firewall Bouncer could not be activated or confirmed',
      ),
    );
  }
}
