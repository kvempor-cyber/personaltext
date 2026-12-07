import { Check, Copy, Download, FileText, Image as ImageIcon, Loader2, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { BLOB_DOWNLOAD_THRESHOLD_BYTES, type SharedItem } from '../shared/protocol';
import { formatBytes, formatClockTime, parseSafeTextSegments } from '../shared/roomLogic';
import type { KindFilter } from './TopBar';

interface TransferQueueProps {
  items: SharedItem[];
  totalCount: number;
  selfId: string;
  activeFilter: KindFilter;
  onFilterChange: (next: KindFilter) => void;
  onDeleteItem: (itemId: string) => void;
}

const MOBILE_FILTERS: { id: KindFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'text', label: 'Text' },
  { id: 'image', label: 'Images' },
  { id: 'file', label: 'Files' },
];

function ImagePreview({
  src,
  alt,
  fileName,
  onOpen,
}: {
  src: string;
  alt: string;
  fileName: string;
  onOpen: () => void;
}) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div className="flex h-40 w-full flex-col items-center justify-center gap-2 rounded-xl border border-[#E6E4DF] bg-[#F7F6F3] text-[#625F59]">
        <ImageIcon className="h-6 w-6" aria-hidden="true" />
        <span className="text-xs">{fileName}</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`View full image ${fileName}`}
      className="group flex w-full items-center justify-center overflow-hidden rounded-xl bg-[#F7F6F3] p-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A]"
    >
      <img
        src={src}
        alt={alt}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="max-h-[320px] w-auto max-w-full rounded-lg object-contain transition-transform duration-200 group-hover:scale-[1.01]"
      />
    </button>
  );
}

