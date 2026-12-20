import { useMemo, useState } from "react";
import type {
  CardSummary,
  DrawioBoardSummary,
  RunRecord,
} from "../../domain/types";

export interface SidebarProps {
  workspace: string;
  recentWorkspaces: string[];
  activeBoardSlug: string;
  boards: DrawioBoardSummary[];
  cards: CardSummary[];
  linkedCardRefs: string[];
  selectedCardRefs: string[];
  runs: RunRecord[];
  activeCardRef?: string;
  onSelectBoard: (slug: string) => void;
  onCreateBoard: (title: string) => Promise<void>;
  onDeleteBoard: (slug: string, etag: string) => Promise<void>;
  onOpenCard: (ref: string) => void;
  onToggleSelectCard: (ref: string) => void;
  onCreateCard: (title: string, scope: "project" | "global") => Promise<void>;
  onInsertCardIntoDiagram: (card: CardSummary) => void;
  onSwitchWorkspace: (path: string) => Promise<void>;
  onClose?: () => void;
}

export function Sidebar(props: SidebarProps): React.JSX.Element {
  const [tab, setTab] = useState<"boards" | "cards" | "runs">("boards");
  const [newBoardTitle, setNewBoardTitle] = useState("");
  const [newCardTitle, setNewCardTitle] = useState("");
  const [newCardScope, setNewCardScope] = useState<"project" | "global">("project");
  const [cardQuery, setCardQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<"all" | "project" | "global">("all");
  const [wsInput, setWsInput] = useState(props.workspace);
  const [showWsEdit, setShowWsEdit] = useState(false);
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null);

  const selectedSet = useMemo(
    () => new Set(props.selectedCardRefs),
    [props.selectedCardRefs],
  );
  const linkedSet = useMemo(
    () => new Set(props.linkedCardRefs),
    [props.linkedCardRefs],
  );

  const linkedCards = useMemo(
    () => props.cards.filter((c) => linkedSet.has(c.ref)),
    [props.cards, linkedSet],
  );

  const filteredCards = useMemo(() => {
    const q = cardQuery.trim().toLowerCase();
    return props.cards.filter((c) => {
      if (scopeFilter !== "all" && c.scope !== scopeFilter) return false;
      if (
        q &&
        !c.title.toLowerCase().includes(q) &&
        !c.excerpt.toLowerCase().includes(q) &&
        !c.tags.some((t) => t.toLowerCase().includes(q))
      ) {
        return false;
      }
      return true;
    });
  }, [props.cards, cardQuery, scopeFilter]);

  return (
    <aside className="bb-sidebar" aria-label="Buildboard Library">
      <div style={{ padding: "8px 8px 6px", borderBottom: "1px solid var(--bb-border)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
          <span style={{ fontSize: 11, fontWeight: 600, opacity: 0.7 }}>Workspace</span>
          <div style={{ display: "flex", gap: 4 }}>
            <button
              type="button"
              className="bb-btn"
              style={{ padding: "2px 6px", fontSize: 11 }}
              onClick={() => {
                setWsInput(props.workspace);
                setShowWsEdit((v) => !v);
              }}
            >
              {showWsEdit ? "Close" : "Switch"}
            </button>
            {props.onClose ? (
              <button
                type="button"
                className="bb-btn"
                style={{ padding: "2px 6px", fontSize: 11 }}
                onClick={props.onClose}
                title="Hide sidebar"
              >
                ✕
              </button>
            ) : null}
          </div>
        </div>
        <div
          className="bb-item-meta"
          title={props.workspace}
          style={{ marginTop: 2, fontSize: 11 }}
        >
          {props.workspace}
        </div>
        {showWsEdit ? (
          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
            <input
              className="bb-input"
              value={wsInput}
              placeholder="/absolute/path/to/project"
              onChange={(e) => setWsInput(e.target.value)}
            />
            {props.recentWorkspaces.length > 1 ? (
              <select
                className="bb-select"
                value={wsInput}
                onChange={(e) => setWsInput(e.target.value)}
              >
                {props.recentWorkspaces.map((w) => (
                  <option key={w} value={w}>
                    {w}
                  </option>
                ))}
              </select>
            ) : null}
            <button
              type="button"
              className="bb-btn bb-btn-primary"
              onClick={() => {
                if (wsInput.trim()) {
                  void props.onSwitchWorkspace(wsInput.trim()).then(() => setShowWsEdit(false));
                }
              }}
            >
              Open workspace
            </button>
          </div>
        ) : null}
      </div>

      <div className="bb-tabs">
        <button
          type="button"
          className={`bb-tab${tab === "boards" ? " is-active" : ""}`}
          onClick={() => setTab("boards")}
        >
          Boards ({props.boards.length})
        </button>
        <button
          type="button"
          className={`bb-tab${tab === "cards" ? " is-active" : ""}`}
          onClick={() => setTab("cards")}
        >
          Cards ({props.cards.length})
        </button>
        <button
          type="button"
          className={`bb-tab${tab === "runs" ? " is-active" : ""}`}
          onClick={() => setTab("runs")}
        >
          Runs ({props.runs.length})
        </button>
      </div>

      <div className="bb-side-scroll">
        {tab === "boards" ? (
          <>
            <form
              style={{ display: "flex", gap: 4 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!newBoardTitle.trim()) return;
                void props.onCreateBoard(newBoardTitle.trim()).then(() => setNewBoardTitle(""));
              }}
            >
              <input
                className="bb-input"
                style={{ flex: 1, minWidth: 0 }}
                value={newBoardTitle}
                placeholder="New .drawio board…"
                onChange={(e) => setNewBoardTitle(e.target.value)}
              />
              <button type="submit" className="bb-btn bb-btn-primary">
                +
              </button>
            </form>
            {props.boards.map((b) => (
              <div
                key={b.slug}
                className={`bb-list-item${b.slug === props.activeBoardSlug ? " is-active" : ""}`}
                onClick={() => props.onSelectBoard(b.slug)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter") props.onSelectBoard(b.slug);
                }}
              >
                <div className="bb-item-title">
                  <span>{b.title}</span>
                  <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
                    {b.corrupt ? (
                      <span className="bb-badge bb-badge-danger">corrupt</span>
                    ) : b.compressed ? (
                      <span className="bb-badge bb-badge-warn">compressed</span>
                    ) : null}
                    {b.slug !== "main" ? (
                      confirmDeleteSlug === b.slug ? (
                        <>
                          <button
                            type="button"
                            className="bb-btn bb-btn-danger"
                            style={{ padding: "1px 5px", fontSize: 10 }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmDeleteSlug(null);
                              void props.onDeleteBoard(b.slug, b.etag);
                            }}
                          >
                            Delete?
                          </button>
                          <button
                            type="button"
                            className="bb-btn"
                            style={{ padding: "1px 5px", fontSize: 10 }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmDeleteSlug(null);
                            }}
                          >
                            No
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="bb-btn bb-btn-danger"
                          style={{ padding: "1px 5px", fontSize: 10 }}
                          title="Delete board"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteSlug(b.slug);
                          }}
                        >
                          ✕
                        </button>
                      )
                    ) : null}
                  </div>
                </div>
                <div className="bb-item-meta">
                  {b.slug}.drawio · {b.cellCount} shapes · {b.edgeCount} edges
                  {b.pageCount > 1 ? ` · ${b.pageCount}p` : ""}
                </div>
              </div>
            ))}

            {linkedCards.length > 0 ? (
              <div style={{ marginTop: 8, borderTop: "1px solid var(--bb-border)", paddingTop: 8 }}>
                <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.72, marginBottom: 4 }}>
                  Linked on this diagram ({linkedCards.length})
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {linkedCards.map((c) => (
                    <button
                      key={c.ref}
                      type="button"
                      className={`bb-list-item${props.activeCardRef === c.ref ? " is-active" : ""}`}
                      onClick={() => props.onOpenCard(c.ref)}
                    >
                      <div className="bb-item-title">
                        <span>{c.title}</span>
                        <span style={{ fontSize: 10, opacity: 0.65 }}>{c.kind}</span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        {tab === "cards" ? (
          <>
            <form
              style={{ display: "flex", flexDirection: "column", gap: 4 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!newCardTitle.trim()) return;
                void props
                  .onCreateCard(newCardTitle.trim(), newCardScope)
                  .then(() => setNewCardTitle(""));
              }}
            >
              <div style={{ display: "flex", gap: 4 }}>
                <input
                  className="bb-input"
                  style={{ flex: 1, minWidth: 0 }}
                  value={newCardTitle}
                  placeholder="New card title…"
                  onChange={(e) => setNewCardTitle(e.target.value)}
                />
                <button type="submit" className="bb-btn bb-btn-primary">
                  +
                </button>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                <select
                  className="bb-select"
                  value={newCardScope}
                  onChange={(e) => setNewCardScope(e.target.value as "project" | "global")}
                >
                  <option value="project">project</option>
                  <option value="global">global</option>
                </select>
                <input
                  className="bb-input"
                  style={{ flex: 1, minWidth: 0 }}
                  value={cardQuery}
                  placeholder="Filter cards…"
                  onChange={(e) => setCardQuery(e.target.value)}
                />
              </div>
            </form>

            <div style={{ display: "flex", gap: 4 }}>
              {(["all", "project", "global"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`bb-btn${scopeFilter === s ? " bb-btn-primary" : ""}`}
                  style={{ flex: 1, justifyContent: "center", fontSize: 11 }}
                  onClick={() => setScopeFilter(s)}
                >
                  {s}
                </button>
              ))}
            </div>

            {filteredCards.map((c) => {
              const isSelected = selectedSet.has(c.ref);
              const isLinked = linkedSet.has(c.ref);
              return (
                <div
                  key={c.ref}
                  className={`bb-list-item${props.activeCardRef === c.ref ? " is-active" : ""}`}
                  onClick={() => props.onOpenCard(c.ref)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") props.onOpenCard(c.ref);
                  }}
                >
                  <div className="bb-item-title">
                    <label
                      style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer", minWidth: 0, flex: 1 }}
                      onClick={(e) => e.stopPropagation()}
                      title="Include this card in Context / Research / Implement"
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => props.onToggleSelectCard(c.ref)}
                      />
                      <span
                        style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                        onClick={(e) => {
                          e.preventDefault();
                          props.onOpenCard(c.ref);
                        }}
                      >
                        {c.title}
                      </span>
                    </label>
                    <button
                      type="button"
                      className="bb-btn"
                      style={{ padding: "1px 6px", fontSize: 10 }}
                      title="Insert linked shape onto active Draw.io diagram"
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onInsertCardIntoDiagram(c);
                      }}
                    >
                      +Diagram
                    </button>
                  </div>
                  <div className="bb-item-meta">
                    {c.scope} · {c.kind}
                    {isLinked ? " · on diagram" : ""}
                    {c.runStatus ? ` · ${c.runStatus}` : ""}
                  </div>
                  {c.excerpt ? <div className="bb-item-meta">{c.excerpt}</div> : null}
                </div>
              );
            })}
          </>
        ) : null}

        {tab === "runs" ? (
          props.runs.length === 0 ? (
            <div style={{ fontSize: 12, opacity: 0.6, padding: 8 }}>
              No runs yet. Optionally check Markdown cards and click Research or Implement.
            </div>
          ) : (
            props.runs.map((r) => (
              <div key={r.id} className="bb-list-item" style={{ cursor: "default" }}>
                <div className="bb-item-title">
                  <span>{r.kind}</span>
                  <span className="bb-badge bb-badge-run">{r.status}</span>
                </div>
                <div className="bb-item-meta">
                  board: {r.boardSlug} · {r.cardRefs.length} cards
                  {r.boardEtag ? ` · #${r.boardEtag.slice(0, 6)}` : ""}
                </div>
                {r.summary ? (
                  <div className="bb-item-meta" style={{ whiteSpace: "normal" }}>
                    {r.summary}
                  </div>
                ) : null}
                {r.error ? (
                  <div
                    className="bb-item-meta"
                    style={{ color: "var(--bb-danger)", whiteSpace: "normal" }}
                  >
                    {r.error}
                  </div>
                ) : null}
              </div>
            ))
          )
        ) : null}
      </div>
    </aside>
  );
}
