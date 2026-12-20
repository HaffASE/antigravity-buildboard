import { useEffect, useMemo, useRef, useState } from "react";
import type { CardDocument, CardKind } from "../../domain/types";
import { renderSafeMarkdown } from "../utils/markdown-preview";

export interface CardEditorProps {
  card: CardDocument;
  backlinks: Array<{ ref: string; title: string }>;
  saving: boolean;
  onSave: (draft: {
    ref: string;
    title: string;
    body: string;
    kind: CardKind;
    tags: string[];
  }) => Promise<void>;
  onDelete: (ref: string) => Promise<void>;
  onPlaceOnBoard: (card: CardDocument) => void;
  onOpenWikiTarget: (target: string) => void;
  onOpenExternalLink: (href: string) => void;
  onClose: () => void;
}

export function CardEditor(props: CardEditorProps): React.JSX.Element {
  const { card, backlinks, saving } = props;
  const ref = `${card.scope}:${card.id}`;

  const [title, setTitle] = useState(card.title);
  const [body, setBody] = useState(card.body);
  const [kind, setKind] = useState<CardKind>(card.kind);
  const [tagsText, setTagsText] = useState(card.tags.join(", "));
  const [mode, setMode] = useState<"split" | "edit" | "preview">("split");
  const [dirty, setDirty] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const prevRef = useRef(ref);
  const dirtyRef = useRef(false);
  const draftGenRef = useRef(0);
  dirtyRef.current = dirty;

  const markDirty = (): void => {
    draftGenRef.current += 1;
    setDirty(true);
  };

  // Reset form on switching to a different card, OR on remote refresh ONLY when user has no unsaved edits
  useEffect(() => {
    const switched = prevRef.current !== ref;
    prevRef.current = ref;
    if (switched || !dirtyRef.current) {
      setTitle(card.title);
      setBody(card.body);
      setKind(card.kind);
      setTagsText(card.tags.join(", "));
      setDirty(false);
      setConfirmDelete(false);
      setConfirmDiscard(false);
    }
  }, [ref, card.title, card.body, card.kind, card.updatedAt]);

  const previewHtml = useMemo(() => renderSafeMarkdown(body), [body]);

  const handleSave = async (): Promise<void> => {
    const savedGen = draftGenRef.current;
    const savedRef = ref;
    const tags = tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    await props.onSave({
      ref,
      title: title.trim() || "Untitled Card",
      body,
      kind,
      tags,
    });
    if (prevRef.current === savedRef && draftGenRef.current === savedGen) {
      setDirty(false);
    }
  };

  return (
    <aside className="bb-drawer" aria-label="Markdown Card Editor">
      <div className="bb-drawer-header">
        <strong style={{ flex: 1, fontSize: 13 }}>
          Card · <span style={{ opacity: 0.7 }}>{card.scope}</span>
        </strong>
        <button
          type="button"
          className="bb-btn"
          onClick={() => props.onPlaceOnBoard(card)}
          title="Insert linked shape onto current Draw.io diagram"
        >
          + Diagram
        </button>
        <button
          type="button"
          className="bb-btn bb-btn-primary"
          disabled={saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? "Saving…" : dirty ? "Save" : "Saved"}
        </button>
        <button
          type="button"
          className="bb-btn"
          onClick={() => {
            if (dirty) setConfirmDiscard(true);
            else props.onClose();
          }}
          title="Close editor"
        >
          ✕
        </button>
      </div>

      {confirmDiscard ? (
        <div className="bb-conflict-bar" role="alert">
          <span>Unsaved card edits — discard?</span>
          <div style={{ display: "flex", gap: 4 }}>
            <button
              type="button"
              className="bb-btn bb-btn-danger"
              onClick={() => {
                setConfirmDiscard(false);
                setDirty(false);
                props.onClose();
              }}
            >
              Discard
            </button>
            <button
              type="button"
              className="bb-btn"
              onClick={() => setConfirmDiscard(false)}
            >
              Keep editing
            </button>
          </div>
        </div>
      ) : null}

      <div className="bb-drawer-body">
        <input
          className="bb-input"
          value={title}
          placeholder="Card title"
          onChange={(e) => {
            setTitle(e.target.value);
            markDirty();
          }}
          style={{ fontWeight: 600, fontSize: 14, padding: "6px 8px" }}
        />

        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <select
            className="bb-select"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as CardKind);
              markDirty();
            }}
          >
            <option value="note">note</option>
            <option value="research">research</option>
            <option value="task">task</option>
          </select>
          <input
            className="bb-input"
            style={{ flex: 1 }}
            value={tagsText}
            placeholder="tags (comma-separated)"
            onChange={(e) => {
              setTagsText(e.target.value);
              markDirty();
            }}
          />
        </div>

        <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
          {(["edit", "split", "preview"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={`bb-btn${mode === m ? " bb-btn-primary" : ""}`}
              onClick={() => setMode(m)}
            >
              {m === "edit" ? "Markdown" : m === "split" ? "Split" : "Preview"}
            </button>
          ))}
          <span className="bb-spacer" />
          <span style={{ fontSize: 11, opacity: 0.65 }}>
            Supports <code>[[wiki-links]]</code>
          </span>
        </div>

        <div className="bb-editor-split">
          {mode !== "preview" ? (
            <textarea
              className="bb-md-textarea"
              value={body}
              placeholder="Write Markdown here… Use [[Card Title]] to link cards."
              onChange={(e) => {
                setBody(e.target.value);
                markDirty();
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  if (dirty && !saving) void handleSave();
                }
              }}
            />
          ) : null}

          {mode !== "edit" ? (
            <div
              className="bb-md-preview"
              dangerouslySetInnerHTML={{ __html: previewHtml }}
              onClick={(e) => {
                const target = e.target as HTMLElement | null;
                if (!target) return;
                const wikiBtn = target.closest<HTMLElement>("[data-wiki-target]");
                if (wikiBtn?.dataset.wikiTarget) {
                  e.preventDefault();
                  props.onOpenWikiTarget(wikiBtn.dataset.wikiTarget);
                  return;
                }
                const linkEl = target.closest<HTMLAnchorElement>("[data-external-link]");
                if (linkEl?.dataset.externalLink) {
                  e.preventDefault();
                  props.onOpenExternalLink(linkEl.dataset.externalLink);
                }
              }}
            />
          ) : null}
        </div>

        {card.run ? (
          <div className="bb-list-item" style={{ cursor: "default" }}>
            <div className="bb-item-title">
              <span>Last run ({card.run.kind})</span>
              <span className="bb-badge bb-badge-run">{card.run.status}</span>
            </div>
            {card.run.summary ? (
              <div className="bb-item-meta" style={{ whiteSpace: "normal" }}>
                {card.run.summary}
              </div>
            ) : null}
            {card.run.error ? (
              <div
                className="bb-item-meta"
                style={{ color: "var(--bb-danger)", whiteSpace: "normal" }}
              >
                {card.run.error}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="bb-backlinks">
          <div style={{ fontSize: 11.5, fontWeight: 600, opacity: 0.75 }}>
            Backlinks ({backlinks.length})
          </div>
          {backlinks.length === 0 ? (
            <div style={{ fontSize: 11, opacity: 0.5 }}>
              No cards reference this card yet.
            </div>
          ) : (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {backlinks.map((b) => (
                <button
                  key={b.ref}
                  type="button"
                  className="bb-wikilink"
                  onClick={() => props.onOpenWikiTarget(b.ref)}
                >
                  ← {b.title}
                </button>
              ))}
            </div>
          )}
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            paddingTop: 4,
          }}
        >
          <span style={{ fontSize: 11, opacity: 0.5 }}>{ref}</span>
          {confirmDelete ? (
            <div style={{ display: "flex", gap: 4 }}>
              <button
                type="button"
                className="bb-btn bb-btn-danger"
                onClick={() => void props.onDelete(ref)}
              >
                Confirm delete
              </button>
              <button
                type="button"
                className="bb-btn"
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="bb-btn bb-btn-danger"
              onClick={() => setConfirmDelete(true)}
            >
              Delete card
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
