import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  type ClientSocketMessage,
  type Peer,
  type ServerSocketMessage,
  type SharedItem,
} from './src/shared/protocol';
import {
  buildContentDisposition,
  deduplicatePeers,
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
  filePath: string;
  fileSize: number;
  mimeType: string;
  fileName: string;
  senderId: string;
  targetPeerId: string | null;
}

interface PendingUpload {
  uploadId: string;
  roomId: string;
  filePath: string;
  fileName: string;
  mimeType: string;
  kind: 'image' | 'file';
  senderId: string;
  senderName: string;
  targetPeerId: string | null;
  targetPeerName: string | null;
  bytesWritten: number;
}

interface RoomState {
  roomId: string;
  connections: Map<WebSocket, Peer>;
  items: SharedItem[];
  files: Map<string, StoredFile>;
}

const UPLOAD_BASE_DIR = path.resolve(
  process.env.PASSNOTE_DATA_DIR || path.join(os.tmpdir(), 'passnote-uploads')
);
const STATE_FILE_PATH = path.resolve(UPLOAD_BASE_DIR, 'rooms-state.json');
fs.mkdirSync(UPLOAD_BASE_DIR, { recursive: true });

const rooms = new Map<string, RoomState>();
const pendingUploads = new Map<string, PendingUpload>();
const socketLastSeen = new Map<WebSocket, number>();

interface PersistedRoomSnapshot {
  roomId: string;
  items: SharedItem[];
  files: [string, StoredFile][];
}

