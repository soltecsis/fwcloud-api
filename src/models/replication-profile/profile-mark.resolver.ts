import db from '../../database/database-manager';
import { applicationResources } from './profile-application-resources';
import { Mark } from '../ipobj/Mark';
import { placeObjectInTreeFolder } from './object-binding.resolver';
import type { ProfileRuleMark } from './replication-profile-rule-mark-scripts';
import { addToList, dbQuery, sqlPlaceholders } from './replication-sql.helpers';

/** ipobj_type of the marks: the "Iptables Marks" folder of the objects tree holds them. */
const MARK_OBJECT_TYPE = 30;

interface ResolvedMark {
  /** The destination's mark; null in a preview, for a mark the application creates. */
  id: number | null;
  name: string;
  created: boolean;
  /** The rules that set it, as the warnings name them. */
  users: { label: string; nodeId: number | null }[];
  /** Names the template gives the code besides the mark's own. */
  otherNames: Set<string>;
}

/**
 * Resolves the marks of a template's rules in the destination FWCloud by code, the packet mark
 * value: an existing mark is used, and a missing one is created once, with its node in the objects
 * tree, as the mark API does. A preview creates nothing. Templates carry no mark ids, so no id of
 * the source FWCloud is ever reused.
 */
export class ProfileMarkResolver {
  private readonly marks = new Map<number, ResolvedMark>();
  private readonly treeFolderIds = new Map<number, number | null>();

  constructor(
    private readonly fwCloudId: number,
    /** When false, nothing is written: used by dry runs. */
    private readonly allowCreate: boolean,
  ) {}

  /** Null plans a new mark in preview. Undefined signals failure and must stop the rule write. */
  async resolve(
    mark: ProfileRuleMark,
    label: string,
    errors: string[],
    nodeId: number | null = null,
  ): Promise<number | null | undefined> {
    let resolved = this.marks.get(mark.code);
    if (!resolved) {
      try {
        resolved = await this.findOrCreate(mark);
        if (this.allowCreate && (!Number.isSafeInteger(resolved.id) || resolved.id <= 0)) {
          errors.push(`${label}: no valid destination ID for mark ${mark.code}.`);
          return undefined;
        }
        if (resolved.created && this.allowCreate) {
          await placeObjectInTreeFolder(
            this.fwCloudId,
            resolved.id,
            MARK_OBJECT_TYPE,
            mark.name,
            this.treeFolderIds,
          );
        }
      } catch {
        errors.push(
          resolved?.created
            ? `${label}: mark ${mark.code} was created but could not be added to the objects tree.`
            : `${label}: could not resolve mark ${mark.code} in the destination FWCloud.`,
        );
        return undefined;
      }
      this.marks.set(mark.code, resolved);
    }

    resolved.users.push({ label, nodeId });
    if (mark.name !== resolved.name) {
      resolved.otherNames.add(mark.name);
    }

    return resolved.id;
  }

  private async findOrCreate(mark: ProfileRuleMark): Promise<ResolvedMark> {
    const existing = await db
      .getSource()
      .manager.getRepository(Mark)
      .findOneBy({ fwCloudId: this.fwCloudId, code: mark.code });
    if (existing) applicationResources.getStore()?.record('mark', existing.id, 'reused');

    return {
      id: existing?.id ?? (this.allowCreate ? await this.create(mark) : null),
      name: existing?.name ?? mark.name,
      created: !existing,
      users: [],
      otherNames: new Set(),
    };
  }

  private async create(mark: ProfileRuleMark): Promise<number> {
    return Number(
      await Mark.createMark({
        dbCon: db.getQuery(),
        body: {
          fwcloud: this.fwCloudId,
          code: mark.code,
          name: mark.name,
          comment: mark.comment || null,
        },
      }),
    );
  }

  /** A node-specific routing rule covers only traffic marked on that node. */
  private async routedNodes(firewallId: number): Promise<Map<number, (number | null)[]>> {
    const ids = Array.from(this.marks.values(), (mark) => mark.id).filter((id) => id !== null);
    const routed = new Map<number, (number | null)[]>();
    if (!ids.length) return routed;

    const rows = await dbQuery<{ mark: number; fw_apply_to: number | null }>(
      `SELECT DISTINCT RM.mark, R.fw_apply_to FROM routing_r__mark RM
       INNER JOIN routing_r R ON R.id = RM.rule
       INNER JOIN routing_table T ON T.id = R.routing_table
       WHERE T.firewall = ? AND R.active = 1 AND RM.mark IN (${sqlPlaceholders(ids.length)})`,
      [firewallId, ...ids],
    );
    for (const row of rows) {
      addToList(routed, row.mark, row.fw_apply_to);
    }

    // A separate active route on every member also covers an unrestricted policy rule.
    const scoped = [...routed.values()].filter((nodes) => !nodes.includes(null));
    if (scoped.length) {
      const members = await dbQuery<{ id: number }>(
        'SELECT id FROM firewall WHERE id = ? OR cluster = (SELECT cluster FROM firewall WHERE id = ?)',
        [firewallId, firewallId],
      );
      for (const nodes of scoped) {
        if (members.length && members.every(({ id }) => nodes.includes(id))) nodes.push(null);
      }
    }
    return routed;
  }

  /**
   * Warns about the marks the rules set: the ones created (or that the application creates), the
   * template names the destination's marks do not have, and the marks no routing rule of the
   * destination firewall uses, since marking traffic alone does not route it.
   */
  async report(firewallId: number, warnings: string[], errors: string[]): Promise<void> {
    const routed = await this.routedNodes(firewallId).catch(() => null);
    for (const [code, mark] of this.marks) {
      const label = `Mark ${code} ("${mark.name}")`;
      const users = mark.users.map((user) => user.label).join(', ');

      if (mark.created) {
        warnings.push(
          `${label} does not exist in the destination FWCloud: ${this.allowCreate ? 'it was created' : 'the application creates it'} for ${users}.`,
        );
      }
      for (const name of mark.otherNames) {
        warnings.push(
          `${label}: the template names it "${name}"; the destination FWCloud's mark with that code is used for ${users}.`,
        );
      }
      const nodes = routed?.get(mark.id);
      if (!routed) {
        errors.push(`${label} for ${users}: could not check the destination's routing rules.`);
      } else if (!nodes) {
        warnings.push(
          `${label}, set by ${users}: no routing rule of the destination firewall uses it, so the traffic it marks is not routed by its mark there.`,
        );
      } else if (!nodes.includes(null)) {
        const missing = mark.users.filter(({ nodeId }) => !nodes.includes(nodeId));
        if (missing.length) {
          warnings.push(
            `${label}, set by ${missing.map((user) => user.label).join(', ')}: active routing rules for this mark do not cover all applicable cluster nodes.`,
          );
        }
      }
    }
  }
}
