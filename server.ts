import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  MAX_FILE_SIZE_BYTES,
  MAX_ITEMS_PER_ROOM,
  type ClientSocketMessage,
  type Peer,
  type ServerSocketMessage,
  type SharedItem,
} from './src/shared/protocol';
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
} from './src/shared/roomLogic';

interface StoredFile {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  senderId: string;
  targetPeerId: string | null;
}

interface RoomState {
  roomId: string;
  connections: Map<WebSocket, Peer>;
  items: SharedItem[];
  files: Map<string, StoredFile>;
}

const rooms = new Map<string, RoomState>();

function getOrCreateRoom(rawRoomId: string): RoomState {
  const roomId = sanitizeRoomId(rawRoomId);
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      roomId,
      connections: new Map(),
      items: [],
      files: new Map(),
    };
    rooms.set(roomId, room);
  }
  return room;
}

function getUniquePeers(room: RoomState): Peer[] {
  const byId = new Map<string, Peer>();
  for (const peer of room.connections.values()) {
    byId.set(peer.id, peer);
  }
  return Array.from(byId.values());
}

function sendJson(ws: WebSocket, msg: ServerSocketMessage) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function broadcastPeers(room: RoomState) {
  const peers = getUniquePeers(room);
  for (const ws of room.connections.keys()) {
    sendJson(ws, { type: 'peers:updated', peers });
  }
}

function broadcastItemCreated(room: RoomState, item: SharedItem) {
  for (const [ws, peer] of room.connections.entries()) {
    if (isItemVisibleToPeer(item, peer.id)) {
      sendJson(ws, { type: 'item:created', item });
    }
  }
}

function broadcastItemDeleted(room: RoomState, itemId: string) {
  for (const ws of room.connections.keys()) {
    sendJson(ws, { type: 'item:deleted', itemId });
  }
}

function pruneStaleFiles(room: RoomState) {
  const validIds = new Set(room.items.map((item) => item.id));
  for (const fileId of room.files.keys()) {
    if (!validIds.has(fileId)) {
      room.files.delete(fileId);
    }
  }
}

