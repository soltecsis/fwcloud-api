import { Request, Response, NextFunction } from 'express';
import { Middleware } from '../fonaments/http/middleware/Middleware';
import { FwCloud, FwcData, FwcLock } from '../models/fwcloud/FwCloud';
import fwcError from '../utils/error_table';
import { logger } from '../fonaments/abstract-application';

export class LockValidation extends Middleware {
  public async handle(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (req.operationPolicy?.requiresCloudLock === false) return next();
    // Compatibility for routes not yet migrated. Explicit policies take priority,
    // including an explicit lock requirement on a GET operation.
    if (
      req.operationPolicy?.requiresCloudLock !== true &&
      (req.method === 'GET' ||
        req.url.startsWith('/user') ||
        req.url.startsWith('/customer') ||
        req.url.startsWith('/backups') ||
        req.url.startsWith('/config') ||
        req.url.startsWith('/openvpnarchives') ||
        req.url.startsWith('/policy-script-retention') ||
        req.url.startsWith('/auditlogarchives') ||
        req.url.startsWith('/auditlogs') ||
        req.url.startsWith('/updates') ||
        req.url.startsWith('/systemctl') ||
        req.url.startsWith('/profile') ||
        (req.method === 'POST' && req.url.startsWith('/fwclouds/import')) ||
        (req.method === 'POST' && req.url.startsWith('/fwclouds') && req.url.endsWith('/export')) ||
        (req.method === 'PUT' && req.url.endsWith('/get')) ||
        (req.method === 'PUT' && req.url.endsWith('/where')) ||
        (req.method === 'POST' && req.url === '/fwclouds') ||
        (req.method === 'POST' && req.url === '/user/login') ||
        (req.method === 'POST' && req.url === '/user/logout') ||
        (req.method === 'PUT' && req.url === '/updates/updater') ||
        (req.method === 'PUT' && req.url === '/ping') ||
        (req.method === 'PUT' && req.url === '/aiassistant') ||
        (req.method === 'DELETE' && req.url === '/aiassistant'))
    ) {
      return next();
    } else {
      try {
        const fwcloudId =
          req.body.fwcloud ||
          (req.url.split('/').length > 2 && !isNaN(Number(req.url.split('/')[2]))
            ? Number(req.url.split('/')[2])
            : undefined);

        if (!fwcloudId) throw fwcError.other('Error locking FWCloud');

        const accessResult: FwcLock = await FwCloud.getFwcloudAccess(
          req.session.user_id,
          fwcloudId,
          req.sessionID,
        );

        if (!accessResult.access) {
          return next();
        }

        if (accessResult.locked) {
          if (accessResult.mylock) {
            return next();
          } else {
            // eslint-disable-next-line @typescript-eslint/only-throw-error
            throw fwcError.ACC_FWCLOUD_LOCK;
          }
        }

        const fwcloudData: FwcData = {
          fwcloud: fwcloudId,
          iduser: req.session.user_id,
          lock_session_id: req.sessionID,
        };

        const lockResult = await FwCloud.updateFwcloudLock(fwcloudData);
        if (lockResult.result) {
          logger().info(`FWCLOUD: ${fwcloudData.fwcloud} LOCKED BY USER: ${fwcloudData.iduser}`);
          return next();
        } else {
          logger().info(
            `NOT ACCESS FOR LOCKING FWCLOUD: ${fwcloudData.fwcloud} BY USER: ${fwcloudData.iduser}`,
          );
          throw fwcError.other('Error locking FWCloud');
        }
      } catch (error) {
        logger().debug(`Error during lock validation ${JSON.stringify(error)}`);
        res.status(403).json(error);
      }
    }
  }
}