export function TransferQueue({
  items,
  totalCount,
  selfId,
  activeFilter,
  onFilterChange,
  onDeleteItem,
}: TransferQueueProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<{ itemId: string; message: string } | null>(null);
  const [lightboxItem, setLightboxItem] = useState<SharedItem | null>(null);

  useEffect(() => {
    if (!lightboxItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxItem(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxItem]);

  const handleCopyText = async (item: SharedItem) => {
    if (!item.text) return;
    try {
      await navigator.clipboard.writeText(item.text);
      setCopiedId(item.id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === item.id ? null : current));
      }, 1800);
    } catch {
      const el = document.createElement('textarea');
      el.value = item.text;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      document.body.removeChild(el);
      setCopiedId(item.id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === item.id ? null : current));
      }, 1800);
    }
  };

  const buildFileUrl = (item: SharedItem, download: boolean) => {
    if (!item.fileUrl) return '#';
    const qs = new URLSearchParams({ peerId: selfId });
    if (download) qs.set('download', '1');
    return `${item.fileUrl}?${qs.toString()}`;
  };

  const handleDownload = async (item: SharedItem) => {
    if (!item.fileUrl || downloadingId === item.id) return;
    setDownloadError(null);

    const fileName = item.fileName || 'shared-file';
    const downloadUrl = buildFileUrl(item, true);

    // Very large files stream directly to disk so we don't hold huge blobs in browser RAM
    if ((item.fileSize ?? 0) > BLOB_DOWNLOAD_THRESHOLD_BYTES) {
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      return;
    }

    setDownloadingId(item.id);
    try {
      const res = await fetch(downloadUrl, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });

      if (!res.ok) {
        throw new Error(
          res.status === 404
            ? 'This file is no longer available in the room.'
            : `Download failed (${res.status}).`
        );
      }

      const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
      const isHtmlFile = /\.(html?|xhtml)$/i.test(fileName);
      if (contentType.includes('text/html') && !isHtmlFile) {
        throw new Error('Server returned a webpage instead of the file. Please retry.');
      }

      const blob = await res.blob();
      if (blob.size === 0) {
        throw new Error('Downloaded file was empty. Please try again.');
      }

      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = fileName;
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 15_000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not download file.';
      setDownloadError({ itemId: item.id, message });
    } finally {
      setDownloadingId((current) => (current === item.id ? null : current));
    }
  };

  const isFiltered = activeFilter !== 'all';

  return (
    <section aria-label="Live shared queue" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <h2 className="font-display text-base font-semibold text-[#1C1B19]">
            Live Queue
          </h2>
          <span className="font-mono text-xs tabular-nums text-[#625F59]">
            {items.length} {items.length === 1 ? 'item' : 'items'}
          </span>
        </div>

        {/* Mobile type filter control */}
        <div
          role="group"
          aria-label="Filter shared items"
          className="flex items-center gap-1 rounded-lg bg-[#EFECE7] p-1 md:hidden"
        >
          {MOBILE_FILTERS.map((f) => {
            const active = activeFilter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                aria-pressed={active}
                onClick={() => onFilterChange(f.id)}
                className={`min-h-[32px] rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors duration-150 ${
                  active ? 'bg-white text-[#1C1B19]' : 'text-[#625F59] hover:text-[#1C1B19]'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>

        {isFiltered && items.length < totalCount && (
          <button
            type="button"
            onClick={() => onFilterChange('all')}
            className="hidden text-xs font-medium text-[#2F5D4A] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A] md:inline"
          >
            Show all ({totalCount})
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <div
          data-testid="empty-queue"
          className="rounded-2xl border border-dashed border-[#DDDAD3] bg-[#FBFBF9] px-6 py-12 text-center"
        >
          <p className="font-display text-base font-medium text-[#1C1B19]">
            {isFiltered ? 'No matching transfers' : 'Your live queue is quiet'}
          </p>
          <p className="mx-auto mt-1.5 max-w-sm text-sm leading-relaxed text-[#625F59]">
            {isFiltered
              ? 'Switch back to All to view every note, image, and file in this room.'
              : 'Type a quick note above or drop an image or file anywhere on the page. Everything appears live for connected peers.'}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-3" data-testid="transfer-queue">
          {items.map((item) => {
            const isMine = item.senderId === selfId;
            const senderLabel = isMine ? `${item.senderName} (You)` : item.senderName;
            const recipientLabel = item.targetPeerName
              ? `Private to ${item.targetPeerId === selfId ? 'You' : item.targetPeerName}`
              : 'To Everyone';
            const deleteTargetLabel =
              item.kind === 'text'
                ? `Delete note "${(item.text || '').slice(0, 28)}"`
                : `Delete ${item.fileName || 'file'}`;
            const isDownloading = downloadingId === item.id;
            const itemDownloadError =
              downloadError && downloadError.itemId === item.id ? downloadError.message : null;

            return (
              <article
                key={item.id}
                data-testid="queue-item"
                className="rounded-2xl border border-[#E6E4DF] bg-white p-4 sm:p-5 transition-colors duration-150 hover:border-[#D4D0C8]"
              >
                {/* Clean unboxed metadata + actions */}
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#625F59]">
                    <span className="font-medium text-[#1C1B19]">{senderLabel}</span>
                    <span aria-hidden="true">·</span>
                    <span className={item.targetPeerName ? 'font-medium text-[#2F5D4A]' : ''}>
                      {recipientLabel}
                    </span>
                    <span aria-hidden="true">·</span>
                    <time
                      dateTime={new Date(item.createdAt).toISOString()}
                      className="font-mono tabular-nums"
                    >
                      {formatClockTime(item.createdAt)}
                    </time>
                    {typeof item.fileSize === 'number' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {formatBytes(item.fileSize)}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {item.kind === 'text' && (
                      <button
                        type="button"
                        onClick={() => void handleCopyText(item)}
                        aria-label={`Copy note from ${item.senderName}`}
                        className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#625F59] whitespace-nowrap transition-colors duration-150 hover:bg-[#F0EEEA] hover:text-[#1C1B19] focus-visible:outline-2 focus-visible:outline-[#2F5D4A]"
                      >
                        {copiedId === item.id ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-[#2F5D4A]" aria-hidden="true" />
                            <span className="text-[#2F5D4A]">Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    )}

                    {(item.kind === 'image' || item.kind === 'file') && item.fileUrl && (
                      <button
                        type="button"
                        disabled={isDownloading}
                        onClick={() => void handleDownload(item)}
                        aria-label={`Download ${item.fileName || 'file'}`}
                        className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#625F59] whitespace-nowrap transition-colors duration-150 hover:bg-[#F0EEEA] hover:text-[#1C1B19] disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-[#2F5D4A]"
                      >
                        {isDownloading ? (
                          <>
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2F5D4A]" aria-hidden="true" />
                            <span>Saving...</span>
                          </>
                        ) : (
                          <>
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Download</span>
                          </>
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onDeleteItem(item.id)}
                      aria-label={deleteTargetLabel}
                      className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#625F59] whitespace-nowrap transition-colors duration-150 hover:bg-[#FDF2F0] hover:text-[#C53929] focus-visible:outline-2 focus-visible:outline-[#C53929]"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>

                {itemDownloadError && (
                  <p role="alert" className="mt-2 text-xs font-medium text-[#C53929]">
                    {itemDownloadError}
                  </p>
                )}

                {/* Item Content */}
                {item.kind === 'text' && item.text && (
                  <p className="mt-3 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-[#1C1B19]">
                    {parseSafeTextSegments(item.text).map((seg, idx) =>
                      seg.type === 'link' && seg.href ? (
                        <a
                          key={idx}
                          href={seg.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[#2F5D4A] underline decoration-[#2F5D4A]/40 underline-offset-2 hover:decoration-[#2F5D4A]"
                        >
                          {seg.value}
                        </a>
                      ) : (
                        <span key={idx}>{seg.value}</span>
                      )
                    )}
                  </p>
                )}

                {item.kind === 'image' && item.fileUrl && (
                  <div className="mt-3 flex flex-col gap-2">
                    <ImagePreview
                      src={buildFileUrl(item, false)}
                      alt={item.fileName || 'Shared image'}
                      fileName={item.fileName || 'Shared image'}
                      onOpen={() => setLightboxItem(item)}
                    />
                    <p className="truncate text-xs text-[#625F59]">{item.fileName}</p>
                  </div>
                )}

                {item.kind === 'file' && (
                  <div className="mt-3 flex items-center gap-3 rounded-xl bg-[#F7F6F3] px-3.5 py-3">
                    <span
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white text-[#2F5D4A]"
                      aria-hidden="true"
                    >
                      <FileText className="h-5 w-5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-[#1C1B19]">
                        {item.fileName}
                      </p>
                      <p className="font-mono text-xs tabular-nums text-[#625F59]">
                        {formatBytes(item.fileSize || 0)}
                      </p>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* Lightbox modal for full image inspection */}
      {lightboxItem && lightboxItem.fileUrl && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Image preview: ${lightboxItem.fileName || 'Shared image'}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1B19]/75 p-4 backdrop-blur-xs"
          onClick={() => setLightboxItem(null)}
        >
          <div
            className="flex max-h-[90vh] max-w-4xl flex-col overflow-hidden rounded-2xl bg-white"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4 border-b border-[#E6E4DF] px-4 py-3">
              <p className="truncate text-sm font-medium text-[#1C1B19]">
                {lightboxItem.fileName}
              </p>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={downloadingId === lightboxItem.id}
                  onClick={() => void handleDownload(lightboxItem)}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-[#2F5D4A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#244A3B] disabled:opacity-60"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{downloadingId === lightboxItem.id ? 'Saving...' : 'Download'}</span>
                </button>
                <button
                  type="button"
                  aria-label="Close image preview"
                  onClick={() => setLightboxItem(null)}
                  className="flex h-9 w-9 items-center justify-center rounded-lg text-[#625F59] hover:bg-[#F0EEEA] hover:text-[#1C1B19]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex items-center justify-center overflow-auto bg-[#F7F6F3] p-4">
              <img
                src={buildFileUrl(lightboxItem, false)}
                alt={lightboxItem.fileName || 'Shared image'}
                referrerPolicy="no-referrer"
                className="max-h-[75vh] w-auto object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
