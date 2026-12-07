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

export const MAX_TEXT_LENGTH = 50_000;
export const CHUNKED_UPLOAD_THRESHOLD_BYTES = 8 * 1024 * 1024; // 8 MB
export const UPLOAD_CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks for large files
export const BLOB_DOWNLOAD_THRESHOLD_BYTES = 80 * 1024 * 1024; // 80 MB
export const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/avif',
]);
