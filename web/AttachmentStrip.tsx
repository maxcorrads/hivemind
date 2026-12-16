import { FileText, Music, Paperclip, Play, X } from "lucide-react";
import {
  createContext, useContext, useMemo, useRef, useState,
  type KeyboardEvent, type MouseEvent, type ReactNode, type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import type { AttachmentMeta } from "../src/shared/types.ts";
import { api } from "./api.ts";
import { AttachmentViewer, FileChip, fileSize, kindOf } from "./Attachments.tsx";

/** Opens one file of the enclosing set in its viewer. */
const OpenFile = createContext<((id: string) => void) | null>(null);

const stop = (event: SyntheticEvent) => event.stopPropagation();

/** Whether the viewer shows a file: an image, a video, an audio file or plain text. Any other file is a chip. */
export function viewable(file: AttachmentMeta): boolean {
  const kind = kindOf(file.mime);
  return kind === "image" || kind === "video" || kind === "audio" || kind === "text";
}

/**
 * The files of one set, such as a question set's questions, options and answer (docs/questions.md#files): a thumbnail
 * strip inside opens its file here, and the viewer's arrows step through every file of the set that it shows, so
 * the files of two options can be compared one after the other.
 */
export function FileSet({ files, children }: { files: readonly AttachmentMeta[]; children: ReactNode }) {
  const shown = useMemo(() => files.filter((file, index) => viewable(file) && files.findIndex(other => other.id === file.id) === index), [files]);
  const [viewing, setViewing] = useState<string | null>(null);
  const index = shown.findIndex(file => file.id === viewing);
  const step = (by: 1 | -1) => setViewing(shown[(index + by + shown.length) % shown.length]!.id);
  return (
    <OpenFile.Provider value={setViewing}>
      {children}
      {index >= 0 && createPortal(
        // On document.body, out of the card's form and labels: a click in the viewer never reaches an option. React
        // still bubbles a portal's events to the message row, whose long press would open its toolbar: they stop here.
        <div className="att-viewer-layer" onPointerDown={stop} onPointerUp={stop} onPointerCancel={stop}
          onContextMenu={stop} onClick={stop}>
          <AttachmentViewer a={shown[index]!} onClose={() => setViewing(null)}
            steps={{ index, count: shown.length, onStep: step }} />
        </div>,
        document.body,
      )}
    </OpenFile.Provider>
  );
}

/**
 * A row of files: a thumbnail per image, video (its first frame and its length), audio or text file, and a chip with
 * name, size and Download for any other. A thumbnail is a button named after its file that opens the viewer; inside
 * an option it never chooses the option. Without an enclosing FileSet the strip is a set of its own.
 */
export function AttachmentStrip({ files, label }: { files?: readonly AttachmentMeta[]; label: string }) {
  const open = useContext(OpenFile);
  if (!files?.length) return null;
  if (!open) return <FileSet files={files}><AttachmentStrip files={files} label={label} /></FileSet>;
  return (
    <ul className="att-strip" aria-label={label}>
      {files.map(file => <li key={file.id}>{viewable(file) ? <Thumbnail file={file} onView={() => open(file.id)} /> : <FileChip a={file} />}</li>)}
    </ul>
  );
}

/** `m:ss`, or `h:mm:ss` from an hour. */
export function mediaLength(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const whole = Math.round(seconds), h = Math.floor(whole / 3600), m = Math.floor(whole / 60) % 60, s = whole % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * A link to the file that acts as a button: the card disables its form controls once answered, and a link stays
 * usable there, as it does inside an option's label, where a click on it never ticks the option. A click with a
 * modifier key opens the file as a link does.
 */
function Thumbnail({ file, onView }: { file: AttachmentMeta; onView: () => void }) {
  const url = api.fileUrl(file.id), kind = kindOf(file.mime);
  const [length, setLength] = useState<string | null>(null);
  const measured = (event: SyntheticEvent<HTMLMediaElement>) => setLength(mediaLength(event.currentTarget.duration));
  const plain = (event: MouseEvent) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
  // Cancelled on the way down, before any label it sits in can take the click as a choice of its control.
  const guard = (event: MouseEvent) => { if (plain(event)) event.preventDefault(); };
  const click = (event: MouseEvent) => {
    event.stopPropagation();
    if (plain(event)) onView();
  };
  const key = (event: KeyboardEvent) => {
    if (event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    onView();
  };
  return (
    <a className={`att-tile att-tile-${kind}`} href={url} role="button" aria-label={file.name} title={`${file.name} · ${fileSize(file.bytes)}`}
      onClickCapture={guard} onClick={click} onKeyDown={key}>
      <span className="att-tile-preview">
        {kind === "image" && <img src={url} alt="" loading="lazy" draggable={false} />}
        {/* `#t=0.1`: Safari and WebKit draw the first frame, as in a message. Muted and without controls: a poster. */}
        {kind === "video" && <video src={`${url}#t=0.1`} preload="metadata" muted playsInline tabIndex={-1} aria-hidden="true" onLoadedMetadata={measured} />}
        {kind === "audio" && <><Music size={22} aria-hidden="true" /><audio src={url} preload="metadata" aria-hidden="true" onLoadedMetadata={measured} /></>}
        {kind === "text" && <FileText size={22} aria-hidden="true" />}
        {(kind === "video" || kind === "audio") && (
          <span className="att-tile-length" aria-hidden="true">{kind === "video" && <Play size={9} aria-hidden="true" />}{length ?? ""}</span>
        )}
      </span>
      <span className="att-tile-name">{file.name}</span>
    </a>
  );
}

/**
 * Files Human attaches to an answer, as in the composer: a paperclip opens the file picker, each pending file shows
 * with a button that removes it, and no more than `max` are kept.
 */
export function PendingFiles({ files, onChange, max, disabled = false }: {
  files: readonly File[];
  onChange: (files: File[]) => void;
  max: number;
  disabled?: boolean;
}) {
  const pick = useRef<HTMLInputElement>(null);
  const full = files.length >= max;
  return (
    <>
      <input ref={pick} type="file" hidden multiple onChange={event => {
        if (event.target.files) onChange([...files, ...Array.from(event.target.files)].slice(0, max));
        event.target.value = "";
      }} />
      <button type="button" className="btn btn-ghost answer-attach" disabled={disabled || full}
        title={full ? `At most ${max} files` : "Attach files to your answer"} onClick={() => pick.current?.click()}>
        <Paperclip size={14} aria-hidden="true" />Attach files</button>
      {files.length > 0 && (
        <ul className="pending-files" aria-label="Files for your answer">
          {files.map((file, index) => (
            <li key={`${file.name}-${index}`}>
              <Paperclip size={13} aria-hidden="true" />
              {file.name}
              <button type="button" disabled={disabled} aria-label={`Remove ${file.name}`}
                onClick={() => onChange(files.filter((_, at) => at !== index))}>
                <X size={13} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
