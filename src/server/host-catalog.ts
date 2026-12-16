import { validated } from "../shared/api-contract.ts";
import { hostCatalogSchema, type HostCatalogEntry } from "../shared/hosts.ts";

/**
 * The remote hosts Hivemind Server.app connects to (docs/remote-hosts.md#hosts): id, label and online, in Server.app's
 * order. Server.app sends the whole catalog over the launcher channel when it changes and to every new server, so the
 * server holds it in memory only: it is Server.app's state, and empty until Server.app has a host. The SSH destination
 * and the forwards never reach the server.
 */
export class HostCatalog {
  private hosts: readonly HostCatalogEntry[] = [];
  private reported = false;

  /** Replaces the catalog with `raw`, a `PUT /api/launcher/hosts` body; refused whole when it does not validate. */
  replace(raw: unknown): void {
    this.hosts = validated(hostCatalogSchema, raw).hosts.map(host => ({ ...host }));
    this.reported = true;
  }

  /**
   * True once Server.app sent a catalog to this server, or once the server knows there is none to send
   * (`noneConfigured`). Server.app sends none while it has no host.
   */
  get known(): boolean {
    return this.reported;
  }

  /**
   * The empty catalog is the real one: this server runs no agent listener, which Server.app turns on while it has a host
   * and restarts the server for when it adds the first or removes the last (docs/remote-hosts.md#agent-listener). Without
   * it Needs you could not tell a removed last host from a catalog still on its way, and would wait for it forever. A
   * catalog sent later still replaces it.
   */
  noneConfigured(): void {
    this.reported = true;
  }

  list(): HostCatalogEntry[] {
    return this.hosts.map(host => ({ ...host }));
  }

  get(id: string): HostCatalogEntry | undefined {
    const host = this.hosts.find(entry => entry.id === id);
    return host && { ...host };
  }
}
