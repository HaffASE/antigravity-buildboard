import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import type { DrawioBoardSummary, DrawioPageInfo } from "../../domain/types";
import type { BuildboardApi } from "../api";

export type DrawioUiPreset = "min" | "kennedy" | "sketch";
export type EditorLifecycleState =
  | "loading"
  | "clean"
  | "dirty"
  | "saving"
  | "conflict"
  | "error"
  | "offline";

export interface ConflictInfo {
  workspace: string;
  slug: string;
  expectedEtag: string;
  currentEtag: string;
  localXml: string;
}

export interface DrawioCanvasHandle {
  /** Drain any pending or in-flight save before navigation / theme / preset change. */
  flushPendingSave(): Promise<"clean" | "conflict" | "error">;
  /**
   * Reload fresh server XML into the active iframe without remounting.
   * Unless `force=true`, refuses to overwrite if the user edited the diagram
   * since `expectedEditSeq` was captured.
   */
  reloadXmlInPlace(
    xml: string,
    etag: string,
    pages: DrawioPageInfo[],
    options?: { force?: boolean; expectedEditSeq?: number },
  ): boolean;
  /** Run Draw.io's modern ELK layered auto-layout via postMessage. */
  runAutoLayout(): void;
  /** Return latest local XML (for context attachment or conflict recovery). */
  getLatestLocalXml(): string;
  /** Return current editor lifecycle state. */
  getLifecycleState(): EditorLifecycleState;
  /** Return monotonic edit counter for the current document session. */
  getEditSeq(): number;
}

export interface DrawioCanvasProps {
  workspace: string;
  slug: string;
  drawioOrigin: string;
  theme: "dark" | "light";
  uiMode: DrawioUiPreset;
  api: BuildboardApi;
  onLifecycleChange: (state: EditorLifecycleState, detail?: string) => void;
  onCommitted: (info: {
    workspace: string;
    slug: string;
    etag: string;
    pages: DrawioPageInfo[];
    boards?: DrawioBoardSummary[];
    xml: string;
  }) => void;
  onConflict: (conflict: ConflictInfo | null) => void;
  onToast: (msg: string) => void;
}

/**
 * Isolated per-document session state. An in-flight save loop for Board A ONLY
 * reads and mutates its own `DocSession` object and can NEVER consume Board B's
 * pending XML or corrupt Board A on rapid navigation.
 */
interface DocSession {
  readonly gen: number;
  readonly workspace: string;
  readonly slug: string;
  lifecycle: EditorLifecycleState;
  diskLoaded: boolean;
  baseEtag: string;
  ackedXml: string;
  latestLocalXml: string;
  pendingSaveXml: string | null;
  inFlightPromise: Promise<"clean" | "conflict" | "error"> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  conflict: ConflictInfo | null;
  editSeq: number;
}

