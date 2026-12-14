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

import { EventEmitter } from 'events';
import sinon from 'sinon';
import { expect } from '../../../../mocha/global-setup';
import { CrowdSecBouncerSetupState } from '../../../../../src/models/system/crowdsec/crowdsec-installation.model';
import { activateCrowdSecBouncerAfterPolicy } from '../../../../../src/models/system/crowdsec/crowdsec-policy-bouncer.service';

describe('CrowdSec Bouncer after policy installation', () => {
  function target() {
    const messages: Array<{ type: string; message: string }> = [];
    const progress = new EventEmitter();
    progress.on('message', (message) => messages.push(message));
    const activate = sinon.stub().resolves();
    const save = sinon.stub().resolves();
    return {
      input: {
        firewallId: 7,
        backend: 'nftables' as const,
        installation: { bouncerConfiguredBackend: null as 'iptables' | 'nftables' | null },
        communication: { enableAndRestartCrowdSecBouncer: activate },
        repository: { setBouncerSetup: save },
        progress,
      },
      messages,
      activate,
      save,
    };
  }

  it('marks the Bouncer configured only after activation succeeds', async () => {
    const { input, messages, activate, save } = target();
    await activateCrowdSecBouncerAfterPolicy(input);
    expect(save.firstCall.args[1].bouncerSetupState).to.equal(CrowdSecBouncerSetupState.Pending);
    expect(save.secondCall.args[1].bouncerSetupState).to.equal(
      CrowdSecBouncerSetupState.Configured,
    );
    expect(activate.calledOnce).to.be.true;
    expect(messages.some((message) => message.type === 'success')).to.be.true;
  });

  it('leaves the Bouncer pending and emits a warning when activation fails', async () => {
    const { input, messages, activate, save } = target();
    activate.rejects(new Error('restart failed'));
    await activateCrowdSecBouncerAfterPolicy(input);
    expect(save.calledOnce).to.be.true;
    expect(save.firstCall.args[1].bouncerSetupState).to.equal(CrowdSecBouncerSetupState.Pending);
    expect(messages.some((message) => message.type === 'warning')).to.be.true;
  });

  it('does not activate with a different confirmed backend or a legacy agent', async () => {
    const mismatch = target();
    mismatch.input.installation.bouncerConfiguredBackend = 'iptables';
    await activateCrowdSecBouncerAfterPolicy(mismatch.input);
    expect(mismatch.activate.notCalled).to.be.true;
    expect(mismatch.save.firstCall.args[1].bouncerConfiguredBackend).to.equal('iptables');
    expect(mismatch.messages.some((message) => message.type === 'warning')).to.be.true;

    const legacy = target();
    await activateCrowdSecBouncerAfterPolicy({ ...legacy.input, legacy: true });
    expect(legacy.activate.notCalled).to.be.true;
    expect(legacy.messages.some((message) => message.type === 'warning')).to.be.true;
  });

  it('reports an unconfirmed state when persistence fails without throwing', async () => {
    const { input, messages, activate, save } = target();
    save.rejects(new Error('database unavailable'));
    await activateCrowdSecBouncerAfterPolicy(input);
    expect(activate.notCalled).to.equal(true);
    expect(messages.some((message) => message.type === 'warning')).to.be.true;
  });

  it('keeps the previous pending state when confirmation cannot be saved', async () => {
    const { input, messages, activate, save } = target();
    save.onFirstCall().resolves();
    save.onSecondCall().rejects(new Error('database unavailable'));
    await activateCrowdSecBouncerAfterPolicy(input);
    expect(activate.calledOnce).to.be.true;
    expect(save.firstCall.args[1].bouncerSetupState).to.equal(CrowdSecBouncerSetupState.Pending);
    expect(messages.some((message) => message.type === 'warning')).to.be.true;
    expect(messages.some((message) => message.type === 'success')).to.be.false;
  });

  it('leaves the state pending after an unconfirmed agent response', async () => {
    const { input, messages, activate, save } = target();
    activate.rejects(new Error('timeout'));
    await activateCrowdSecBouncerAfterPolicy(input);
    expect(save.calledOnce).to.be.true;
    expect(save.firstCall.args[1].bouncerSetupState).to.equal(CrowdSecBouncerSetupState.Pending);
    expect(messages.some((message) => message.type === 'warning')).to.be.true;
  });
});
