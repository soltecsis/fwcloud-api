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

import * as fs from 'fs-extra';
import os from 'os';
import path from 'path';
import request = require('supertest');
import { Application } from '../../../src/Application';
import { _URL } from '../../../src/fonaments/http/router/router.service';
import { User } from '../../../src/models/user/User';
import { describeName, expect, testSuite } from '../../mocha/global-setup';
import { attachSession, createUser, generateSession } from '../../utils/utils';

describe(describeName('Policy script retention configuration'), () => {
  let app: Application;
  let directory: string;
  let originalDirectory: string;
  let adminSession: string;
  let regularSession: string;

  beforeEach(async () => {
    app = testSuite.app;
    originalDirectory = app.config.get('policy.script_retention.data_dir');
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'fwcloud-policy-retention-'));
    app.config.set('policy.script_retention.data_dir', directory);
    const admin: User = await createUser({ role: 1 });
    const regular: User = await createUser({ role: 0 });
    adminSession = generateSession(admin);
    regularSession = generateSession(regular);
  });

  afterEach(async () => {
    app.config.set('policy.script_retention.data_dir', originalDirectory);
    await fs.remove(directory);
  });

  it('defaults to one year and persists the chosen value and unit', async () => {
    const show = _URL().getURL('policyScriptRetention.config.show');
    const update = _URL().getURL('policyScriptRetention.config.update');
    const initial = await request(app.express)
      .get(show)
      .set('Cookie', [attachSession(adminSession)])
      .expect(200);
    expect(initial.body.data).to.deep.equal({ value: 1, unit: 'years' });
    await request(app.express)
      .put(update)
      .set('Cookie', [attachSession(adminSession)])
      .send({ value: 3, unit: 'months' })
      .expect(201);
    const saved = await request(app.express)
      .get(show)
      .set('Cookie', [attachSession(adminSession)])
      .expect(200);
    expect(saved.body.data).to.deep.equal({ value: 3, unit: 'months' });
    expect(await fs.readJson(path.join(directory, 'config.json'))).to.deep.equal({
      value: 3,
      unit: 'months',
    });
  });

  it('rejects invalid values and preserves the previous configuration', async () => {
    const url = _URL().getURL('policyScriptRetention.config.update');
    await fs.writeJson(path.join(directory, 'config.json'), { value: 2, unit: 'months' });
    for (const body of [
      { value: 0, unit: 'days' },
      { value: -1, unit: 'days' },
      { value: 1.5, unit: 'days' },
      { value: 2147483648, unit: 'days' },
      { value: 1, unit: 'weeks' },
      { value: 1 },
    ]) {
      await request(app.express)
        .put(url)
        .set('Cookie', [attachSession(adminSession)])
        .send(body)
        .expect(422);
    }
    expect(await fs.readJson(path.join(directory, 'config.json'))).to.deep.equal({
      value: 2,
      unit: 'months',
    });
  });

  it('restricts reading and updating the configuration to administrators', async () => {
    await request(app.express)
      .get(_URL().getURL('policyScriptRetention.config.show'))
      .set('Cookie', [attachSession(regularSession)])
      .expect(401);
    await request(app.express)
      .put(_URL().getURL('policyScriptRetention.config.update'))
      .set('Cookie', [attachSession(regularSession)])
      .send({ value: 1, unit: 'years' })
      .expect(401);
  });
});