export const DrawioCanvas = forwardRef<DrawioCanvasHandle, DrawioCanvasProps>(
  function DrawioCanvas(props, ref): React.JSX.Element {
    const {
      workspace,
      slug,
      drawioOrigin,
      theme,
      uiMode,
      api,
      onLifecycleChange,
      onCommitted,
      onConflict,
      onToast,
    } = props;

    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const nextGenRef = useRef(0);
    const activeSessionRef = useRef<DocSession | null>(null);
    const iframeInitedRef = useRef(false);
    const loadSentRef = useRef(false);
    const loadAckedRef = useRef(false);

    const [iframeReady, setIframeReady] = useState(false);
    const [offlineMode, setOfflineMode] = useState(false);
    const [showXmlRecovery, setShowXmlRecovery] = useState(false);
    const [corruptError, setCorruptError] = useState<string | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [iframeNonce, setIframeNonce] = useState(0);

    const iframeSrc =
      `${drawioOrigin}/?embed=1&proto=json&configure=1&spin=1` +
      `&noSaveBtn=1&noExitBtn=1&saveAndExit=0&libraries=1&lockdown=1` +
      `&ui=${uiMode}&dark=${theme === "dark" ? 1 : 0}`;

    // Remount iframe whenever (workspace, slug, drawioOrigin, uiMode, theme, nonce) changes
    const iframeKey = `${workspace}::${slug}::${drawioOrigin}::${uiMode}::${theme}::${iframeNonce}`;

    const isCurrentSession = (session: DocSession): boolean =>
      activeSessionRef.current?.gen === session.gen;

    const setSessionLifecycle = useCallback(
      (session: DocSession, next: EditorLifecycleState, detail?: string) => {
        session.lifecycle = next;
        if (isCurrentSession(session)) {
          onLifecycleChange(next, detail);
        }
      },
      [onLifecycleChange],
    );

    const postToDrawio = useCallback(
      (payload: Record<string, unknown>) => {
        const win = iframeRef.current?.contentWindow;
        if (!win) return;
        win.postMessage(JSON.stringify(payload), drawioOrigin);
      },
      [drawioOrigin],
    );

    const sendLoadToIframe = useCallback(
      (xml: string) => {
        loadSentRef.current = true;
        loadAckedRef.current = false;
        postToDrawio({
          action: "load",
          autosave: 1,
          xml,
        });
      },
      [postToDrawio],
    );

    /**
     * Strictly per-session save loop: reads & updates ONLY `session`, NEVER
     * touches any other document's state even if the user switched boards mid-save.
     */
    const runSaveLoop = useCallback(
      (session: DocSession): Promise<"clean" | "conflict" | "error"> => {
        if (session.inFlightPromise) {
          return session.inFlightPromise;
        }

        const task = (async (): Promise<"clean" | "conflict" | "error"> => {
          let outcome: "clean" | "conflict" | "error" = "clean";
          while (session.pendingSaveXml !== null) {
            if (session.conflict) {
              session.pendingSaveXml = null;
              return "conflict";
            }
            const xmlToSave = session.pendingSaveXml;
            session.pendingSaveXml = null;

            if (xmlToSave === session.ackedXml) {
              continue;
            }
            const expectedEtag = session.baseEtag;
            if (!expectedEtag) {
              setSessionLifecycle(session, "error", "Missing etag");
              return "error";
            }

            setSessionLifecycle(session, "saving", `${session.slug}.drawio`);

            try {
              const res = await api.saveXml({
                workspace: session.workspace,
                board: session.slug,
                expectedEtag,
                xml: xmlToSave,
              });

              if (res.conflict) {
                session.pendingSaveXml = null;
                const cInfo: ConflictInfo = {
                  workspace: session.workspace,
                  slug: session.slug,
                  expectedEtag: res.expectedEtag,
                  currentEtag: res.currentEtag,
                  localXml: session.latestLocalXml || xmlToSave,
                };
                session.conflict = cInfo;
                setSessionLifecycle(session, "conflict", `Conflict on ${session.slug}.drawio`);
                if (isCurrentSession(session)) {
                  onConflict(cInfo);
                }
                return "conflict";
              }

              session.baseEtag = res.etag;
              session.ackedXml = xmlToSave;
              if (isCurrentSession(session)) {
                postToDrawio({ action: "status", modified: false });
                onCommitted({
                  workspace: session.workspace,
                  slug: session.slug,
                  etag: res.etag,
                  pages: res.pages,
                  boards: res.boards,
                  xml: xmlToSave,
                });
              }
              outcome = "clean";
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              // Keep xmlToSave recoverable in latestLocalXml; stop loop cleanly in error state
              session.pendingSaveXml = null;
              setSessionLifecycle(session, "error", msg);
              if (isCurrentSession(session)) {
                onToast(`Draw.io save failed: ${msg}`);
              }
              return "error";
            }
          }

          if (!session.conflict && session.latestLocalXml === session.ackedXml) {
            setSessionLifecycle(session, "clean", `${session.slug}.drawio`);
          }
          return outcome;
        })().finally(() => {
          session.inFlightPromise = null;
        });

        session.inFlightPromise = task;
        return task;
      },
      [api, onCommitted, onConflict, onToast, postToDrawio, setSessionLifecycle],
    );

    const scheduleSave = useCallback(
      (session: DocSession, xml: string, immediate: boolean) => {
        if (!isCurrentSession(session)) return;
        session.editSeq += 1;
        session.latestLocalXml = xml;

        // Even while frozen on conflict, retain post-conflict local edits for Copy/Replace recovery!
        if (session.conflict) {
          session.conflict = { ...session.conflict, localXml: xml };
          onConflict(session.conflict);
          return;
        }

        // Only skip when idle & unchanged; ALWAYS coalesce if an older save is in flight or pending
        // (so undoing B -> A while B is saving persists A cleanly afterwards!).
        if (
          session.inFlightPromise === null &&
          session.pendingSaveXml === null &&
          xml === session.ackedXml
        ) {
          return;
        }

        session.pendingSaveXml = xml;
        if (session.lifecycle !== "saving") {
          setSessionLifecycle(session, "dirty", `Unsaved · ${session.slug}.drawio`);
        }

        if (session.debounceTimer) {
          clearTimeout(session.debounceTimer);
          session.debounceTimer = null;
        }

        if (immediate) {
          void runSaveLoop(session);
        } else {
          session.debounceTimer = setTimeout(() => {
            session.debounceTimer = null;
            void runSaveLoop(session);
          }, 250);
        }
      },
      [onConflict, runSaveLoop, setSessionLifecycle],
    );

    useImperativeHandle(
      ref,
      () => ({
        async flushPendingSave() {
          const session = activeSessionRef.current;
          if (!session) return "clean";
          if (session.debounceTimer) {
            clearTimeout(session.debounceTimer);
            session.debounceTimer = null;
          }
          if (session.conflict) return "conflict";
          // If last save failed and local differs from acked, re-queue so flush retries explicitly
          if (
            session.lifecycle === "error" &&
            session.latestLocalXml &&
            session.latestLocalXml !== session.ackedXml
          ) {
            session.pendingSaveXml = session.latestLocalXml;
          }
          if (session.inFlightPromise) {
            const first = await session.inFlightPromise;
            if (first !== "clean") return first;
          }
          if (session.pendingSaveXml !== null) {
            return runSaveLoop(session);
          }
          return session.lifecycle === "error" ? "error" : "clean";
        },
        reloadXmlInPlace(xml, etag, pages, options) {
          const session = activeSessionRef.current;
          if (!session) return false;
          const force = Boolean(options?.force);
          if (!force) {
            if (
              session.conflict !== null ||
              session.inFlightPromise !== null ||
              session.pendingSaveXml !== null ||
              (options?.expectedEditSeq !== undefined &&
                session.editSeq !== options.expectedEditSeq)
            ) {
              return false;
            }
          }
          if (session.debounceTimer) {
            clearTimeout(session.debounceTimer);
            session.debounceTimer = null;
          }
          session.pendingSaveXml = null;
          session.conflict = null;
          onConflict(null);
          session.baseEtag = etag;
          session.ackedXml = xml;
          session.latestLocalXml = xml;
          session.diskLoaded = true;
          session.editSeq += 1;
          setCorruptError(null);
          onCommitted({
            workspace: session.workspace,
            slug: session.slug,
            etag,
            pages,
            xml,
          });
          if (iframeInitedRef.current) {
            sendLoadToIframe(xml);
          }
          setSessionLifecycle(session, "clean", `${session.slug}.drawio`);
          return true;
        },
        runAutoLayout() {
          const session = activeSessionRef.current;
          if (!iframeInitedRef.current || !loadAckedRef.current) {
            onToast("Draw.io editor is still loading");
            return;
          }
          if (session?.conflict) {
            onToast("Resolve conflict before running auto-layout");
            return;
          }
          postToDrawio({
            action: "layout",
            layouts: [{ layout: "elkLayered" }],
          });
        },
        getLatestLocalXml() {
          const s = activeSessionRef.current;
          return s ? s.latestLocalXml || s.ackedXml : "";
        },
        getLifecycleState() {
          return activeSessionRef.current?.lifecycle ?? "loading";
        },
        getEditSeq() {
          return activeSessionRef.current?.editSeq ?? 0;
        },
      }),
      [
        onCommitted,
        onConflict,
        onToast,
        postToDrawio,
        runSaveLoop,
        sendLoadToIframe,
        setSessionLifecycle,
      ],
    );

    // Create a brand-new isolated DocSession whenever (workspace, slug) changes
    useEffect(() => {
      const gen = ++nextGenRef.current;
      const session: DocSession = {
        gen,
        workspace,
        slug,
        lifecycle: "loading",
        diskLoaded: false,
        baseEtag: "",
        ackedXml: "",
        latestLocalXml: "",
        pendingSaveXml: null,
        inFlightPromise: null,
        debounceTimer: null,
        conflict: null,
        editSeq: 0,
      };
      activeSessionRef.current = session;

      onConflict(null);
      setLoadError(null);
      setCorruptError(null);
      setSessionLifecycle(session, "loading", `Loading ${slug}.drawio…`);

      void api
        .getDiagramXml({ workspace, board: slug })
        .then((snap) => {
          if (!isCurrentSession(session)) return;
          session.baseEtag = snap.etag;
          session.ackedXml = snap.xml;
          session.latestLocalXml = snap.xml;
          session.diskLoaded = true;
          setCorruptError(snap.corrupt ? (snap.corruptError ?? "Malformed XML") : null);
          onCommitted({
            workspace: snap.workspace,
            slug: snap.slug,
            etag: snap.etag,
            pages: snap.pages,
            xml: snap.xml,
          });
          if (iframeInitedRef.current) {
            sendLoadToIframe(snap.xml);
          }
          if (snap.corrupt) {
            setSessionLifecycle(session, "error", "Corrupt XML");
          }
        })
        .catch((err: unknown) => {
          if (!isCurrentSession(session)) return;
          const msg = err instanceof Error ? err.message : String(err);
          setLoadError(msg);
          setSessionLifecycle(session, "error", msg);
        });

      return () => {
        if (session.debounceTimer) {
          clearTimeout(session.debounceTimer);
          session.debounceTimer = null;
        }
      };
    }, [workspace, slug, api, onCommitted, onConflict, sendLoadToIframe, setSessionLifecycle]);

    // Reset iframe handshake whenever iframeKey changes (remount)
    useEffect(() => {
      iframeInitedRef.current = false;
      loadSentRef.current = false;
      loadAckedRef.current = false;
      setIframeReady(false);
      setOfflineMode(false);
      setShowXmlRecovery(false);

      const timer = setTimeout(() => {
        if (!iframeInitedRef.current || !loadAckedRef.current) {
          const s = activeSessionRef.current;
          setOfflineMode(true);
          if (s) setSessionLifecycle(s, "offline", `Unreachable: ${drawioOrigin}`);
        }
      }, 10_000);

      return () => clearTimeout(timer);
    }, [iframeKey, drawioOrigin, setSessionLifecycle]);

    // Strict postMessage protocol listener bound to the validated drawioOrigin
    useEffect(() => {
      const onMessage = (evt: MessageEvent): void => {
        if (evt.origin !== drawioOrigin) return;
        if (!iframeRef.current || evt.source !== iframeRef.current.contentWindow) return;
        if (typeof evt.data !== "string" || !evt.data.startsWith("{")) return;

        let msg: { event?: string; xml?: string; error?: string };
        try {
          msg = JSON.parse(evt.data) as { event?: string; xml?: string; error?: string };
        } catch {
          return;
        }

        const session = activeSessionRef.current;
        if (!session) return;

        if (msg.event === "configure") {
          postToDrawio({
            action: "configure",
            config: {
              compressXml: false,
              defaultEdgeLength: 60,
              suppressNewWindows: true,
            },
          });
        } else if (msg.event === "init") {
          iframeInitedRef.current = true;
          setIframeReady(true);
          setOfflineMode(false);
          if (session.diskLoaded) {
            sendLoadToIframe(session.latestLocalXml || session.ackedXml);
          }
        } else if (msg.event === "load") {
          loadAckedRef.current = true;
          setIframeReady(true);
          setOfflineMode(false);
          if (
            !session.conflict &&
            session.pendingSaveXml === null &&
            session.inFlightPromise === null &&
            !corruptError
          ) {
            setSessionLifecycle(session, "clean", `${session.slug}.drawio`);
          }
        } else if (msg.event === "layout") {
          postToDrawio({ action: "fit" });
        } else if (msg.event === "autosave" && typeof msg.xml === "string") {
          // Ignore any stray pre-load autosave before load was dispatched
          if (!iframeInitedRef.current || !loadSentRef.current || !session.diskLoaded) {
            return;
          }
          loadAckedRef.current = true;
          scheduleSave(session, msg.xml, false);
        } else if (msg.event === "save" && typeof msg.xml === "string") {
          if (!iframeInitedRef.current || !loadSentRef.current || !session.diskLoaded) {
            return;
          }
          loadAckedRef.current = true;
          scheduleSave(session, msg.xml, true);
        } else if (msg.event === "exit") {
          onToast("Draw.io editor exited; click Retry to reload canvas");
        }
      };

      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    }, [
      drawioOrigin,
      iframeKey,
      corruptError,
      postToDrawio,
      sendLoadToIframe,
      scheduleSave,
      setSessionLifecycle,
      onToast,
    ]);

    if (loadError) {
      return (
        <div className="bb-canvas-wrap bb-center-state">
          <div className="bb-empty-box">
            <strong>Failed to load Draw.io board</strong>
            <p style={{ color: "var(--bb-danger)", margin: "6px 0 0", fontSize: 12 }}>
              {loadError}
            </p>
          </div>
        </div>
      );
    }

    return (
      <div className="bb-canvas-wrap bb-drawio-wrap">
        <iframe
          key={iframeKey}
          ref={iframeRef}
          src={iframeSrc}
          title="Draw.io Diagram Editor"
          className="bb-drawio-iframe"
        />

        {corruptError ? (
          <div className="bb-conflict-bar is-danger" role="alert">
            <span>
              <strong>Corrupt XML preserved on disk:</strong> {corruptError}
            </span>
            <button
              type="button"
              className="bb-btn"
              onClick={() => setShowXmlRecovery((v) => !v)}
            >
              {showXmlRecovery ? "Hide XML" : "Inspect raw XML"}
            </button>
          </div>
        ) : null}

        {!iframeReady || offlineMode ? (
          <div className="bb-drawio-overlay">
            <div className="bb-empty-box">
              <strong>
                {offlineMode
                  ? "Draw.io editor did not finish loading"
                  : "Loading Draw.io editor…"}
              </strong>
              <div style={{ fontSize: 12, opacity: 0.78, marginTop: 6 }}>
                Origin: <code>{drawioOrigin}</code>
                <br />
                Saved locally in <code>.buildboard/diagrams/{slug}.drawio</code>
              </div>

              {offlineMode ? (
                <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 11.5, color: "var(--bb-warning)" }}>
                    Check internet access or set <code>BUILDBOARD_DRAWIO_ORIGIN</code> to a
                    self-hosted Draw.io instance. Markdown Cards and Validation remain available.
                  </div>
                  <div style={{ display: "flex", gap: 6, justifyContent: "center", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="bb-btn bb-btn-primary"
                      onClick={() => setIframeNonce((n) => n + 1)}
                    >
                      Retry iframe
                    </button>
                    <button
                      type="button"
                      className="bb-btn"
                      onClick={() => setShowXmlRecovery((v) => !v)}
                    >
                      {showXmlRecovery ? "Hide XML" : "View / Copy XML"}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {showXmlRecovery ? (
          <div className="bb-xml-recovery">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <strong>Raw .drawio XML ({slug}.drawio)</strong>
              <button
                type="button"
                className="bb-btn"
                onClick={() => setShowXmlRecovery(false)}
              >
                ✕
              </button>
            </div>
            <textarea
              className="bb-md-textarea"
              readOnly
              value={activeSessionRef.current?.latestLocalXml || activeSessionRef.current?.ackedXml || ""}
              style={{ flex: 1, minHeight: 220 }}
            />
          </div>
        ) : null}
      </div>
    );
  },
);
