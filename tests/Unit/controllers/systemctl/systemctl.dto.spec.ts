import { validate } from 'class-validator';
import { expect } from '../../../mocha/global-setup';
import { SystemCtlDto } from '../../../../src/controllers/systemctl/dtos/systemctl.dto';

describe(SystemCtlDto.name, () => {
  function buildDto(service: string): SystemCtlDto {
    const dto = new SystemCtlDto();
    dto.fwcloud = 1;
    dto.firewall = 1;
    dto.command = 'status';
    dto.service = service;

    return dto;
  }

  it('should accept OpenVPN systemctl service names', async () => {
    expect(await validate(buildDto('openvpn@firewall1'))).to.be.empty;
    expect(await validate(buildDto('openvpn-server@firewall1'))).to.be.empty;
    expect(await validate(buildDto('openvpn@firewall.example.com-01'))).to.be.empty;
    expect(await validate(buildDto('openvpn-server@firewall.example.com-01'))).to.be.empty;
  });

  it('should accept CrowdSec as a systemctl service name', async () => {
    expect(await validate(buildDto('crowdsec'))).to.be.empty;
    expect(await validate(buildDto('crowdsec-firewall-bouncer'))).to.be.empty;
  });

  it('should reject altered CrowdSec Bouncer service names', async () => {
    for (const service of ['crowdsec-firewall-bouncer-extra', 'crowdsec-firewall-bouncer;id']) {
      expect((await validate(buildDto(service))).map((error) => error.property)).to.include(
        'service',
      );
    }
  });

  it('should reject invalid OpenVPN systemctl service names', async () => {
    const errors = await validate(buildDto('openvpn-server'));

    expect(errors.map((error) => error.property)).to.include('service');
  });

  it('should reject shell characters in OpenVPN service names', async () => {
    for (const service of ['openvpn@firewall;id', 'openvpn-server@firewall$(id)']) {
      const errors = await validate(buildDto(service));

      expect(errors.map((error) => error.property)).to.include('service');
    }
  });
});
