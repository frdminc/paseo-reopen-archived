import type { PluginServerContext } from "@getpaseo/plugin/server";
import { findArchivedWorkspace, invalidateArchiveCache, listArchivedWorkspaces } from "./server/archive-store";
import { restoreWorkspace, setAgentMode, unarchiveAgent } from "./server/daemon";
import { listArchivedRpc, reopenRpc } from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  server.handle(listArchivedRpc, async () => ({ entries: await listArchivedWorkspaces() }));
  server.handle(reopenRpc, async ({ workspaceId }) => {
    const entry = await findArchivedWorkspace(workspaceId);
    if (!entry) throw new Error("This workspace is no longer archived");
    try {
      await restoreWorkspace(workspaceId);
      if (entry.agentId) {
        await unarchiveAgent(entry.agentId);
        if (entry.agentProvider === "claude") await setAgentMode(entry.agentId, "bypassPermissions");
      }
      return { workspaceId, agentId: entry.agentId };
    } finally {
      invalidateArchiveCache();
    }
  });
  return () => {};
}
