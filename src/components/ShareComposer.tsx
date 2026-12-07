import { Paperclip, Send, UploadCloud, X } from 'lucide-react';
import {
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { Peer, UploadTask } from '../shared/protocol';
import { formatBytes } from '../shared/roomLogic';

interface ShareComposerProps {
  selectedPeer: Peer | null;
  uploads: UploadTask[];
  onClearRecipient: () => void;
  onSendText: (text: string) => Promise<{ ok: boolean; error?: string }>;
  onUploadFiles: (files: FileList | File[]) => void;
  onCancelUpload: (taskId: string) => void;
}

export function ShareComposer({
  selectedPeer,
  uploads,
  onClearRecipient,
  onSendText,
  onUploadFiles,
  onCancelUpload,
}: ShareComposerProps) {
  const [text, setText] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const submitText = async () => {
    if (sending) return;
    setSending(true);
    const result = await onSendText(text);
    setSending(false);
    if (!result.ok) {
      setValidationError(result.error || 'Write something before sending.');
      return;
    }
    setValidationError(null);
    setText('');
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await submitText();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitText();
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = Array.from(e.clipboardData?.files ?? []);
    if (pastedFiles.length > 0) {
      e.preventDefault();
      onUploadFiles(pastedFiles);
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const related = e.relatedTarget as Node | null;
    if (!related || !e.currentTarget.contains(related)) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      onUploadFiles(e.dataTransfer.files);
    }
  };

  return (
    <section aria-label="Share text, images, or files">
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`relative rounded-2xl border bg-white transition-colors duration-150 ${
          isDragOver
            ? 'border-[#2F5D4A] bg-[#EDF4F0]/50'
            : 'border-[#E6E4DF]'
        }`}
      >
        <form onSubmit={handleSubmit} className="p-4 sm:p-5">
          <div className="mb-2.5 flex items-center justify-between gap-2 text-xs text-[#625F59]">
            <div className="flex items-center gap-2 min-w-0">
              <span>
                Sending to{' '}
                <strong className="font-medium text-[#1C1B19]">
                  {selectedPeer ? `${selectedPeer.name} (Private)` : 'Everyone'}
                </strong>
              </span>
              {selectedPeer && (
                <button
                  type="button"
                  onClick={onClearRecipient}
                  className="text-[#2F5D4A] underline underline-offset-2 hover:text-[#244A3B]"
                >
                  Switch to Everyone
                </button>
              )}
            </div>
            <span className="hidden text-[#8A867E] sm:inline">
              Drop files or press Ctrl+Enter
            </span>
          </div>

          <label htmlFor="share-note-input" className="sr-only">
            Share a text note, link, or code snippet
          </label>
          <textarea
            id="share-note-input"
            rows={3}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (validationError) setValidationError(null);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder="Write or paste text, or drop images and files anywhere here..."
            className="w-full resize-y bg-transparent text-[15px] leading-relaxed text-[#1C1B19] placeholder:text-[#8A867E] focus:outline-none"
          />

          {validationError && (
            <p role="alert" className="mt-1.5 text-xs font-medium text-[#C53929]">
              {validationError}
            </p>
          )}

          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-[#F0EEEA] pt-3">
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                tabIndex={-1}
                aria-hidden="true"
                className="sr-only"
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    onUploadFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[#E6E4DF] bg-[#FBFBF9] px-3.5 py-2 text-xs font-medium text-[#1C1B19] whitespace-nowrap transition-colors duration-150 hover:bg-[#F0EEEA] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A] sm:text-sm"
              >
                <Paperclip className="h-4 w-4 shrink-0 text-[#625F59]" aria-hidden="true" />
                <span>Attach Files</span>
              </button>
              <span className="hidden text-xs text-[#8A867E] sm:inline">
                Images, videos, or any file
              </span>
            </div>

            <button
              type="submit"
              disabled={sending}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#2F5D4A] px-5 py-2 text-sm font-medium text-white whitespace-nowrap transition-colors duration-150 hover:bg-[#244A3B] disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A]"
            >
              <Send className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{sending ? 'Sending...' : 'Send Note'}</span>
            </button>
          </div>
        </form>

        {/* Active file upload progress bars */}
        {uploads.length > 0 && (
          <div
            aria-label="Active file uploads"
            className="border-t border-[#E6E4DF] bg-[#FBFBF9] px-4 py-3 sm:px-5 rounded-b-2xl"
          >
            <div className="flex flex-col gap-3">
              {uploads.map((task) => (
                <div key={task.id} className="flex flex-col gap-1.5" data-testid="upload-progress-row">
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium text-[#1C1B19]">
                        {task.fileName}
                      </span>
                      <span className="shrink-0 font-mono tabular-nums text-[#625F59]">
                        {formatBytes(task.fileSize)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {task.status === 'error' ? (
                        <span className="font-medium text-[#C53929]">
                          {task.errorMessage || 'Upload failed'}
                        </span>
                      ) : (
                        <span className="font-mono tabular-nums text-[#2F5D4A]">
                          {task.progress}%
                        </span>
                      )}
                      <button
                        type="button"
                        aria-label={`Cancel upload ${task.fileName}`}
                        onClick={() => onCancelUpload(task.id)}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-[#625F59] hover:bg-[#ECEAE5] hover:text-[#1C1B19]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={`Uploading ${task.fileName}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={task.progress}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-[#E6E4DF]"
                  >
                    <div
                      className={`h-full rounded-full transition-transform duration-150 origin-left ${
                        task.status === 'error' ? 'bg-[#C53929]' : 'bg-[#2F5D4A]'
                      }`}
                      style={{ transform: `scaleX(${Math.max(0.02, task.progress / 100)})` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Drag-over inline overlay */}
        {isDragOver && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-2xl bg-[#EDF4F0]/95 text-[#2F5D4A]">
            <UploadCloud className="h-7 w-7" aria-hidden="true" />
            <p className="font-display text-base font-semibold">
              Drop files to send to {selectedPeer ? selectedPeer.name : 'Everyone'}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
