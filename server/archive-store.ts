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
  agentFiles: Map<string, CachedAgentFile>;
  lastSignature: string | null;
  lastResult: ArchivedWorkspace[];
}

const cachesByHome = new Map<string, HomeCache>();
const inFlightByHome = new Map<string, Promise<ArchivedWorkspace[]>>();

function getHomeCache(home: string): HomeCache {
  let cache = cachesByHome.get(home);
  if (!cache) {
    cache = {
      agentFiles: new Map(),
      lastSignature: null,
      lastResult: [],
    };
    cachesByHome.set(home, cache);
  }
  return cache;
}

/** Drop cached scan results for a Paseo home (e.g. immediately after reopening a workspace). */
export function invalidateArchiveCache(home = paseoHome()): void {
  const cache = cachesByHome.get(home);
  if (cache) cache.lastSignature = null;
}

/**
 * The daemon API only lists active workspaces, so archived ones are read from the daemon's own
 * registry files. Read-only: every change goes through daemon requests.
 *
 * Concurrent callers share one in-flight scan, unchanged agent JSON files are served from an
 * `(mtimeMs, size)` cache, and unchanged directory/file metadata short-circuits rescanning.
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
  const workspacesPath = join(home, "projects", "workspaces.json");
  const wsStat = await stat(workspacesPath).catch(() => null);
  if (!wsStat) {
    cache.lastSignature = null;
    cache.lastResult = [];
    cache.agentFiles.clear();
    return [];
  }

  const agentsRoot = join(home, "agents");
  const agentDirEntries = await readdir(agentsRoot, { withFileTypes: true }).catch(() => []);
  const agentDirs = agentDirEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const dirStamps = await Promise.all(
    agentDirs.map(async (dir) => {
      const s = await stat(join(agentsRoot, dir)).catch(() => null);
      return `${dir}:${s ? s.mtimeMs : -1}`;
    }),
  );

  // Fast path: if workspaces.json and every agents/* directory mtime are unchanged,
  // check individual file stats only when needed; since agent file creates/renames/updates
  // bump either workspaces.json or file mtime, re-verify cached file mtimes cheaply below.
  const raw = await readFile(workspacesPath, "utf8").catch(() => "[]");
  const workspaces = z.array(WorkspaceRecordSchema.passthrough()).parse(JSON.parse(raw));
  const archived = workspaces.filter((workspace) => workspace.archivedAt);
  if (archived.length === 0) {
    cache.lastSignature = `empty:${wsStat.mtimeMs}:${wsStat.size}`;
    cache.lastResult = [];
    return [];
  }

  const { records: agents, changed } = await readAgentRecordsCached(agentsRoot, agentDirs, cache);
  const wsSignature = `${wsStat.mtimeMs}:${wsStat.size}|${dirStamps.join(",")}`;
  if (changed === 0 && cache.lastSignature === wsSignature) {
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

  cache.lastSignature = wsSignature;
  cache.lastResult = result;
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
  cache: HomeCache,
): Promise<{ records: AgentRecord[]; changed: number }> {
  const seen = new Set<string>();
  const records: AgentRecord[] = [];
  let changed = 0;

  for (const directory of directories) {
    const dirPath = join(root, directory);
    const files = (await readdir(dirPath).catch(() => [] as string[])).filter((name) => name.endsWith(".json"));
    for (const file of files) {
      const fullPath = join(dirPath, file);
      seen.add(fullPath);
      const fileStat = await stat(fullPath).catch(() => null);
      if (!fileStat) continue;

      const cached = cache.agentFiles.get(fullPath);
      if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        if (cached.record) records.push(cached.record);
        continue;
      }

      changed += 1;
      const raw = await readFile(fullPath, "utf8").catch(() => null);
      if (!raw) continue;
      let parsedRecord: AgentRecord | null = null;
      try {
        const parsed = AgentRecordSchema.passthrough().safeParse(JSON.parse(raw));
        if (parsed.success && parsed.data.archivedAt && !parsed.data.internal) {
          parsedRecord = parsed.data;
        }
      } catch {
        // Cache malformed/mid-write JSON at its current (mtimeMs, size) so we don't re-read
        // unchanged corrupt files on every poll, while still picking up writes that update it.
      }
      cache.agentFiles.set(fullPath, {
        mtimeMs: fileStat.mtimeMs,
        size: fileStat.size,
        record: parsedRecord,
      });
      if (parsedRecord) records.push(parsedRecord);
    }
  }

  for (const key of cache.agentFiles.keys()) {
    if (!seen.has(key)) {
      cache.agentFiles.delete(key);
      changed += 1;
    }
  }

  return { records, changed };
}
