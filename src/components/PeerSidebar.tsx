import { Check, Pencil, Plus, Users, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { ConnectionState } from '../hooks/useLiveRoom';
import type { Peer } from '../shared/protocol';

interface PeerSidebarProps {
  roomId: string;
  peers: Peer[];
  selfId: string;
  selfName: string;
  selectedPeerId: string | null;
  connectionState: ConnectionState;
  onSelectPeer: (peerId: string | null) => void;
  onRenameSelf: (nextName: string) => boolean;
  onNewRoom: () => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function PeerSidebar({
  roomId,
  peers,
  selfId,
  selfName,
  selectedPeerId,
  connectionState,
  onSelectPeer,
  onRenameSelf,
  onNewRoom,
}: PeerSidebarProps) {
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(selfName);

  const connectionLabel =
    connectionState === 'connected'
      ? 'Live'
      : connectionState === 'connecting'
      ? 'Connecting...'
      : 'Reconnecting...';

  const connectionColor =
    connectionState === 'connected'
      ? 'bg-[#2F5D4A]'
      : connectionState === 'connecting'
      ? 'bg-[#B47A2A]'
      : 'bg-[#C53929]';

  const handleRenameSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (onRenameSelf(draftName)) {
      setEditingName(false);
    }
  };

  const otherPeers = peers.filter((p) => p.id !== selfId);

  return (
    <>
      {/* Mobile compact recipient bar (zero horizontal scroll, crisp tap targets) */}
      <section
        aria-label="Room and connected peers"
        className="border-b border-[#E6E4DF] bg-white px-4 py-3 lg:hidden"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 text-xs text-[#625F59]">
            <span className="truncate font-mono text-[#1C1B19]">/{roomId}</span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span className={`h-1.5 w-1.5 rounded-full ${connectionColor}`} aria-hidden="true" />
              <span>{connectionLabel}</span>
            </span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums whitespace-nowrap">{peers.length} online</span>
          </div>
          <button
            type="button"
            onClick={onNewRoom}
            className="text-xs font-medium text-[#2F5D4A] whitespace-nowrap shrink-0 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A]"
          >
            New Room
          </button>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={selectedPeerId === null}
            onClick={() => onSelectPeer(null)}
            className={`min-h-[36px] rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors duration-150 ${
              selectedPeerId === null
                ? 'bg-[#2F5D4A] text-white'
                : 'bg-[#F0EEEA] text-[#1C1B19] hover:bg-[#E6E4DF]'
            }`}
          >
            Everyone
          </button>
          {otherPeers.map((peer) => {
            const selected = selectedPeerId === peer.id;
            return (
              <button
                key={peer.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelectPeer(selected ? null : peer.id)}
                className={`min-h-[36px] max-w-[160px] truncate rounded-lg px-3 py-1.5 text-xs font-medium transition-colors duration-150 ${
                  selected
                    ? 'bg-[#2F5D4A] text-white'
                    : 'bg-[#F0EEEA] text-[#1C1B19] hover:bg-[#E6E4DF]'
                }`}
              >
                {peer.name}
              </button>
            );
          })}
        </div>
      </section>

      {/* Desktop sidebar */}
      <aside
        aria-label="Connected peers"
        className="hidden w-[276px] shrink-0 flex-col justify-between border-r border-[#E6E4DF] bg-[#FBFBF9] lg:flex"
      >
        <div className="flex flex-col gap-6 p-5">
          {/* Room summary */}
          <div>
            <p className="text-xs font-medium text-[#625F59]">Active Room</p>
            <div className="mt-1 flex items-center justify-between gap-2">
              <h2 className="truncate font-mono text-sm font-medium text-[#1C1B19]" title={roomId}>
                /{roomId}
              </h2>
              <span className="inline-flex items-center gap-1.5 text-xs text-[#625F59] whitespace-nowrap shrink-0">
                <span className={`h-2 w-2 rounded-full ${connectionColor}`} aria-hidden="true" />
                <span>{connectionLabel}</span>
              </span>
            </div>
          </div>

          <hr className="border-[#E6E4DF]" />

          {/* Peer selection list */}
          <div>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-display text-sm font-semibold text-[#1C1B19]">
                Choose Recipient
              </h2>
              <span className="font-mono text-xs tabular-nums text-[#625F59]">
                {peers.length} online
              </span>
            </div>

            <ul className="flex flex-col gap-1" data-testid="peer-list">
              {/* Broadcast option */}
              <li>
                <button
                  type="button"
                  aria-pressed={selectedPeerId === null}
                  onClick={() => onSelectPeer(null)}
                  className={`flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A] ${
                    selectedPeerId === null
                      ? 'bg-[#EDF4F0] text-[#1C1B19]'
                      : 'text-[#1C1B19] hover:bg-[#F0EEEA]'
                  }`}
                >
                  <span
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                      selectedPeerId === null
                        ? 'bg-[#2F5D4A] text-white'
                        : 'bg-[#ECEAE5] text-[#625F59]'
                    }`}
                    aria-hidden="true"
                  >
                    <Users className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">Everyone</div>
                    <div className="truncate text-xs text-[#625F59]">
                      Share with the whole room
                    </div>
                  </div>
                </button>
              </li>

              {/* Live connected peers */}
              {peers.map((peer) => {
                const isSelf = peer.id === selfId;
                const isSelected = selectedPeerId === peer.id;

                if (isSelf) {
                  return (
                    <li
                      key={peer.id}
                      className="mt-2 border-t border-[#ECEAE5] pt-3"
                    >
                      {editingName ? (
                        <form onSubmit={handleRenameSubmit} className="flex items-center gap-1.5">
                          <label htmlFor="self-name-input" className="sr-only">
                            Your display name
                          </label>
                          <input
                            id="self-name-input"
                            type="text"
                            value={draftName}
                            maxLength={32}
                            autoFocus
                            onChange={(e) => setDraftName(e.target.value)}
                            className="min-h-[36px] min-w-0 flex-1 rounded-lg border border-[#D4D0C8] bg-white px-2.5 text-sm text-[#1C1B19] focus:border-[#2F5D4A] focus:outline-none"
                          />
                          <button
                            type="submit"
                            aria-label="Save display name"
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#2F5D4A] text-white hover:bg-[#244A3B]"
                          >
                            <Check className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            aria-label="Cancel editing display name"
                            onClick={() => {
                              setDraftName(selfName);
                              setEditingName(false);
                            }}
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[#625F59] hover:bg-[#F0EEEA]"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </form>
                      ) : (
                        <div className="flex min-h-[44px] items-center gap-3 rounded-xl px-3 py-2">
                          <span
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#ECEAE5] font-mono text-xs font-medium text-[#1C1B19]"
                            aria-hidden="true"
                          >
                            {getInitials(peer.name)}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium text-[#1C1B19]">
                              {peer.name}
                            </div>
                            <div className="truncate text-xs text-[#625F59]">
                              You · {peer.deviceHint}
                            </div>
                          </div>
                          <button
                            type="button"
                            aria-label="Edit your display name"
                            onClick={() => {
                              setDraftName(peer.name);
                              setEditingName(true);
                            }}
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#625F59] transition-colors duration-150 hover:bg-[#ECEAE5] hover:text-[#1C1B19] focus-visible:outline-2 focus-visible:outline-[#2F5D4A]"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </li>
                  );
                }

                return (
                  <li key={peer.id}>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => onSelectPeer(isSelected ? null : peer.id)}
                      className={`flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A] ${
                        isSelected
                          ? 'bg-[#EDF4F0] text-[#1C1B19]'
                          : 'text-[#1C1B19] hover:bg-[#F0EEEA]'
                      }`}
                    >
                      <span
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg font-mono text-xs font-medium ${
                          isSelected
                            ? 'bg-[#2F5D4A] text-white'
                            : 'bg-[#ECEAE5] text-[#1C1B19]'
                        }`}
                        aria-hidden="true"
                      >
                        {getInitials(peer.name)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{peer.name}</div>
                        <div className="truncate text-xs text-[#625F59]">
                          {isSelected ? 'Direct target · Click to reset' : peer.deviceHint}
                        </div>
                      </div>
                    </button>
                  </li>
                );
              })}

              {otherPeers.length === 0 && (
                <li className="px-3 pt-2 text-xs leading-relaxed text-[#625F59]">
                  Share the room link to connect another device or friend. They will appear here automatically.
                </li>
              )}
            </ul>
          </div>
        </div>

        {/* Sidebar footer: quick fresh room */}
        <div className="border-t border-[#E6E4DF] p-5">
          <button
            type="button"
            onClick={onNewRoom}
            className="flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl border border-[#DDDAD3] bg-white px-4 py-2 text-xs font-medium text-[#1C1B19] whitespace-nowrap transition-colors duration-150 hover:bg-[#F0EEEA] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A]"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>New Private Room</span>
          </button>
        </div>
      </aside>
    </>
  );
}
