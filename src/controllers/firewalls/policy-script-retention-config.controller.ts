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

import { Request } from 'express';
import { Validate } from '../../decorators/validate.decorator';
import { Controller } from '../../fonaments/http/controller';
import { ResponseBuilder } from '../../fonaments/http/response-builder';
import { PolicyScriptRetentionService } from '../../models/firewall/policy-script-retention.service';
import { PolicyScriptRetentionDto } from './dtos/policy-script-retention.dto';

export class PolicyScriptRetentionConfigController extends Controller {
  protected _retentionService: PolicyScriptRetentionService;

  public async make(): Promise<void> {
    this._retentionService = await this._app.getService<PolicyScriptRetentionService>(
      PolicyScriptRetentionService.name,
    );
  }

  @Validate()
  public async show(): Promise<ResponseBuilder> {
    return ResponseBuilder.buildResponse()
      .status(200)
      .body(await this._retentionService.getConfig());
  }

  @Validate(PolicyScriptRetentionDto)
  public async update(request: Request): Promise<ResponseBuilder> {
    return ResponseBuilder.buildResponse()
      .status(201)
      .body(await this._retentionService.updateConfig(request.body));
  }
}
