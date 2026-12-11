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
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/


/**
 * Module to generate and install policy script
 * <br>BASE ROUTE CALL: <b>/policy/compile</b>
 *
 * @module Compile
 *
 * @requires express
 * @requires Policy_rModel
 *
 */

/**
 * Property  to manage express
 *
 * @property express
 * @type express
 */
var express = require('express');
/**
 * Property  to manage  route
 *
 * @property router
 * @type express.Router
 */
var router = express.Router();

/**
 * Property Model to manage policy script generation and install process
 *
 * @property PolicyScript
 * @type ../../models/compile/
 */
import { Firewall } from '../../models/firewall/Firewall';
import { CrowdSecInstallationRepository } from '../../models/system/crowdsec/crowdsec.repository';
import { CrowdSecBouncerSetupState } from '../../models/system/crowdsec/crowdsec-installation.model';
import { AgentCommunication } from '../../communications/agent.communication';
import { Channel, PolicyProgress } from '../../sockets/channels/channel';
import { ProgressInfoPayload, ProgressWarningPayload } from '../../sockets/messages/socket-message';
import { logger } from '../../fonaments/abstract-application';
var config = require('../../config/config');
import * as path from 'path';
import { HttpException } from '../../fonaments/exceptions/http/http-exception';
import { PolicyInstallationError } from '../../communications/communication';
import db from '../../database/database-manager';

/*----------------------------------------------------------------------------------------------------------------------*/
router.post('/', async (req, res, next) => {
  let progress;
  let completed = false;
  try {
    const channel = await Channel.fromRequest(req);
    progress = new PolicyProgress(channel, req.query.operation_id);
    const firewall = await db.getSource().manager.getRepository(Firewall).findOneOrFail({where: {id: req.body.firewall}});
    let nodeId = firewall.id;
    if (firewall.clusterId && firewall.clusterId > 0) {
      const masterNode = await db.getSource().manager.getRepository(Firewall).createQueryBuilder('firewall')
        .where('firewall.clusterId = :cluster', {cluster: firewall.clusterId})
        .andWhere('firewall.fwmaster = 1')
        .getOneOrFail();

      nodeId = masterNode.id;
    }
    let communication = await firewall.getCommunication({sshuser: req.body.sshuser, sshpassword: req.body.sshpass});

    const policyPath = path.join(
      config.get('policy').data_dir,
      req.body.fwcloud.toString(),
      nodeId.toString(),
      config.get('policy').script_name,
    );
    let crowdSecInstallation;
    let backend;
    let installationRepository;
    if (communication instanceof AgentCommunication) {
      installationRepository = new CrowdSecInstallationRepository(db.getSource().manager);
      crowdSecInstallation = await installationRepository.findByFirewallId(nodeId);
      backend = crowdSecInstallation?.localRemediation
        ? (await Firewall.getCrowdSecFirewallBouncerBackend(req.body.fwcloud, nodeId)) ?? 'iptables'
        : undefined;
      await communication.installFirewallPolicy(policyPath, progress, Boolean(crowdSecInstallation?.localRemediation));
    } else {
      await communication.installFirewallPolicy(policyPath, progress);
    }
    await Firewall.updateFirewallStatus(req.body.fwcloud,req.body.firewall,"&~2");
    await Firewall.updateFirewallInstallDate(req.body.fwcloud,req.body.firewall);
    completed = true;
    if (communication instanceof AgentCommunication && crowdSecInstallation?.localRemediation) {
      try {
        await installationRepository.setBouncerSetup(nodeId, {
          bouncerSetupState: CrowdSecBouncerSetupState.Pending,
          bouncerConfiguredBackend: crowdSecInstallation.bouncerConfiguredBackend ?? null,
        });
        if (crowdSecInstallation.bouncerConfiguredBackend && crowdSecInstallation.bouncerConfiguredBackend !== backend) {
          throw new Error('The firewall backend differs from the configured CrowdSec Bouncer backend');
        }
        progress.emit('message', new ProgressInfoPayload('Enabling and restarting CrowdSec Firewall Bouncer'));
        await communication.enableAndRestartCrowdSecBouncer();
        await installationRepository.setBouncerSetup(nodeId, {
          bouncerSetupState: CrowdSecBouncerSetupState.Configured,
          bouncerConfiguredBackend: backend,
        });
      } catch (error) {
        logger().warn(`CrowdSec Firewall Bouncer activation was not confirmed: ${error.message}`);
        progress.emit('message', new ProgressWarningPayload('The firewall policy was installed, but the CrowdSec Firewall Bouncer could not be activated or confirmed'));
      }
    }
    res.status(204).end();
	} catch(error) {
    logger().error(`Installing policy script${error.message ? ': '+error.message : JSON.stringify(error)}`);

    if (error instanceof PolicyInstallationError) {
      return res.status(400).json({message: error.message, data: {recovery_status: error.recoveryStatus}});
    }

    if (error instanceof HttpException) {
      return next(error);
    }

    if (error.message)
      res.status(400).json({message: error.message});
    else
      res.status(400).json(error);
  } finally {
    if (progress) progress.finish(completed);
  }
});
/*----------------------------------------------------------------------------------------------------------------------*/

module.exports = router;