function safeDecodeHeader(value: string | string[] | undefined): string {
  const str = Array.isArray(value) ? value[0] : value;
  if (!str) return '';
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;
  const isProd = process.env.NODE_ENV === 'production';

  app.disable('x-powered-by');

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/rooms/:roomId/state', (req, res) => {
    const room = getOrCreateRoom(req.params.roomId);
    const peerId = typeof req.query.peerId === 'string' ? req.query.peerId : '';
    res.json({
      roomId: room.roomId,
      peers: getUniquePeers(room),
      items: getVisibleItemsForPeer(room.items, peerId),
    });
  });

  app.post('/api/rooms/:roomId/text', express.json({ limit: '256kb' }), (req, res) => {
    const room = getOrCreateRoom(req.params.roomId);
    const body = req.body as {
      text?: unknown;
      senderId?: unknown;
      senderName?: unknown;
      targetPeerId?: unknown;
    } | null;

    if (!body || typeof body.text !== 'string') {
      res.status(400).json({ error: 'Invalid note payload.' });
      return;
    }

    const validated = validateTextPayload(body.text);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const senderId = typeof body.senderId === 'string' ? body.senderId.slice(0, 64) : 'anonymous';
    const targetPeerId = typeof body.targetPeerId === 'string' && body.targetPeerId ? body.targetPeerId : null;
    const peers = getUniquePeers(room);
    const sender = peers.find((p) => p.id === senderId);
    const target = targetPeerId ? peers.find((p) => p.id === targetPeerId) ?? null : null;

    const item: SharedItem = {
      id: crypto.randomUUID(),
      roomId: room.roomId,
      kind: 'text',
      senderId: sender?.id || senderId,
      senderName:
        sender?.name ||
        sanitizePeerName(typeof body.senderName === 'string' ? body.senderName : '') ||
        'Guest',
      targetPeerId: target ? target.id : null,
      targetPeerName: target ? target.name : null,
      createdAt: Date.now(),
      text: validated.text,
    };

    room.items = upsertItem(room.items, item);
    pruneStaleFiles(room);
    broadcastItemCreated(room, item);
    res.status(201).json({ item });
  });

  app.post(
    '/api/rooms/:roomId/files',
    express.raw({ type: '*/*', limit: MAX_FILE_SIZE_BYTES + 1024 }),
    (req, res) => {
      const room = getOrCreateRoom(req.params.roomId);
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

      const rawFileName = safeDecodeHeader(req.headers['x-file-name']) || 'shared-file';
      const rawMime = safeDecodeHeader(req.headers['x-file-type']) || 'application/octet-stream';
      const senderId = (safeDecodeHeader(req.headers['x-sender-id']) || 'anonymous').slice(0, 64);
      const senderNameHeader = safeDecodeHeader(req.headers['x-sender-name']);
      const targetPeerIdHeader = safeDecodeHeader(req.headers['x-target-peer-id']);

      const validated = validateUploadMeta({
        fileName: rawFileName,
        fileSize: buffer.byteLength,
        mimeType: rawMime,
      });

      if (!validated.ok) {
        res.status(400).json({ error: validated.error });
        return;
      }

      const peers = getUniquePeers(room);
      const sender = peers.find((p) => p.id === senderId);
      const target = targetPeerIdHeader ? peers.find((p) => p.id === targetPeerIdHeader) ?? null : null;
      const itemId = crypto.randomUUID();

      room.files.set(itemId, {
        buffer,
        mimeType: validated.mimeType,
        fileName: validated.fileName,
        senderId: sender?.id || senderId,
        targetPeerId: target ? target.id : null,
      });

      const item: SharedItem = {
        id: itemId,
        roomId: room.roomId,
        kind: validated.kind,
        senderId: sender?.id || senderId,
        senderName: sender?.name || sanitizePeerName(senderNameHeader) || 'Guest',
        targetPeerId: target ? target.id : null,
        targetPeerName: target ? target.name : null,
        createdAt: Date.now(),
        fileName: validated.fileName,
        mimeType: validated.mimeType,
        fileSize: buffer.byteLength,
        fileUrl: `/api/rooms/${encodeURIComponent(room.roomId)}/files/${encodeURIComponent(itemId)}`,
      };

      room.items = upsertItem(room.items, item);
      if (room.items.length > MAX_ITEMS_PER_ROOM) {
        room.items = room.items.slice(0, MAX_ITEMS_PER_ROOM);
      }
      pruneStaleFiles(room);
      broadcastItemCreated(room, item);
      res.status(201).json({ item });
    }
  );

  app.get('/api/rooms/:roomId/files/:fileId', (req, res) => {
    const room = getOrCreateRoom(req.params.roomId);
    const fileId = req.params.fileId;
    const peerId = typeof req.query.peerId === 'string' ? req.query.peerId : '';
    const stored = room.files.get(fileId);

    if (!stored) {
      res.status(404).send('File not found');
      return;
    }

    if (stored.targetPeerId && peerId !== stored.senderId && peerId !== stored.targetPeerId) {
      res.status(403).send('Forbidden');
      return;
    }

    const forceDownload = req.query.download === '1';
    const inline = !forceDownload && isSafeInlineImageMime(stored.mimeType);
    const safeDispositionName = stored.fileName.replace(/["\r\n]/g, '');

    res.setHeader('Content-Type', inline ? stored.mimeType : 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${safeDispositionName}"`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.send(stored.buffer);
  });

  app.delete('/api/rooms/:roomId/items/:itemId', (req, res) => {
    const room = getOrCreateRoom(req.params.roomId);
    const itemId = req.params.itemId;
    room.items = removeItem(room.items, itemId);
    room.files.delete(itemId);
    broadcastItemDeleted(room, itemId);
    res.json({ deleted: itemId });
  });

  // Express payload-too-large handler
  app.use((err: { type?: string; status?: number }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && (err.type === 'entity.too.large' || err.status === 413)) {
      res.status(413).json({ error: 'File exceeds the 25 MB limit.' });
      return;
    }
    next(err);
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (request, socket, head) => {
    const host = request.headers.host || 'localhost:3000';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url || '/', `http://${host}`);
    } catch {
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname !== '/api/ws') {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, parsedUrl);
    });
  });

  wss.on('connection', (ws: WebSocket, parsedUrl: URL) => {
    const roomId = sanitizeRoomId(parsedUrl.searchParams.get('room'));
    const peerId = (parsedUrl.searchParams.get('peerId') || crypto.randomUUID()).slice(0, 64);
    const requestedName = sanitizePeerName(parsedUrl.searchParams.get('name')) || generateCozyName();
    const deviceHint = sanitizePeerName(parsedUrl.searchParams.get('device')) || 'Browser';

    const room = getOrCreateRoom(roomId);

    // Replace any stale socket for the same peerId cleanly
    for (const [existingWs, existingPeer] of room.connections.entries()) {
      if (existingPeer.id === peerId && existingWs !== ws) {
        room.connections.delete(existingWs);
        try {
          existingWs.close(1000, 'Reconnected');
        } catch {
          // ignore
        }
      }
    }

    const peer: Peer = {
      id: peerId,
      name: requestedName,
      joinedAt: Date.now(),
      deviceHint,
    };

    room.connections.set(ws, peer);

    sendJson(ws, {
      type: 'room:init',
      payload: {
        roomId: room.roomId,
        peers: getUniquePeers(room),
        items: getVisibleItemsForPeer(room.items, peer.id),
      },
    });
    broadcastPeers(room);

    ws.on('message', (rawData) => {
      let parsed: ClientSocketMessage;
      try {
        parsed = JSON.parse(rawData.toString()) as ClientSocketMessage;
      } catch {
        return;
      }

      if (parsed.type === 'ping') {
        sendJson(ws, { type: 'pong' });
        return;
      }

      if (parsed.type === 'peer:rename') {
        const cleanName = sanitizePeerName(parsed.name);
        if (!cleanName) return;
        peer.name = cleanName;
        room.connections.set(ws, peer);
        broadcastPeers(room);
        return;
      }

      if (parsed.type === 'item:create_text') {
        const validated = validateTextPayload(parsed.text);
        if (!validated.ok) {
          sendJson(ws, { type: 'error', message: validated.error });
          return;
        }
        const peers = getUniquePeers(room);
        const target = parsed.targetPeerId ? peers.find((p) => p.id === parsed.targetPeerId) ?? null : null;
        const item: SharedItem = {
          id: crypto.randomUUID(),
          roomId: room.roomId,
          kind: 'text',
          senderId: peer.id,
          senderName: peer.name,
          targetPeerId: target ? target.id : null,
          targetPeerName: target ? target.name : null,
          createdAt: Date.now(),
          text: validated.text,
        };
        room.items = upsertItem(room.items, item);
        pruneStaleFiles(room);
        broadcastItemCreated(room, item);
        return;
      }

      if (parsed.type === 'item:delete') {
        room.items = removeItem(room.items, parsed.itemId);
        room.files.delete(parsed.itemId);
        broadcastItemDeleted(room, parsed.itemId);
      }
    });

    ws.on('close', () => {
      room.connections.delete(ws);
      broadcastPeers(room);
      if (room.connections.size === 0 && room.items.length === 0) {
        rooms.delete(room.roomId);
      }
    });

    ws.on('error', () => {
      room.connections.delete(ws);
      broadcastPeers(room);
    });
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Passnote server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
