import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  UPLOAD_CHUNK_SIZE_BYTES,
  type ClientSocketMessage,
  type Peer,
  type ServerSocketMessage,
  type SharedItem,
  type UploadTask,
} from '../shared/protocol';
import {
  generateCozyName,
  generateRoomSlug,
  removeItem,
  sanitizePeerName,
  sanitizeRoomId,
  sortPeersWithSelfFirst,
  upsertItem,
  validateTextPayload,
  validateUploadMeta,
} from '../shared/roomLogic';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting';

function getRoomFromLocation(): string {
  const params = new URLSearchParams(window.location.search);
  return sanitizeRoomId(params.get('room'));
}

const DEVICE_ID_KEY = 'passnote_device_id';
const DEVICE_NAME_KEY = 'passnote_device_name';

function getOrCreateDeviceIdentity(): { id: string; name: string } {
  try {
    const existingId = localStorage.getItem(DEVICE_ID_KEY);
    const existingName = localStorage.getItem(DEVICE_NAME_KEY);
    if (existingId && existingName) {
      return { id: existingId, name: existingName };
    }
    const id =
      existingId ||
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `device-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
    const name = existingName || generateCozyName();
    localStorage.setItem(DEVICE_ID_KEY, id);
    localStorage.setItem(DEVICE_NAME_KEY, name);
    return { id, name };
  } catch {
    return {
      id: `device-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      name: generateCozyName(),
    };
  }
}

function detectDeviceHint(): string {
  if (typeof navigator === 'undefined') return 'Browser';
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Mac/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Browser';
}

