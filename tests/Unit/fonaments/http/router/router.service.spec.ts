/*!
    Copyright 2024 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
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

import { describeName, testSuite, expect } from '../../../../mocha/global-setup';
import { RouterService } from '../../../../../src/fonaments/http/router/router.service';

describe(describeName('RouterService Unit tests'), () => {
  it('uses a unique HTTP method and normalized path for each controller route', async () => {
    const router = await testSuite.app.getService<RouterService>(RouterService.name);
    const controllerRoutes = router.getRoutes().filter((route) => route.isControllerHandler());
    const routeKeys = new Set<string>();
    const duplicateKeys = new Set<string>();

    expect(controllerRoutes).to.not.be.empty;

    for (const route of controllerRoutes) {
      const key = `${route.httpMethod} ${String(route.pathParams || '/')}`;
      if (routeKeys.has(key)) {
        duplicateKeys.add(key);
      }
      routeKeys.add(key);
    }

    expect([...duplicateKeys]).to.be.empty;
  });

  it('exposes profile management and template transfers without assisted-generation endpoints', async () => {
    const router = await testSuite.app.getService<RouterService>(RouterService.name);
    const routes = router
      .getRoutes()
      .filter((route) => route.isControllerHandler())
      .map((route) => ({ method: route.httpMethod, path: String(route.pathParams) }));
    const paths = routes.map((route) => route.path);

    const assistantRoutes = routes
      .filter((route) => route.path.includes('/assistant/'))
      .map((route) => `${route.method} ${route.path}`);
    expect(assistantRoutes).to.have.members([
      'GET /fwclouds/:fwcloud/assistant/profiles/:code/export',
      'POST /fwclouds/:fwcloud/assistant/profiles/import',
    ]);
    expect(paths.some((path) => path.includes('drafts'))).to.equal(false);
    expect(paths).to.include('/fwclouds/:fwcloud/profiles');
    expect(paths).to.include('/fwclouds/:fwcloud/profiles/:code/:profileVersion/apply');
  });

  it('finds a registered route by name', async () => {
    const router = await testSuite.app.getService<RouterService>(RouterService.name);

    expect(router.findRouteByName('ping.pong').name).to.equal('ping.pong');
  });
});
