import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useBack } from "./back.ts";

/**
 * A picture in a message. Clicking it opens the picture full size inside Dendrop.
 *
 * It used to be a plain link with target="_blank". In the PC app that hands the address to the
 * system browser, which has no Dendrop session, so the picture never opened; a decrypted
 * picture's blob: address isn't handed on at all, so the click did nothing. Ctrl-click and
 * middle-click still open the link in a new tab in a browser.
 */
export function ChatImage({ url, name, lazy = false }: { url: string; name: string; lazy?: boolean }) {
  const [open, setOpen] = useState(false);
  const onClick = (e: MouseEvent) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    setOpen(true);
  };
  return (
    <>
      <a href={url} target="_blank" rel="noreferrer" className="attachment-image" onClick={onClick} title={name}>
        <img src={url} alt={name} loading={lazy ? "lazy" : undefined} />
      </a>
      {open && <ImageViewer url={url} name={name} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The full-size view: the picture on a dark backdrop, with Download and Close. Esc, Back or a click outside closes it. */
export function ImageViewer({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  useBack(true, onClose);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);
  const view: ReactNode = (
    <div className="image-viewer" role="dialog" aria-modal="true" aria-label={name} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="image-viewer-bar">
        <span className="ellipsis">{name}</span>
        <a className="button ghost" href={url} download={name}>
          Download
        </a>
        <button className="ghost" onClick={onClose} aria-label="Close" autoFocus>
          ✕
        </button>
      </div>
      <img src={url} alt={name} onClick={(e) => e.stopPropagation()} />
    </div>
  );
  return createPortal(view, document.body);
}
