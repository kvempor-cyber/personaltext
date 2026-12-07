import {
  type ClientSocketMessage,
  type Peer,
  type ServerSocketMessage,
  type SharedItem,
} from '../src/shared/protocol';
import {
  buildContentDisposition,
  generateCozyName,
  getVisibleItemsForPeer,
  isItemVisibleToPeer,
  isSafeInlineImageMime,
  sanitizePeerName,
  sanitizeRoomId,
  validateTextPayload,
  validateUploadMeta,
} from '../src/shared/roomLogic';

// Minimal Cloudflare Workers / Durable Objects SQLite type declarations so
// `tsc --noEmit` compiles cleanly without extra platform-specific npm packages.
interface CfDurableObjectId {
  toString(): string;
}

interface CfDurableObjectStub {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

interface CfDurableObjectNamespace {
  idFromName(name: string): CfDurableObjectId;
  get(id: CfDurableObjectId): CfDurableObjectStub;
}

interface CfFetcher {
  fetch(request: Request): Promise<Response>;
}

interface CfWebSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

interface CfSqlStorageCursor<T = Record<string, unknown>> {
  toArray(): T[];
}

interface CfSqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): CfSqlStorageCursor<T>;
}

interface CfDurableObjectStorage {
  sql: CfSqlStorage;
}

interface CfDurableObjectState {
  storage: CfDurableObjectStorage;
  acceptWebSocket(ws: CfWebSocket): void;
  getWebSockets(): CfWebSocket[];
}

declare class WebSocketPair {
  0: CfWebSocket;
  1: CfWebSocket;
}

interface CfResponseInit extends ResponseInit {
  webSocket?: CfWebSocket;
}

export interface Env {
  ROOMS: CfDurableObjectNamespace;
  ASSETS: CfFetcher;
}

interface SocketAttachment {
  peer: Peer;
  roomId: string;
}

interface FileMetaRow {
  id: string;
  mime_type: string;
  file_name: string;
  file_size: number;
  sender_id: string;
  target_peer_id: string | null;
}

interface PendingUploadRow {
  upload_id: string;
  room_id: string;
  file_name: string;
  mime_type: string;
  kind: string;
  sender_id: string;
  sender_name: string;
  target_peer_id: string | null;
  target_peer_name: string | null;
  next_chunk_index: number;
  bytes_written: number;
}

const SQLITE_CHUNK_SIZE = 512 * 1024; // 512 KB per SQLite row (well under DO 2 MB row cap)

export class RoomDurableObject {
  private readonly state: CfDurableObjectState;

  constructor(state: CfDurableObjectState) {
    this.state = state;
    this.initSchema();
  }

