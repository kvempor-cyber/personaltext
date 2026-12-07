import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContentDisposition,
  deduplicatePeers,
  formatBytes,
  getVisibleItemsForPeer,
  isSafeInlineImageMime,
  parseSafeTextSegments,
  removeItem,
  sanitizeFileName,
  sanitizeRoomId,
  sortPeersWithSelfFirst,
  upsertItem,
  validateTextPayload,
  validateUploadMeta,
} from './roomLogic';
import type { Peer, SharedItem } from './protocol';

test('sanitizeRoomId normalizes slugs and handles empty values', () => {
  assert.equal(sanitizeRoomId(''), 'lobby');
  assert.equal(sanitizeRoomId('  My Cozy Room!! '), 'my-cozy-room');
  assert.equal(sanitizeRoomId('../../etc/passwd'), 'etc-passwd');
});

test('upsertItem is idempotent and prepends new items', () => {
  const first: SharedItem = {
    id: 'item-1',
    roomId: 'lobby',
    kind: 'text',
    senderId: 'peer-a',
    senderName: 'Amber Fox',
    targetPeerId: null,
    targetPeerName: null,
    createdAt: 1000,
    text: 'Hello',
  };
  const second: SharedItem = { ...first, id: 'item-2', createdAt: 2000, text: 'World' };

  let list: SharedItem[] = [];
  list = upsertItem(list, first);
  list = upsertItem(list, second);
  // Duplicate insert should not create a second entry
  list = upsertItem(list, second);

  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'item-2');
  assert.equal(list[1].id, 'item-1');
});

test('removeItem deletes matching item and is a safe no-op for missing ids', () => {
  const item: SharedItem = {
    id: 'item-1',
    roomId: 'lobby',
    kind: 'text',
    senderId: 'peer-a',
    senderName: 'Amber Fox',
    targetPeerId: null,
    targetPeerName: null,
    createdAt: 1000,
    text: 'Remove me',
  };
  const afterMissing = removeItem([item], 'does-not-exist');
  assert.equal(afterMissing.length, 1);

  const afterRemove = removeItem([item], 'item-1');
  assert.equal(afterRemove.length, 0);
});

test('getVisibleItemsForPeer enforces direct-peer privacy while keeping room-wide items visible', () => {
  const publicItem: SharedItem = {
    id: 'pub',
    roomId: 'lobby',
    kind: 'text',
    senderId: 'peer-a',
    senderName: 'Amber Fox',
    targetPeerId: null,
    targetPeerName: null,
    createdAt: 1,
    text: 'Public note',
  };
  const privateAB: SharedItem = {
    id: 'priv-ab',
    roomId: 'lobby',
    kind: 'text',
    senderId: 'peer-a',
    senderName: 'Amber Fox',
    targetPeerId: 'peer-b',
    targetPeerName: 'Cedar Owl',
    createdAt: 2,
    text: 'For B only',
  };

  const items = [privateAB, publicItem];
  assert.deepEqual(
    getVisibleItemsForPeer(items, 'peer-a').map((i) => i.id),
    ['priv-ab', 'pub']
  );
  assert.deepEqual(
    getVisibleItemsForPeer(items, 'peer-b').map((i) => i.id),
    ['priv-ab', 'pub']
  );
  assert.deepEqual(
    getVisibleItemsForPeer(items, 'peer-c').map((i) => i.id),
    ['pub']
  );
});

test('validateUploadMeta allows large files with no artificial cap, rejects empty files, and blocks SVG inline rendering', () => {
  assert.equal(isSafeInlineImageMime('image/png'), true);
  assert.equal(isSafeInlineImageMime('image/svg+xml'), false);

  const svgResult = validateUploadMeta({
    fileName: '../../evil.svg',
    fileSize: 1024,
    mimeType: 'image/svg+xml',
  });
  assert.equal(svgResult.ok, true);
  if (svgResult.ok) {
    assert.equal(svgResult.kind, 'file');
    assert.equal(svgResult.mimeType, 'application/octet-stream');
    assert.equal(svgResult.fileName, 'evil.svg');
  }

  const largeFile = validateUploadMeta({
    fileName: 'raw-footage.mp4',
    fileSize: 750 * 1024 * 1024, // 750 MB
    mimeType: 'video/mp4',
  });
  assert.equal(largeFile.ok, true);

  const emptyFile = validateUploadMeta({
    fileName: 'empty.txt',
    fileSize: 0,
    mimeType: 'text/plain',
  });
  assert.equal(emptyFile.ok, false);
});

test('buildContentDisposition safely encodes spaces and Unicode filenames', () => {
  const header = buildContentDisposition(false, 'Holiday Photo 2026 (1).jpg');
  assert.match(header, /^attachment; filename="Holiday Photo 2026 \(1\)\.jpg"; filename\*=UTF-8''/);
});

test('sanitizeFileName removes control characters and directory segments', () => {
  assert.equal(sanitizeFileName('C:\\Users\\test\\report.pdf'), 'report.pdf');
  assert.equal(sanitizeFileName('../secret\r\n.txt'), 'secret.txt');
});

test('parseSafeTextSegments only linkifies http and https URLs', () => {
  const segments = parseSafeTextSegments('Check https://cloudflare.com/docs. And javascript:alert(1)');
  const links = segments.filter((s) => s.type === 'link');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'https://cloudflare.com/docs');
});

test('validateTextPayload rejects empty whitespace strings', () => {
  assert.equal(validateTextPayload('   \n  ').ok, false);
  assert.equal(validateTextPayload('Hello peer').ok, true);
});

test('formatBytes and sortPeersWithSelfFirst produce expected outputs', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');

  const peers: Peer[] = [
    { id: 'p2', name: 'Willow Wren', joinedAt: 2, deviceHint: 'Desktop' },
    { id: 'p1', name: 'Amber Fox', joinedAt: 1, deviceHint: 'Mobile' },
    { id: 'self', name: 'Moss Jay', joinedAt: 3, deviceHint: 'Desktop' },
  ];
  assert.deepEqual(
    sortPeersWithSelfFirst(peers, 'self').map((p) => p.id),
    ['self', 'p1', 'p2']
  );
});

test('deduplicatePeers keeps only one user entry per unique device id', () => {
  const connections: Peer[] = [
    { id: 'laptop-1', name: 'Cedar Fox', joinedAt: 100, deviceHint: 'Mac' },
    { id: 'laptop-1', name: 'Cedar Fox', joinedAt: 200, deviceHint: 'Mac' },
    { id: 'phone-1', name: 'Sage Owl', joinedAt: 150, deviceHint: 'iOS' },
    { id: 'phone-1', name: 'Sage Owl', joinedAt: 300, deviceHint: 'iOS' },
  ];
  const unique = deduplicatePeers(connections);
  assert.equal(unique.length, 2);
  assert.deepEqual(
    unique.map((p) => p.id),
    ['laptop-1', 'phone-1']
  );
});

test('upsertItem retains items indefinitely without auto-pruning', () => {
  let list: SharedItem[] = [];
  for (let i = 0; i < 250; i += 1) {
    list = upsertItem(list, {
      id: `item-${i}`,
      roomId: 'lobby',
      kind: 'text',
      senderId: 'laptop-1',
      senderName: 'Cedar Fox',
      targetPeerId: null,
      targetPeerName: null,
      createdAt: i,
      text: `Note ${i}`,
    });
  }
  assert.equal(list.length, 250);
});
