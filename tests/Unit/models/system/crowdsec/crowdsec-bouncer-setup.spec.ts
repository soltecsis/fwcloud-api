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
    GNU Affero General Public License for more details.

    You should have received a copy of the GNU Affero General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/

import { expect } from 'chai';
import sinon from 'sinon';
import { QueryRunner } from 'typeorm';
import {
  CrowdSecBouncerSetupState,
  CrowdSecInstallationMode,
} from '../../../../../src/models/system/crowdsec/crowdsec-installation.model';
import {
  CrowdSecInstallationRepository,
  crowdSecBouncerSetup,
} from '../../../../../src/models/system/crowdsec/crowdsec.repository';
import { AddCrowdSecBouncerSetupState1796906265086 } from '../../../../../src/database/migrations/1.0.0/1796906265086-AddCrowdSecBouncerSetupState';

describe('CrowdSec Bouncer setup state', () => {
  it('creates and removes the Bouncer state columns in the migration', async () => {
    const addColumn = sinon.stub().resolves();
    const dropColumn = sinon.stub().resolves();
    const runner = { addColumn, dropColumn } as unknown as QueryRunner;
    const migration = new AddCrowdSecBouncerSetupState1796906265086();
    await migration.up(runner);
    expect(addColumn.firstCall.args[1].name).to.equal('bouncer_setup_state');
    expect(addColumn.firstCall.args[1].default).to.equal("'not_applicable'");
    expect(addColumn.secondCall.args[1].name).to.equal('bouncer_configured_backend');
    expect(addColumn.secondCall.args[1].isNullable).to.equal(true);
    await migration.down(runner);
    expect(dropColumn.firstCall.args).to.deep.equal([
      'crowdsec_installation',
      'bouncer_configured_backend',
    ]);
    expect(dropColumn.secondCall.args).to.deep.equal([
      'crowdsec_installation',
      'bouncer_setup_state',
    ]);
  });
  it('only marks the Bouncer configured when the agent confirms it', () => {
    expect(crowdSecBouncerSetup(true, 'nftables', { bouncer_configured: true })).to.deep.equal({
      bouncerSetupState: CrowdSecBouncerSetupState.Configured,
      bouncerConfiguredBackend: 'nftables',
    });
    for (const response of [{}, { bouncer_configured: false }, { bouncer_configured: null }]) {
      expect(crowdSecBouncerSetup(true, 'nftables', response)).to.deep.equal({
        bouncerSetupState: CrowdSecBouncerSetupState.Pending,
        bouncerConfiguredBackend: null,
      });
    }
  });

  it('recognizes a completed LAPI install step and disables state without remediation', () => {
    expect(
      crowdSecBouncerSetup(true, 'iptables', {
        steps: [{ step: 'firewall_bouncer', status: 'completed' }],
      }).bouncerSetupState,
    ).to.equal(CrowdSecBouncerSetupState.Configured);
    expect(
      crowdSecBouncerSetup(true, 'nftables', {
        steps: [{ step: 'firewall_bouncer', status: 'pending' }],
      }).bouncerSetupState,
    ).to.equal(CrowdSecBouncerSetupState.Pending);
    expect(crowdSecBouncerSetup(false, 'iptables', { bouncer_configured: true })).to.deep.equal({
      bouncerSetupState: CrowdSecBouncerSetupState.NotApplicable,
      bouncerConfiguredBackend: null,
    });
  });

  it('restores the saved Bouncer state and backend during rollback', async () => {
    const repository = Object.create(
      CrowdSecInstallationRepository.prototype,
    ) as CrowdSecInstallationRepository;
    sinon.stub(repository, 'findOne').resolves(null);
    const save = sinon.stub(repository, 'save').callsFake(async (value: any) => value);
    await repository.restoreInstallation({
      firewallId: 7,
      mode: CrowdSecInstallationMode.Machine,
      centralFirewallId: 6,
      lapiUrl: 'http://192.0.2.1:8080',
      machineName: 'node-7',
      localRemediation: true,
      bouncerSetupState: CrowdSecBouncerSetupState.Configured,
      bouncerConfiguredBackend: 'nftables',
      machineConnectivityPending: false,
      centralLapiEnabled: false,
      consoleEnrollmentConfirmed: false,
    });
    expect(save.firstCall.args[0]).to.include({
      bouncerSetupState: CrowdSecBouncerSetupState.Configured,
      bouncerConfiguredBackend: 'nftables',
    });
  });
});
