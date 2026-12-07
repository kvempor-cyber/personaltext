import { UploadCloud, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PeerSidebar } from './components/PeerSidebar';
import { ShareComposer } from './components/ShareComposer';
import { TopBar, type KindFilter } from './components/TopBar';
import { TransferQueue } from './components/TransferQueue';
import { useLiveRoom } from './hooks/useLiveRoom';
import { filterItems } from './shared/roomLogic';

export default function App() {
  const {
    roomId,
    selfId,
    selfName,
    peers,
    items,
    selectedPeerId,
    selectedPeer,
    setSelectedPeerId,
    connectionState,
    uploads,
    errorBanner,
    dismissError,
    renameSelf,
    sendText,
    uploadFiles,
    cancelOrDismissUpload,
    deleteItem,
    switchToNewRoom,
  } = useLiveRoom();

  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [windowDragActive, setWindowDragActive] = useState(false);
  const dragDepthRef = useRef(0);

  // Full-window drag-and-drop listener so users can drop files anywhere on the page
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes('Files');

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setWindowDragActive(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setWindowDragActive(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setWindowDragActive(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        uploadFiles(e.dataTransfer.files);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);

    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [uploadFiles]);

  const visibleItems = useMemo(
    () => filterItems(items, kindFilter, null, selfId),
    [items, kindFilter, selfId]
  );

  const handleCopyRoomLink = useCallback(async () => {
    const shareUrl = window.location.href;
    try {
      await navigator.clipboard.writeText(shareUrl);
      return true;
    } catch {
      const el = document.createElement('textarea');
      el.value = shareUrl;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(el);
      return copied;
    }
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-[#F7F6F3] text-[#1C1B19]">
      <TopBar
        activeFilter={kindFilter}
        onFilterChange={setKindFilter}
        onCopyLink={handleCopyRoomLink}
      />

      <div className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col lg:flex-row">
        <PeerSidebar
          roomId={roomId}
          peers={peers}
          selfId={selfId}
          selfName={selfName}
          selectedPeerId={selectedPeerId}
          connectionState={connectionState}
          onSelectPeer={setSelectedPeerId}
          onRenameSelf={renameSelf}
          onNewRoom={switchToNewRoom}
        />

        <main className="flex-1 px-4 py-6 sm:px-8 sm:py-8 lg:px-12 lg:py-10">
          <div className="mx-auto flex max-w-[820px] flex-col gap-8">
            {/* Concise cozy header */}
            <div className="flex flex-col gap-1">
              <h1 className="font-display text-2xl font-semibold tracking-tight text-[#1C1B19] sm:text-3xl">
                {selectedPeer ? `Sharing with ${selectedPeer.name}` : 'Instant Room Share'}
              </h1>
              <p className="text-sm text-[#625F59]">
                {selectedPeer
                  ? 'Notes and files sent now stay private between you and this peer.'
                  : 'Drop a file or type a note — updates appear live across every connected browser.'}
              </p>
            </div>

            {errorBanner && (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 rounded-xl border border-[#F2C7C1] bg-[#FDF2F0] px-4 py-3 text-sm text-[#9B2C1F]"
              >
                <span>{errorBanner}</span>
                <button
                  type="button"
                  aria-label="Dismiss error"
                  onClick={dismissError}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-[#F7DDD9]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            <ShareComposer
              selectedPeer={selectedPeer}
              uploads={uploads}
              onClearRecipient={() => setSelectedPeerId(null)}
              onSendText={sendText}
              onUploadFiles={uploadFiles}
              onCancelUpload={cancelOrDismissUpload}
            />

            <TransferQueue
              items={visibleItems}
              totalCount={items.length}
              selfId={selfId}
              activeFilter={kindFilter}
              onFilterChange={setKindFilter}
              onDeleteItem={deleteItem}
            />
          </div>
        </main>
      </div>

      {/* Full-window drag-and-drop overlay */}
      {windowDragActive && (
        <div
          aria-live="polite"
          className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-[#F7F6F3]/90 p-6 backdrop-blur-xs"
        >
          <div className="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-[#2F5D4A] bg-white px-10 py-10 text-center">
            <UploadCloud className="h-9 w-9 text-[#2F5D4A]" aria-hidden="true" />
            <p className="font-display text-xl font-semibold text-[#1C1B19]">
              Drop to share with {selectedPeer ? selectedPeer.name : 'Everyone'}
            </p>
            <p className="text-sm text-[#625F59]">
              Images and files transfer live right away.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
