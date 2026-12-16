import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import type { ArchivedWorkspace } from "../shared/rpc";

export function paseoHome(): string {
  return process.env.PASEO_HOME ?? join(homedir(), ".paseo");
}

const WorkspaceRecordSchema = z.object({
  workspaceId: z.string(),
  cwd: z.string(),
  displayName: z.string().nullish(),
  title: z.string().nullish(),
  archivedAt: z.string().nullish(),
});
type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;

const AgentRecordSchema = z.object({
  id: z.string(),
  workspaceId: z.string().nullish(),
  archivedAt: z.string().nullish(),
  updatedAt: z.string().nullish(),
  internal: z.boolean().nullish(),
  provider: z.string().nullish(),
});
type AgentRecord = z.infer<typeof AgentRecordSchema>;

interface CachedAgentFile {
  mtimeMs: number;
  size: number;
  record: AgentRecord | null;
}

interface HomeCache {
  generation: number;
  workspacesStamp: string | null;
  archivedWorkspaces: WorkspaceRecord[];
  agentFiles: Map<string, CachedAgentFile>;
  lastResultSignature: string | null;
  lastResult: ArchivedWorkspace[];
}

const cachesByHome = new Map<string, HomeCache>();
const inFlightByHome = new Map<string, Promise<ArchivedWorkspace[]>>();

function getHomeCache(home: string): HomeCache {
  let cache = cachesByHome.get(home);
  if (!cache) {
    cache = {
      generation: 0,
      workspacesStamp: null,
      archivedWorkspaces: [],
      agentFiles: new Map(),
      lastResultSignature: null,
      lastResult: [],
    };
    cachesByHome.set(home, cache);
  }
  return cache;
}

/**
 * Invalidate cached scan state and detach any in-flight scan for `home` so a subsequent
 * `listArchivedWorkspaces()` starts fresh and stale scans cannot clobber the cache.
 */
export function invalidateArchiveCache(home = paseoHome()): void {
  const cache = cachesByHome.get(home);
  if (cache) {
    cache.generation += 1;
    cache.workspacesStamp = null;
    cache.archivedWorkspaces = [];
    cache.agentFiles.clear();
    cache.lastResultSignature = null;
    cache.lastResult = [];
  }
  inFlightByHome.delete(home);
}

/**
 * The daemon API only lists active workspaces, so archived ones are read from the daemon's own
 * registry files. Read-only: every change goes through daemon requests.
 *
 * Concurrent callers share one in-flight scan per Paseo home, `workspaces.json` is cached by
 * `(mtimeMs, size)` (avoiding `agents/` traversal when nothing is archived), and unchanged agent
 * JSON files are served from an `(mtimeMs, size)` cache instead of re-read/re-parsed every poll.
 */
export function listArchivedWorkspaces(): Promise<ArchivedWorkspace[]> {
  const home = paseoHome();
  const existing = inFlightByHome.get(home);
  if (existing) return existing;

  const task = scanArchivedWorkspaces(home).finally(() => {
    if (inFlightByHome.get(home) === task) inFlightByHome.delete(home);
  });
  inFlightByHome.set(home, task);
  return task;
}

