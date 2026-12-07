import {
  MAX_FILE_SIZE_BYTES,
  MAX_ITEMS_PER_ROOM,
  type ClientSocketMessage,
  type Peer,
  type ServerSocketMessage,
  type SharedItem,
} from '../src/shared/protocol';
import {
  generateCozyName,
  getVisibleItemsForPeer,
  isItemVisibleToPeer,
  isSafeInlineImageMime,
  removeItem,
  sanitizePeerName,
  sanitizeRoomId,
  upsertItem,
  validateTextPayload,
  validateUploadMeta,
} from '../src/shared/roomLogic';

// Minimal Cloudflare Workers / Durable Objects type declarations so `tsc --noEmit`
// compiles cleanly without extra platform-specific npm packages.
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

interface CfDurableObjectState {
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

interface StoredFile {
  buffer: ArrayBuffer;
  mimeType: string;
  fileName: string;
  senderId: string;
  targetPeerId: string | null;
}

export class RoomDurableObject {
  private readonly state: CfDurableObjectState;
  private items: SharedItem[] = [];
  private files = new Map<string, StoredFile>();

  constructor(state: CfDurableObjectState) {
    this.state = state;
  }

  private getPeers(): Peer[] {
    const peers: Peer[] = [];
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.peer) {
        peers.push(att.peer);
      }
    }
    return peers;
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

  private pruneStaleFiles() {
    const validIds = new Set(this.items.map((item) => item.id));
    for (const fileId of this.files.keys()) {
      if (!validIds.has(fileId)) {
        this.files.delete(fileId);
      }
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

      this.sendJson(server, {
        type: 'room:init',
        payload: {
          roomId,
          peers: this.getPeers(),
          items: getVisibleItemsForPeer(this.items, peerId),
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
        items: getVisibleItemsForPeer(this.items, peerId),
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

      this.items = upsertItem(this.items, item);
      this.pruneStaleFiles();
      this.broadcastItemCreated(item);
      return Response.json({ item }, { status: 201 });
    }

    // 4. Upload image or file
    if (request.method === 'POST' && url.pathname.endsWith('/files')) {
      const rawFileName = decodeURIComponent(request.headers.get('X-File-Name') || 'shared-file');
      const rawMime = request.headers.get('X-File-Type') || 'application/octet-stream';
      const senderId = (request.headers.get('X-Sender-Id') || 'anonymous').slice(0, 64);
      const senderNameHeader = decodeURIComponent(request.headers.get('X-Sender-Name') || '');
      const targetPeerIdHeader = request.headers.get('X-Target-Peer-Id') || '';

      const contentLength = Number(request.headers.get('Content-Length') || '0');
      if (contentLength > MAX_FILE_SIZE_BYTES) {
        return Response.json({ error: 'File is too large.' }, { status: 413 });
      }

      const buffer = await request.arrayBuffer();
      const validated = validateUploadMeta({
        fileName: rawFileName,
        fileSize: buffer.byteLength,
        mimeType: rawMime,
      });

      if (!validated.ok) {
        return Response.json({ error: validated.error }, { status: 400 });
      }

      const peers = this.getPeers();
      const sender = peers.find((p) => p.id === senderId);
      const target = targetPeerIdHeader ? peers.find((p) => p.id === targetPeerIdHeader) ?? null : null;
      const itemId = crypto.randomUUID();

      this.files.set(itemId, {
        buffer,
        mimeType: validated.mimeType,
        fileName: validated.fileName,
        senderId: sender?.id || senderId,
        targetPeerId: target ? target.id : null,
      });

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
        fileSize: buffer.byteLength,
        fileUrl: `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(itemId)}`,
      };

      this.items = upsertItem(this.items, item);
      if (this.items.length > MAX_ITEMS_PER_ROOM) {
        this.items = this.items.slice(0, MAX_ITEMS_PER_ROOM);
      }
      this.pruneStaleFiles();
      this.broadcastItemCreated(item);
      return Response.json({ item }, { status: 201 });
    }

    // 5. Download / preview file
    if (request.method === 'GET' && url.pathname.includes('/files/')) {
      const fileId = decodeURIComponent(url.pathname.split('/files/')[1] || '');
      const peerId = url.searchParams.get('peerId') || '';
      const stored = this.files.get(fileId);
      if (!stored) {
        return new Response('File not found', { status: 404 });
      }
      if (stored.targetPeerId && peerId !== stored.senderId && peerId !== stored.targetPeerId) {
        return new Response('Forbidden', { status: 403 });
      }
      const inline = url.searchParams.get('download') !== '1' && isSafeInlineImageMime(stored.mimeType);
      const headers = new Headers({
        'Content-Type': inline ? stored.mimeType : 'application/octet-stream',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${stored.fileName.replace(/"/g, '')}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      return new Response(stored.buffer, { status: 200, headers });
    }

    // 6. Delete individual item
    if (request.method === 'DELETE' && url.pathname.includes('/items/')) {
      const itemId = decodeURIComponent(url.pathname.split('/items/')[1] || '');
      this.items = removeItem(this.items, itemId);
      this.files.delete(itemId);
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
      att.peer.name = cleanName;
      ws.serializeAttachment(att);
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
      this.items = upsertItem(this.items, item);
      this.pruneStaleFiles();
      this.broadcastItemCreated(item);
      return;
    }

    if (parsed.type === 'item:delete') {
      this.items = removeItem(this.items, parsed.itemId);
      this.files.delete(parsed.itemId);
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