export function useLiveRoom() {
  const identity = useMemo(() => getOrCreateDeviceIdentity(), []);
  const deviceHint = useMemo(() => detectDeviceHint(), []);

  const [roomId, setRoomId] = useState<string>(() => getRoomFromLocation());
  const [selfName, setSelfName] = useState<string>(identity.name);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [items, setItems] = useState<SharedItem[]>([]);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const selfNameRef = useRef<string>(selfName);
  const activeXhrsRef = useRef<Map<string, XMLHttpRequest>>(new Map());
  const reconnectTimerRef = useRef<number | null>(null);
  const pingTimerRef = useRef<number | null>(null);

  useEffect(() => {
    selfNameRef.current = selfName;
  }, [selfName]);

  // Listen to browser back/forward room switches
  useEffect(() => {
    const onPopState = () => {
      setRoomId(getRoomFromLocation());
      setSelectedPeerId(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const fetchStateFallback = useCallback(
    async (targetRoom: string) => {
      try {
        const res = await fetch(
          `/api/rooms/${encodeURIComponent(targetRoom)}/state?peerId=${encodeURIComponent(identity.id)}`
        );
        if (!res.ok) return;
        const data = (await res.json()) as { peers: Peer[]; items: SharedItem[] };
        setPeers(data.peers);
        setItems(data.items);
      } catch {
        // Ignore transient network errors during reconnect
      }
    },
    [identity.id]
  );

  // Establish & maintain real-time WebSocket connection
  useEffect(() => {
    let cancelled = false;
    let attempt = 0;

    const cleanupTimers = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (pingTimerRef.current !== null) {
        window.clearInterval(pingTimerRef.current);
        pingTimerRef.current = null;
      }
    };

    const connect = () => {
      if (cancelled) return;
      cleanupTimers();

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const qs = new URLSearchParams({
        room: roomId,
        peerId: identity.id,
        name: selfNameRef.current,
        device: deviceHint,
      });
      const wsUrl = `${protocol}//${window.location.host}/api/ws?${qs.toString()}`;

      setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');

      const socket = new WebSocket(wsUrl);
      wsRef.current = socket;

      socket.onopen = () => {
        if (cancelled) {
          socket.close();
          return;
        }
        attempt = 0;
        setConnectionState('connected');
        setErrorBanner(null);

        pingTimerRef.current = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            const msg: ClientSocketMessage = { type: 'ping' };
            socket.send(JSON.stringify(msg));
          }
        }, 25_000);
      };

      socket.onmessage = (event) => {
        let msg: ServerSocketMessage;
        try {
          msg = JSON.parse(String(event.data)) as ServerSocketMessage;
        } catch {
          return;
        }

        if (msg.type === 'room:init') {
          setPeers(msg.payload.peers);
          setItems(msg.payload.items);
          return;
        }
        if (msg.type === 'peers:updated') {
          setPeers(msg.peers);
          return;
        }
        if (msg.type === 'item:created') {
          setItems((prev) => upsertItem(prev, msg.item));
          return;
        }
        if (msg.type === 'item:deleted') {
          setItems((prev) => removeItem(prev, msg.itemId));
          return;
        }
        if (msg.type === 'error') {
          setErrorBanner(msg.message);
        }
      };

      socket.onclose = () => {
        cleanupTimers();
        if (cancelled) return;
        setConnectionState('reconnecting');
        attempt += 1;
        const delayMs = Math.min(1000 * Math.pow(1.6, attempt - 1), 8000);
        reconnectTimerRef.current = window.setTimeout(connect, delayMs);
      };

      socket.onerror = () => {
        // onclose will trigger reconnect
      };
    };

    connect();

    const handleWakeOrOnline = () => {
      if (cancelled || document.visibilityState === 'hidden') return;
      const socket = wsRef.current;
      if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
        attempt = 0;
        connect();
      } else {
        void fetchStateFallback(roomId);
      }
    };

    const handleStorageSync = (e: StorageEvent) => {
      if (e.key === DEVICE_NAME_KEY && e.newValue) {
        setSelfName(e.newValue);
      }
    };

    document.addEventListener('visibilitychange', handleWakeOrOnline);
    window.addEventListener('online', handleWakeOrOnline);
    window.addEventListener('storage', handleStorageSync);

    return () => {
      cancelled = true;
      cleanupTimers();
      document.removeEventListener('visibilitychange', handleWakeOrOnline);
      window.removeEventListener('online', handleWakeOrOnline);
      window.removeEventListener('storage', handleStorageSync);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [deviceHint, fetchStateFallback, identity.id, roomId]);

  // If the selected target peer leaves the room, reset selection to Everyone
  useEffect(() => {
    if (selectedPeerId && !peers.some((p) => p.id === selectedPeerId)) {
      setSelectedPeerId(null);
    }
  }, [peers, selectedPeerId]);

  const sortedPeers = useMemo(
    () => sortPeersWithSelfFirst(peers, identity.id),
    [peers, identity.id]
  );

  const selectedPeer = useMemo(
    () => sortedPeers.find((p) => p.id === selectedPeerId) ?? null,
    [sortedPeers, selectedPeerId]
  );

  const renameSelf = useCallback((nextName: string) => {
    const clean = sanitizePeerName(nextName);
    if (!clean) return false;
    setSelfName(clean);
    try {
      localStorage.setItem(DEVICE_NAME_KEY, clean);
    } catch {
      // ignore storage errors
    }
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const msg: ClientSocketMessage = { type: 'peer:rename', name: clean };
      ws.send(JSON.stringify(msg));
    }
    return true;
  }, []);

  const sendText = useCallback(
    async (text: string): Promise<{ ok: boolean; error?: string }> => {
      const validated = validateTextPayload(text);
      if (!validated.ok) {
        return { ok: false, error: validated.error };
      }

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        const msg: ClientSocketMessage = {
          type: 'item:create_text',
          text: validated.text,
          targetPeerId: selectedPeerId,
        };
        ws.send(JSON.stringify(msg));
        return { ok: true };
      }

      // HTTP fallback if socket is reconnecting
      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/text`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: validated.text,
            senderId: identity.id,
            senderName: selfNameRef.current,
            targetPeerId: selectedPeerId,
          }),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => null)) as { error?: string } | null;
          return { ok: false, error: err?.error || 'Could not send note.' };
        }
        const data = (await res.json()) as { item: SharedItem };
        setItems((prev) => upsertItem(prev, data.item));
        return { ok: true };
      } catch {
        return { ok: false, error: 'Network error while sending note.' };
      }
    },
    [identity.id, roomId, selectedPeerId]
  );

  const cancelledTasksRef = useRef<Set<string>>(new Set());
  const chunkedUploadIdsRef = useRef<Map<string, string>>(new Map());

  const uploadChunkedFile = useCallback(
    async (
      taskId: string,
      file: File,
      safeFileName: string,
      targetPeerId: string | null
    ) => {
      try {
        const initRes = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/files/init`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: safeFileName,
            fileSize: file.size,
            mimeType: file.type || 'application/octet-stream',
            senderId: identity.id,
            senderName: selfNameRef.current,
            targetPeerId,
          }),
        });

        if (!initRes.ok) {
          const err = (await initRes.json().catch(() => null)) as { error?: string } | null;
          throw new Error(err?.error || 'Could not start upload.');
        }

        const { uploadId } = (await initRes.json()) as { uploadId: string };
        chunkedUploadIdsRef.current.set(taskId, uploadId);

        if (cancelledTasksRef.current.has(taskId)) {
          await fetch(
            `/api/rooms/${encodeURIComponent(roomId)}/files/abort/${encodeURIComponent(uploadId)}`,
            { method: 'DELETE' }
          ).catch(() => {});
          return;
        }

        const totalChunks = Math.ceil(file.size / UPLOAD_CHUNK_SIZE_BYTES);
        for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
          if (cancelledTasksRef.current.has(taskId)) {
            await fetch(
              `/api/rooms/${encodeURIComponent(roomId)}/files/abort/${encodeURIComponent(uploadId)}`,
              { method: 'DELETE' }
            ).catch(() => {});
            return;
          }

          const start = chunkIndex * UPLOAD_CHUNK_SIZE_BYTES;
          const end = Math.min(start + UPLOAD_CHUNK_SIZE_BYTES, file.size);
          const chunkBlob = file.slice(start, end);

          await new Promise<void>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            activeXhrsRef.current.set(taskId, xhr);

            xhr.open(
              'PUT',
              `/api/rooms/${encodeURIComponent(roomId)}/files/chunk/${encodeURIComponent(uploadId)}/${chunkIndex}`,
              true
            );
            xhr.setRequestHeader('Content-Type', 'application/octet-stream');

            xhr.upload.onprogress = (event) => {
              if (!event.lengthComputable) return;
              const uploadedTotal = start + event.loaded;
              const pct = Math.min(99, Math.max(2, Math.round((uploadedTotal / file.size) * 100)));
              setUploads((prev) =>
                prev.map((task) => (task.id === taskId ? { ...task, progress: pct } : task))
              );
            };

            xhr.onload = () => {
              activeXhrsRef.current.delete(taskId);
              if (xhr.status >= 200 && xhr.status < 300) {
                resolve();
              } else {
                reject(new Error('Chunk upload failed.'));
              }
            };

            xhr.onerror = () => {
              activeXhrsRef.current.delete(taskId);
              reject(new Error('Connection interrupted during upload.'));
            };

            xhr.onabort = () => {
              activeXhrsRef.current.delete(taskId);
              reject(new Error('__ABORTED__'));
            };

            xhr.send(chunkBlob);
          });
        }

        if (cancelledTasksRef.current.has(taskId)) return;

        const completeRes = await fetch(
          `/api/rooms/${encodeURIComponent(roomId)}/files/complete/${encodeURIComponent(uploadId)}`,
          { method: 'POST' }
        );
        chunkedUploadIdsRef.current.delete(taskId);

        if (!completeRes.ok) {
          const err = (await completeRes.json().catch(() => null)) as { error?: string } | null;
          throw new Error(err?.error || 'Could not finalize upload.');
        }

        const parsed = (await completeRes.json()) as { item?: SharedItem };
        if (parsed.item) {
          setItems((prev) => upsertItem(prev, parsed.item!));
        }

        setUploads((prev) =>
          prev.map((task) => (task.id === taskId ? { ...task, progress: 100 } : task))
        );
        window.setTimeout(() => {
          setUploads((prev) => prev.filter((task) => task.id !== taskId));
        }, 320);
      } catch (err) {
        chunkedUploadIdsRef.current.delete(taskId);
        if (err instanceof Error && err.message === '__ABORTED__') {
          setUploads((prev) => prev.filter((task) => task.id !== taskId));
          return;
        }
        const message = err instanceof Error ? err.message : 'Upload failed.';
        setUploads((prev) =>
          prev.map((task) =>
            task.id === taskId ? { ...task, status: 'error', errorMessage: message } : task
          )
        );
      } finally {
        cancelledTasksRef.current.delete(taskId);
      }
    },
    [identity.id, roomId]
  );

  const uploadSingleFile = useCallback(
    (file: File, targetPeerId: string | null) => {
      const validated = validateUploadMeta({
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type,
      });

      const taskId = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      if (!validated.ok) {
        setUploads((prev) => [
          ...prev,
          {
            id: taskId,
            fileName: file.name || 'file',
            fileSize: file.size,
            progress: 0,
            status: 'error',
            errorMessage: validated.error,
          },
        ]);
        return;
      }

      setUploads((prev) => [
        ...prev,
        {
          id: taskId,
          fileName: validated.fileName,
          fileSize: file.size,
          progress: 2,
          status: 'uploading',
        },
      ]);

      // Large files automatically stream in 4 MB chunks so there is no artificial size cap
      if (file.size > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
        void uploadChunkedFile(taskId, file, validated.fileName, targetPeerId);
        return;
      }

      const xhr = new XMLHttpRequest();
      activeXhrsRef.current.set(taskId, xhr);

      xhr.open('POST', `/api/rooms/${encodeURIComponent(roomId)}/files`, true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(validated.fileName));
      xhr.setRequestHeader('X-File-Type', file.type || 'application/octet-stream');
      xhr.setRequestHeader('X-Sender-Id', identity.id);
      xhr.setRequestHeader('X-Sender-Name', encodeURIComponent(selfNameRef.current));
      if (targetPeerId) {
        xhr.setRequestHeader('X-Target-Peer-Id', targetPeerId);
      }

      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable) return;
        const pct = Math.min(99, Math.max(2, Math.round((event.loaded / event.total) * 100)));
        setUploads((prev) =>
          prev.map((task) => (task.id === taskId ? { ...task, progress: pct } : task))
        );
      };

      xhr.onload = () => {
        activeXhrsRef.current.delete(taskId);
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const parsed = JSON.parse(xhr.responseText) as { item?: SharedItem };
            if (parsed.item) {
              setItems((prev) => upsertItem(prev, parsed.item!));
            }
          } catch {
            // Item will arrive via WebSocket broadcast
          }
          setUploads((prev) =>
            prev.map((task) => (task.id === taskId ? { ...task, progress: 100 } : task))
          );
          window.setTimeout(() => {
            setUploads((prev) => prev.filter((task) => task.id !== taskId));
          }, 320);
        } else {
          let message = 'Upload failed.';
          try {
            const parsed = JSON.parse(xhr.responseText) as { error?: string };
            if (parsed.error) message = parsed.error;
          } catch {
            // ignore
          }
          setUploads((prev) =>
            prev.map((task) =>
              task.id === taskId ? { ...task, status: 'error', errorMessage: message } : task
            )
          );
        }
      };

      xhr.onerror = () => {
        activeXhrsRef.current.delete(taskId);
        setUploads((prev) =>
          prev.map((task) =>
            task.id === taskId
              ? { ...task, status: 'error', errorMessage: 'Connection interrupted.' }
              : task
          )
        );
      };

      xhr.onabort = () => {
        activeXhrsRef.current.delete(taskId);
        setUploads((prev) => prev.filter((task) => task.id !== taskId));
      };

      xhr.send(file);
    },
    [identity.id, roomId, uploadChunkedFile]
  );

  const uploadFiles = useCallback(
    (files: FileList | File[]) => {
      const list = Array.from(files);
      for (const file of list) {
        uploadSingleFile(file, selectedPeerId);
      }
    },
    [selectedPeerId, uploadSingleFile]
  );

  const cancelOrDismissUpload = useCallback(
    (taskId: string) => {
      cancelledTasksRef.current.add(taskId);
      const xhr = activeXhrsRef.current.get(taskId);
      if (xhr) {
        xhr.abort();
        activeXhrsRef.current.delete(taskId);
      }
      const uploadId = chunkedUploadIdsRef.current.get(taskId);
      if (uploadId) {
        chunkedUploadIdsRef.current.delete(taskId);
        void fetch(
          `/api/rooms/${encodeURIComponent(roomId)}/files/abort/${encodeURIComponent(uploadId)}`,
          { method: 'DELETE' }
        ).catch(() => {});
      }
      setUploads((prev) => prev.filter((task) => task.id !== taskId));
    },
    [roomId]
  );

  const deleteItem = useCallback(
    async (itemId: string) => {
      // Optimistically remove immediately for instantaneous UX
      setItems((prev) => removeItem(prev, itemId));

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        const msg: ClientSocketMessage = { type: 'item:delete', itemId };
        ws.send(JSON.stringify(msg));
        return;
      }

      try {
        const res = await fetch(
          `/api/rooms/${encodeURIComponent(roomId)}/items/${encodeURIComponent(itemId)}`,
          { method: 'DELETE' }
        );
        if (!res.ok) {
          await fetchStateFallback(roomId);
        }
      } catch {
        await fetchStateFallback(roomId);
      }
    },
    [fetchStateFallback, roomId]
  );

  const switchToNewRoom = useCallback(() => {
    const nextSlug = generateRoomSlug();
    const url = new URL(window.location.href);
    url.searchParams.set('room', nextSlug);
    window.history.pushState({}, '', url.toString());
    setSelectedPeerId(null);
    setItems([]);
    setPeers([]);
    setRoomId(nextSlug);
  }, []);

  return {
    roomId,
    selfId: identity.id,
    selfName,
    peers: sortedPeers,
    items,
    selectedPeerId,
    selectedPeer,
    setSelectedPeerId,
    connectionState,
    uploads,
    errorBanner,
    dismissError: () => setErrorBanner(null),
    renameSelf,
    sendText,
    uploadFiles,
    cancelOrDismissUpload,
    deleteItem,
    switchToNewRoom,
  };
}
