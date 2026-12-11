import { expect } from 'chai';
import { EntityManager } from 'typeorm';
import { Application } from '../../../../src/Application';
import rule from '../../../../src/middleware/joi_schemas/policy/rule';
import { Firewall } from '../../../../src/models/firewall/Firewall';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import { RoutingGroup } from '../../../../src/models/routing/routing-group/routing-group.model';
import { RoutingGroupService } from '../../../../src/models/routing/routing-group/routing-group.service';
import { RoutingRule } from '../../../../src/models/routing/routing-rule/routing-rule.model';
import { RoutingRuleRepository } from '../../../../src/models/routing/routing-rule/routing-rule.repository';
import { RoutingTable } from '../../../../src/models/routing/routing-table/routing-table.model';
import StringHelper from '../../../../src/utils/string.helper';
import { testSuite } from '../../../mocha/global-setup';
import db from '../../../../src/database/database-manager';
import sinon from 'sinon';

describe(RoutingGroupService.name, () => {
  let fwCloud: FwCloud;
  let firewall: Firewall;
  let table: RoutingTable;
  let group: RoutingGroup;
  let rule: RoutingRule;
  let service: RoutingGroupService;
  let app: Application;
  let repository: RoutingRuleRepository;
  let manager: EntityManager;

  beforeEach(async () => {
    app = testSuite.app;
    manager = db.getSource().manager;
    service = await app.getService(RoutingGroupService.name);
    repository = new RoutingRuleRepository(manager);
    fwCloud = await manager.getRepository(FwCloud).save(
      manager.getRepository(FwCloud).create({
        name: StringHelper.randomize(10),
      }),
    );

    firewall = await manager.getRepository(Firewall).save(
      manager.getRepository(Firewall).create({
        name: StringHelper.randomize(10),
        fwCloudId: fwCloud.id,
      }),
    );

    table = await manager.getRepository(RoutingTable).save({
      firewallId: firewall.id,
      number: 1,
      name: 'name',
    });

    rule = await repository.save({
      routingTableId: table.id,
      rule_order: 1,
    });

    group = await manager.getRepository(RoutingGroup).save({
      name: 'group',
      firewallId: firewall.id,
      routingRules: [rule],
    });
  });
  describe('update', () => {
    it('should remove the group if its empty', async () => {
      await service.update(group.id, {
        routingRules: [],
      });

      expect(
        await service.findOneInPath({
          fwCloudId: fwCloud.id,
          firewallId: firewall.id,
          id: group.id,
        }),
      ).to.be.null;
    });
  });

  describe('remove', () => {
    it('should remove the group once its rules no longer belong to it', async () => {
      const rules = manager.getRepository(RoutingRule);
      const update = rules.update.bind(rules);
      // Rules still in the group when it is deleted would break the foreign key of routing_r.
      const slowUpdate = sinon.stub(rules, 'update').callsFake(async (criteria, values) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return update(criteria, values);
      });

      try {
        await service.remove({ fwCloudId: fwCloud.id, firewallId: firewall.id, id: group.id });
      } finally {
        slowUpdate.restore();
      }

      expect(
        await service.findOneInPath({
          fwCloudId: fwCloud.id,
          firewallId: firewall.id,
          id: group.id,
        }),
      ).to.be.null;
      expect((await rules.findOneByOrFail({ id: rule.id })).routingGroupId).to.be.null;
    });

    it('should remove a group without rules', async () => {
      const empty: RoutingGroup = await manager
        .getRepository(RoutingGroup)
        .save({ name: 'empty', firewallId: firewall.id });

      await service.remove({ fwCloudId: fwCloud.id, firewallId: firewall.id, id: empty.id });

      expect(
        await service.findOneInPath({
          fwCloudId: fwCloud.id,
          firewallId: firewall.id,
          id: empty.id,
        }),
      ).to.be.null;
    });
  });
});
