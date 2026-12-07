import {
  MAX_TEXT_LENGTH,
  SAFE_INLINE_IMAGE_MIMES,
  type ItemKind,
  type Peer,
  type SharedItem,
} from './protocol';

const COZY_ADJECTIVES = [
  'Amber',
  'Cedar',
  'Clover',
  'Hazel',
  'Linen',
  'Maple',
  'Moss',
  'Olive',
  'Pebble',
  'Pine',
  'River',
  'Sage',
  'Sora',
  'Willow',
];

const COZY_NOUNS = [
  'Birch',
  'Finch',
  'Fox',
  'Heron',
  'Jay',
  'Lark',
  'Otter',
  'Owl',
  'Robin',
  'Sparrow',
  'Swallow',
  'Wren',
];

export function sanitizeRoomId(raw: string | null | undefined): string {
  if (!raw) return 'lobby';
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned || 'lobby';
}

export function generateRoomSlug(randomFn: () => number = Math.random): string {
  const adj = COZY_ADJECTIVES[Math.floor(randomFn() * COZY_ADJECTIVES.length)].toLowerCase();
  const noun = COZY_NOUNS[Math.floor(randomFn() * COZY_NOUNS.length)].toLowerCase();
  const num = Math.floor(10 + randomFn() * 90);
  return `${adj}-${noun}-${num}`;
}

export function generateCozyName(randomFn: () => number = Math.random): string {
  const adj = COZY_ADJECTIVES[Math.floor(randomFn() * COZY_ADJECTIVES.length)];
  const noun = COZY_NOUNS[Math.floor(randomFn() * COZY_NOUNS.length)];
  return `${adj} ${noun}`;
}

export function sanitizePeerName(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 32);
}

export function sanitizeFileName(raw: string | null | undefined): string {
  if (!raw) return 'shared-file';
  const base = raw.split(/[/\\]/).pop() ?? 'shared-file';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '')
    .trim()
    .slice(0, 140);
  return cleaned || 'shared-file';
}

export function buildContentDisposition(inline: boolean, fileName: string): string {
  const clean = sanitizeFileName(fileName);
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '') || 'shared-file';
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${inline ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function isSafeInlineImageMime(mimeType: string | null | undefined): boolean {
  if (!mimeType) return false;
  return SAFE_INLINE_IMAGE_MIMES.has(mimeType.toLowerCase().split(';')[0].trim());
}

export function classifyFileKind(mimeType: string | null | undefined): ItemKind {
  return isSafeInlineImageMime(mimeType) ? 'image' : 'file';
}

export function validateTextPayload(text: string): { ok: true; text: string } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, error: 'Write or paste something before sending.' };
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return {
      ok: false,
      error: `Notes can be up to ${MAX_TEXT_LENGTH.toLocaleString()} characters.`,
    };
  }
  return { ok: true, text };
}

export function validateUploadMeta(meta: {
  fileName: string;
  fileSize: number;
  mimeType: string;
}): { ok: true; fileName: string; mimeType: string; kind: ItemKind } | { ok: false; error: string } {
  if (!Number.isFinite(meta.fileSize) || meta.fileSize <= 0) {
    return { ok: false, error: 'Cannot upload an empty file.' };
  }
  const fileName = sanitizeFileName(meta.fileName);
  const rawMime = (meta.mimeType || 'application/octet-stream').toLowerCase().split(';')[0].trim();
  const safeMime = isSafeInlineImageMime(rawMime) ? rawMime : 'application/octet-stream';
  return {
    ok: true,
    fileName,
    mimeType: safeMime,
    kind: classifyFileKind(safeMime),
  };
}

export function isItemVisibleToPeer(item: SharedItem, peerId: string): boolean {
  if (!item.targetPeerId) return true;
  return item.senderId === peerId || item.targetPeerId === peerId;
}

export function getVisibleItemsForPeer(items: SharedItem[], peerId: string): SharedItem[] {
  return items.filter((item) => isItemVisibleToPeer(item, peerId));
}

export function upsertItem(items: SharedItem[], incoming: SharedItem): SharedItem[] {
  const existingIndex = items.findIndex((item) => item.id === incoming.id);
  if (existingIndex !== -1) {
    const next = [...items];
    next[existingIndex] = incoming;
    return next;
  }
  return [incoming, ...items];
}

export function deduplicatePeers(peers: Peer[]): Peer[] {
  const byId = new Map<string, Peer>();
  for (const peer of peers) {
    byId.set(peer.id, peer);
  }
  return Array.from(byId.values());
}

export function removeItem(items: SharedItem[], itemId: string): SharedItem[] {
  const index = items.findIndex((item) => item.id === itemId);
  if (index === -1) return items;
  return [...items.slice(0, index), ...items.slice(index + 1)];
}

export function filterItems(
  items: SharedItem[],
  kindFilter: 'all' | ItemKind,
  peerFilterId: string | null,
  currentPeerId: string
): SharedItem[] {
  return items.filter((item) => {
    if (kindFilter !== 'all' && item.kind !== kindFilter) {
      return false;
    }
    if (peerFilterId) {
      const involvesSelectedPeer =
        (item.senderId === currentPeerId && item.targetPeerId === peerFilterId) ||
        (item.senderId === peerFilterId && item.targetPeerId === currentPeerId) ||
        (item.senderId === peerFilterId && item.targetPeerId === null) ||
        (item.targetPeerId === peerFilterId);
      if (!involvesSelectedPeer) {
        return false;
      }
    }
    return true;
  });
}

export function sortPeersWithSelfFirst(peers: Peer[], selfId: string): Peer[] {
  return [...peers].sort((a, b) => {
    if (a.id === selfId) return -1;
    if (b.id === selfId) return 1;
    return a.name.localeCompare(b.name);
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${value >= 10 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
}

export function formatClockTime(timestamp: number): string {
  const date = new Date(timestamp);
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export interface TextSegment {
  type: 'text' | 'link';
  value: string;
  href?: string;
}

const URL_PATTERN = /(https?:\/\/[^\s<>"']+)/gi;

export function parseSafeTextSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    const rawUrl = match[0];
    if (start > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, start) });
    }
    let cleanUrl = rawUrl;
    let trailing = '';
    while (/[.,!?;:)]$/.test(cleanUrl)) {
      trailing = cleanUrl.slice(-1) + trailing;
      cleanUrl = cleanUrl.slice(0, -1);
    }
    let validHref: string | null = null;
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        validHref = parsed.toString();
      }
    } catch {
      validHref = null;
    }
    if (validHref) {
      segments.push({ type: 'link', value: cleanUrl, href: validHref });
    } else {
      segments.push({ type: 'text', value: cleanUrl });
    }
    if (trailing) {
      segments.push({ type: 'text', value: trailing });
    }
    lastIndex = start + rawUrl.length;
  }
  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}
