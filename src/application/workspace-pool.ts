import { CardLibrary, GlobalCardStore } from "./card-library.js";
import { DiagramRegistry } from "./diagram-registry.js";
import { resolveExistingWorkspace } from "./paths.js";
import { RunService } from "./run-service.js";
import { WorkspaceStateStore } from "./workspace-state.js";

export interface WorkspaceServices {
  readonly workspace: string;
  readonly diagrams: DiagramRegistry;
  readonly cards: CardLibrary;
  readonly runs: RunService;
  /** Serialize mutations per workspace within this process (paired with interprocess file locks). */
  enqueue<T>(fn: () => Promise<T>): Promise<T>;
}

export class WorkspacePool {
  readonly #dataDir: string;
  readonly #state: WorkspaceStateStore;
  readonly #globalCards: GlobalCardStore;
  readonly #pool = new Map<string, Promise<WorkspaceServices>>();

  constructor(dataDir: string) {
    this.#dataDir = dataDir;
    this.#state = new WorkspaceStateStore(dataDir);
    this.#globalCards = new GlobalCardStore(dataDir);
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  async getState(): Promise<{ activeWorkspace: string; recentWorkspaces: string[] }> {
    const state = await this.#state.ensureLoaded();
    return {
      activeWorkspace: state.activeWorkspace,
      recentWorkspaces: [...state.recentWorkspaces],
    };
  }

  async setActiveWorkspace(rawPath: string): Promise<WorkspaceServices> {
    const canonical = await this.#state.setActive(rawPath);
    return this.get(canonical);
  }

  async resolve(
    rawWorkspace?: string,
    options: { rememberActive?: boolean } = {},
  ): Promise<WorkspaceServices> {
    await this.#state.ensureLoaded();
    let canonical: string;
    if (rawWorkspace && rawWorkspace.trim().length > 0) {
      canonical = options.rememberActive
        ? await this.#state.setActive(rawWorkspace)
        : await resolveExistingWorkspace(rawWorkspace, this.#dataDir);
    } else {
      canonical = this.#state.activeWorkspace;
    }
    return this.get(canonical);
  }

  async get(canonicalWorkspace: string): Promise<WorkspaceServices> {
    let entry = this.#pool.get(canonicalWorkspace);
    if (!entry) {
      entry = this.#createWorkspace(canonicalWorkspace);
      this.#pool.set(canonicalWorkspace, entry);
      entry.catch(() => {
        this.#pool.delete(canonicalWorkspace);
      });
    }
    return entry;
  }

  async #createWorkspace(workspace: string): Promise<WorkspaceServices> {
    const diagrams = new DiagramRegistry(workspace);
    const cards = new CardLibrary({
      workspace,
      dataDir: this.#dataDir,
      globalStore: this.#globalCards,
    });
    const runs = new RunService(workspace);
    await cards.load();
    await runs.load();
    await diagrams.migrateLegacyIfNeeded();

    let tail: Promise<unknown> = Promise.resolve();
    const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = tail.then(fn, fn);
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    return { workspace, diagrams, cards, runs, enqueue };
  }
}
