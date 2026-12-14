/*!
    Copyright 2023 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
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

import { IsInt, IsOptional, IsString, Matches, Min } from 'class-validator';

export class SystemCtlDto {
  @IsInt()
  @Min(1)
  fwcloud: number;

  @IsInt()
  @Min(1)
  firewall: number;

  @IsString()
  @Matches(/^(status|start|stop|restart|reload|enable|disable)$/, {
    message: 'Invalid command',
  })
  command: string;

  @IsString()
  @Matches(
    /^(openvpn|openvpn@[a-zA-Z0-9_.-]+|openvpn-server@[a-zA-Z0-9_.-]+|isc-dhcp-server|keepalived|haproxy|wg-quick|wg-quick@[a-zA-Z0-9_.-]+|strongswan-starter|crowdsec|crowdsec-firewall-bouncer)$/,
    {
      message: 'Invalid service',
    },
  )
  service: string;

  @IsOptional()
  sshuser: string;

  @IsOptional()
  sshpass: string;
}
