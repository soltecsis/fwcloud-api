import { describeName, expect, testSuite } from '../../../mocha/global-setup';
import { FwCloud } from '../../../../src/models/fwcloud/FwCloud';
import StringHelper from '../../../../src/utils/string.helper';
import {
  Firewall,
  FirewallInstallCommunication,
  FirewallInstallProtocol,
  FireWallOptMask,
} from '../../../../src/models/firewall/Firewall';
import * as path from 'path';
import { IPObj } from '../../../../src/models/ipobj/IPObj';
import { Mark } from '../../../../src/models/ipobj/Mark';
import { PolicyRule } from '../../../../src/models/policy/PolicyRule';
import { EntityManager } from 'typeorm';
import db from '../../../../src/database/database-manager';
import sinon from 'sinon';
import { AgentCommunication } from '../../../../src/communications/agent.communication';
import { SSHCommunication } from '../../../../src/communications/ssh.communication';
import { HttpException } from '../../../../src/fonaments/exceptions/http/http-exception';

const utilsModel = require('../../../../src/utils/utils.js');

describe(describeName('Firewall Model Unit Tests'), () => {
  let fwCloud: FwCloud;
  let manager: EntityManager;

  beforeEach(async () => {
    manager = db.getSource().manager;
    fwCloud = await manager.getRepository(FwCloud).save(
      manager.getRepository(FwCloud).create({
        name: StringHelper.randomize(10),
      }),
    );
  });

  describe('getPolicyPath()', () => {
    let policyPath: string;
    let policyFilename: string;

    beforeEach(async () => {
      policyPath = testSuite.app.config.get('policy').data_dir;
      policyFilename = testSuite.app.config.get('policy').script_name;
    });

    it('should return a path if the firewall belongs to a fwcloud and it has an id', async () => {
      const firewall: Firewall = await manager.getRepository(Firewall).save(
        manager.getRepository(Firewall).create({
          name: StringHelper.randomize(10),
          fwCloudId: fwCloud.id,
        }),
      );

      expect(firewall.getPolicyFilePath()).to.be.deep.eq(
        path.join(
          policyPath,
          firewall.fwCloudId.toString(),
          firewall.id.toString(),
          policyFilename,
        ),
      );
    });

    it('should return null if the firewall does not belong to a fwcloud', async () => {
      const firewall: Firewall = await manager.getRepository(Firewall).save(
        manager.getRepository(Firewall).create({
          name: StringHelper.randomize(10),
        }),
      );

      expect(firewall.getPolicyFilePath()).to.be.null;
    });

    it('should return null if the firewall does not persisted', async () => {
      const firewall: Firewall = manager.getRepository(Firewall).create({
        name: StringHelper.randomize(10),
        fwCloudId: fwCloud.id,
      });

      expect(firewall.getPolicyFilePath()).to.be.null;
    });
  });

  describe('getFirewallsInFWCloud()', () => {
    it('should return persisted CrowdSec metadata without secrets', async () => {
      const rows = [
        {
          id: 1,
          plugins: 4,
          crowdsec_mode: 'machine',
          crowdsec_local_remediation: 0,
          crowdsec_central_lapi_enabled: 0,
        },
      ];
      const query = sinon
        .stub()
        .callsFake((_sql: string, callback: (error: Error | null, result: unknown[]) => void) =>
          callback(null, rows),
        );

      const result = await Firewall.getFirewallsInFWCloud({
        body: { fwcloud: 2 },
        dbCon: { query },
        session: { user_id: 3 },
      });

      expect(result).to.deep.equal(rows);
      expect(query.calledOnce).to.be.true;
      const sql = query.firstCall.args[0] as string;
      expect(sql).to.include('U.user=3');
      expect(sql).to.include('T.fwcloud=2');
      expect(sql).to.include('LEFT JOIN crowdsec_installation C ON C.firewall=T.id');
      expect(sql).to.include('C.mode AS crowdsec_mode');
      expect(sql).to.include('C.local_remediation AS crowdsec_local_remediation');
      expect(sql).to.include('C.central_lapi_enabled AS crowdsec_central_lapi_enabled');
      expect(sql).not.to.include('C.lapi_url');
      expect(sql).not.to.include('C.machine_name');
    });
  });

  describe('hasMarkedRules()', () => {
    it('should return false if firewall does not have any rule', async () => {
      const firewall: Firewall = await manager.getRepository(Firewall).save(
        manager.getRepository(Firewall).create({
          name: StringHelper.randomize(10),
        }),
      );

      expect(await firewall.hasMarkedRules()).to.be.false;
    });

    it('should return false if firewall rules are not marked', async () => {
      const firewall: Firewall = await manager.getRepository(Firewall).save(
        manager.getRepository(Firewall).create({
          name: StringHelper.randomize(10),
        }),
      );

      for (let i = 0; i < 10; i++) {
        await manager.getRepository(PolicyRule).save(
          manager.getRepository(PolicyRule).create({
            firewall: firewall,
            rule_order: 0,
            action: 0,
          }),
        );
      }

      expect(await firewall.hasMarkedRules()).to.be.false;
    });

    it('should return true if at least one rule is marked', async () => {
      const firewall: Firewall = await manager.getRepository(Firewall).save(
        manager.getRepository(Firewall).create({
          name: StringHelper.randomize(10),
          fwCloudId: fwCloud.id,
        }),
      );

      for (let i = 0; i < 10; i++) {
        await manager.getRepository(PolicyRule).save(
          manager.getRepository(PolicyRule).create({
            firewall: firewall,
            rule_order: 0,
            action: 0,
          }),
        );
      }

      await manager.getRepository(PolicyRule).save(
        manager.getRepository(PolicyRule).create({
          firewall: firewall,
          rule_order: 0,
          action: 0,
          mark: await manager.getRepository(Mark).save(
            manager.getRepository(Mark).create({
              name: StringHelper.randomize(10),
              code: 0,
              fwCloud: fwCloud,
            }),
          ),
        }),
      );

      expect(await firewall.hasMarkedRules()).to.be.true;
    });

    it('should return true if a rule is marked with a mark which id is 0', async () => {
      const firewall: Firewall = await manager.getRepository(Firewall).save(
        manager.getRepository(Firewall).create({
          name: StringHelper.randomize(10),
          fwCloudId: fwCloud.id,
        }),
      );

      await manager.getRepository(PolicyRule).save(
        manager.getRepository(PolicyRule).create({
          firewall: firewall,
          rule_order: 0,
          action: 0,
          mark: await manager.getRepository(Mark).save(
            manager.getRepository(Mark).create({
              id: 0,
              name: StringHelper.randomize(10),
              code: 0,
              fwCloud: fwCloud,
            }),
          ),
        }),
      );

      expect(await firewall.hasMarkedRules()).to.be.true;
    });
  });

  describe('getFirewallCompiler()', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should return IPTables if firewall options indicate it', async () => {
      sinon.stub(Firewall, 'getFirewallOptions').resolves(0x0000);
      await expect(Firewall.getFirewallCompiler(1, 1)).to.eventually.equal('IPTables');
    });

    it('should return NFTables if firewall options indicate it', async () => {
      sinon.stub(Firewall, 'getFirewallOptions').resolves(0x1000);
      await expect(Firewall.getFirewallCompiler(1, 1)).to.eventually.equal('NFTables');
    });

    it('should return VyOS if firewall options indicate it', async () => {
      sinon.stub(Firewall, 'getFirewallOptions').resolves(0x2000);
      await expect(Firewall.getFirewallCompiler(1, 1)).to.eventually.equal('VyOS');
    });

    it('should reject if firewall options value is unknown', async () => {
      sinon.stub(Firewall, 'getFirewallOptions').resolves(0x3000);
      await expect(Firewall.getFirewallCompiler(1, 1)).to.be.rejected;
    });
  });

  describe('getPolicyCompilationMode()', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should return normal if optimized compilation option is disabled', async () => {
      sinon.stub(Firewall, 'getFirewallOptions').resolves(0x0000);
      await expect(Firewall.getPolicyCompilationMode(1, 1)).to.eventually.equal('normal');
    });

    it('should return optimized if optimized compilation option is enabled', async () => {
      sinon
        .stub(Firewall, 'getFirewallOptions')
        .resolves(FireWallOptMask.IPTABLES_OPTIMIZED_COMPILATION);

      await expect(Firewall.getPolicyCompilationMode(1, 1)).to.eventually.equal('optimized');
    });
  });

  describe('getPolicyCompilationModeFromOptions()', () => {
    it('should return normal if optimized compilation option is disabled', async () => {
      expect(Firewall.getPolicyCompilationModeFromOptions(0x0000)).to.equal('normal');
    });

    it('should return optimized if optimized compilation option is enabled', async () => {
      expect(
        Firewall.getPolicyCompilationModeFromOptions(
          FireWallOptMask.IPTABLES_OPTIMIZED_COMPILATION,
        ),
      ).to.equal('optimized');
    });
  });

  describe('getCommunication()', () => {
    /** A firewall installed through an address, with the given communication settings. */
    const makeFirewall = async (settings: Partial<Firewall>): Promise<Firewall> => {
      const address: IPObj = await manager.getRepository(IPObj).save(
        manager.getRepository(IPObj).create({
          name: StringHelper.randomize(10),
          address: '10.0.0.1',
          ipObjTypeId: 5,
          interfaceId: null,
          fwCloudId: fwCloud.id,
        }),
      );
      return manager.getRepository(Firewall).save(
        manager.getRepository(Firewall).create({
          name: StringHelper.randomize(10),
          fwCloudId: fwCloud.id,
          install_ipobj: address.id,
          install_port: 22,
          ...settings,
        }),
      );
    };
    const connectionData = (communication: unknown): Record<string, unknown> =>
      (communication as any).connectionData;

    it('should connect by SSH with the stored credentials', async () => {
      const firewall: Firewall = await makeFirewall({
        install_communication: FirewallInstallCommunication.SSH,
        install_user: await utilsModel.encrypt('admin'),
        install_pass: await utilsModel.encrypt('secret'),
      });

      const communication = await firewall.getCommunication();

      expect(communication).to.be.instanceOf(SSHCommunication);
      expect(connectionData(communication)).to.include({
        host: '10.0.0.1',
        username: 'admin',
        password: 'secret',
      });
    });

    it('should connect by SSH with the credentials given for the connection when none are stored', async () => {
      const firewall: Firewall = await makeFirewall({
        install_communication: FirewallInstallCommunication.SSH,
        install_user: null,
        install_pass: null,
      });

      const communication = await firewall.getCommunication({
        sshuser: 'admin',
        sshpassword: 'secret',
      });

      expect(connectionData(communication)).to.include({ username: 'admin', password: 'secret' });
    });

    for (const stored of [null, '']) {
      it(`should refuse SSH connections without credentials when the stored ones are ${JSON.stringify(stored)}`, async () => {
        const firewall: Firewall = await makeFirewall({
          install_communication: FirewallInstallCommunication.SSH,
          install_user: stored,
          install_pass: stored,
        });

        const error: HttpException = await expect(firewall.getCommunication()).to.be.rejectedWith(
          HttpException,
          `SSH credentials are required to connect to firewall '${firewall.name}'`,
        );

        expect(error.status).to.eq(400);
      });
    }

    it('should refuse agent connections without an API key', async () => {
      const firewall: Firewall = await makeFirewall({
        install_communication: FirewallInstallCommunication.Agent,
        install_protocol: FirewallInstallProtocol.HTTPS,
        install_apikey: null,
      });

      const error: HttpException = await expect(firewall.getCommunication()).to.be.rejectedWith(
        HttpException,
        `An API key is required to connect to firewall '${firewall.name}'`,
      );

      expect(error.status).to.eq(400);
    });

    it('should connect to agents with the stored API key, which is empty when they have API keys disabled', async () => {
      for (const [stored, apikey] of [
        [await utilsModel.encrypt('agent-key'), 'agent-key'],
        ['', ''],
      ]) {
        const firewall: Firewall = await makeFirewall({
          install_communication: FirewallInstallCommunication.Agent,
          install_protocol: FirewallInstallProtocol.HTTPS,
          install_apikey: stored,
        });

        const communication = await firewall.getCommunication();

        expect(communication).to.be.instanceOf(AgentCommunication);
        expect(connectionData(communication)).to.include({ apikey });
      }
    });
  });
});