  private initSchema() {
    const sql = this.state.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS file_meta (
        id TEXT PRIMARY KEY,
        mime_type TEXT NOT NULL,
        file_name TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        sender_id TEXT NOT NULL,
        target_peer_id TEXT
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS file_chunks (
        file_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (file_id, chunk_index)
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_uploads (
        upload_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        target_peer_id TEXT,
        target_peer_name TEXT,
        next_chunk_index INTEGER NOT NULL DEFAULT 0,
        bytes_written INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  private loadItems(): SharedItem[] {
    const rows = this.state.storage.sql
      .exec<{ payload: string }>('SELECT payload FROM items ORDER BY created_at DESC')
      .toArray();
    const result: SharedItem[] = [];
    for (const row of rows) {
      try {
        result.push(JSON.parse(row.payload) as SharedItem);
      } catch {
        // skip corrupted row
      }
    }
    return result;
  }

  private saveItem(item: SharedItem) {
    const sql = this.state.storage.sql;
    sql.exec(
      'INSERT OR REPLACE INTO items (id, created_at, payload) VALUES (?, ?, ?)',
      item.id,
      item.createdAt,
      JSON.stringify(item)
    );
  }

  private deleteItemData(itemId: string) {
    const sql = this.state.storage.sql;
    sql.exec('DELETE FROM items WHERE id = ?', itemId);
    sql.exec('DELETE FROM file_meta WHERE id = ?', itemId);
    sql.exec('DELETE FROM file_chunks WHERE file_id = ?', itemId);
  }

  private appendBytesToSqlChunks(fileId: string, startChunkIndex: number, bytes: Uint8Array): number {
    const sql = this.state.storage.sql;
    let idx = startChunkIndex;
    for (let offset = 0; offset < bytes.byteLength; offset += SQLITE_CHUNK_SIZE) {
      const slice = bytes.subarray(offset, Math.min(offset + SQLITE_CHUNK_SIZE, bytes.byteLength));
      sql.exec(
        'INSERT INTO file_chunks (file_id, chunk_index, data) VALUES (?, ?, ?)',
        fileId,
        idx,
        slice
      );
      idx += 1;
    }
    return idx;
  }

  private getPeers(): Peer[] {
    const byId = new Map<string, Peer>();
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.peer) {
        byId.set(att.peer.id, att.peer);
      }
    }
    return Array.from(byId.values());
  }

  private sendJson(ws: CfWebSocket, msg: ServerSocketMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket already closing
    }
  }

  private broadcastPeers() {
    const peers = this.getPeers();
    for (const ws of this.state.getWebSockets()) {
      this.sendJson(ws, { type: 'peers:updated', peers });
    }
  }

  private broadcastItemCreated(item: SharedItem) {
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.peer && isItemVisibleToPeer(item, att.peer.id)) {
        this.sendJson(ws, { type: 'item:created', item });
      }
    }
  }

  private broadcastItemDeleted(itemId: string) {
    for (const ws of this.state.getWebSockets()) {
      this.sendJson(ws, { type: 'item:deleted', itemId });
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const roomId = sanitizeRoomId(url.searchParams.get('room') || url.pathname.split('/')[3]);

    // 1. Live WebSocket upgrade (Cloudflare Hibernatable WebSockets API)
    if (url.pathname === '/api/ws' && request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      const peerId = (url.searchParams.get('peerId') || crypto.randomUUID()).slice(0, 64);
      const requestedName = sanitizePeerName(url.searchParams.get('name')) || generateCozyName();
      const deviceHint = sanitizePeerName(url.searchParams.get('device')) || 'Browser';

      const peer: Peer = {
        id: peerId,
        name: requestedName,
        joinedAt: Date.now(),
        deviceHint,
      };

      this.state.acceptWebSocket(server);
      server.serializeAttachment({ peer, roomId } satisfies SocketAttachment);

      const items = this.loadItems();
      this.sendJson(server, {
        type: 'room:init',
        payload: {
          roomId,
          peers: this.getPeers(),
          items: getVisibleItemsForPeer(items, peerId),
        },
      });
      this.broadcastPeers();

      const init: CfResponseInit = { status: 101, webSocket: client };
      return new Response(null, init);
    }

    // 2. Room state snapshot
    if (request.method === 'GET' && url.pathname.endsWith('/state')) {
      const peerId = url.searchParams.get('peerId') || '';
      return Response.json({
        roomId,
        peers: this.getPeers(),
        items: getVisibleItemsForPeer(this.loadItems(), peerId),
      });
    }

    // 3. Create text item
    if (request.method === 'POST' && url.pathname.endsWith('/text')) {
      const body = (await request.json().catch(() => null)) as {
        text?: string;
        senderId?: string;
        senderName?: string;
        targetPeerId?: string | null;
      } | null;

      if (!body || typeof body.text !== 'string') {
        return Response.json({ error: 'Invalid payload.' }, { status: 400 });
      }
      const validated = validateTextPayload(body.text);
      if (!validated.ok) {
        return Response.json({ error: validated.error }, { status: 400 });
      }

      const peers = this.getPeers();
      const sender = peers.find((p) => p.id === body.senderId);
      const target = body.targetPeerId ? peers.find((p) => p.id === body.targetPeerId) ?? null : null;

      const item: SharedItem = {
        id: crypto.randomUUID(),
        roomId,
        kind: 'text',
        senderId: sender?.id || body.senderId || 'anonymous',
        senderName: sender?.name || sanitizePeerName(body.senderName) || 'Guest',
        targetPeerId: target ? target.id : null,
        targetPeerName: target ? target.name : null,
        createdAt: Date.now(),
        text: validated.text,
      };

      this.saveItem(item);
      this.broadcastItemCreated(item);
      return Response.json({ item }, { status: 201 });
    }

    // 4a. Chunked upload init (bypasses single-request body caps for large files)
    if (request.method === 'POST' && url.pathname.endsWith('/files/init')) {
      const body = (await request.json().catch(() => null)) as {
        fileName?: string;
        fileSize?: number;
        mimeType?: string;
        senderId?: string;
        senderName?: string;
        targetPeerId?: string | null;
      } | null;

      if (!body || typeof body.fileName !== 'string' || typeof body.fileSize !== 'number') {
        return Response.json({ error: 'Invalid upload metadata.' }, { status: 400 });
      }

      const validated = validateUploadMeta({
        fileName: body.fileName,
        fileSize: body.fileSize,
        mimeType: body.mimeType || 'application/octet-stream',
      });
      if (!validated.ok) {
        return Response.json({ error: validated.error }, { status: 400 });
      }

      const peers = this.getPeers();
      const senderId = (body.senderId || 'anonymous').slice(0, 64);
      const sender = peers.find((p) => p.id === senderId);
      const target = body.targetPeerId ? peers.find((p) => p.id === body.targetPeerId) ?? null : null;
      const uploadId = crypto.randomUUID();

      this.state.storage.sql.exec(
        `INSERT INTO pending_uploads
         (upload_id, room_id, file_name, mime_type, kind, sender_id, sender_name, target_peer_id, target_peer_name, next_chunk_index, bytes_written)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
        uploadId,
        roomId,
        validated.fileName,
        validated.mimeType,
        validated.kind,
        sender?.id || senderId,
        sender?.name || sanitizePeerName(body.senderName) || 'Guest',
        target ? target.id : null,
        target ? target.name : null
      );

      return Response.json({ uploadId }, { status: 201 });
    }

    // 4b. Chunked upload chunk write
    if (request.method === 'PUT' && url.pathname.includes('/files/chunk/')) {
      const parts = url.pathname.split('/files/chunk/')[1]?.split('/') || [];
      const uploadId = decodeURIComponent(parts[0] || '');
      const rows = this.state.storage.sql
        .exec<PendingUploadRow>('SELECT * FROM pending_uploads WHERE upload_id = ?', uploadId)
        .toArray();
      const pending = rows[0];
      if (!pending || pending.room_id !== roomId) {
        return Response.json({ error: 'Upload session not found.' }, { status: 404 });
      }

      const buffer = new Uint8Array(await request.arrayBuffer());
      const nextIndex = this.appendBytesToSqlChunks(uploadId, pending.next_chunk_index, buffer);
      const nextBytes = pending.bytes_written + buffer.byteLength;

      this.state.storage.sql.exec(
        'UPDATE pending_uploads SET next_chunk_index = ?, bytes_written = ? WHERE upload_id = ?',
        nextIndex,
        nextBytes,
        uploadId
      );

      return Response.json({ ok: true, bytesWritten: nextBytes });
    }

    // 4c. Chunked upload complete
    if (request.method === 'POST' && url.pathname.includes('/files/complete/')) {
      const uploadId = decodeURIComponent(url.pathname.split('/files/complete/')[1] || '');
      const rows = this.state.storage.sql
        .exec<PendingUploadRow>('SELECT * FROM pending_uploads WHERE upload_id = ?', uploadId)
        .toArray();
      const pending = rows[0];
      if (!pending || pending.room_id !== roomId) {
        return Response.json({ error: 'Upload session not found.' }, { status: 404 });
      }

      this.state.storage.sql.exec('DELETE FROM pending_uploads WHERE upload_id = ?', uploadId);

      if (pending.bytes_written <= 0) {
        this.state.storage.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', uploadId);
        return Response.json({ error: 'Cannot upload an empty file.' }, { status: 400 });
      }

      this.state.storage.sql.exec(
        'INSERT INTO file_meta (id, mime_type, file_name, file_size, sender_id, target_peer_id) VALUES (?, ?, ?, ?, ?, ?)',
        uploadId,
        pending.mime_type,
        pending.file_name,
        pending.bytes_written,
        pending.sender_id,
        pending.target_peer_id
      );

      const item: SharedItem = {
        id: uploadId,
        roomId,
        kind: pending.kind === 'image' ? 'image' : 'file',
        senderId: pending.sender_id,
        senderName: pending.sender_name,
        targetPeerId: pending.target_peer_id,
        targetPeerName: pending.target_peer_name,
        createdAt: Date.now(),
        fileName: pending.file_name,
        mimeType: pending.mime_type,
        fileSize: pending.bytes_written,
        fileUrl: `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(uploadId)}`,
      };

      this.saveItem(item);
      this.broadcastItemCreated(item);
      return Response.json({ item }, { status: 201 });
    }

    // 4d. Abort chunked upload
    if (request.method === 'DELETE' && url.pathname.includes('/files/abort/')) {
      const uploadId = decodeURIComponent(url.pathname.split('/files/abort/')[1] || '');
      this.state.storage.sql.exec('DELETE FROM pending_uploads WHERE upload_id = ?', uploadId);
      this.state.storage.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', uploadId);
      return Response.json({ ok: true });
    }

    // 4e. Direct single-request file upload (persisted durably in SQLite chunks)
    if (request.method === 'POST' && url.pathname.endsWith('/files')) {
      const rawFileName = decodeURIComponent(request.headers.get('X-File-Name') || 'shared-file');
      const rawMime = request.headers.get('X-File-Type') || 'application/octet-stream';
      const senderId = (request.headers.get('X-Sender-Id') || 'anonymous').slice(0, 64);
      const senderNameHeader = decodeURIComponent(request.headers.get('X-Sender-Name') || '');
      const targetPeerIdHeader = request.headers.get('X-Target-Peer-Id') || '';

      const bytes = new Uint8Array(await request.arrayBuffer());
      const validated = validateUploadMeta({
        fileName: rawFileName,
        fileSize: bytes.byteLength,
        mimeType: rawMime,
      });

      if (!validated.ok) {
        return Response.json({ error: validated.error }, { status: 400 });
      }

      const peers = this.getPeers();
      const sender = peers.find((p) => p.id === senderId);
      const target = targetPeerIdHeader ? peers.find((p) => p.id === targetPeerIdHeader) ?? null : null;
      const itemId = crypto.randomUUID();

      this.appendBytesToSqlChunks(itemId, 0, bytes);
      this.state.storage.sql.exec(
        'INSERT INTO file_meta (id, mime_type, file_name, file_size, sender_id, target_peer_id) VALUES (?, ?, ?, ?, ?, ?)',
        itemId,
        validated.mimeType,
        validated.fileName,
        bytes.byteLength,
        sender?.id || senderId,
        target ? target.id : null
      );

      const item: SharedItem = {
        id: itemId,
        roomId,
        kind: validated.kind,
        senderId: sender?.id || senderId,
        senderName: sender?.name || sanitizePeerName(senderNameHeader) || 'Guest',
        targetPeerId: target ? target.id : null,
        targetPeerName: target ? target.name : null,
        createdAt: Date.now(),
        fileName: validated.fileName,
        mimeType: validated.mimeType,
        fileSize: bytes.byteLength,
        fileUrl: `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(itemId)}`,
      };

      this.saveItem(item);
      this.broadcastItemCreated(item);
      return Response.json({ item }, { status: 201 });
    }

    // 5. Stream exact full file from Durable Object SQLite storage
    if (request.method === 'GET' && url.pathname.includes('/files/')) {
      const fileId = decodeURIComponent(url.pathname.split('/files/')[1] || '');
      const peerId = url.searchParams.get('peerId') || '';

      const metaRows = this.state.storage.sql
        .exec<FileMetaRow>('SELECT * FROM file_meta WHERE id = ?', fileId)
        .toArray();
      const meta = metaRows[0];

      if (!meta) {
        return new Response('File not found', { status: 404 });
      }
      if (meta.target_peer_id && peerId !== meta.sender_id && peerId !== meta.target_peer_id) {
        return new Response('Forbidden', { status: 403 });
      }

      const inline = url.searchParams.get('download') !== '1' && isSafeInlineImageMime(meta.mime_type);
      const headers = new Headers({
        'Content-Type': inline ? meta.mime_type : 'application/octet-stream',
        'Content-Length': String(meta.file_size),
        'Content-Disposition': buildContentDisposition(inline, meta.file_name),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });

      const sql = this.state.storage.sql;
      let chunkIndex = 0;
      const bodyStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const rows = sql
            .exec<{ data: ArrayBuffer | Uint8Array }>(
              'SELECT data FROM file_chunks WHERE file_id = ? AND chunk_index = ?',
              fileId,
              chunkIndex
            )
            .toArray();
          if (rows.length === 0) {
            controller.close();
            return;
          }
          const raw = rows[0].data;
          const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          controller.enqueue(bytes);
          chunkIndex += 1;
        },
      });

      return new Response(bodyStream, { status: 200, headers });
    }

    // 6. Delete individual item & its stored file chunks immediately
    if (request.method === 'DELETE' && url.pathname.includes('/items/')) {
      const itemId = decodeURIComponent(url.pathname.split('/items/')[1] || '');
      this.deleteItemData(itemId);
      this.broadcastItemDeleted(itemId);
      return Response.json({ deleted: itemId });
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer) {
    if (typeof message !== 'string') return;
    let parsed: ClientSocketMessage;
    try {
      parsed = JSON.parse(message) as ClientSocketMessage;
    } catch {
      return;
    }

    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) return;

    if (parsed.type === 'ping') {
      this.sendJson(ws, { type: 'pong' });
      return;
    }

    if (parsed.type === 'peer:rename') {
      const cleanName = sanitizePeerName(parsed.name);
      if (!cleanName) return;
      for (const sock of this.state.getWebSockets()) {
        const sockAtt = sock.deserializeAttachment() as SocketAttachment | null;
        if (sockAtt?.peer && sockAtt.peer.id === att.peer.id) {
          sockAtt.peer.name = cleanName;
          sock.serializeAttachment(sockAtt);
        }
      }
      this.broadcastPeers();
      return;
    }

    if (parsed.type === 'item:create_text') {
      const validated = validateTextPayload(parsed.text);
      if (!validated.ok) {
        this.sendJson(ws, { type: 'error', message: validated.error });
        return;
      }
      const peers = this.getPeers();
      const target = parsed.targetPeerId ? peers.find((p) => p.id === parsed.targetPeerId) ?? null : null;
      const item: SharedItem = {
        id: crypto.randomUUID(),
        roomId: att.roomId,
        kind: 'text',
        senderId: att.peer.id,
        senderName: att.peer.name,
        targetPeerId: target ? target.id : null,
        targetPeerName: target ? target.name : null,
        createdAt: Date.now(),
        text: validated.text,
      };
      this.saveItem(item);
      this.broadcastItemCreated(item);
      return;
    }

    if (parsed.type === 'item:delete') {
      this.deleteItemData(parsed.itemId);
      this.broadcastItemDeleted(parsed.itemId);
    }
  }

  async webSocketClose() {
    this.broadcastPeers();
  }

  async webSocketError() {
    this.broadcastPeers();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/ws' || url.pathname.startsWith('/api/rooms/')) {
      const roomParam = url.searchParams.get('room') || url.pathname.split('/')[3] || 'lobby';
      const roomId = sanitizeRoomId(roomParam);
      const id = env.ROOMS.idFromName(roomId);
      const stub = env.ROOMS.get(id);
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
