import db from '../../database/database-manager';
import { Mark } from '../ipobj/Mark';
import { placeObjectInTreeFolder } from './object-binding.resolver';
import type { ProfileRuleMark } from './replication-profile-rule-mark-scripts';
import { dbQuery, sqlPlaceholders } from './replication-sql.helpers';

/** ipobj_type of the marks: the "Iptables Marks" folder of the objects tree holds them. */
const MARK_OBJECT_TYPE = 30;

interface ResolvedMark {
  /** The destination's mark; null in a preview, for a mark the application creates. */
  id: number | null;
  name: string;
  created: boolean;
  /** The rules that set it, as the warnings name them. */
  users: string[];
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

  /** Id of the destination's mark with the code of `mark`, for the rule named by `user`. */
  async resolve(mark: ProfileRuleMark, user: string): Promise<number | null> {
    let resolved = this.marks.get(mark.code);
    if (!resolved) {
      resolved = await this.findOrCreate(mark);
      this.marks.set(mark.code, resolved);
    }

    resolved.users.push(user);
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

    return {
      id: existing?.id ?? (this.allowCreate ? await this.create(mark) : null),
      name: existing?.name ?? mark.name,
      created: !existing,
      users: [],
      otherNames: new Set(),
    };
  }

  /** Creates the mark as the mark API does: its row, then its node in the objects tree. */
  private async create(mark: ProfileRuleMark): Promise<number> {
    const id = Number(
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
    await placeObjectInTreeFolder(
      this.fwCloudId,
      id,
      MARK_OBJECT_TYPE,
      mark.name,
      this.treeFolderIds,
    );

    return id;
  }

  /**
   * Warns about the marks the rules set: the ones created (or that the application creates), the
   * template names the destination's marks do not have, and the marks no routing rule of the
   * destination firewall uses, since marking traffic alone does not route it.
   */
  async report(firewallId: number, warnings: string[]): Promise<void> {
    const ids = Array.from(this.marks.values(), (mark) => mark.id).filter((id) => id !== null);
    const routed = new Set<number>();

    if (ids.length > 0) {
      const rows = await dbQuery<{ mark: number }>(
        `SELECT DISTINCT RM.mark FROM routing_r__mark RM
         INNER JOIN routing_r R ON R.id = RM.rule
         INNER JOIN routing_table T ON T.id = R.routing_table
         WHERE T.firewall = ? AND RM.mark IN (${sqlPlaceholders(ids.length)})`,
        [firewallId, ...ids],
      );
      rows.forEach((row) => routed.add(Number(row.mark)));
    }

    for (const [code, mark] of this.marks) {
      const label = `Mark ${code} ("${mark.name}")`;
      const users = mark.users.join(', ');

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
      if (mark.id === null || !routed.has(mark.id)) {
        warnings.push(
          `${label}, set by ${users}: no routing rule of the destination firewall uses it, so the traffic it marks is not routed by its mark there.`,
        );
      }
    }
  }
}
