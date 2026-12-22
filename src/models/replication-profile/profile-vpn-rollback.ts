/** Undo only resources created by this application, including partially initialized resources. */
export class ProfileVpnRollback {
  private actions: Array<{ resource: string; undo: () => Promise<unknown> }> = [];
  private readonly directories = new Map<number, string>();

  constructor(private readonly stageCa?: (id: number) => Promise<string>) {}

  async prepareCa(id: number): Promise<void> {
    if (this.stageCa) this.directories.set(id, await this.stageCa(id));
  }

  caDirectory(id: number): string | undefined {
    return this.directories.get(id);
  }

  public add(resource: string, undo: () => Promise<unknown>): void {
    // Inside an application SQL is rolled back as a unit and PKI is staged.
    // Never replay model deletes by ID after a database rollback.
    if (this.stageCa) return;
    this.actions.push({ resource, undo });
  }

  public async rollback(errors: string[]): Promise<void> {
    while (this.actions.length) {
      const { resource, undo } = this.actions.pop()!;
      try {
        await undo();
      } catch (error) {
        errors.push(
          `VPN rollback (${resource}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
