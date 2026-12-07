export type ItemKind = 'text' | 'image' | 'file';

export interface Peer {
  id: string;
  name: string;
  joinedAt: number;
  deviceHint: string;
}

export interface SharedItem {
  id: string;
  roomId: string;
  kind: ItemKind;
  senderId: string;
  senderName: string;
  targetPeerId: string | null;
  targetPeerName: string | null;
  createdAt: number;
  text?: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
  fileUrl?: string;
}

export interface RoomStatePayload {
  roomId: string;
  peers: Peer[];
  items: SharedItem[];
}

export type ClientSocketMessage =
  | { type: 'peer:rename'; name: string }
  | { type: 'item:create_text'; text: string; targetPeerId: string | null }
  | { type: 'item:delete'; itemId: string }
  | { type: 'ping' };

export type ServerSocketMessage =
  | { type: 'room:init'; payload: RoomStatePayload }
  | { type: 'peers:updated'; peers: Peer[] }
  | { type: 'item:created'; item: SharedItem }
  | { type: 'item:deleted'; itemId: string }
  | { type: 'error'; message: string }
  | { type: 'pong' };

export interface UploadTask {
  id: string;
  fileName: string;
  fileSize: number;
  progress: number;
  status: 'uploading' | 'error';
  errorMessage?: string;
}

export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_TEXT_LENGTH = 50_000;
export const MAX_ITEMS_PER_ROOM = 100;
export const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
]);
