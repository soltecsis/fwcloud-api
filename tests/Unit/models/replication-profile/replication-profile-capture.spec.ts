import sinon from 'sinon';
import { expect } from 'chai';
import {
  PendingProfileCaptures,
  type CapturedProfile,
} from '../../../../src/models/replication-profile/replication-profile-capture';

describe('Pending profile captures', () => {
  let store: PendingProfileCaptures;
  const profile: CapturedProfile = {
    code: 'office',
    name: 'Office',
    category: null,
    description: 'Edge',
    targetKind: 'firewall',
    model: { firewallSettings: { options: 1 } },
  };
  const add = () => store.add(1, 2, { profile, warnings: [] });

  beforeEach(() => {
    store = new PendingProfileCaptures();
  });

  afterEach(() => {
    store.clear();
    sinon.restore();
  });

  it('isolates the reviewed data, scopes both actions, and consumes it once', () => {
    const copy = structuredClone(profile);
    const { captureId } = store.add(1, 2, { profile: copy, warnings: [] });
    copy.model.firewallSettings.options = 2;
    expect(() => store.cancel(captureId, 2, 2))
      .to.throw()
      .with.property('status', 404);
    expect(() => store.take(captureId, 1, 3, true))
      .to.throw()
      .with.property('status', 404);
    expect(store.take(captureId, 1, 2, false).profile).to.deep.eq(profile);
    expect(() => store.take(captureId, 1, 2, true))
      .to.throw()
      .with.property('status', 404);
  });

  it('drops expired data even when idle and checks the deadline before the timer runs', () => {
    const clock = sinon.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const { captureId, expiresAt } = add();
    const other = add();
    clock.tick(Date.parse(expiresAt) - Date.now());
    expect(clock.countTimers()).to.eq(0);
    expect(() => store.take(captureId, 1, 2, true))
      .to.throw()
      .with.property('status', 404);
    expect(() => store.cancel(other.captureId, 1, 2))
      .to.throw()
      .with.property('status', 404);
    const later = add();
    clock.setSystemTime(Date.parse(later.expiresAt));
    expect(() => store.take(later.captureId, 1, 2, true))
      .to.throw()
      .with.property('status', 404);
    expect(clock.countTimers()).to.eq(0);
  });

  it('releases pending slots on cancellation and shutdown', () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const entries = Array.from({ length: 10 }, add);
    expect(add).to.throw().with.property('status', 429);
    expect(() => store.add(1, 3, { profile, warnings: [] }))
      .to.throw()
      .with.property('status', 429);
    expect(() => store.add(2, 2, { profile, warnings: [] })).not.to.throw();
    store.cancel(entries[0].captureId, 1, 2);
    expect(add).not.to.throw();
    store.clear();
    expect(clock.countTimers()).to.eq(0);
    expect(() => store.take(entries[1].captureId, 1, 2, true))
      .to.throw()
      .with.property('status', 404);
  });
});