async function scanArchivedWorkspaces(home: string): Promise<ArchivedWorkspace[]> {
  const cache = getHomeCache(home);
  const startGen = cache.generation;
  const workspacesPath = join(home, "projects", "workspaces.json");
  const wsStat = await stat(workspacesPath).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });

  if (!wsStat) {
    if (cache.generation === startGen) {
      cache.workspacesStamp = null;
      cache.archivedWorkspaces = [];
      cache.agentFiles.clear();
      cache.lastResultSignature = null;
      cache.lastResult = [];
    }
    return [];
  }

  const wsStamp = `${wsStat.mtimeMs}:${wsStat.size}`;
  let archived: WorkspaceRecord[];
  if (cache.generation === startGen && cache.workspacesStamp === wsStamp) {
    archived = cache.archivedWorkspaces;
  } else {
    const raw = await readFile(workspacesPath, "utf8");
    const workspaces = z.array(WorkspaceRecordSchema.passthrough()).parse(JSON.parse(raw));
    archived = workspaces.filter((workspace) => Boolean(workspace.archivedAt));
    if (cache.generation === startGen) {
      cache.workspacesStamp = wsStamp;
      cache.archivedWorkspaces = archived;
    }
  }

  // Skip touching `agents/` entirely when no workspaces are archived.
  if (archived.length === 0) {
    if (cache.generation === startGen) {
      cache.lastResultSignature = `empty:${wsStamp}`;
      cache.lastResult = [];
    }
    return [];
  }

  const agentsRoot = join(home, "agents");
  const agentDirEntries = await readdir(agentsRoot, { withFileTypes: true }).catch(() => []);
  const agentDirs = agentDirEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const useCache = cache.generation === startGen;
  const { records: agents, changed } = await readAgentRecordsCached(
    agentsRoot,
    agentDirs,
    useCache ? cache.agentFiles : new Map<string, CachedAgentFile>(),
  );

  const resultSignature = `${wsStamp}|${agentDirs.join(",")}`;
  if (cache.generation === startGen && changed === 0 && cache.lastResultSignature === resultSignature) {
    return cache.lastResult;
  }

  const result = archived
    .map((workspace) => {
      const agent = mainArchivedAgent(agents, workspace.workspaceId);
      return {
        workspaceId: workspace.workspaceId,
        name: workspace.title || workspace.displayName || basename(workspace.cwd),
        cwd: workspace.cwd,
        archivedAt: workspace.archivedAt as string,
        agentId: agent?.id ?? null,
        agentProvider: agent?.provider ?? null,
      };
    })
    .sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));

  if (cache.generation === startGen) {
    cache.lastResultSignature = resultSignature;
    cache.lastResult = result;
  }
  return result;
}

export async function findArchivedWorkspace(workspaceId: string): Promise<ArchivedWorkspace | null> {
  return (await listArchivedWorkspaces()).find((entry) => entry.workspaceId === workspaceId) ?? null;
}

/** The conversation to bring back: the most recently active archived agent the user sees. */
function mainArchivedAgent(agents: AgentRecord[], workspaceId: string): AgentRecord | null {
  return (
    agents
      .filter((agent) => agent.workspaceId === workspaceId && agent.archivedAt && !agent.internal)
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0] ?? null
  );
}

async function readAgentRecordsCached(
  root: string,
  directories: string[],
  agentFiles: Map<string, CachedAgentFile>,
): Promise<{ records: AgentRecord[]; changed: number }> {
  const seen = new Set<string>();
  const records: AgentRecord[] = [];
  let changed = 0;

  for (const directory of directories) {
    const dirPath = join(root, directory);
    const files = (await readdir(dirPath).catch(() => [] as string[])).filter((name) => name.endsWith(".json"));
    for (const file of files) {
      const fullPath = join(dirPath, file);
      const fileStat = await stat(fullPath).catch(() => null);
      if (!fileStat) continue;
      seen.add(fullPath);

      const cached = agentFiles.get(fullPath);
      if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        if (cached.record) records.push(cached.record);
        continue;
      }

      changed += 1;
      const raw = await readFile(fullPath, "utf8").catch(() => null);
      if (raw === null) continue;
      let parsedRecord: AgentRecord | null = null;
      try {
        const parsed = AgentRecordSchema.passthrough().safeParse(JSON.parse(raw));
        if (parsed.success && parsed.data.archivedAt && !parsed.data.internal) {
          parsedRecord = parsed.data;
        }
      } catch {
        // Cache malformed/empty/mid-write JSON at its current (mtimeMs, size) so unchanged
        // bad files are not re-read every poll, while subsequent writes re-trigger parsing.
      }
      agentFiles.set(fullPath, {
        mtimeMs: fileStat.mtimeMs,
        size: fileStat.size,
        record: parsedRecord,
      });
      if (parsedRecord) records.push(parsedRecord);
    }
  }

  for (const key of agentFiles.keys()) {
    if (!seen.has(key)) {
      agentFiles.delete(key);
      changed += 1;
    }
  }

  return { records, changed };
}
