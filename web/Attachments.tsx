import { Download, ExternalLink, FileDown, FileText, Paperclip, X } from "lucide-react";
import { useEffect, useState, type SyntheticEvent } from "react";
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

type Kind = "image" | "video" | "audio" | "text" | "document" | "file";

function kindOf(mime: string): Kind {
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
  if (kind === "text" || kind === "document") {
    return (
      <span className="att-chip">
        {kind === "text" ? <FileText size={14} aria-hidden="true" /> : <Paperclip size={14} aria-hidden="true" />}
        {kind === "text"
          ? <button type="button" className="att-open" onClick={onView}>{a.name}</button>
          : <a className="att-open" href={url} target="_blank" rel="noreferrer">{a.name}</a>}
        <small>{fileSize(a.bytes)}</small>
        <DownloadLink a={a} />
      </span>
    );
  }
  return (
    // No preview: the server sends it as a download, never inline (docs/remote-hosts.md).
    <a className="att-chip att-download" href={url} download={a.name}>
      <FileDown size={14} aria-hidden="true" />
      {a.name}
      <small>{fileSize(a.bytes)}</small>
      <span className="att-action">Download</span>
    </a>
  );
}

function AttachmentViewer({ a, onClose }: { a: AttachmentMeta; onClose: () => void }) {
  const url = api.fileUrl(a.id);
  const kind = kindOf(a.mime);
  return (
    <Modal usage="screen.attachment" onClose={onClose}>
      <section className="att-viewer" role="dialog" aria-modal="true" aria-label={a.name}>
        <header className="att-viewer-head">
          <strong>{a.name}</strong>
          <small>{fileSize(a.bytes)}</small>
          <span className="att-viewer-actions">
            <a className="btn btn-ghost" href={url} download={a.name}><Download size={14} aria-hidden="true" />Download</a>
            <a className="btn btn-ghost" href={url} target="_blank" rel="noreferrer"><ExternalLink size={14} aria-hidden="true" />Open</a>
            <button type="button" className="icon-btn" aria-label="Close viewer" onClick={onClose}><X size={16} /></button>
          </span>
        </header>
        <div className="att-viewer-body">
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
