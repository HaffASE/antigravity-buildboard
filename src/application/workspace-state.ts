import { mkdir, readFile, realpath } from "node:fs/promises";
import {
  atomicWriteText,
  fallbackWorkspaceDir,
  isEnoent,
  resolveExistingWorkspace,
  workspaceStatePath,
} from "./paths.js";

export interface WorkspaceStateData {
  activeWorkspace: string;
  recentWorkspaces: string[];
}

export class WorkspaceStateStore {
  readonly #dataDir: string;
  #state: WorkspaceStateData;
  #loaded = false;

  constructor(dataDir: string) {
    this.#dataDir = dataDir;
    const def = fallbackWorkspaceDir(dataDir);
    this.#state = { activeWorkspace: def, recentWorkspaces: [def] };
  }

  async ensureLoaded(): Promise<WorkspaceStateData> {
    if (this.#loaded) return this.#state;
    this.#loaded = true;
    await mkdir(this.#dataDir, { recursive: true });
    const defDir = fallbackWorkspaceDir(this.#dataDir);
    await mkdir(defDir, { recursive: true });
    const canonicalFallback = await realpath(defDir);
    const filePath = workspaceStatePath(this.#dataDir);

    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<WorkspaceStateData>;
      let active = canonicalFallback;
      if (typeof parsed.activeWorkspace === "string" && parsed.activeWorkspace.trim()) {
        try {
          active = await resolveExistingWorkspace(
            parsed.activeWorkspace,
            this.#dataDir,
          );
        } catch {
          active = canonicalFallback;
        }
      }
      const recent: string[] = [];
      if (Array.isArray(parsed.recentWorkspaces)) {
        for (const item of parsed.recentWorkspaces) {
          if (typeof item !== "string" || !item.trim()) continue;
          try {
            recent.push(await resolveExistingWorkspace(item, this.#dataDir));
          } catch {
            // drop removed directories from recent list
          }
        }
      }
      const unique = [...new Set([active, ...recent, canonicalFallback])].slice(0, 12);
      this.#state = { activeWorkspace: active, recentWorkspaces: unique };
    } catch (err) {
      if (!isEnoent(err)) {
        // corrupt state.json: fall back safely without destroying user boards
      }
      this.#state = {
        activeWorkspace: canonicalFallback,
        recentWorkspaces: [canonicalFallback],
      };
    }
    return this.#state;
  }

  get activeWorkspace(): string {
    return this.#state.activeWorkspace;
  }

  get recentWorkspaces(): string[] {
    return [...this.#state.recentWorkspaces];
  }

  async setActive(rawPath: string): Promise<string> {
    await this.ensureLoaded();
    const canonical = await resolveExistingWorkspace(rawPath, this.#dataDir);
    const recent = [
      canonical,
      ...this.#state.recentWorkspaces.filter((w) => w !== canonical),
    ].slice(0, 12);
    const nextState: WorkspaceStateData = {
      activeWorkspace: canonical,
      recentWorkspaces: recent,
    };
    await atomicWriteText(
      this.#dataDir,
      workspaceStatePath(this.#dataDir),
      `${JSON.stringify(nextState, null, 2)}\n`,
    );
    this.#state = nextState;
    return canonical;
  }
}
