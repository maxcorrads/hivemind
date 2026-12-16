import path from "node:path";
import { shSingleQuote, type LaunchContext } from "../shared/launch-prompt.ts";
import { cliLaunchArgs, packageVersion } from "../shared/package-root.ts";
import { remoteHivemindCli, remoteHivemindMcp } from "../shared/hosts.ts";
import type { Project } from "../shared/types.ts";

/** The listener origin a launched agent's MCP connects to: loopback HTTP only, `localhost` as 127.0.0.1. */
function localOrigin(url: string): URL {
  const origin = new URL(url);
  if (
    origin.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
    origin.username ||
    origin.password
  )
    throw new Error("Expected a local Hivemind origin");
  if (origin.hostname === "localhost") origin.hostname = "127.0.0.1";
  return origin;
}

/**
 * What a launch of `project` needs from this server: its Hivemind MCP, and the shell words that run this Hivemind's CLI
 * in the launch's session (a Claude launch with a permission profile writes its settings file with it,
 * docs/worker-templates.md#permissions). With `host` (a remote host's id, docs/remote-hosts.md#launch), both are the
 * host's remote runtime of this version, the MCP on the remote agent port, and a Codex launch gets that MCP on its
 * command line (codexMcpFlags).
 */
export function launchContext(
  home: string,
  url: string,
  project?: Pick<Project, "id" | "slug">,
  host?: string | null,
): LaunchContext {
  const origin = localOrigin(url);
  const clients = path.join(home, "clients");
  return {
    project,
    // The CLI keeps the files it writes beside the MCP's, in the clients folder.
    hivemindCli: host ? remoteHivemindCli(packageVersion())
      : [`HIVEMIND_HOME=${shSingleQuote(clients)}`, ...[process.execPath, ...cliLaunchArgs([])].map(shSingleQuote)].join(" "),
    hivemindMcp: host ? remoteHivemindMcp(packageVersion()) : {
      command: process.execPath,
      args: cliLaunchArgs(["mcp"]),
      env: {
        HIVEMIND_URL: origin.origin,
        HIVEMIND_HOME: clients,
        // The server's own data folder, which a file upload refuses with its backups beside it (src/mcp/attach-guard.ts).
        HIVEMIND_SERVER_HOME: path.resolve(home),
        HIVEMIND_TOKEN: "",
      },
    },
    // A host's config.toml may name a removed runtime, or be one Hivemind never wrote (docs/remote-hosts.md#launch).
    ...(host ? { codexMcpFlags: true } : {}),
  };
}