function loadPersistedRooms() {
  try {
    if (!fs.existsSync(STATE_FILE_PATH)) return;
    const raw = fs.readFileSync(STATE_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as PersistedRoomSnapshot[];
    if (!Array.isArray(parsed)) return;
    for (const snap of parsed) {
      if (!snap || typeof snap.roomId !== 'string') continue;
      const roomId = sanitizeRoomId(snap.roomId);
      const filesMap = new Map<string, StoredFile>();
      if (Array.isArray(snap.files)) {
        for (const [fileId, meta] of snap.files) {
          if (!meta || typeof meta.filePath !== 'string') continue;
          const resolved = path.resolve(meta.filePath);
          if (resolved.startsWith(UPLOAD_BASE_DIR + path.sep) && fs.existsSync(resolved)) {
            filesMap.set(fileId, meta);
          }
        }
      }
      const validItems = Array.isArray(snap.items)
        ? snap.items.filter((item) => item.kind === 'text' || filesMap.has(item.id))
        : [];
      rooms.set(roomId, {
        roomId,
        connections: new Map(),
        items: validItems,
        files: filesMap,
      });
    }
  } catch {
    // Start fresh if snapshot cannot be read
  }
}

function persistRooms() {
  try {
    const snapshots: PersistedRoomSnapshot[] = [];
    for (const room of rooms.values()) {
      if (room.items.length === 0 && room.files.size === 0) continue;
      snapshots.push({
        roomId: room.roomId,
        items: room.items,
        files: Array.from(room.files.entries()),
      });
    }
    const tmpPath = `${STATE_FILE_PATH}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(snapshots), 'utf8');
    fs.renameSync(tmpPath, STATE_FILE_PATH);
  } catch {
    // Non-fatal persistence error
  }
}

loadPersistedRooms();

function resolveSafeUploadPath(fileId: string): string {
  const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '');
  const resolved = path.resolve(UPLOAD_BASE_DIR, `${safeId}.bin`);
  if (!resolved.startsWith(UPLOAD_BASE_DIR + path.sep)) {
    throw new Error('Invalid upload storage path');
  }
  return resolved;
}

async function safeUnlink(filePath: string) {
  try {
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(UPLOAD_BASE_DIR + path.sep)) return;
    await fs.promises.unlink(resolved);
  } catch {
    // Already removed
  }
}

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
  return deduplicatePeers(Array.from(room.connections.values()));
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
    persistRooms();
    broadcastItemCreated(room, item);
    res.status(201).json({ item });
  });

  // Chunked upload Step 1: Initialize unlimited-size file upload session
  app.post('/api/rooms/:roomId/files/init', express.json({ limit: '64kb' }), (req, res) => {
    const room = getOrCreateRoom(req.params.roomId);
    const body = req.body as {
      fileName?: unknown;
      fileSize?: unknown;
      mimeType?: unknown;
      senderId?: unknown;
      senderName?: unknown;
      targetPeerId?: unknown;
    } | null;

    if (!body || typeof body.fileName !== 'string' || typeof body.fileSize !== 'number') {
      res.status(400).json({ error: 'Invalid upload metadata.' });
      return;
    }

    const validated = validateUploadMeta({
      fileName: body.fileName,
      fileSize: body.fileSize,
      mimeType: typeof body.mimeType === 'string' ? body.mimeType : 'application/octet-stream',
    });

    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const senderId = typeof body.senderId === 'string' ? body.senderId.slice(0, 64) : 'anonymous';
    const targetPeerId = typeof body.targetPeerId === 'string' && body.targetPeerId ? body.targetPeerId : null;
    const peers = getUniquePeers(room);
    const sender = peers.find((p) => p.id === senderId);
    const target = targetPeerId ? peers.find((p) => p.id === targetPeerId) ?? null : null;

    const uploadId = crypto.randomUUID();
    const filePath = resolveSafeUploadPath(uploadId);

    pendingUploads.set(uploadId, {
      uploadId,
      roomId: room.roomId,
      filePath,
      fileName: validated.fileName,
      mimeType: validated.mimeType,
      kind: validated.kind === 'image' ? 'image' : 'file',
      senderId: sender?.id || senderId,
      senderName:
        sender?.name ||
        sanitizePeerName(typeof body.senderName === 'string' ? body.senderName : '') ||
        'Guest',
      targetPeerId: target ? target.id : null,
      targetPeerName: target ? target.name : null,
      bytesWritten: 0,
    });

    res.status(201).json({ uploadId });
  });

  // Chunked upload Step 2: Stream each chunk directly to disk (zero RAM bloat)
  app.put('/api/rooms/:roomId/files/chunk/:uploadId/:chunkIndex', async (req, res) => {
    const roomId = sanitizeRoomId(req.params.roomId);
    const upload = pendingUploads.get(req.params.uploadId);
    if (!upload || upload.roomId !== roomId) {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }

    try {
      const writeStream = fs.createWriteStream(upload.filePath, { flags: 'a' });
      let chunkBytes = 0;
      req.on('data', (chunk: Buffer) => {
        chunkBytes += chunk.byteLength;
      });
      await pipeline(req, writeStream);
      upload.bytesWritten += chunkBytes;
      res.json({ ok: true, bytesWritten: upload.bytesWritten });
    } catch {
      res.status(500).json({ error: 'Failed while writing file chunk.' });
    }
  });

  // Chunked upload Step 3: Finalize file and publish to room in real time
  app.post('/api/rooms/:roomId/files/complete/:uploadId', async (req, res) => {
    const room = getOrCreateRoom(req.params.roomId);
    const upload = pendingUploads.get(req.params.uploadId);
    if (!upload || upload.roomId !== room.roomId) {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }
    pendingUploads.delete(upload.uploadId);

    try {
      const stat = await fs.promises.stat(upload.filePath);
      if (stat.size <= 0) {
        await safeUnlink(upload.filePath);
        res.status(400).json({ error: 'Cannot upload an empty file.' });
        return;
      }

      const itemId = upload.uploadId;
      room.files.set(itemId, {
        filePath: upload.filePath,
        fileSize: stat.size,
        mimeType: upload.mimeType,
        fileName: upload.fileName,
        senderId: upload.senderId,
        targetPeerId: upload.targetPeerId,
      });

      const item: SharedItem = {
        id: itemId,
        roomId: room.roomId,
        kind: upload.kind,
        senderId: upload.senderId,
        senderName: upload.senderName,
        targetPeerId: upload.targetPeerId,
        targetPeerName: upload.targetPeerName,
        createdAt: Date.now(),
        fileName: upload.fileName,
        mimeType: upload.mimeType,
        fileSize: stat.size,
        fileUrl: `/api/rooms/${encodeURIComponent(room.roomId)}/files/${encodeURIComponent(itemId)}`,
      };

      room.items = upsertItem(room.items, item);
      persistRooms();
      broadcastItemCreated(room, item);
      res.status(201).json({ item });
    } catch {
      await safeUnlink(upload.filePath);
      res.status(500).json({ error: 'Could not finalize uploaded file.' });
    }
  });

  // Abort a cancelled chunked upload cleanly
  app.delete('/api/rooms/:roomId/files/abort/:uploadId', async (req, res) => {
    const roomId = sanitizeRoomId(req.params.roomId);
    const upload = pendingUploads.get(req.params.uploadId);
    if (upload && upload.roomId === roomId) {
      pendingUploads.delete(upload.uploadId);
      await safeUnlink(upload.filePath);
    }
    res.json({ ok: true });
  });

  // Direct single-request streaming file upload (no size cap)
  app.post('/api/rooms/:roomId/files', async (req, res) => {
    const room = getOrCreateRoom(req.params.roomId);
    const rawFileName = safeDecodeHeader(req.headers['x-file-name']) || 'shared-file';
    const rawMime = safeDecodeHeader(req.headers['x-file-type']) || 'application/octet-stream';
    const senderId = (safeDecodeHeader(req.headers['x-sender-id']) || 'anonymous').slice(0, 64);
    const senderNameHeader = safeDecodeHeader(req.headers['x-sender-name']);
    const targetPeerIdHeader = safeDecodeHeader(req.headers['x-target-peer-id']);

    const itemId = crypto.randomUUID();
    const filePath = resolveSafeUploadPath(itemId);

    try {
      const writeStream = fs.createWriteStream(filePath);
      await pipeline(req, writeStream);
      const stat = await fs.promises.stat(filePath);

      const validated = validateUploadMeta({
        fileName: rawFileName,
        fileSize: stat.size,
        mimeType: rawMime,
      });

      if (!validated.ok) {
        await safeUnlink(filePath);
        res.status(400).json({ error: validated.error });
        return;
      }

      const peers = getUniquePeers(room);
      const sender = peers.find((p) => p.id === senderId);
      const target = targetPeerIdHeader ? peers.find((p) => p.id === targetPeerIdHeader) ?? null : null;

      room.files.set(itemId, {
        filePath,
        fileSize: stat.size,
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
        fileSize: stat.size,
        fileUrl: `/api/rooms/${encodeURIComponent(room.roomId)}/files/${encodeURIComponent(itemId)}`,
      };

      room.items = upsertItem(room.items, item);
      persistRooms();
      broadcastItemCreated(room, item);
      res.status(201).json({ item });
    } catch {
      await safeUnlink(filePath);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Upload interrupted.' });
      }
    }
  });

  // Stream exact original bytes on preview or download
  app.get('/api/rooms/:roomId/files/:fileId', async (req, res) => {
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

    const resolvedPath = path.resolve(stored.filePath);
    if (!resolvedPath.startsWith(UPLOAD_BASE_DIR + path.sep)) {
      res.status(403).send('Forbidden');
      return;
    }

    try {
      const stat = await fs.promises.stat(resolvedPath);
      const forceDownload = req.query.download === '1';
      const inline = !forceDownload && isSafeInlineImageMime(stored.mimeType);

      res.setHeader('Content-Type', inline ? stored.mimeType : 'application/octet-stream');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Disposition', buildContentDisposition(inline, stored.fileName));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

      const stream = fs.createReadStream(resolvedPath);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.status(404).send('File not found');
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch {
      res.status(404).send('File not found');
    }
  });

  app.delete('/api/rooms/:roomId/items/:itemId', (req, res) => {
    const room = getOrCreateRoom(req.params.roomId);
    const itemId = req.params.itemId;
    room.items = removeItem(room.items, itemId);
    const stored = room.files.get(itemId);
    if (stored) {
      room.files.delete(itemId);
      void safeUnlink(stored.filePath);
    }
    persistRooms();
    broadcastItemDeleted(room, itemId);
    res.json({ deleted: itemId });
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

  // Sweep silently disconnected sockets (e.g. mobile devices sleeping without close frame)
  const heartbeatSweep = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      let removedAny = false;
      for (const ws of room.connections.keys()) {
        const last = socketLastSeen.get(ws) ?? now;
        if (now - last > 60_000) {
          room.connections.delete(ws);
          socketLastSeen.delete(ws);
          removedAny = true;
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }
      if (removedAny) {
        broadcastPeers(room);
      }
    }
  }, 30_000);
  heartbeatSweep.unref();

  wss.on('connection', (ws: WebSocket, parsedUrl: URL) => {
    const roomId = sanitizeRoomId(parsedUrl.searchParams.get('room'));
    const peerId = (parsedUrl.searchParams.get('peerId') || crypto.randomUUID()).slice(0, 64);
    const requestedName = sanitizePeerName(parsedUrl.searchParams.get('name')) || generateCozyName();
    const deviceHint = sanitizePeerName(parsedUrl.searchParams.get('device')) || 'Browser';

    const room = getOrCreateRoom(roomId);
    socketLastSeen.set(ws, Date.now());

    // Keep existing peer metadata consistent if the same unique device opens another tab or refreshes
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
      socketLastSeen.set(ws, Date.now());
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
        for (const [sock, p] of room.connections.entries()) {
          if (p.id === peer.id) {
            p.name = cleanName;
            room.connections.set(sock, p);
          }
        }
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
        persistRooms();
        broadcastItemCreated(room, item);
        return;
      }

      if (parsed.type === 'item:delete') {
        room.items = removeItem(room.items, parsed.itemId);
        const stored = room.files.get(parsed.itemId);
        if (stored) {
          room.files.delete(parsed.itemId);
          void safeUnlink(stored.filePath);
        }
        persistRooms();
        broadcastItemDeleted(room, parsed.itemId);
      }
    });

    ws.on('close', () => {
      room.connections.delete(ws);
      socketLastSeen.delete(ws);
      broadcastPeers(room);
    });

    ws.on('error', () => {
      room.connections.delete(ws);
      socketLastSeen.delete(ws);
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
