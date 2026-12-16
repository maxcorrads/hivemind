import { ChevronLeft, ChevronRight, Download, ExternalLink, FileDown, FileText, Paperclip, X } from "lucide-react";
import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { isInlineAudioMime, isInlineImageMime, isInlineMime, isInlineVideoMime } from "../src/shared/mime.ts";
import type { AttachmentMeta } from "../src/shared/types.ts";
import { api } from "./api.ts";
import { Modal } from "./Modal.tsx";

/** How much of a text attachment the viewer reads. */
export const TEXT_PREVIEW_BYTES = 1024 ** 2;

export function fileSize(bytes: number): string {
  return bytes < 1024 ** 2 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

const stop = (event: SyntheticEvent) => event.stopPropagation();

export type Kind = "image" | "video" | "audio" | "text" | "document" | "file";

export function kindOf(mime: string): Kind {
  if (isInlineImageMime(mime)) return "image";
  if (isInlineVideoMime(mime)) return "video";
  if (isInlineAudioMime(mime)) return "audio";
  if (mime === "text/plain") return "text";
  // PDF opens in its own window: the server's frame rules keep it out of the viewer.
  return isInlineMime(mime) ? "document" : "file";
}

function DownloadLink({ a }: { a: AttachmentMeta }) {
  return <a className="att-action" href={api.fileUrl(a.id)} download={a.name}>Download</a>;
}

/** A message's attachments: images, video and audio preview in place, and the viewer shows one large. */
export function Attachments({ items }: { items: readonly AttachmentMeta[] }) {
  const [viewing, setViewing] = useState<string | null>(null);
  const shown = items.find((a) => a.id === viewing);
  return (
    <div className="atts">
      {items.map((a) => <Attachment key={a.id} a={a} onView={() => setViewing(a.id)} />)}
      {shown && createPortal(
        // On document.body, out of the message row: none of its hover, focus or opacity styles. React still
        // bubbles a portal's events to the row, whose long press would open its toolbar: they stop here.
        <div className="att-viewer-layer" onPointerDown={stop} onPointerUp={stop} onPointerCancel={stop}
          onContextMenu={stop} onClick={stop}>
          <AttachmentViewer a={shown} onClose={() => setViewing(null)} />
        </div>,
        document.body,
      )}
    </div>
  );
}

function Attachment({ a, onView }: { a: AttachmentMeta; onView: () => void }) {
  const url = api.fileUrl(a.id);
  const kind = kindOf(a.mime);
  const caption = (view: boolean) => (
    <figcaption className="att-caption">
      <span className="att-name">{a.name}</span>
      <small>{fileSize(a.bytes)}</small>
      {view && <button type="button" className="att-action" onClick={onView}>View</button>}
      <DownloadLink a={a} />
    </figcaption>
  );
  if (kind === "image") {
    return (
      <figure className="att-media">
        <button type="button" className="att-thumb" onClick={onView} aria-label={`View ${a.name}`}>
          <img className="att-img" src={url} alt={a.name} />
        </button>
        {caption(false)}
      </figure>
    );
  }
  if (kind === "video") {
    return (
      <figure className="att-media">
        {/* `#t=0.1`: Safari and WebKit draw the first frame instead of a black box until Play. */}
        <video className="att-video" src={`${url}#t=0.1`} controls preload="metadata" playsInline aria-label={a.name} />
        {caption(true)}
      </figure>
    );
  }
  if (kind === "audio") {
    return (
      <figure className="att-media">
        <audio className="att-audio" src={url} controls preload="metadata" aria-label={a.name} />
        {caption(false)}
      </figure>
    );
  }
  if (kind === "text") {
    return (
      <span className="att-chip">
        <FileText size={14} aria-hidden="true" />
        <button type="button" className="att-open" onClick={onView}>{a.name}</button>
        <small>{fileSize(a.bytes)}</small>
        <DownloadLink a={a} />
      </span>
    );
  }
  return <FileChip a={a} />;
}

/**
 * A file the viewer does not show, as a chip with its name, size and Download: a PDF opens in its own window, and
 * any other type is saved, never shown inline (docs/remote-hosts.md).
 */
export function FileChip({ a }: { a: AttachmentMeta }) {
  const url = api.fileUrl(a.id);
  if (kindOf(a.mime) === "document") {
    return (
      <span className="att-chip">
        <Paperclip size={14} aria-hidden="true" />
        <a className="att-open" href={url} target="_blank" rel="noreferrer">{a.name}</a>
        <small>{fileSize(a.bytes)}</small>
        <DownloadLink a={a} />
      </span>
    );
  }
  return (
    <a className="att-chip att-download" href={url} download={a.name}>
      <FileDown size={14} aria-hidden="true" />
      {a.name}
      <small>{fileSize(a.bytes)}</small>
      <span className="att-action">Download</span>
    </a>
  );
}

/** Where the viewer stands in a set of files it steps through: the files of a question set (AttachmentStrip.tsx). */
export type ViewerSteps = { index: number; count: number; onStep: (by: 1 | -1) => void };

/**
 * One file, large, with Download and Open. With `steps`, arrows (and the Left and Right keys, outside a player) move
 * to the previous or next file of the set, round from the last to the first.
 */
export function AttachmentViewer({ a, onClose, steps }: { a: AttachmentMeta; onClose: () => void; steps?: ViewerSteps }) {
  const url = api.fileUrl(a.id);
  const kind = kindOf(a.mime);
  const box = useRef<HTMLElement>(null);
  const step = useRef(steps?.onStep);
  step.current = steps?.onStep;
  const many = (steps?.count ?? 0) > 1;
  useEffect(() => {
    if (!many) return;
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      // A player or a field keeps its own arrows; only the viewer on top of every other dialog steps.
      const target = event.target as { closest?: (selectors: string) => unknown } | null;
      if (target?.closest?.("video, audio, input, textarea, select")) return;
      if (!box.current || !Array.from(document.querySelectorAll("[data-modal-root]")).at(-1)?.contains(box.current)) return;
      event.preventDefault();
      step.current?.(event.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [many]);
  return (
    <Modal usage="screen.attachment" onClose={onClose}>
      <section ref={box} className="att-viewer" role="dialog" aria-modal="true" aria-label={a.name}>
        <header className="att-viewer-head">
          {many && steps && (
            <span className="att-viewer-steps">
              <button type="button" className="icon-btn" aria-label="Previous file" title="Previous file" onClick={() => steps.onStep(-1)}>
                <ChevronLeft size={16} aria-hidden="true" /></button>
              <small aria-hidden="true">{`${steps.index + 1} / ${steps.count}`}</small>
              <button type="button" className="icon-btn" aria-label="Next file" title="Next file" onClick={() => steps.onStep(1)}>
                <ChevronRight size={16} aria-hidden="true" /></button>
              <span className="sr-only" aria-live="polite">{`${a.name}, file ${steps.index + 1} of ${steps.count}`}</span>
            </span>
          )}
          <strong>{a.name}</strong>
          <small>{fileSize(a.bytes)}</small>
          <span className="att-viewer-actions">
            <a className="btn btn-ghost" href={url} download={a.name}><Download size={14} aria-hidden="true" />Download</a>
            <a className="btn btn-ghost" href={url} target="_blank" rel="noreferrer"><ExternalLink size={14} aria-hidden="true" />Open</a>
            <button type="button" className="icon-btn" aria-label="Close viewer" onClick={onClose}><X size={16} /></button>
          </span>
        </header>
        <div className="att-viewer-body" key={a.id}>
          {kind === "image" && <img src={url} alt={a.name} />}
          {kind === "video" && <video src={url} controls playsInline aria-label={a.name} />}
          {kind === "audio" && <audio src={url} controls aria-label={a.name} />}
          {kind === "text" && <TextPreview a={a} />}
        </div>
      </section>
    </Modal>
  );
}

function TextPreview({ a }: { a: AttachmentMeta }) {
  const [state, setState] = useState<{ text: string; truncated: boolean } | { error: string } | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    api.fileText(a.id, TEXT_PREVIEW_BYTES, abort.signal).then(setState, (error: unknown) => {
      if (!abort.signal.aborted) setState({ error: error instanceof Error ? error.message : String(error) });
    });
    return () => abort.abort();
  }, [a.id]);
  if (!state) return <p className="loading" role="status">Loading…</p>;
  if ("error" in state) return <p className="err" role="alert">{state.error}</p>;
  return (
    <div className="att-text-wrap">
      {state.truncated && <p className="help-p" role="status">The first 1 MB of {fileSize(a.bytes)}: Download has all of it.</p>}
      <pre className="att-text">{state.text}</pre>
    </div>
  );
}
