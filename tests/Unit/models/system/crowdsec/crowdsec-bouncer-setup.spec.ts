import { expect } from 'chai';
import { CrowdSecBouncerSetupState } from '../../../../../src/models/system/crowdsec/crowdsec-installation.model';
import { crowdSecBouncerSetup } from '../../../../../src/models/system/crowdsec/crowdsec.repository';

describe('CrowdSec Bouncer setup state', () => {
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
});
