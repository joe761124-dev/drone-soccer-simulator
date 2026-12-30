import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dgram from 'dgram';
import zlib from 'zlib';
import { exec } from 'child_process';
import { fileURLToPath } from 'url';
import os from 'os';

const DISCOVERY_UDP_PORT = 41234;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
const HOST = '0.0.0.0';
let activePort = DEFAULT_PORT;

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.mjs': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json'
};

function getLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const scored = [];
  const virtualRe = /(vethernet|wsl|hyper-v|virtualbox|vbox|vmware|vmnet|docker|tailscale|zerotier|hamachi|radmin|nordlynx|wireguard|openvpn|tap-|tun|loopback|bluetooth|teredo|isatap)/i;
  const physicalRe = /(乙太網路|ethernet|wi-?fi|wlan|無線網路|區域連線|en0|eth0)/i;
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        const ip = iface.address;
        if (ip.startsWith('169.254.')) continue; // 略過 APIPA 無效位址
        let score = 0;
        if (physicalRe.test(name)) score += 100;
        if (virtualRe.test(name)) score -= 200;
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) score += 30;
        // 常見虛擬機網段降權 (VirtualBox 192.168.56.x / Docker 172.17-31.x)
        if (/^192\.168\.56\./.test(ip)) score -= 120;
        scored.push({ ip, score });
      }
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(x => x.ip);
}

/**************************************************************************
 * Zero-Dependency RFC 6455 WebSocket Server for Classroom LAN & Cloud Match
 * Supports 3v3 Match, 1v1 2-Round Duel, and 40-Player Timed Shooting Race
 **************************************************************************/
const VALID_SEATS = [
  'RED_0', 'RED_1', 'RED_2', 'BLUE_0', 'BLUE_1', 'BLUE_2', 'SPECTATOR'
];
for (let s = 1; s <= 40; s++) {
  VALID_SEATS.push(`STRIKER_${s}`);
}
const rooms = new Map(); // roomId -> { id, roomName, mpMode, subclass, foulMode, hasPassword, password, aiFill, difficulty, hostClientId, matchActive, createdAt, seats, clients, pendingSwaps }
const allClients = new Set(); // All connected WebSocket clients (for live lobby room list broadcasts)

function getSeatOrderForMode(mpMode) {
  if (mpMode === 'MP_1V1_DUEL') return ['RED_0', 'BLUE_0'];
  if (mpMode === 'MP_TIMED_SHOOTING') {
    const arr = [];
    for (let s = 1; s <= 40; s++) arr.push(`STRIKER_${s}`);
    return arr;
  }
  return ['RED_0', 'BLUE_0', 'RED_1', 'BLUE_1', 'RED_2', 'BLUE_2'];
}

const VALID_ARENA_IDS = new Set([
  'arena_silver',
  'arena_esports',
  'arena_aerospace',
  'arena_championship'
]);

function normalizeArenaId(val) {
  const s = String(val || '').trim();
  return VALID_ARENA_IDS.has(s) ? s : 'arena_silver';
}

function normalizeFoulMode(val) {
  if (val === 'DEDUCT_POINT' || val === 'PENALTY_SHOOTOUT') return val;
  return 'PENALTY_SHOOTOUT';
}

function getOrCreateRoom(roomId = 'ROOM-1', opts = {}) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      id: roomId,
      roomName: String(opts.roomName || roomId).trim().slice(0, 28) || roomId,
      mpMode: opts.mpMode || 'MATCH',
      subclass: (opts.subclass === 'F9A-A' || opts.subclass === 'F9A-B') ? opts.subclass : 'F9A-B',
      arenaId: normalizeArenaId(opts.arenaId),
      foulMode: normalizeFoulMode(opts.foulMode || 'PENALTY_SHOOTOUT'),
      hasPassword: !!opts.hasPassword && String(opts.password || '').length > 0,
      password: opts.hasPassword ? String(opts.password || '').slice(0, 20) : '',
      aiFill: typeof opts.aiFill === 'boolean' ? opts.aiFill : true,
      difficulty: opts.difficulty || 'BASIC',
      hostClientId: null,
      matchActive: false,
      currentMatchId: '',
      matchHumanSeats: new Set(), // 開賽時由真人佔用的席位快照（中途離線時保持停駐原地，不轉交 AI）
      matchRoster: {}, // seatId -> { seatId, clientId, name, className, seatNo, teacherSheetUrl }
      createdAt: Date.now(),
      seats: new Map(), // 'RED_0' .. 'BLUE_2' or 'STRIKER_1'..'STRIKER_40' -> clientId
      clients: new Map(), // clientId -> clientObj
      pendingSwaps: new Map(), // requestId -> { fromClientId, toClientId, fromSeat, toSeat, createdAt }
      timedScores: new Map(), // clientId -> { clientId, name, seat, goals, fouls, finished, updatedAt }
      timedLiveTimer: null,
      timedLiveLastSentAt: 0
    });
  }
  return rooms.get(roomId);
}

function clearTimedLiveTimer(room) {
  if (room && room.timedLiveTimer) {
    clearTimeout(room.timedLiveTimer);
    room.timedLiveTimer = null;
  }
}

function buildTimedRankings(room) {
  if (!room || !room.timedScores) return [];
  const rows = Array.from(room.timedScores.values()).map(e => ({
    clientId: e.clientId,
    name: e.name || '選手',
    seat: e.seat || '',
    goals: Number(e.goals || 0),
    fouls: Number(e.fouls || 0),
    finished: !!e.finished
  }));
  rows.sort((a, b) => {
    if (b.goals !== a.goals) return b.goals - a.goals;
    if (a.fouls !== b.fouls) return a.fouls - b.fouls;
    return a.name.localeCompare(b.name, 'zh-Hant');
  });
  let currentRank = 1;
  rows.forEach((row, idx) => {
    if (idx > 0 && (row.goals < rows[idx - 1].goals || row.fouls > rows[idx - 1].fouls)) {
      currentRank = idx + 1;
    }
    row.rank = currentRank;
  });
  return rows;
}

function buildTimedLiveRankingsPacket(room) {
  const rankings = buildTimedRankings(room);
  return {
    type: 'timed_live_rankings',
    roomId: room.id,
    roomName: room.roomName || room.id,
    subclass: room.subclass,
    totalPlayers: rankings.length,
    top10: rankings.slice(0, 10),
    rankings
  };
}

function broadcastTimedLiveRankings(room, immediate = false) {
  if (!room || room.mpMode !== 'MP_TIMED_SHOOTING' || !room.matchActive) return;
  const now = Date.now();
  const minIntervalMs = 120;
  const elapsed = now - (room.timedLiveLastSentAt || 0);
  if (immediate || elapsed >= minIntervalMs) {
    clearTimedLiveTimer(room);
    room.timedLiveLastSentAt = now;
    broadcastRoom(room, buildTimedLiveRankingsPacket(room));
    return;
  }
  if (!room.timedLiveTimer) {
    const delay = Math.max(20, minIntervalMs - elapsed);
    room.timedLiveTimer = setTimeout(() => {
      room.timedLiveTimer = null;
      if (!room || !rooms.has(room.id) || room.mpMode !== 'MP_TIMED_SHOOTING' || !room.matchActive) return;
      room.timedLiveLastSentAt = Date.now();
      broadcastRoom(room, buildTimedLiveRankingsPacket(room));
    }, delay);
  }
}

function serializeRoomList() {
  const list = [];
  for (const room of rooms.values()) {
    // Clean dead clients before counting
    for (const [cid, c] of Array.from(room.clients.entries())) {
      if (!c || c.closed || !c.socket || c.socket.destroyed) {
        room.clients.delete(cid);
        for (const [s, scid] of Array.from(room.seats.entries())) {
          if (scid === cid) room.seats.delete(s);
        }
      }
    }
    if (room.clients.size === 0) {
      rooms.delete(room.id);
      continue;
    }
    // 已開賽中的房間不顯示在公開大廳列表，避免其他玩家看到或點選進入平行空間
    if (room.matchActive) {
      continue;
    }
    const hostClient = room.hostClientId ? room.clients.get(room.hostClientId) : null;
    list.push({
      id: room.id,
      roomName: room.roomName || room.id,
      mpMode: room.mpMode,
      subclass: room.subclass,
      arenaId: normalizeArenaId(room.arenaId),
      foulMode: normalizeFoulMode(room.foulMode),
      difficulty: room.difficulty || 'BASIC',
      hasPassword: !!room.hasPassword,
      playerCount: room.clients.size,
      maxPlayers: getSeatOrderForMode(room.mpMode).length,
      matchActive: !!room.matchActive,
      hostName: hostClient ? hostClient.name : '',
      createdAt: room.createdAt || 0
    });
  }
  list.sort((a, b) => a.createdAt - b.createdAt);
  return list;
}

function broadcastRoomListToAll() {
  const payload = { type: 'room_list', rooms: serializeRoomList() };
  const frame = encodeWsFrame(JSON.stringify(payload));
  for (const c of Array.from(allClients)) {
    if (c.closed || !c.socket || c.socket.destroyed) {
      allClients.delete(c);
      continue;
    }
    try { c.socket.write(frame); } catch (_) {}
  }
}

function broadcastSystemSettingsToAll() {
  if (typeof getPublicSystemSettings !== 'function') return;
  const payload = { type: 'system_settings', settings: getPublicSystemSettings() };
  const frame = encodeWsFrame(JSON.stringify(payload));
  for (const c of Array.from(allClients)) {
    if (c.closed || !c.socket || c.socket.destroyed) {
      allClients.delete(c);
      continue;
    }
    try { c.socket.write(frame); } catch (_) {}
  }
}

function serializeAdminRoomList() {
  const list = [];
  for (const room of rooms.values()) {
    const occupiedCount = room.seats.size;
    const clientCount = room.clients.size;
    if (clientCount === 0 && occupiedCount === 0) continue;
    const hostClient = room.hostClientId ? room.clients.get(room.hostClientId) : null;
    list.push({
      roomId: room.id,
      roomName: room.roomName || room.id,
      mpMode: room.mpMode || 'MATCH',
      subclass: room.subclass || 'F9A-B',
      matchActive: !!room.matchActive,
      occupiedCount,
      clientCount,
      maxSeats: getMaxSeatsForMode(room.mpMode),
      hostName: hostClient ? hostClient.name : '',
      createdAt: room.createdAt || 0
    });
  }
  list.sort((a, b) => b.createdAt - a.createdAt);
  return list;
}

function forceCloseRoomByAdmin(roomId, reasonMsg = '此房間已被管理員關閉') {
  const room = rooms.get(roomId);
  if (!room) return false;
  const members = Array.from(room.clients.values());
  for (const c of members) {
    try {
      sendWs(c, { type: 'room_error', reason: 'ADMIN_CLOSED', message: reasonMsg });
      sendWs(c, { type: 'left_room' });
    } catch (_) {}
    c.roomId = null;
    c.seat = null;
  }
  room.clients.clear();
  room.seats.clear();
  room.pendingSwaps.clear();
  room.matchActive = false;
  rooms.delete(roomId);
  broadcastRoomListToAll();
  return true;
}

function serializeRoomState(room) {
  // 清理無效或已斷線的幽靈席位
  for (const [seat, cid] of Array.from(room.seats.entries())) {
    const c = room.clients.get(cid);
    if (!c || c.closed || !c.socket || c.socket.destroyed) {
      room.seats.delete(seat);
      if (c) room.clients.delete(cid);
    }
  }
  const seatMap = {};
  for (const seat of VALID_SEATS) {
    if (seat === 'SPECTATOR') continue;
    const cid = room.seats.get(seat);
    const c = cid ? room.clients.get(cid) : null;
    seatMap[seat] = c ? {
      clientId: c.id,
      name: c.name,
      classCode: c.classCode || '',
      className: c.className || '',
      seatNo: c.seatNo || '',
      hasGamepad: c.hasGamepad,
      ready: c.ready
    } : null;
  }
  const players = [];
  for (const c of room.clients.values()) {
    players.push({
      id: c.id,
      name: c.name,
      classCode: c.classCode || '',
      className: c.className || '',
      seatNo: c.seatNo || '',
      seat: c.seat,
      hasGamepad: c.hasGamepad,
      isHost: c.id === room.hostClientId
    });
  }
  const publicRoster = {};
  if (room.matchActive && room.matchRoster) {
    for (const [sId, rec] of Object.entries(room.matchRoster)) {
      publicRoster[sId] = {
        seatId: sId,
        clientId: rec.clientId,
        name: rec.name,
        classCode: rec.classCode || '',
        className: rec.className || '',
        seatNo: rec.seatNo || ''
      };
    }
  }
  return {
    type: 'room_state',
    roomId: room.id,
    roomName: room.roomName || room.id,
    hasPassword: !!room.hasPassword,
    mpMode: room.mpMode,
    subclass: room.subclass,
    arenaId: normalizeArenaId(room.arenaId),
    foulMode: normalizeFoulMode(room.foulMode),
    aiFill: room.aiFill,
    difficulty: room.difficulty,
    hostClientId: room.hostClientId,
    matchActive: room.matchActive,
    matchId: room.matchActive ? (room.currentMatchId || '') : '',
    matchHumanSeats: room.matchActive && room.matchHumanSeats ? Array.from(room.matchHumanSeats) : [],
    matchRoster: publicRoster,
    seats: seatMap,
    players
  };
}

function encodeWsFrame(dataStr) {
  const payload = Buffer.from(dataStr, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text frame
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendWs(client, obj) {
  if (!client || client.closed || !client.socket || client.socket.destroyed) return;
  try {
    const frame = encodeWsFrame(JSON.stringify(obj));
    client.socket.write(frame);
  } catch (_) {}
}

function broadcastRoom(room, obj, excludeClientId = null) {
  const frame = encodeWsFrame(JSON.stringify(obj));
  for (const c of room.clients.values()) {
    if (excludeClientId && c.id === excludeClientId) continue;
    if (!c.closed && c.socket && !c.socket.destroyed) {
      try {
        c.socket.write(frame);
      } catch (_) {}
    }
  }
}

const BINARY_SEAT_TO_IDX = {
  RED_0: 0, RED_1: 1, RED_2: 2,
  BLUE_0: 3, BLUE_1: 4, BLUE_2: 5
};

function encodeWsBinaryFrame(payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x82; // FIN + binary frame
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x82;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function broadcastRoomBinary(room, payloadBuf, excludeClientId = null) {
  if (!room || room.clients.size <= 1) return;
  const frame = encodeWsBinaryFrame(payloadBuf);
  for (const c of room.clients.values()) {
    if (excludeClientId && c.id === excludeClientId) continue;
    if (!c.closed && c.socket && !c.socket.destroyed) {
      try {
        c.socket.write(frame);
      } catch (_) {}
    }
  }
}

function handleWsBinaryMessage(client, payload) {
  if (!client || client.closed || !payload || payload.length < 2) return;
  client.lastActivityAt = Date.now();
  const room = client.roomId ? rooms.get(client.roomId) : null;
  if (!room || room.clients.size <= 1) return;

  const msgType = payload[0];
  if (msgType === 0x01 && payload.length === 20) {
    // 20-byte 二進位選手球機狀態 (v0.12 省流協定：由伺服器強制覆寫權威席位編號)
    const seatIdx = BINARY_SEAT_TO_IDX[client.seat];
    if (seatIdx === undefined) return;
    const out = Buffer.from(payload);
    out[1] = seatIdx;
    broadcastRoomBinary(room, out, client.id);
    return;
  }
  if (msgType === 0x02 && payload.length >= 2) {
    // 房主二進位 AI 球機批次同步 (2 + N*13 bytes)：僅接受現任房主封包，禁止非房主篡奪房主權！
    const count = payload[1];
    if (count > 6 || payload.length !== (2 + count * 13)) return;
    if (room.hostClientId !== client.id) return;
    if (count > 0) {
      broadcastRoomBinary(room, payload, client.id);
    }
  }
}

function ensureRoomHost(room) {
  const curHost = room.hostClientId ? room.clients.get(room.hostClientId) : null;
  if (curHost && !curHost.closed && !curHost.tabHidden) return;
  // 優先挑選「視窗在前台 (!tabHidden) 且已入座」的選手作為房主，避免房主縮小視窗導致背景降頻！
  let candidate = null;
  for (const c of room.clients.values()) {
    if (!c.closed && !c.tabHidden && c.seat && c.seat !== 'SPECTATOR') {
      candidate = c.id;
      break;
    }
  }
  if (!candidate) {
    for (const c of room.clients.values()) {
      if (!c.closed && !c.tabHidden) {
        candidate = c.id;
        break;
      }
    }
  }
  if (!candidate && curHost && !curHost.closed) {
    candidate = curHost.id;
  }
  if (!candidate) {
    for (const c of room.clients.values()) {
      if (!c.closed) {
        candidate = c.id;
        break;
      }
    }
  }
  room.hostClientId = candidate;
}

function removeClientFromRoom(client) {
  if (!client.roomId) return;
  const room = rooms.get(client.roomId);
  client.roomId = null;
  if (!room) {
    client.seat = null;
    return;
  }
  // 徹底清除該 clientId 佔用的所有席位 (防止殘留任何幽靈席位)
  for (const [seat, cid] of Array.from(room.seats.entries())) {
    if (cid === client.id) {
      room.seats.delete(seat);
    }
  }
  // 清除該玩家相關的待處理交換請求
  if (room.pendingSwaps) {
    for (const [reqId, req] of Array.from(room.pendingSwaps.entries())) {
      if (req.fromClientId === client.id || req.toClientId === client.id) {
        room.pendingSwaps.delete(reqId);
      }
    }
  }
  room.clients.delete(client.id);
  client.seat = null;
  let hostMigrated = false;
  if (room.hostClientId === client.id) {
    room.hostClientId = null;
    ensureRoomHost(room);
    if (room.hostClientId) hostMigrated = true;
  }
  if (room.clients.size === 0) {
    room.matchActive = false;
    clearTimedLiveTimer(room);
    if (room.matchHumanSeats) room.matchHumanSeats.clear();
    rooms.delete(room.id);
  } else {
    broadcastRoom(room, serializeRoomState(room));
    if (hostMigrated) {
      const newHost = room.clients.get(room.hostClientId);
      broadcastRoom(room, {
        type: 'host_changed',
        hostClientId: room.hostClientId,
        hostName: newHost ? newHost.name : '選手',
        arenaId: normalizeArenaId(room.arenaId)
      });
    }
  }
  broadcastRoomListToAll();
}

function reassignRoomSeatsForMode(room) {
  const seatOrder = getSeatOrderForMode(room.mpMode);
  const newSeats = new Map();
  // 先保留目前已經在合法席位上的玩家
  for (const c of room.clients.values()) {
    if (c.seat && c.seat !== 'SPECTATOR' && seatOrder.includes(c.seat) && !newSeats.has(c.seat)) {
      newSeats.set(c.seat, c.id);
    }
  }
  // 把原本在非合法席位上的玩家順延排入空位
  for (const c of room.clients.values()) {
    if (c.seat === 'SPECTATOR') continue;
    if (!c.seat || !seatOrder.includes(c.seat) || newSeats.get(c.seat) !== c.id) {
      const free = seatOrder.find(s => !newSeats.has(s)) || 'SPECTATOR';
      c.seat = free;
      if (free !== 'SPECTATOR') {
        newSeats.set(free, c.id);
      }
    }
  }
  room.seats = newSeats;
}

function handleWsMessage(client, msg) {
  if (!msg || typeof msg !== 'object') return;
  client.lastActivityAt = Date.now();

  if (msg.type === 'ping') {
    sendWs(client, { type: 'pong', t: msg.t || Date.now() });
    return;
  }

  if (msg.type === 'list_rooms') {
    if (msg.deviceId) client.deviceId = String(msg.deviceId).slice(0, 40);
    if (msg.name) client.name = String(msg.name).slice(0, 24);
    sendWs(client, { type: 'room_list', rooms: serializeRoomList() });
    return;
  }

  if (msg.type === 'leave_room') {
    removeClientFromRoom(client);
    sendWs(client, { type: 'left_room' });
    return;
  }

  if (msg.type === 'create_room') {
    if (typeof systemSettingsCache !== 'undefined' && systemSettingsCache && systemSettingsCache.allowMultiplayer === false) {
      sendWs(client, { type: 'join_error', reason: 'MULTIPLAYER_DISABLED', message: '目前系統暫停開放多人連線對戰，請先使用單人模式練習！' });
      return;
    }
    if (msg.deviceId) client.deviceId = String(msg.deviceId).slice(0, 40);
    if (msg.name) client.name = String(msg.name).slice(0, 24);
    if (typeof msg.classCode === 'string') client.classCode = msg.classCode.trim().toUpperCase().slice(0, 8);
    if (typeof msg.className === 'string') client.className = msg.className.trim().slice(0, 20);
    if (typeof msg.seatNo === 'string') client.seatNo = msg.seatNo.trim().slice(0, 12);
    if (typeof msg.teacherSheetUrl === 'string' && isValidGoogleAppsScriptUrl(msg.teacherSheetUrl)) {
      client.teacherSheetUrl = msg.teacherSheetUrl.trim();
    }
    if (typeof msg.hasGamepad === 'boolean') client.hasGamepad = msg.hasGamepad;
    if (client.roomId) removeClientFromRoom(client);

    // 踢除任何舊房間內同 deviceId 的幽靈連線
    if (client.deviceId) {
      for (const r of Array.from(rooms.values())) {
        for (const existing of Array.from(r.clients.values())) {
          if (existing.id !== client.id && existing.deviceId === client.deviceId) {
            existing.closed = true;
            removeClientFromRoom(existing);
            try { existing.socket.destroy(); } catch (_) {}
          }
        }
      }
    }

    const newRoomId = 'RM_' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const roomName = String(msg.roomName || `${client.name}的房間`).trim().slice(0, 28) || `${client.name}的房間`;
    const room = getOrCreateRoom(newRoomId, {
      roomName,
      subclass: (msg.subclass === 'F9A-A' || msg.subclass === 'F9A-B') ? msg.subclass : 'F9A-B',
      arenaId: normalizeArenaId(msg.arenaId),
      mpMode: msg.mpMode || 'MATCH',
      foulMode: normalizeFoulMode(msg.foulMode || 'PENALTY_SHOOTOUT'),
      hasPassword: !!msg.hasPassword && String(msg.password || '').trim().length > 0,
      password: msg.hasPassword ? String(msg.password || '').trim().slice(0, 20) : '',
      aiFill: typeof msg.aiFill === 'boolean' ? msg.aiFill : true,
      difficulty: msg.difficulty || 'BASIC'
    });

    client.roomId = room.id;
    room.clients.set(client.id, client);
    const seatOrder = getSeatOrderForMode(room.mpMode);
    const firstSeat = seatOrder[0] || 'RED_0';
    room.seats.set(firstSeat, client.id);
    client.seat = firstSeat;
    room.hostClientId = client.id;

    sendWs(client, { type: 'welcome', clientId: client.id, hostClientId: room.hostClientId, seat: client.seat, roomId: room.id, roomName: room.roomName, arenaId: normalizeArenaId(room.arenaId) });
    broadcastRoom(room, serializeRoomState(room));
    broadcastRoomListToAll();
    return;
  }

  if (msg.type === 'join_room') {
    if (typeof systemSettingsCache !== 'undefined' && systemSettingsCache && systemSettingsCache.allowMultiplayer === false) {
      sendWs(client, { type: 'join_error', reason: 'MULTIPLAYER_DISABLED', message: '目前系統暫停開放多人連線對戰，請先使用單人模式練習！' });
      return;
    }
    const targetRoomId = String(msg.roomId || '').trim().slice(0, 40);
    if (msg.deviceId) client.deviceId = String(msg.deviceId).slice(0, 40);
    if (msg.name) client.name = String(msg.name).slice(0, 24);
    if (typeof msg.classCode === 'string') client.classCode = msg.classCode.trim().toUpperCase().slice(0, 8);
    if (typeof msg.className === 'string') client.className = msg.className.trim().slice(0, 20);
    if (typeof msg.seatNo === 'string') client.seatNo = msg.seatNo.trim().slice(0, 12);
    if (typeof msg.teacherSheetUrl === 'string' && isValidGoogleAppsScriptUrl(msg.teacherSheetUrl)) {
      client.teacherSheetUrl = msg.teacherSheetUrl.trim();
    }
    if (typeof msg.hasGamepad === 'boolean') client.hasGamepad = msg.hasGamepad;

    let room = rooms.get(targetRoomId);
    if (!room) {
      if (msg.autoCreate) {
        room = getOrCreateRoom(targetRoomId || ('RM_' + crypto.randomBytes(3).toString('hex').toUpperCase()), {
          roomName: msg.roomName || targetRoomId || `${client.name}的房間`,
          subclass: msg.subclass,
          mpMode: msg.mpMode,
          foulMode: msg.foulMode
        });
      } else {
        sendWs(client, { type: 'join_error', reason: 'NOT_FOUND', roomId: targetRoomId, message: '找不到該房間，可能已被房主關閉！' });
        sendWs(client, { type: 'room_list', rooms: serializeRoomList() });
        return;
      }
    }

    // 檢查是否為本場開賽中斷線歸隊的原席位選手（依 deviceId 比對 matchRoster）
    let reclaimedSeat = null;
    if (msg.rejoin && room.matchActive && client.deviceId && room.matchRoster) {
      for (const [sId, rec] of Object.entries(room.matchRoster)) {
        if (rec && rec.deviceId && rec.deviceId === client.deviceId) {
          reclaimedSeat = sId;
          break;
        }
      }
    }
    const isReturningMatchMember = !!reclaimedSeat;

    // 嚴格防呆：房間一旦開始比賽，全面拒絕非原參賽者的中途加入，徹底杜絕「不同空間／分裂房間」BUG！
    if (room.matchActive && !isReturningMatchMember) {
      sendWs(client, {
        type: 'join_error',
        reason: 'MATCH_IN_PROGRESS',
        roomId: room.id,
        roomName: room.roomName,
        message: '此房間已經開始比賽，無法加入！請選擇其他等待中的房間或自行創立新房間。'
      });
      sendWs(client, { type: 'room_list', rooms: serializeRoomList() });
      return;
    }

    // 密碼驗證（開賽中原席位自動斷線歸隊者免重複攔截）
    if (room.hasPassword && !isReturningMatchMember && String(msg.password || '').trim() !== room.password) {
      sendWs(client, {
        type: 'join_error',
        reason: 'WRONG_PASSWORD',
        roomId: room.id,
        roomName: room.roomName,
        message: '房間密碼錯誤，請重新輸入！'
      });
      return;
    }

    if (client.roomId && client.roomId !== room.id) {
      removeClientFromRoom(client);
    }

    // 防幽靈機制：同一裝置重新整理或黑屏喚醒連入，立即移除舊幽靈連線
    if (client.deviceId) {
      for (const existing of Array.from(room.clients.values())) {
        if (existing.id !== client.id && existing.deviceId && existing.deviceId === client.deviceId) {
          existing.closed = true;
          removeClientFromRoom(existing);
          try { existing.socket.destroy(); } catch (_) {}
        }
      }
    }

    // 確認席位分配：優先歸還原開賽席位 (reclaimedSeat) -> 其次 preferredSeat -> 最後依序配空位
    const seatOrder = getSeatOrderForMode(room.mpMode);
    const preferredSeat = String(msg.preferredSeat || '').trim();
    let assignedSeat = null;
    if (reclaimedSeat && seatOrder.includes(reclaimedSeat) && (!room.seats.has(reclaimedSeat) || room.seats.get(reclaimedSeat) === client.id)) {
      assignedSeat = reclaimedSeat;
    } else if (msg.rejoin && preferredSeat && seatOrder.includes(preferredSeat) && (!room.seats.has(preferredSeat) || room.seats.get(preferredSeat) === client.id)) {
      assignedSeat = preferredSeat;
    } else {
      for (const s of seatOrder) {
        if (!room.seats.has(s)) {
          assignedSeat = s;
          break;
        }
      }
    }

    if (!assignedSeat && !room.clients.has(client.id)) {
      sendWs(client, { type: 'join_error', reason: 'ROOM_FULL', roomId: room.id, message: '此房間人數已滿！' });
      return;
    }

    client.roomId = room.id;
    client.tabHidden = false;
    room.clients.set(client.id, client);

    if (assignedSeat) {
      for (const [s, cid] of Array.from(room.seats.entries())) {
        if (cid === client.id && s !== assignedSeat) room.seats.delete(s);
      }
      room.seats.set(assignedSeat, client.id);
      client.seat = assignedSeat;
    } else if (!client.seat || !seatOrder.includes(client.seat) || (room.seats.get(client.seat) && room.seats.get(client.seat) !== client.id)) {
      client.seat = 'SPECTATOR';
    }

    // 若為比賽中途歸隊，更新開賽名冊的 clientId 並接續 1 分鐘穿環分數
    if (room.matchActive && client.seat && client.seat !== 'SPECTATOR') {
      if (room.matchRoster && room.matchRoster[client.seat]) {
        room.matchRoster[client.seat].clientId = client.id;
      }
      if (room.mpMode === 'MP_TIMED_SHOOTING' && room.timedScores) {
        let carried = null;
        for (const [oldCid, sc] of Array.from(room.timedScores.entries())) {
          if (oldCid !== client.id && ((client.deviceId && sc.deviceId === client.deviceId) || sc.seat === client.seat)) {
            carried = sc;
            room.timedScores.delete(oldCid);
            break;
          }
        }
        if (carried) {
          room.timedScores.set(client.id, { ...carried, clientId: client.id, seat: client.seat, name: client.name || carried.name });
        }
      }
    }

    ensureRoomHost(room);
    sendWs(client, {
      type: 'welcome',
      clientId: client.id,
      hostClientId: room.hostClientId,
      seat: client.seat,
      roomId: room.id,
      roomName: room.roomName,
      arenaId: normalizeArenaId(room.arenaId),
      matchActive: !!room.matchActive,
      rejoined: !!msg.rejoin
    });
    broadcastRoom(room, serializeRoomState(room));
    if (room.matchActive && room.mpMode === 'MP_TIMED_SHOOTING') {
      sendWs(client, buildTimedLiveRankingsPacket(room));
      if (msg.rejoin) {
        broadcastTimedLiveRankings(room, true);
      }
    }
    if (msg.rejoin && room.matchActive) {
      broadcastRoom(room, {
        type: 'player_rejoined',
        clientId: client.id,
        seat: client.seat,
        name: client.name || '選手'
      });
    }
    broadcastRoomListToAll();
    return;
  }

  const room = client.roomId ? rooms.get(client.roomId) : null;
  if (!room) return;

  if (msg.type === 'claim_seat') {
    const desiredSeat = String(msg.seat || '');
    if (!VALID_SEATS.includes(desiredSeat)) return;
    if (msg.name) client.name = String(msg.name).slice(0, 24);
    if (typeof msg.hasGamepad === 'boolean') client.hasGamepad = msg.hasGamepad;

    if (desiredSeat === 'SPECTATOR') {
      for (const [s, cid] of Array.from(room.seats.entries())) {
        if (cid === client.id) room.seats.delete(s);
      }
      client.seat = 'SPECTATOR';
    } else {
      const currentOccupant = room.seats.get(desiredSeat);
      if (!currentOccupant || currentOccupant === client.id || !room.clients.has(currentOccupant)) {
        for (const [s, cid] of Array.from(room.seats.entries())) {
          if (cid === client.id) room.seats.delete(s);
        }
        room.seats.set(desiredSeat, client.id);
        client.seat = desiredSeat;
      } else {
        sendWs(client, { type: 'seat_busy', seat: desiredSeat });
        return;
      }
    }
    ensureRoomHost(room);
    broadcastRoom(room, serializeRoomState(room));
    return;
  }

  if (msg.type === 'request_seat_swap') {
    const targetSeat = String(msg.targetSeat || '');
    if (!VALID_SEATS.includes(targetSeat) || targetSeat === 'SPECTATOR') return;
    if (msg.name) client.name = String(msg.name).slice(0, 24);
    const targetClientId = room.seats.get(targetSeat);
    const targetClient = targetClientId ? room.clients.get(targetClientId) : null;
    if (!targetClient || targetClient.id === client.id) return;

    const requestId = 'SWP_' + crypto.randomBytes(4).toString('hex');
    if (!room.pendingSwaps) room.pendingSwaps = new Map();
    room.pendingSwaps.set(requestId, {
      requestId,
      fromClientId: client.id,
      fromName: client.name || '選手',
      fromSeat: client.seat,
      toClientId: targetClient.id,
      toSeat: targetSeat,
      createdAt: Date.now()
    });

    sendWs(targetClient, {
      type: 'seat_swap_request',
      requestId,
      fromClientId: client.id,
      fromName: client.name || '選手',
      fromSeat: client.seat,
      toSeat: targetSeat
    });
    sendWs(client, {
      type: 'seat_swap_pending',
      requestId,
      toName: targetClient.name || '選手',
      toSeat: targetSeat
    });
    return;
  }

  if (msg.type === 'respond_seat_swap') {
    const requestId = String(msg.requestId || '');
    const accept = !!msg.accept;
    if (!room.pendingSwaps || !room.pendingSwaps.has(requestId)) return;
    const req = room.pendingSwaps.get(requestId);
    room.pendingSwaps.delete(requestId);
    if (req.toClientId !== client.id) return;

    const fromClient = room.clients.get(req.fromClientId);
    if (!fromClient) return;

    if (accept) {
      const seatA = fromClient.seat;
      const seatB = client.seat;
      // 清除兩人原有席位再互換
      for (const [s, cid] of Array.from(room.seats.entries())) {
        if (cid === fromClient.id || cid === client.id) {
          room.seats.delete(s);
        }
      }
      if (seatB && seatB !== 'SPECTATOR') {
        room.seats.set(seatB, fromClient.id);
      }
      if (seatA && seatA !== 'SPECTATOR') {
        room.seats.set(seatA, client.id);
      }
      fromClient.seat = seatB || 'SPECTATOR';
      client.seat = seatA || 'SPECTATOR';
      ensureRoomHost(room);
      broadcastRoom(room, serializeRoomState(room));
      sendWs(fromClient, {
        type: 'seat_swap_result',
        accepted: true,
        byName: client.name || '選手',
        newSeat: fromClient.seat,
        message: `${client.name || '選手'} 已同意與您交換位置！`
      });
      sendWs(client, {
        type: 'seat_swap_result',
        accepted: true,
        byName: fromClient.name || '選手',
        newSeat: client.seat,
        message: `已與 ${fromClient.name || '選手'} 完成交換位置！`
      });
    } else {
      sendWs(fromClient, {
        type: 'seat_swap_result',
        accepted: false,
        byName: client.name || '選手',
        message: '抱歉，我想繼續這個位置'
      });
    }
    return;
  }

  if (msg.type === 'visibility_state') {
    client.tabHidden = !!msg.hidden;
    const prevHost = room.hostClientId;
    if (client.tabHidden && room.hostClientId === client.id) {
      ensureRoomHost(room);
      if (room.hostClientId && room.hostClientId !== prevHost) {
        const newHost = room.clients.get(room.hostClientId);
        broadcastRoom(room, serializeRoomState(room));
        broadcastRoom(room, {
          type: 'host_changed',
          hostClientId: room.hostClientId,
          hostName: newHost ? newHost.name : '選手',
          arenaId: normalizeArenaId(room.arenaId)
        });
      }
    }
    return;
  }

  if (msg.type === 'update_profile') {
    if (msg.name) client.name = String(msg.name).slice(0, 24);
    if (typeof msg.hasGamepad === 'boolean') client.hasGamepad = msg.hasGamepad;
    if (room.matchActive && room.mpMode === 'MP_TIMED_SHOOTING' && room.timedScores && room.timedScores.has(client.id)) {
      const cur = room.timedScores.get(client.id);
      cur.name = client.name || cur.name || '選手';
      broadcastTimedLiveRankings(room);
    }
    broadcastRoom(room, serializeRoomState(room));
    broadcastRoomListToAll();
    return;
  }

  if (msg.type === 'room_config') {
    if (room.hostClientId !== client.id) {
      sendWs(client, { type: 'room_error', reason: 'NOT_HOST', message: '只有房主可以變更房間設定！' });
      return;
    }
    if (room.matchActive) return;
    if (msg.roomName) room.roomName = String(msg.roomName).trim().slice(0, 28) || room.roomName;
    if (msg.subclass === 'F9A-A' || msg.subclass === 'F9A-B') room.subclass = msg.subclass;
    if (msg.arenaId && VALID_ARENA_IDS.has(String(msg.arenaId).trim())) {
      room.arenaId = normalizeArenaId(msg.arenaId);
    }
    if (msg.foulMode === 'DEDUCT_POINT' || msg.foulMode === 'PENALTY_SHOOTOUT') {
      room.foulMode = msg.foulMode;
    }
    if (typeof msg.aiFill === 'boolean') room.aiFill = msg.aiFill;
    if (msg.difficulty) room.difficulty = String(msg.difficulty);
    if (msg.mpMode && msg.mpMode !== room.mpMode) {
      room.mpMode = String(msg.mpMode);
      reassignRoomSeatsForMode(room);
    }
    broadcastRoom(room, serializeRoomState(room));
    broadcastRoomListToAll();
    return;
  }

  if (msg.type === 'timed_score_update') {
    if (room.mpMode !== 'MP_TIMED_SHOOTING') return;
    if (!room.timedScores) room.timedScores = new Map();
    const prevRec = room.timedScores.get(client.id);
    room.timedScores.set(client.id, {
      clientId: client.id,
      deviceId: client.deviceId || '',
      name: client.name || '選手',
      seat: client.seat || '',
      goals: Math.max(0, Number(msg.goals || 0)),
      fouls: Math.max(0, Number(msg.fouls || 0)),
      finished: prevRec ? !!prevRec.finished : false,
      updatedAt: Date.now()
    });
    // 即時廣播本房間前 10 名即時分數排行榜（120ms 節流防大量封包風暴）
    broadcastTimedLiveRankings(room, false);
    return;
  }

  if (msg.type === 'timed_score_submit') {
    if (room.mpMode !== 'MP_TIMED_SHOOTING') return;
    if (!room.timedScores) room.timedScores = new Map();
    room.timedScores.set(client.id, {
      clientId: client.id,
      deviceId: client.deviceId || '',
      name: client.name || '選手',
      seat: client.seat || '',
      goals: Math.max(0, Number(msg.goals || 0)),
      fouls: Math.max(0, Number(msg.fouls || 0)),
      finished: true,
      updatedAt: Date.now()
    });
    const rankings = buildTimedRankings(room);
    const activeSeatedIds = Array.from(room.clients.values())
      .filter(c => !c.closed && c.seat && c.seat !== 'SPECTATOR')
      .map(c => c.id);
    const allFinished = activeSeatedIds.every(cid => {
      const rec = room.timedScores.get(cid);
      return rec && rec.finished;
    });
    if (allFinished) {
      room.matchActive = false;
      clearTimedLiveTimer(room);
      if (room.matchHumanSeats) room.matchHumanSeats.clear();
      broadcastRoomListToAll();
    } else {
      // 仍有選手在比賽中：同步更新全房即時前 10 名
      broadcastTimedLiveRankings(room, true);
    }
    // 僅對已結束或全體完成時送出最終排名統計
    const packet = {
      type: 'timed_rankings',
      roomName: room.roomName || room.id,
      subclass: room.subclass,
      rankings,
      allFinished
    };
    if (allFinished) {
      broadcastRoom(room, packet);
    } else {
      for (const c of room.clients.values()) {
        const rec = room.timedScores.get(c.id);
        if (rec && rec.finished) {
          sendWs(c, packet);
        }
      }
    }
    return;
  }

  if (msg.type === 'end_match') {
    if (room.mpMode !== 'MP_TIMED_SHOOTING' && room.hostClientId !== client.id) {
      sendWs(client, { type: 'room_error', reason: 'NOT_HOST', message: '只有房主可以結束全場比賽；若您要中途離開，請選擇離開房間。' });
      return;
    }
    room.matchActive = false;
    clearTimedLiveTimer(room);
    if (room.matchHumanSeats) room.matchHumanSeats.clear();
    if (room.mpMode === 'MP_TIMED_SHOOTING') {
      if (!room.timedScores) room.timedScores = new Map();
      if (typeof msg.goals === 'number') {
        room.timedScores.set(client.id, {
          clientId: client.id,
          name: client.name || '選手',
          seat: client.seat || '',
          goals: Math.max(0, Number(msg.goals || 0)),
          fouls: Math.max(0, Number(msg.fouls || 0)),
          finished: true,
          updatedAt: Date.now()
        });
      }
      for (const e of room.timedScores.values()) {
        e.finished = true;
      }
      broadcastRoom(room, {
        type: 'timed_rankings',
        roomName: room.roomName || room.id,
        subclass: room.subclass,
        rankings: buildTimedRankings(room),
        allFinished: true,
        endedEarlyBy: client.name || '選手'
      });
      broadcastRoom(room, serializeRoomState(room));
      broadcastRoomListToAll();
      return;
    }
    if (room.mpMode === 'MP_1V1_DUEL' && msg.duelResult) {
      broadcastRoom(room, {
        type: 'duel_finished',
        byName: client.name || '選手',
        byClientId: client.id,
        duelResult: msg.duelResult
      });
      broadcastRoom(room, serializeRoomState(room));
      broadcastRoomListToAll();
      return;
    }
    broadcastRoom(room, {
      type: 'match_ended',
      byName: client.name || '選手',
      byClientId: client.id,
      summary: msg.summary || null
    });
    broadcastRoom(room, serializeRoomState(room));
    broadcastRoomListToAll();
    return;
  }

  if (msg.type === 'start_match') {
    ensureRoomHost(room);
    // 嚴格驗證：只有現任房主可以按下開始遊戲，禁止非房主開賽或搶奪房主權！
    if (room.hostClientId !== client.id) {
      sendWs(client, {
        type: 'room_error',
        reason: 'NOT_HOST',
        message: '只有房主可以按下「開始連線比賽」，請等待房主開賽！'
      });
      return;
    }
    if (room.matchActive) {
      sendWs(client, {
        type: 'room_error',
        reason: 'ALREADY_ACTIVE',
        message: '本房間比賽已經在進行中！'
      });
      return;
    }
    room.matchActive = true;
    if (msg.mpMode && msg.mpMode !== room.mpMode) {
      room.mpMode = String(msg.mpMode);
      reassignRoomSeatsForMode(room);
    }
    if (msg.subclass === 'F9A-A' || msg.subclass === 'F9A-B') room.subclass = msg.subclass;
    if (msg.arenaId && VALID_ARENA_IDS.has(String(msg.arenaId).trim())) {
      room.arenaId = normalizeArenaId(msg.arenaId);
    }
    if (msg.foulMode === 'DEDUCT_POINT' || msg.foulMode === 'PENALTY_SHOOTOUT') {
      room.foulMode = msg.foulMode;
    }
    if (typeof msg.aiFill === 'boolean') room.aiFill = msg.aiFill;
    if (msg.difficulty) room.difficulty = String(msg.difficulty);

    // 若為「多人 1 分鐘穿環競賽」，重置所有參賽選手的獨立球場計分表
    clearTimedLiveTimer(room);
    if (room.mpMode === 'MP_TIMED_SHOOTING') {
      room.timedScores = new Map();
      for (const c of room.clients.values()) {
        if (!c.closed && c.seat && c.seat !== 'SPECTATOR') {
          room.timedScores.set(c.id, {
            clientId: c.id,
            deviceId: c.deviceId || '',
            name: c.name || '選手',
            seat: c.seat,
            goals: 0,
            fouls: 0,
            finished: false,
            updatedAt: Date.now()
          });
        }
      }
    }

    // 快照本場開賽時的所有真人席位與名冊：比賽途中若有人斷線或離開，球機停駐原地且歸隊時精準還原原席位
    const nowD = new Date();
    const pad2 = n => String(n).padStart(2, '0');
    room.currentMatchId = `M${nowD.getFullYear()}${pad2(nowD.getMonth() + 1)}${pad2(nowD.getDate())}-${pad2(nowD.getHours())}${pad2(nowD.getMinutes())}${pad2(nowD.getSeconds())}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    room.matchHumanSeats = new Set();
    room.matchRoster = {};
    for (const [seat, cid] of room.seats.entries()) {
      const occ = room.clients.get(cid);
      if (occ && !occ.closed && seat !== 'SPECTATOR') {
        room.matchHumanSeats.add(seat);
        room.matchRoster[seat] = {
          seatId: seat,
          clientId: occ.id,
          deviceId: occ.deviceId || '',
          name: occ.name || seat,
          classCode: occ.classCode || '',
          className: occ.className || '',
          seatNo: occ.seatNo || '',
          teacherSheetUrl: occ.teacherSheetUrl || ''
        };
      }
    }

    const stateSnap = serializeRoomState(room);
    broadcastRoom(room, stateSnap);
    broadcastRoomListToAll();
    broadcastRoom(room, {
      type: 'match_start',
      matchId: room.currentMatchId,
      mpMode: room.mpMode,
      subclass: room.subclass,
      arenaId: normalizeArenaId(room.arenaId),
      foulMode: normalizeFoulMode(room.foulMode),
      aiFill: room.aiFill,
      difficulty: room.difficulty,
      hostClientId: room.hostClientId,
      matchHumanSeats: Array.from(room.matchHumanSeats),
      matchRoster: stateSnap.matchRoster,
      seats: stateSnap.seats
    });
    if (room.mpMode === 'MP_TIMED_SHOOTING') {
      broadcastTimedLiveRankings(room, true);
    }
    return;
  }

  if (msg.type === 'pilot_input') {
    // Forward pilot stick input & local drone state to all peers in room (especially host)
    broadcastRoom(room, {
      type: 'pilot_input',
      clientId: client.id,
      seat: client.seat,
      controls: msg.controls,
      droneState: msg.droneState,
      turtleReq: !!msg.turtleReq,
      t: msg.t
    }, client.id);
    return;
  }

  if (msg.type === 'world_state') {
    // 僅接受現任房主廣播的權威賽況，絕不允許非房主封包篡奪 hostClientId 導致時間凍結！
    if (room.hostClientId !== client.id) return;
    broadcastRoom(room, {
      type: 'world_state',
      hostClientId: client.id,
      state: msg.state
    }, client.id);
    return;
  }

  if (msg.type === 'match_event') {
    const evKind = msg.event && msg.event.kind;
    if (evKind === 'RESTART_COUNTDOWN' && room.hostClientId !== client.id) {
      sendWs(client, { type: 'room_error', reason: 'NOT_HOST', message: '只有房主可以重新倒數開賽！' });
      return;
    }
    broadcastRoom(room, {
      type: 'match_event',
      from: client.id,
      event: msg.event
    }, client.id);
    // 正規賽時間終了由房主送出結算時，伺服器同步將房間恢復為「等待中」狀態以便再來一局
    if (evKind === 'MATCH_SUMMARY' && room.hostClientId === client.id) {
      room.matchActive = false;
      clearTimedLiveTimer(room);
      if (room.matchHumanSeats) room.matchHumanSeats.clear();
      broadcastRoom(room, serializeRoomState(room));
      broadcastRoomListToAll();
    }
    return;
  }
}

function setupWebSocketUpgrade(server) {
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const acceptKey = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );
    socket.setNoDelay(true);

    const client = {
      id: 'P_' + crypto.randomBytes(4).toString('hex'),
      deviceId: null,
      name: '選手',
      roomId: null,
      seat: null,
      hasGamepad: false,
      ready: true,
      tabHidden: false,
      closed: false,
      lastActivityAt: Date.now(),
      socket
    };
    allClients.add(client);
    // 連線瞬間主動推送目前所有線上房間列表與系統設定給大廳瀏覽者
    sendWs(client, { type: 'room_list', rooms: serializeRoomList() });
    if (typeof getPublicSystemSettings === 'function') {
      sendWs(client, { type: 'system_settings', settings: getPublicSystemSettings() });
    }

    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      client.lastActivityAt = Date.now();
      // 公開雲端防護：限制單一連線緩衝區與單一封包最大 64KB，防止惡意超大封包耗盡記憶體 (DoS)
      if (buffer.length + chunk.length > 65536) {
        client.closed = true;
        allClients.delete(client);
        removeClientFromRoom(client);
        try { socket.destroy(); } catch (_) {}
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const firstByte = buffer[0];
        const opcode = firstByte & 0x0f;
        const secondByte = buffer[1];
        const isMasked = (secondByte & 0x80) !== 0;
        let payloadLen = secondByte & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (payloadLen > 65536) {
          client.closed = true;
          allClients.delete(client);
          removeClientFromRoom(client);
          try { socket.destroy(); } catch (_) {}
          return;
        }

        const maskLen = isMasked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;

        let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (isMasked) {
          const mask = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ mask[i % 4];
          }
          payload = unmasked;
        }

        buffer = buffer.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x08) {
          // Close frame
          client.closed = true;
          allClients.delete(client);
          removeClientFromRoom(client);
          socket.end();
          return;
        } else if (opcode === 0x09) {
          // Ping -> Pong
          const pong = Buffer.from([0x8a, 0x00]);
          try { socket.write(pong); } catch (_) {}
        } else if (opcode === 0x0a) {
          // Pong frame from client -> mark alive
          client.lastActivityAt = Date.now();
        } else if (opcode === 0x01) {
          // Text frame
          try {
            const parsed = JSON.parse(payload.toString('utf8'));
            handleWsMessage(client, parsed);
          } catch (_) {}
        } else if (opcode === 0x02) {
          // Binary frame (v0.12 高效省流二進位座標轉發)
          try {
            handleWsBinaryMessage(client, payload);
          } catch (_) {}
        }
      }
    });

    const handleDisconnect = () => {
      if (client.closed) return;
      client.closed = true;
      allClients.delete(client);
      removeClientFromRoom(client);
      try { if (!socket.destroyed) socket.destroy(); } catch (_) {}
    };

    socket.on('end', handleDisconnect);
    socket.on('close', handleDisconnect);
    socket.on('error', handleDisconnect);
  });

  // 伺服器端幽靈連線清道夫 (每 3 秒檢查一次：送出 WebSocket Ping 並踢除 12 秒無回應的斷線幽靈)
  setInterval(() => {
    const now = Date.now();
    const pingFrame = Buffer.from([0x89, 0x00]);
    for (const c of Array.from(allClients)) {
      if (c.closed || !c.socket || c.socket.destroyed || (now - (c.lastActivityAt || 0)) > 12000) {
        c.closed = true;
        allClients.delete(c);
        removeClientFromRoom(c);
        try { c.socket && c.socket.destroy(); } catch (_) {}
      } else {
        try { c.socket.write(pingFrame); } catch (_) {
          c.closed = true;
          allClients.delete(c);
          removeClientFromRoom(c);
        }
      }
    }
  }, 3000);
}

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.gltf']);
const STATIC_CACHE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB safety cap per cached file
const staticFileCache = new Map(); // filePath -> { mtimeMs, size, etag, raw, gzip }

/**************************************************************************
 * 👩‍🏫 多老師 Google 試算表成績轉傳 + 電腦教室離線 Excel (CSV) 自動備份引擎
 * - 嚴格白名單：僅允許轉傳至 https://script.google.com/macros/s/.../exec（防 SSRF）
 * - 個人模式最佳成績：同一學生同一模式僅保留 1 筆最佳成績（自動覆寫破紀錄者）
 * - 多人競賽紀錄：依場次編號 + 席位去重，記錄攻擊手得分/犯規與防守員成功防守/犯規
 **************************************************************************/
const IS_CLOUD_PRODUCTION = (process.env.NODE_ENV === 'production');
const TEACHER_CONFIG_FILE = path.join(__dirname, 'teacher_config.json');
const TEACHER_CODES_FILE = path.join(__dirname, 'teacher_codes.json');
const LOCAL_SCORES_DIR = path.resolve(__dirname, '..', '成績紀錄');
const LOCAL_PERSONAL_CSV = path.join(LOCAL_SCORES_DIR, '個人模式最佳成績.csv');
const LOCAL_MULTI_CSV = path.join(LOCAL_SCORES_DIR, '多人競賽紀錄.csv');

// Kahoot 式 4 碼班級短代碼對照表 (同時支援 Render 環境變數 TEACHER_CODES_JSON 永久代碼 + 教室區網硬碟保存)
const shortClassCodes = new Map(); // code (UPPER) -> { code, label, sheetUrl, createdAt, permanent }

function loadShortClassCodes() {
  // 1. 先載入 Render 環境變數永久班級代碼（格式：{"1018":{"label":"廖老師101","url":"https://..."}}）
  if (process.env.TEACHER_CODES_JSON) {
    try {
      const envObj = JSON.parse(process.env.TEACHER_CODES_JSON);
      if (envObj && typeof envObj === 'object') {
        for (const [rawCode, entry] of Object.entries(envObj)) {
          const code = String(rawCode || '').trim().toUpperCase();
          const url = entry && (entry.url || entry.sheetUrl);
          if (/^[A-Z0-9]{4,8}$/.test(code) && isValidGoogleAppsScriptUrl(url)) {
            shortClassCodes.set(code, {
              code,
              label: String(entry.label || code).trim().slice(0, 40),
              sheetUrl: String(url).trim(),
              createdAt: Date.now(),
              permanent: true
            });
          }
        }
      }
    } catch (_) {}
  }
  // 2. 教室區網模式：載入本機保存的短代碼清單
  if (!IS_CLOUD_PRODUCTION) {
    try {
      if (fs.existsSync(TEACHER_CODES_FILE)) {
        const saved = JSON.parse(fs.readFileSync(TEACHER_CODES_FILE, 'utf8'));
        if (saved && typeof saved === 'object') {
          for (const [rawCode, entry] of Object.entries(saved)) {
            const code = String(rawCode || '').trim().toUpperCase();
            if (!shortClassCodes.has(code) && /^[A-Z0-9]{4,8}$/.test(code) && entry && isValidGoogleAppsScriptUrl(entry.sheetUrl)) {
              shortClassCodes.set(code, {
                code,
                label: String(entry.label || '').trim().slice(0, 40),
                sheetUrl: String(entry.sheetUrl).trim(),
                createdAt: Number(entry.createdAt || Date.now()),
                permanent: false
              });
            }
          }
        }
      }
    } catch (_) {}
  }
}

function saveShortClassCodesToDisk() {
  if (IS_CLOUD_PRODUCTION) return;
  try {
    const out = {};
    for (const [k, v] of shortClassCodes.entries()) {
      if (!v.permanent) out[k] = { label: v.label, sheetUrl: v.sheetUrl, createdAt: v.createdAt };
    }
    fs.writeFileSync(TEACHER_CODES_FILE, JSON.stringify(out, null, 2), 'utf8');
  } catch (_) {}
}

function registerShortClassCode({ label, sheetUrl, customCode }) {
  const cleanUrl = String(sheetUrl || '').trim();
  const cleanLabel = String(label || '').trim().slice(0, 40);
  if (!isValidGoogleAppsScriptUrl(cleanUrl)) {
    return { ok: false, error: '網址格式不正確，需為有效的 Google Apps Script /exec 網址' };
  }

  let code = '';
  if (customCode && String(customCode).trim()) {
    const reqCode = String(customCode).trim().toUpperCase();
    if (!/^[A-Z0-9]{4,6}$/.test(reqCode)) {
      return { ok: false, error: '自訂代碼需為 4～6 碼英文或數字（例如 1018 或 601A）' };
    }
    const existing = shortClassCodes.get(reqCode);
    if (existing && existing.permanent && existing.sheetUrl !== cleanUrl) {
      return { ok: false, error: `代碼 ${reqCode} 為系統保留代碼，請換一組代碼` };
    }
    code = reqCode;
  } else {
    // 若同老師同班級已註冊過短代碼，直接回傳同一組保持穩定
    for (const [k, v] of shortClassCodes.entries()) {
      if (v.sheetUrl === cleanUrl && v.label === cleanLabel) {
        return { ok: true, code: k, label: v.label, permanent: !!v.permanent };
      }
    }
    for (let tries = 0; tries < 40; tries++) {
      const candidate = String(1000 + crypto.randomInt(9000));
      if (!shortClassCodes.has(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) code = String(1000 + crypto.randomInt(9000));
  }

  // 安全上限：最多保存 500 組非永久短代碼，避免公開雲端記憶體濫用
  if (shortClassCodes.size >= 500) {
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [k, v] of shortClassCodes.entries()) {
      if (!v.permanent && (v.createdAt || 0) < oldestTime) {
        oldestTime = v.createdAt || 0;
        oldestKey = k;
      }
    }
    if (oldestKey) shortClassCodes.delete(oldestKey);
  }

  shortClassCodes.set(code, {
    code,
    label: cleanLabel,
    sheetUrl: cleanUrl,
    createdAt: Date.now(),
    permanent: false
  });
  saveShortClassCodesToDisk();
  return { ok: true, code, label: cleanLabel, permanent: false };
}

function isValidGoogleAppsScriptUrl(urlStr) {
  if (typeof urlStr !== 'string') return false;
  const trimmed = urlStr.trim();
  if (trimmed.includes('..')) return false;
  // 同時支援個人 Gmail (/macros/s/...) 與學校 Google 教育帳號 (/a/macros/<學校網域>/s/...)
  return /^https:\/\/script\.google\.com\/(a\/macros\/[A-Za-z0-9.-]+\/|macros\/)s\/[A-Za-z0-9_-]{10,}\/exec(\?.*)?$/i.test(trimmed);
}
loadShortClassCodes();

function loadLanTeacherConfig() {
  if (IS_CLOUD_PRODUCTION) return { label: '', sheetUrl: '' };
  try {
    if (fs.existsSync(TEACHER_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TEACHER_CONFIG_FILE, 'utf8'));
      return {
        label: String(parsed.label || '').trim().slice(0, 40),
        sheetUrl: isValidGoogleAppsScriptUrl(parsed.sheetUrl) ? parsed.sheetUrl.trim() : ''
      };
    }
  } catch (_) {}
  return { label: '', sheetUrl: '' };
}

function saveLanTeacherConfig(cfg) {
  if (IS_CLOUD_PRODUCTION) return false;
  const clean = {
    label: String(cfg.label || '').trim().slice(0, 40),
    sheetUrl: isValidGoogleAppsScriptUrl(cfg.sheetUrl) ? cfg.sheetUrl.trim() : '',
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(TEACHER_CONFIG_FILE, JSON.stringify(clean, null, 2), 'utf8');
  return true;
}

function csvEscapeCell(val) {
  const s = String(val === undefined || val === null ? '' : val);
  if (/[",\r\n]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function formatNowTaipei() {
  try {
    return new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });
  } catch (_) {
    return new Date().toISOString();
  }
}

function upsertLocalPersonalBestCsv(data) {
  if (IS_CLOUD_PRODUCTION) return;
  try {
    fs.mkdirSync(LOCAL_SCORES_DIR, { recursive: true });
    const header = [
      '最後更新時間', '班級', '序號', '班級座號姓名', '模式/關卡',
      '最佳星等', '最佳成績', '最佳耗時(秒)', '練習次數',
      '飛控模式', '球機規格', '裝置', '系統鍵'
    ];
    let rows = [];
    if (fs.existsSync(LOCAL_PERSONAL_CSV)) {
      const raw = fs.readFileSync(LOCAL_PERSONAL_CSV, 'utf8').replace(/^\uFEFF/, '');
      const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
      for (let i = 1; i < lines.length; i++) {
        rows.push(parseCsvLine(lines[i]));
      }
    }

    const className = String(data.className || '未填班級').trim();
    const seatNo = String(data.seatNo || '').trim();
    const studentName = String(data.studentName || '匿名選手').trim();
    const modeKey = String(data.modeKey || data.modeTitle || 'UNKNOWN').trim();
    const modeTitle = String(data.modeTitle || modeKey).trim();
    const key = [className, seatNo, studentName, modeKey].join('|');

    const newStars = Math.max(0, Math.min(3, Number(data.stars || 0)));
    const starStr = '★'.repeat(newStars) || '0★';
    const scoreVal = Number(data.scoreVal || 0);
    const scoreDisplay = String(data.scoreDisplay || (data.metricType === 'GOALS' ? `${scoreVal} 球` : '完賽'));
    const elapsedSec = Number(Number(data.elapsedSec || 0).toFixed(1));
    const nowStr = formatNowTaipei();

    const idx = rows.findIndex(r => r[12] === key);
    if (idx === -1) {
      rows.push([
        nowStr, className, seatNo, studentName, modeTitle,
        starStr, scoreDisplay, String(elapsedSec), '1',
        String(data.stabMode || ''), String(data.subclass || ''), String(data.device || ''), key
      ]);
    } else {
      const old = rows[idx];
      const oldStars = (String(old[5] || '').match(/★/g) || []).length;
      const oldScoreNum = parseFloat(String(old[6] || '0').replace(/[^\d.]/g, '')) || 0;
      const oldSec = parseFloat(old[7]) || 9999;
      const oldAttempts = parseInt(old[8], 10) || 1;
      let isBetter = false;
      if (newStars !== oldStars) {
        isBetter = newStars > oldStars;
      } else if (data.metricType === 'GOALS') {
        isBetter = (scoreVal > oldScoreNum) || (scoreVal === oldScoreNum && elapsedSec < oldSec);
      } else {
        isBetter = elapsedSec < oldSec;
      }
      if (isBetter) {
        rows[idx] = [
          nowStr, className, seatNo, studentName, modeTitle,
          starStr, scoreDisplay, String(elapsedSec), String(oldAttempts + 1),
          String(data.stabMode || ''), String(data.subclass || ''), String(data.device || ''), key
        ];
      } else {
        old[8] = String(oldAttempts + 1);
      }
    }

    const csvOut = '\uFEFF' + [header, ...rows].map(r => r.map(csvEscapeCell).join(',')).join('\r\n') + '\r\n';
    fs.writeFileSync(LOCAL_PERSONAL_CSV, csvOut, 'utf8');
  } catch (err) {
    console.warn('[ScoreCSV] Personal CSV write warning:', err.message);
  }
}

function appendLocalMultiplayerCsv(data) {
  if (IS_CLOUD_PRODUCTION) return;
  try {
    fs.mkdirSync(LOCAL_SCORES_DIR, { recursive: true });
    const header = [
      '比賽時間', '場次編號', '房間名稱', '比賽模式', '球機規格',
      '班級', '序號', '班級座號姓名', '隊伍', '擔任角色',
      '攻擊手得分', '攻擊手犯規次數', '防守員成功防守次數', '防守員犯規次數',
      '紅隊總分', '藍隊總分', '勝負結果', '去重鍵'
    ];
    let rows = [];
    const existingKeys = new Set();
    if (fs.existsSync(LOCAL_MULTI_CSV)) {
      const raw = fs.readFileSync(LOCAL_MULTI_CSV, 'utf8').replace(/^\uFEFF/, '');
      const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
      for (let i = 1; i < lines.length; i++) {
        const parsed = parseCsvLine(lines[i]);
        rows.push(parsed);
        if (parsed[17]) existingKeys.add(parsed[17]);
      }
    }

    const matchId = String(data.matchId || ('M_' + Date.now())).trim();
    const roomName = String(data.roomName || '多人房間').trim();
    const mpModeLabel = String(data.mpModeLabel || data.mpMode || '3v3 正式賽').trim();
    const subclass = String(data.subclass || '20cm').trim();
    const redTotal = Number(data.redScore || 0);
    const blueTotal = Number(data.blueScore || 0);
    const nowStr = formatNowTaipei();
    const players = Array.isArray(data.players) ? data.players : [];

    let added = 0;
    players.forEach(p => {
      const dedupKey = `${matchId}|${String(p.seatId || p.studentName || '')}`;
      if (existingKeys.has(dedupKey)) return;
      existingKeys.add(dedupKey);
      rows.push([
        nowStr,
        matchId,
        roomName,
        mpModeLabel,
        subclass,
        String(p.className || '未填班級'),
        String(p.seatNo || ''),
        String(p.studentName || '選手'),
        String(p.teamLabel || ''),
        String(p.roleLabel || ''),
        p.isStriker ? String(Number(p.goals || 0)) : '-',
        p.isStriker ? String(Number(p.offenseFouls || 0)) : '-',
        p.isDefender ? String(Number(p.successfulDefenses || 0)) : '-',
        p.isDefender ? String(Number(p.defenseFouls || 0)) : '-',
        String(redTotal),
        String(blueTotal),
        String(p.resultLabel || ''),
        dedupKey
      ]);
      added++;
    });

    if (added > 0 || !fs.existsSync(LOCAL_MULTI_CSV)) {
      const csvOut = '\uFEFF' + [header, ...rows].map(r => r.map(csvEscapeCell).join(',')).join('\r\n') + '\r\n';
      fs.writeFileSync(LOCAL_MULTI_CSV, csvOut, 'utf8');
    }
  } catch (err) {
    console.warn('[ScoreCSV] Multiplayer CSV write warning:', err.message);
  }
}

async function forwardToGoogleAppsScript(targetUrl, payload) {
  if (!isValidGoogleAppsScriptUrl(targetUrl)) {
    return { ok: false, skipped: true, reason: 'INVALID_URL' };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const resp = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(timer);
    return { ok: resp.ok, status: resp.status };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        try { req.destroy(); } catch (_) {}
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

const APP_VERSION = 'v0.15';
const MASTER_DB_CONFIG_FILE = path.join(__dirname, 'master_db_config.json');
const LOCAL_SYSTEM_SETTINGS_FILE = path.join(__dirname, 'local_system_settings.json');
const LOCAL_CLOUD_DB_DIR = path.resolve(__dirname, '..', '雲端資料庫備份');
const LOCAL_CLOUD_DB_FILE = path.join(LOCAL_CLOUD_DB_DIR, 'cloud_db.json');

// =========================================================================
// 🛡️ 系統管理與公告控制引擎（網路版唯一 SUPER_ADMIN_EMAIL / 本機版自動辨識主機）
// =========================================================================
function getSuperAdminEmail() {
  const raw = String(process.env.SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
  if (!raw) return '';
  // 嚴格僅允許單一最高管理員信箱
  return raw.split(/[,;\s]+/)[0] || '';
}

function isLocalhostRequest(req) {
  if (IS_CLOUD_PRODUCTION) return false;
  if (!req || !req.socket) return false;
  if (req.headers && req.headers['x-forwarded-for']) return false;
  const addr = String(req.socket.remoteAddress || '').trim().toLowerCase();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function buildDefaultSystemSettings() {
  const mCfg = loadMasterCloudConfig();
  const envInvite = String(mCfg.teacherInviteCode || '').trim();
  return {
    allowTeacherRegister: true,
    teacherInviteRequired: !!envInvite,
    teacherInviteCode: envInvite,
    allowMultiplayer: true,
    allowVR: true,
    allowLeaderboard: true,
    allowedSingleModes: {
      match3v3: true,
      campaign: true,
      exam: true,
      striker: true,
      defender: true
    },
    announcement: {
      enabled: false,
      title: '',
      content: '',
      updatedAt: '',
      author: ''
    },
    changelogOverride: {
      enabled: false,
      dateLabel: '',
      summary: ''
    },
    updatedAt: ''
  };
}

function sanitizeSystemSettings(raw, prev = null) {
  const base = prev ? JSON.parse(JSON.stringify(prev)) : buildDefaultSystemSettings();
  const src = (raw && typeof raw === 'object') ? raw : {};
  const boolVal = (v, fb) => (typeof v === 'boolean' ? v : fb);
  const next = {
    allowTeacherRegister: boolVal(src.allowTeacherRegister, base.allowTeacherRegister),
    teacherInviteRequired: boolVal(src.teacherInviteRequired, base.teacherInviteRequired),
    teacherInviteCode: (typeof src.teacherInviteCode === 'string')
      ? src.teacherInviteCode.trim().slice(0, 32)
      : base.teacherInviteCode,
    allowMultiplayer: boolVal(src.allowMultiplayer, base.allowMultiplayer),
    allowVR: boolVal(src.allowVR, base.allowVR),
    allowLeaderboard: boolVal(src.allowLeaderboard, base.allowLeaderboard),
    allowedSingleModes: {
      match3v3: boolVal(src.allowedSingleModes && src.allowedSingleModes.match3v3, base.allowedSingleModes.match3v3),
      campaign: boolVal(src.allowedSingleModes && src.allowedSingleModes.campaign, base.allowedSingleModes.campaign),
      exam: boolVal(src.allowedSingleModes && src.allowedSingleModes.exam, base.allowedSingleModes.exam),
      striker: boolVal(src.allowedSingleModes && src.allowedSingleModes.striker, base.allowedSingleModes.striker),
      defender: boolVal(src.allowedSingleModes && src.allowedSingleModes.defender, base.allowedSingleModes.defender)
    },
    announcement: {
      enabled: boolVal(src.announcement && src.announcement.enabled, base.announcement.enabled),
      title: (src.announcement && typeof src.announcement.title === 'string')
        ? src.announcement.title.trim().slice(0, 60)
        : base.announcement.title,
      content: (src.announcement && typeof src.announcement.content === 'string')
        ? src.announcement.content.trim().slice(0, 600)
        : base.announcement.content,
      updatedAt: (src.announcement && typeof src.announcement.updatedAt === 'string')
        ? src.announcement.updatedAt.slice(0, 32)
        : base.announcement.updatedAt,
      author: (src.announcement && typeof src.announcement.author === 'string')
        ? src.announcement.author.trim().slice(0, 24)
        : base.announcement.author
    },
    changelogOverride: {
      enabled: boolVal(src.changelogOverride && src.changelogOverride.enabled, base.changelogOverride.enabled),
      dateLabel: (src.changelogOverride && typeof src.changelogOverride.dateLabel === 'string')
        ? src.changelogOverride.dateLabel.trim().slice(0, 16)
        : base.changelogOverride.dateLabel,
      summary: (src.changelogOverride && typeof src.changelogOverride.summary === 'string')
        ? src.changelogOverride.summary.trim().slice(0, 500)
        : base.changelogOverride.summary
    },
    updatedAt: (typeof src.updatedAt === 'string' && src.updatedAt) ? src.updatedAt.slice(0, 32) : base.updatedAt
  };
  return next;
}

let systemSettingsCache = null;
let systemSettingsLoadedAt = 0;
let systemSettingsCloudPersisted = false;

function loadLocalSystemSettingsFile() {
  try {
    if (fs.existsSync(LOCAL_SYSTEM_SETTINGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LOCAL_SYSTEM_SETTINGS_FILE, 'utf8'));
      return sanitizeSystemSettings(parsed);
    }
  } catch (_) {}
  return null;
}

function saveLocalSystemSettingsFile(settings) {
  try {
    fs.writeFileSync(LOCAL_SYSTEM_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.warn('[AdminSettings] Local file save warning:', err.message);
    return false;
  }
}

async function ensureSystemSettingsLoaded(forceRefresh = false) {
  const now = Date.now();
  if (systemSettingsCache && !forceRefresh && (now - systemSettingsLoadedAt < 60000)) {
    return systemSettingsCache;
  }
  if (!IS_CLOUD_PRODUCTION) {
    const localData = loadLocalSystemSettingsFile();
    systemSettingsCache = localData || buildDefaultSystemSettings();
    systemSettingsLoadedAt = now;
    systemSettingsCloudPersisted = true;
    return systemSettingsCache;
  }
  const mCfg = loadMasterCloudConfig();
  if (mCfg.url && mCfg.secret) {
    try {
      const res = await callMasterCloudDb('get_system_settings', {});
      if (res && res.ok && res.settings) {
        systemSettingsCache = sanitizeSystemSettings(res.settings);
        systemSettingsLoadedAt = now;
        systemSettingsCloudPersisted = true;
        return systemSettingsCache;
      }
    } catch (_) {}
  }
  if (!systemSettingsCache) {
    systemSettingsCache = buildDefaultSystemSettings();
  }
  systemSettingsLoadedAt = now;
  return systemSettingsCache;
}

async function persistSystemSettings(newSettings) {
  const merged = sanitizeSystemSettings(newSettings, systemSettingsCache);
  merged.updatedAt = formatNowTaipei();
  systemSettingsCache = merged;
  systemSettingsLoadedAt = Date.now();

  if (!IS_CLOUD_PRODUCTION) {
    const ok = saveLocalSystemSettingsFile(merged);
    systemSettingsCloudPersisted = ok;
    broadcastSystemSettingsToAll();
    return { ok: true, persisted: ok, storage: 'LOCAL_FILE', settings: merged };
  }

  const mCfg = loadMasterCloudConfig();
  let cloudSaved = false;
  let cloudNote = '';
  if (mCfg.url && mCfg.secret) {
    try {
      const r = await callMasterCloudDb('save_system_settings', { settings: merged });
      if (r && r.ok) {
        cloudSaved = true;
      } else {
        cloudNote = (r && r.error) ? String(r.error) : 'Apps Script 尚未更新 SystemSettings 支援';
      }
    } catch (e) {
      cloudNote = e.message;
    }
  }
  systemSettingsCloudPersisted = cloudSaved;
  broadcastSystemSettingsToAll();
  return {
    ok: true,
    persisted: cloudSaved,
    storage: cloudSaved ? 'GOOGLE_CLOUD' : 'MEMORY_ONLY',
    cloudNote,
    settings: merged
  };
}

function getPublicSystemSettings() {
  const s = systemSettingsCache || buildDefaultSystemSettings();
  const hasInviteCode = !!(s.teacherInviteRequired && String(s.teacherInviteCode || '').trim().length > 0);
  return {
    allowTeacherRegister: !!s.allowTeacherRegister,
    teacherInviteRequired: hasInviteCode,
    allowMultiplayer: !!s.allowMultiplayer,
    allowVR: !!s.allowVR,
    allowLeaderboard: !!s.allowLeaderboard,
    allowedSingleModes: { ...s.allowedSingleModes },
    announcement: { ...s.announcement },
    changelogOverride: { ...s.changelogOverride },
    updatedAt: s.updatedAt || ''
  };
}

function verifyAdminAccess(req) {
  if (!IS_CLOUD_PRODUCTION) {
    if (isLocalhostRequest(req)) {
      return { ok: true, mode: 'LOCAL_HOST', roleLabel: '教室主機老師' };
    }
    return { ok: false, status: 403, error: '本機系統設定僅限啟動伺服器的老師電腦操作！' };
  }
  const superAdminEmail = getSuperAdminEmail();
  if (!superAdminEmail) {
    return { ok: false, status: 403, error: '尚未於 Render 設定 SUPER_ADMIN_EMAIL 環境變數。' };
  }
  const auth = verifyTeacherToken(req);
  if (!auth || !auth.email) {
    return { ok: false, status: 401, error: '請先以系統管理員帳號登入老師後台！' };
  }
  if (String(auth.email).trim().toLowerCase() !== superAdminEmail) {
    return { ok: false, status: 403, error: '權限不足：僅限唯一系統管理員存取！' };
  }
  return { ok: true, mode: 'CLOUD_SUPER_ADMIN', roleLabel: '最高系統管理員', email: auth.email };
}

function isTeacherSuperAdmin(email) {
  if (!IS_CLOUD_PRODUCTION) return false;
  const superAdminEmail = getSuperAdminEmail();
  if (!superAdminEmail || !email) return false;
  return String(email).trim().toLowerCase() === superAdminEmail;
}

/**************************************************************************
 * ☁️ v0.05 多老師帳號後台 ＋ 學生雲端存檔 ＋ Google 帳號綁定一鍵登入引擎
 * - 若設定了 MASTER_CLOUD_DB_URL + MASTER_CLOUD_DB_SECRET (Render 環境變數或教室
 *   master_db_config.json)，即自動連線管理者 Google 雲端硬碟總管試算表
 * - 若設定了 GOOGLE_CLIENT_ID (Render 環境變數或本機 master_db_config.json)，
 *   即啟用學生「首次 4 碼登入 ➔ 綁定 Google 帳號（自動寄出登入碼備份信）➔ 下次一鍵登入」
 **************************************************************************/
function loadMasterCloudConfig() {
  const envUrl = String(process.env.MASTER_CLOUD_DB_URL || '').trim();
  const envSecret = String(process.env.MASTER_CLOUD_DB_SECRET || '').trim();
  const envGoogleClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  let localCfg = null;
  if (!IS_CLOUD_PRODUCTION) {
    try {
      if (fs.existsSync(MASTER_DB_CONFIG_FILE)) {
        localCfg = JSON.parse(fs.readFileSync(MASTER_DB_CONFIG_FILE, 'utf8'));
      }
    } catch (_) {}
  }
  const googleClientId = envGoogleClientId || String((localCfg && localCfg.googleClientId) || '').trim();
  const teacherInviteCode = String(process.env.TEACHER_INVITE_CODE || (localCfg && localCfg.teacherInviteCode) || '').trim();
  if (isValidGoogleAppsScriptUrl(envUrl) && envSecret) {
    return { url: envUrl, secret: envSecret, googleClientId, teacherInviteCode, source: 'ENV' };
  }
  if (localCfg && isValidGoogleAppsScriptUrl(localCfg.url) && String(localCfg.secret || '').trim()) {
    return { url: localCfg.url.trim(), secret: String(localCfg.secret).trim(), googleClientId, teacherInviteCode, source: 'LOCAL_FILE' };
  }
  return { url: '', secret: '', googleClientId, teacherInviteCode, source: 'NONE' };
}

function isAllowedTeacherGoogleEmail(email) {
  const s = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return false;
  // 限用 Google 帳號（@gmail.com / @googlemail.com 或台灣各校 Google Workspace 教育帳號 *.edu.tw）
  return /@(gmail\.com|googlemail\.com)$|\.edu\.tw$/i.test(s);
}

async function verifyGoogleIdToken(idToken) {
  const cfg = loadMasterCloudConfig();
  const clientId = cfg.googleClientId;
  if (!clientId) {
    return { ok: false, error: '尚未設定 GOOGLE_CLIENT_ID，暫無法使用 Google 帳號登入。' };
  }
  const rawToken = String(idToken || '').trim();
  if (!rawToken || rawToken.length < 40) {
    return { ok: false, error: 'Google 登入憑證無效，請重新點擊 Google 登入！' };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const resp = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(rawToken)}`, {
      method: 'GET',
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!resp.ok) {
      return { ok: false, error: 'Google 身分驗證失敗或已過期，請重新登入！' };
    }
    const info = await resp.json();
    const aud = String(info.aud || '');
    const iss = String(info.iss || '');
    const emailVerified = (info.email_verified === true || String(info.email_verified) === 'true');
    const expMs = Number(info.exp || 0) * 1000;
    const sub = String(info.sub || '').trim();
    const email = String(info.email || '').trim().toLowerCase();
    if (aud !== clientId) {
      return { ok: false, error: 'Google 應用程式識別碼不符，驗證失敗！' };
    }
    if (iss !== 'https://accounts.google.com' && iss !== 'accounts.google.com') {
      return { ok: false, error: 'Google 簽發來源不符！' };
    }
    if (!emailVerified || !email || !sub) {
      return { ok: false, error: '此 Google 帳號信箱尚未通過驗證！' };
    }
    if (expMs && Date.now() > expMs + 30000) {
      return { ok: false, error: 'Google 登入憑證已過期，請重新操作！' };
    }
    return { ok: true, sub, email, name: String(info.name || '').trim().slice(0, 40) };
  } catch (err) {
    return { ok: false, error: `無法連線 Google 驗證伺服器：${err.message}` };
  }
}

const SESSION_HMAC_KEY = (process.env.MASTER_CLOUD_DB_SECRET || process.env.SESSION_SECRET || crypto.createHash('sha256').update(__dirname + '|FAI_F9A_V002').digest('hex'));

function hashTeacherPassword(password, salt) {
  return crypto.scryptSync(String(password || ''), String(salt || ''), 32).toString('hex');
}

function signTeacherToken(payload) {
  const data = {
    teacherId: payload.teacherId,
    email: payload.email,
    displayName: payload.displayName,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000
  };
  const b64 = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_HMAC_KEY).update(b64).digest('base64url');
  return `${b64}.${sig}`;
}

function verifyTeacherToken(req) {
  const auth = String(req.headers['authorization'] || '');
  const m = auth.match(/^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/);
  if (!m) return null;
  const [b64, sig] = m[1].split('.');
  const expected = crypto.createHmac('sha256', SESSION_HMAC_KEY).update(b64).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (!parsed || !parsed.teacherId || (parsed.exp && Date.now() > parsed.exp)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function loadLocalCloudDb() {
  const empty = { teachers: [], classes: [], students: [], personalBest: [], multiplayerMatches: [] };
  try {
    if (fs.existsSync(LOCAL_CLOUD_DB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LOCAL_CLOUD_DB_FILE, 'utf8'));
      return {
        teachers: Array.isArray(parsed.teachers) ? parsed.teachers : [],
        classes: Array.isArray(parsed.classes) ? parsed.classes : [],
        students: Array.isArray(parsed.students) ? parsed.students : [],
        personalBest: Array.isArray(parsed.personalBest) ? parsed.personalBest : [],
        multiplayerMatches: Array.isArray(parsed.multiplayerMatches) ? parsed.multiplayerMatches : []
      };
    }
  } catch (_) {}
  return empty;
}

function saveLocalCloudDb(db) {
  try {
    fs.mkdirSync(LOCAL_CLOUD_DB_DIR, { recursive: true });
    fs.writeFileSync(LOCAL_CLOUD_DB_FILE, JSON.stringify(db, null, 2), 'utf8');
  } catch (err) {
    console.warn('[CloudDB] Local save warning:', err.message);
  }
}

const MAX_CLASS_STUDENTS = 100;

function normalizeSeatNoLocal(v) {
  const s = String(v === undefined || v === null ? '' : v).trim().slice(0, 8);
  return /^\d+$/.test(s) ? s.padStart(2, '0') : s;
}

function compareSeatNo(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  const na = /^\d+$/.test(sa) ? parseInt(sa, 10) : NaN;
  const nb = /^\d+$/.test(sb) ? parseInt(sb, 10) : NaN;
  if (!Number.isNaN(na) && !Number.isNaN(nb)) {
    if (na !== nb) return na - nb;
    return sa.localeCompare(sb);
  }
  if (!Number.isNaN(na)) return -1;
  if (!Number.isNaN(nb)) return 1;
  return sa.localeCompare(sb, 'zh-Hant');
}

function isPendingStudentRecord(s) {
  if (!s) return true;
  const nick = String(s.nickname || '').trim();
  const placeholderNick = !nick || /^序號\S+_尚未報到$/.test(nick) || /^\d+號選手$/.test(nick);
  const hasLogin = !!String(s.lastLoginAt || '').trim();
  const hasStars = Number(s.totalStars || 0) > 0;
  const hasGoogle = !!String(s.googleEmail || '').trim();
  return placeholderNick && !hasLogin && !hasStars && !hasGoogle;
}

async function callMasterCloudDb(action, payload = {}) {
  const cfg = loadMasterCloudConfig();
  if (cfg.url && cfg.secret) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      const resp = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
        body: JSON.stringify({ ...payload, action, secret: cfg.secret }),
        redirect: 'follow',
        signal: controller.signal
      });
      clearTimeout(timer);
      const text = await resp.text();
      return JSON.parse(text);
    } catch (err) {
      return { ok: false, error: `雲端資料庫連線失敗：${err.message}` };
    }
  }

  // 本機備援引擎 (完整鏡像 Google 總管試算表行為，離線教室 / 尚未綁定雲端時立即運作)
  const db = loadLocalCloudDb();
  const ts = formatNowTaipei();

  if (action === 'register_teacher') {
    const email = String(payload.email || '').trim().toLowerCase();
    const displayName = String(payload.displayName || '').trim().slice(0, 24);
    const schoolName = String(payload.schoolName || '').trim().slice(0, 30);
    if (!email || !displayName || !payload.passwordHash || !payload.salt) {
      return { ok: false, error: '請填寫完整的老師姓名、帳號與密碼' };
    }
    if (db.teachers.some(t => t.email === email)) {
      return { ok: false, error: '此老師帳號已被註冊，請直接登入！' };
    }
    const teacher = {
      teacherId: 'T_' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      email,
      displayName,
      schoolName,
      passwordHash: String(payload.passwordHash),
      salt: String(payload.salt),
      status: 'APPROVED',
      spreadsheetId: '',
      spreadsheetUrl: '',
      totalStars: 0,
      stages: {},
      customAppearance: {},
      createdAt: ts
    };
    db.teachers.push(teacher);
    saveLocalCloudDb(db);
    return {
      ok: true,
      teacher: {
        teacherId: teacher.teacherId,
        email: teacher.email,
        displayName: teacher.displayName,
        schoolName: teacher.schoolName,
        status: teacher.status,
        spreadsheetUrl: '',
        totalStars: 0,
        stages: {},
        customAppearance: {}
      }
    };
  }

  if (action === 'find_teacher') {
    const email = String(payload.email || '').trim().toLowerCase();
    const t = db.teachers.find(x => x.email === email);
    if (!t) return { ok: false, error: '找不到此老師帳號' };
    return { ok: true, teacher: t };
  }

  if (action === 'get_teacher_overview') {
    const t = db.teachers.find(x => x.teacherId === String(payload.teacherId));
    if (!t) return { ok: false, error: '老師帳號不存在' };
    const classes = db.classes
      .filter(c => c.teacherId === t.teacherId)
      .map(c => ({
        classCode: c.classCode,
        className: c.className,
        allowSelfRegister: !!c.allowSelfRegister,
        studentCount: db.students.filter(s => s.classCode === c.classCode).length,
        createdAt: c.createdAt
      }));
    return {
      ok: true,
      teacher: {
        teacherId: t.teacherId,
        email: t.email,
        displayName: t.displayName,
        schoolName: t.schoolName,
        status: t.status,
        spreadsheetUrl: t.spreadsheetUrl || '',
        totalStars: Number(t.totalStars || 0),
        stages: (t.stages && typeof t.stages === 'object') ? t.stages : {},
        customAppearance: (t.customAppearance && typeof t.customAppearance === 'object') ? t.customAppearance : {}
      },
      classes
    };
  }

  if (action === 'teacher_save_pilot') {
    const t = db.teachers.find(x => x.teacherId === String(payload.teacherId));
    if (!t) return { ok: false, error: '老師帳號不存在' };
    t.totalStars = Number(payload.totalStars || 0);
    t.stages = (payload.stages && typeof payload.stages === 'object') ? payload.stages : {};
    t.customAppearance = (payload.customAppearance && typeof payload.customAppearance === 'object') ? payload.customAppearance : {};
    t.pilotUpdatedAt = ts;
    saveLocalCloudDb(db);
    return { ok: true };
  }

  if (action === 'create_class') {
    const t = db.teachers.find(x => x.teacherId === String(payload.teacherId));
    if (!t) return { ok: false, error: '老師帳號不存在' };
    const className = String(payload.className || '').trim().slice(0, 24);
    if (!className) return { ok: false, error: '請輸入班級名稱' };
    const allowSelfRegister = !!payload.allowSelfRegister;
    const studentCount = Math.max(0, Math.min(MAX_CLASS_STUDENTS, parseInt(payload.studentCount, 10) || 0));

    let code = String(payload.customCode || '').trim().toUpperCase();
    const used = new Set(db.classes.map(c => c.classCode));
    if (code) {
      if (!/^[A-Z0-9]{4,6}$/.test(code)) return { ok: false, error: '班級代碼需為 4～6 碼英文或數字' };
      if (used.has(code)) return { ok: false, error: `代碼 ${code} 已被使用，請換一組代碼` };
    } else {
      for (let k = 0; k < 50; k++) {
        const cand = String(1000 + crypto.randomInt(9000));
        if (!used.has(cand)) { code = cand; break; }
      }
    }

    const cls = { classCode: code, teacherId: t.teacherId, className, allowSelfRegister, studentCount, createdAt: ts };
    db.classes.push(cls);

    const students = [];
    for (let n = 1; n <= studentCount; n++) {
      const seatNo = String(n).padStart(2, '0');
      const pin = String(1000 + crypto.randomInt(9000));
      const rec = {
        classCode: code,
        className,
        seatNo,
        nickname: `序號${seatNo}_尚未報到`,
        pin,
        totalStars: 0,
        stages: {},
        customAppearance: {},
        lastLoginAt: ''
      };
      db.students.push(rec);
      students.push({ seatNo: rec.seatNo, nickname: rec.nickname, pin: rec.pin, totalStars: 0, lastLoginAt: '' });
    }
    saveLocalCloudDb(db);
    return { ok: true, classInfo: cls, students };
  }

  if (action === 'lookup_class_code') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls) return { ok: false, error: '找不到此班級代碼' };
    const t = db.teachers.find(x => x.teacherId === cls.teacherId);
    return {
      ok: true,
      classInfo: {
        classCode: cls.classCode,
        className: cls.className,
        allowSelfRegister: !!cls.allowSelfRegister,
        teacherName: t ? t.displayName : '',
        schoolName: t ? t.schoolName : ''
      }
    };
  }

  if (action === 'get_class_detail') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls || cls.teacherId !== String(payload.teacherId)) {
      return { ok: false, error: '無權限存取此班級或班級不存在' };
    }
    const students = db.students
      .filter(s => s.classCode === code)
      .sort((a, b) => compareSeatNo(a.seatNo, b.seatNo))
      .map(s => ({ seatNo: s.seatNo, nickname: s.nickname, pin: s.pin, googleEmail: s.googleEmail || '', totalStars: s.totalStars || 0, lastLoginAt: s.lastLoginAt || '' }));
    const personalBest = db.personalBest.filter(p => p.classCode === code);
    const multiplayerMatches = db.multiplayerMatches.filter(m => m.classCode === code);
    const classInfo = { ...cls, studentCount: students.length };
    return { ok: true, classInfo, students, personalBest, multiplayerMatches };
  }

  if (action === 'add_class_students') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls || cls.teacherId !== String(payload.teacherId)) {
      return { ok: false, error: '無權限存取此班級或班級不存在' };
    }
    const classStudents = db.students.filter(s => s.classCode === code);
    const existingSet = new Set(classStudents.map(s => normalizeSeatNoLocal(s.seatNo)));
    const specificRaw = String(payload.specificSeatNo || '').trim();
    const added = [];

    if (specificRaw) {
      if (classStudents.length >= MAX_CLASS_STUDENTS) {
        return { ok: false, error: `單一班級上限為 ${MAX_CLASS_STUDENTS} 人，已達上限！` };
      }
      if (!/^[A-Za-z0-9_-]{1,8}$/.test(specificRaw)) {
        return { ok: false, error: '指定序號限 1～8 碼英數字（例如 05、31 或 A1）' };
      }
      const seatNo = normalizeSeatNoLocal(specificRaw);
      if (existingSet.has(seatNo)) {
        return { ok: false, error: `序號 ${seatNo} 已存在於此班級！` };
      }
      const pin = String(1000 + crypto.randomInt(9000));
      const rec = {
        classCode: code,
        className: cls.className,
        seatNo,
        nickname: `序號${seatNo}_尚未報到`,
        pin,
        googleEmail: '',
        googleSub: '',
        totalStars: 0,
        stages: {},
        customAppearance: {},
        lastLoginAt: ''
      };
      db.students.push(rec);
      added.push({ seatNo: rec.seatNo, nickname: rec.nickname, pin: rec.pin, googleEmail: '', totalStars: 0, lastLoginAt: '' });
    } else {
      const reqCount = parseInt(payload.count, 10) || 0;
      if (reqCount < 1 || reqCount > 60) {
        return { ok: false, error: '每次新增人數請輸入 1～60 之間的正整數' };
      }
      if (classStudents.length + reqCount > MAX_CLASS_STUDENTS) {
        const remain = Math.max(0, MAX_CLASS_STUDENTS - classStudents.length);
        return { ok: false, error: `單一班級上限為 ${MAX_CLASS_STUDENTS} 人，目前最多還可新增 ${remain} 位！` };
      }
      let maxNum = 0;
      for (const s of classStudents) {
        const sn = String(s.seatNo || '').trim();
        if (/^\d+$/.test(sn)) {
          const v = parseInt(sn, 10);
          if (v > maxNum) maxNum = v;
        }
      }
      let cursor = maxNum + 1;
      for (let i = 0; i < reqCount; i++) {
        while (existingSet.has(String(cursor).padStart(2, '0'))) cursor++;
        const seatNo = String(cursor).padStart(2, '0');
        cursor++;
        existingSet.add(seatNo);
        const pin = String(1000 + crypto.randomInt(9000));
        const rec = {
          classCode: code,
          className: cls.className,
          seatNo,
          nickname: `序號${seatNo}_尚未報到`,
          pin,
          googleEmail: '',
          googleSub: '',
          totalStars: 0,
          stages: {},
          customAppearance: {},
          lastLoginAt: ''
        };
        db.students.push(rec);
        added.push({ seatNo: rec.seatNo, nickname: rec.nickname, pin: rec.pin, googleEmail: '', totalStars: 0, lastLoginAt: '' });
      }
    }

    const totalCount = db.students.filter(s => s.classCode === code).length;
    cls.studentCount = totalCount;
    saveLocalCloudDb(db);
    return { ok: true, added, addedCount: added.length, totalCount, classInfo: { ...cls, studentCount: totalCount } };
  }

  if (action === 'remove_class_students') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls || cls.teacherId !== String(payload.teacherId)) {
      return { ok: false, error: '無權限存取此班級或班級不存在' };
    }
    const classStudents = db.students.filter(s => s.classCode === code);
    if (classStudents.length === 0) {
      return { ok: false, error: '此班級目前沒有可刪除的學生序號' };
    }

    const targetSeats = new Set();
    if (Array.isArray(payload.seatNos) && payload.seatNos.length > 0) {
      payload.seatNos.forEach(raw => {
        const sn = normalizeSeatNoLocal(raw);
        if (sn) targetSeats.add(sn);
      });
    } else {
      const trimCount = parseInt(payload.trimCount, 10) || 0;
      const onlyPending = !!payload.onlyPending;
      if (trimCount < 1 || trimCount > 100) {
        return { ok: false, error: '請輸入正確的刪減人數（至少 1 位）' };
      }
      const candidates = classStudents
        .slice()
        .sort((a, b) => compareSeatNo(b.seatNo, a.seatNo))
        .filter(s => !onlyPending || isPendingStudentRecord(s));
      if (candidates.length === 0) {
        return {
          ok: false,
          error: onlyPending
            ? '目前沒有「尚未報到」的序號可供安全刪減！若要刪除已報到學生，請取消勾選「僅刪尚未報到」或點選名單右側「🗑️ 刪除」。'
            : '找不到可刪減的學生序號'
        };
      }
      candidates.slice(0, trimCount).forEach(s => targetSeats.add(normalizeSeatNoLocal(s.seatNo)));
    }

    if (targetSeats.size === 0) {
      return { ok: false, error: '請指定要刪除的學生序號或刪減人數' };
    }

    const removedSeatNos = [];
    db.students = db.students.filter(s => {
      if (s.classCode === code && targetSeats.has(normalizeSeatNoLocal(s.seatNo))) {
        removedSeatNos.push(normalizeSeatNoLocal(s.seatNo));
        return false;
      }
      return true;
    });

    if (removedSeatNos.length === 0) {
      return { ok: false, error: '找不到指定的學生序號' };
    }
    removedSeatNos.sort(compareSeatNo);
    const totalCount = db.students.filter(s => s.classCode === code).length;
    cls.studentCount = totalCount;
    saveLocalCloudDb(db);
    return { ok: true, removedSeatNos, removedCount: removedSeatNos.length, totalCount, classInfo: { ...cls, studentCount: totalCount } };
  }

  if (action === 'delete_class') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const clsIdx = db.classes.findIndex(c => c.classCode === code);
    if (clsIdx === -1) {
      return { ok: false, error: '找不到此班級或已被刪除' };
    }
    const cls = db.classes[clsIdx];
    if (cls.teacherId !== String(payload.teacherId)) {
      return { ok: false, error: '無權限刪除此班級' };
    }
    const className = cls.className || code;
    const prevStuLen = db.students.length;
    db.students = db.students.filter(s => s.classCode !== code);
    const removedStudents = prevStuLen - db.students.length;

    const prevPersonalLen = db.personalBest.length;
    db.personalBest = db.personalBest.filter(p => p.classCode !== code);
    const removedPersonal = prevPersonalLen - db.personalBest.length;

    const prevMultiLen = db.multiplayerMatches.length;
    db.multiplayerMatches = db.multiplayerMatches.filter(m => m.classCode !== code);
    const removedMulti = prevMultiLen - db.multiplayerMatches.length;

    db.classes.splice(clsIdx, 1);
    saveLocalCloudDb(db);
    return {
      ok: true,
      deletedClassCode: code,
      deletedClassName: className,
      removedStudents,
      removedPersonal,
      removedMulti
    };
  }

  if (action === 'reset_student_pin') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls || cls.teacherId !== String(payload.teacherId)) return { ok: false, error: '無權限' };
    const rawSeat = String(payload.seatNo || '').trim();
    const seatNo = /^\d+$/.test(rawSeat) ? rawSeat.padStart(2, '0') : rawSeat;
    const stu = db.students.find(s => s.classCode === code && s.seatNo === seatNo);
    if (!stu) return { ok: false, error: '找不到此序號' };
    stu.pin = String(payload.newPin || (1000 + crypto.randomInt(9000))).trim();
    saveLocalCloudDb(db);
    return { ok: true, seatNo: stu.seatNo, pin: stu.pin, emailSent: false };
  }

  if (action === 'unbind_student_google') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls || cls.teacherId !== String(payload.teacherId)) return { ok: false, error: '無權限' };
    const rawSeat = String(payload.seatNo || '').trim();
    const seatNo = /^\d+$/.test(rawSeat) ? rawSeat.padStart(2, '0') : rawSeat;
    const stu = db.students.find(s => s.classCode === code && s.seatNo === seatNo);
    if (!stu) return { ok: false, error: '找不到此序號' };
    stu.googleEmail = '';
    stu.googleSub = '';
    saveLocalCloudDb(db);
    return { ok: true, seatNo: stu.seatNo };
  }

  if (action === 'bind_student_google') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls) return { ok: false, error: '找不到此班級代碼' };
    const rawSeat = String(payload.seatNo || '').trim();
    const seatNo = /^\d+$/.test(rawSeat) ? rawSeat.padStart(2, '0') : rawSeat;
    const pin = String(payload.pin || '').trim();
    const gSub = String(payload.googleSub || '').trim();
    const gEmail = String(payload.googleEmail || '').trim().toLowerCase();
    if (!gSub || !gEmail) return { ok: false, error: '缺少 Google 帳號資訊' };
    const stu = db.students.find(s => s.classCode === code && s.seatNo === seatNo);
    if (!stu) return { ok: false, error: '找不到此序號' };
    if (String(stu.pin).trim() !== pin) return { ok: false, error: '4 碼登入碼驗證失敗，無法綁定！' };
    const conflict = db.students.find(s =>
      (s.classCode !== code || s.seatNo !== seatNo) &&
      ((s.googleSub && s.googleSub === gSub) || (s.googleEmail && s.googleEmail.toLowerCase() === gEmail))
    );
    if (conflict) {
      return { ok: false, error: `此 Google 帳號（${gEmail}）已綁定於【${conflict.className} 序號 ${conflict.seatNo}】，如需改綁請先請老師於後台解除綁定！` };
    }
    stu.googleSub = gSub;
    stu.googleEmail = gEmail;
    saveLocalCloudDb(db);
    return { ok: true, googleEmail: gEmail, emailSent: false };
  }

  if (action === 'student_google_login') {
    const gSub = String(payload.googleSub || '').trim();
    const gEmail = String(payload.googleEmail || '').trim().toLowerCase();
    const stu = db.students.find(s =>
      (gSub && s.googleSub === gSub) || (gEmail && String(s.googleEmail || '').toLowerCase() === gEmail)
    );
    if (!stu) {
      return {
        ok: false,
        notBound: true,
        googleEmail: gEmail,
        error: `Google 帳號（${gEmail}）尚未綁定班級！首次使用請先輸入老師的「4 碼班級代碼＋序號＋4 碼登入碼」登入後再點「綁定 Google 帳號」。`
      };
    }
    const cls = db.classes.find(c => c.classCode === stu.classCode);
    if (!cls) return { ok: false, error: '綁定的班級資料已不存在，請聯繫老師！' };
    stu.lastLoginAt = ts;
    saveLocalCloudDb(db);
    return {
      ok: true,
      student: {
        classCode: cls.classCode,
        className: cls.className,
        seatNo: stu.seatNo,
        nickname: stu.nickname,
        pin: stu.pin,
        googleEmail: stu.googleEmail || gEmail,
        totalStars: stu.totalStars || 0,
        stages: stu.stages || {},
        customAppearance: stu.customAppearance || {}
      }
    };
  }

  if (action === 'student_login') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls) return { ok: false, error: '找不到此班級代碼，請向老師確認！' };
    const rawSeat = String(payload.seatNo || '').trim();
    const seatNo = /^\d+$/.test(rawSeat) ? rawSeat.padStart(2, '0') : rawSeat;
    const pin = String(payload.pin || '').trim();
    const reqNick = String(payload.nickname || '').trim().slice(0, 24);
    if (!seatNo || !pin) return { ok: false, error: '請輸入序號與 4 碼登入碼！' };

    let stu = db.students.find(s => s.classCode === code && s.seatNo === seatNo);
    if (stu) {
      if (String(stu.pin).trim() !== pin) {
        return { ok: false, error: '4 碼登入碼不正確！若忘記請老師在後台協助查詢或重設。' };
      }
      if (reqNick) stu.nickname = reqNick;
      stu.lastLoginAt = ts;
      saveLocalCloudDb(db);
      return {
        ok: true,
        student: {
          classCode: cls.classCode,
          className: cls.className,
          seatNo: stu.seatNo,
          nickname: stu.nickname,
          googleEmail: stu.googleEmail || '',
          totalStars: stu.totalStars || 0,
          stages: stu.stages || {},
          customAppearance: stu.customAppearance || {}
        }
      };
    }

    if (!cls.allowSelfRegister) {
      return { ok: false, error: `此班級查無序號 ${seatNo}，請確認序號是否正確！` };
    }
    stu = {
      classCode: cls.classCode,
      className: cls.className,
      seatNo,
      nickname: reqNick || `序號${seatNo}_尚未報到`,
      pin,
      googleEmail: '',
      googleSub: '',
      totalStars: 0,
      stages: {},
      customAppearance: {},
      lastLoginAt: ts
    };
    db.students.push(stu);
    saveLocalCloudDb(db);
    return {
      ok: true,
      isNew: true,
      student: {
        classCode: cls.classCode,
        className: cls.className,
        seatNo: stu.seatNo,
        nickname: stu.nickname,
        googleEmail: '',
        totalStars: 0,
        stages: {},
        customAppearance: {}
      }
    };
  }

  if (action === 'student_save') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const rawSeat = String(payload.seatNo || '').trim();
    const seatNo = /^\d+$/.test(rawSeat) ? rawSeat.padStart(2, '0') : rawSeat;
    const pin = String(payload.pin || '').trim();
    const stu = db.students.find(s => s.classCode === code && s.seatNo === seatNo);
    if (!stu) return { ok: false, error: '找不到學生紀錄' };
    if (String(stu.pin).trim() !== pin) return { ok: false, error: '登入碼驗證失敗' };
    if (payload.nickname) stu.nickname = String(payload.nickname).trim().slice(0, 24);
    stu.totalStars = Number(payload.totalStars || 0);
    stu.stages = payload.stages || {};
    stu.customAppearance = payload.customAppearance || {};
    stu.lastLoginAt = ts;
    saveLocalCloudDb(db);
    return { ok: true };
  }

  if (action === 'report_personal_best') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls) return { ok: false, skipped: true };
    const rawSeat = String(payload.seatNo || '').trim();
    const seatNo = /^\d+$/.test(rawSeat) ? rawSeat.padStart(2, '0') : rawSeat;
    const nick = String(payload.nickname || payload.studentName || '選手').trim();
    const modeKey = String(payload.modeKey || 'UNKNOWN').trim();
    const modeTitle = String(payload.modeTitle || modeKey).trim();
    const stars = Math.max(0, Math.min(3, Number(payload.stars || 0)));
    const starsText = '★'.repeat(stars) || '0★';
    const scoreVal = Number(payload.scoreVal || 0);
    const scoreDisplay = String(payload.scoreDisplay || (payload.metricType === 'GOALS' ? `${scoreVal} 球` : `${Number(payload.elapsedSec || 0).toFixed(1)} 秒`));
    const elapsedSec = Number(Number(payload.elapsedSec || 0).toFixed(1));
    const key = `${code}|${seatNo}|${modeKey}`;

    const idx = db.personalBest.findIndex(r => r.key === key);
    if (idx === -1) {
      db.personalBest.push({
        key, updatedAt: ts, classCode: code, className: cls.className, seatNo, nickname: nick,
        modeKey, modeTitle, stars, starsText, scoreVal, scoreDisplay, elapsedSec, attempts: 1,
        stabMode: String(payload.stabMode || ''), subclass: String(payload.subclass || ''), device: String(payload.device || '')
      });
    } else {
      const old = db.personalBest[idx];
      let better = false;
      if (stars !== (old.stars || 0)) better = stars > (old.stars || 0);
      else if (payload.metricType === 'GOALS') better = (scoreVal > (old.scoreVal || 0)) || (scoreVal === (old.scoreVal || 0) && elapsedSec < (old.elapsedSec || 9999));
      else better = elapsedSec < (old.elapsedSec || 9999);
      if (better) {
        db.personalBest[idx] = {
          key, updatedAt: ts, classCode: code, className: cls.className, seatNo, nickname: nick,
          modeKey, modeTitle, stars, starsText, scoreVal, scoreDisplay, elapsedSec, attempts: (old.attempts || 1) + 1,
          stabMode: String(payload.stabMode || ''), subclass: String(payload.subclass || ''), device: String(payload.device || '')
        };
      } else {
        old.attempts = (old.attempts || 1) + 1;
      }
    }
    saveLocalCloudDb(db);
    return { ok: true };
  }

  if (action === 'report_multiplayer_match') {
    const code = String(payload.classCode || '').trim().toUpperCase();
    const cls = db.classes.find(c => c.classCode === code);
    if (!cls) return { ok: false, skipped: true };
    const matchId = String(payload.matchId || ('M_' + Date.now())).trim();
    const players = Array.isArray(payload.players) ? payload.players : [];
    const existing = new Set(db.multiplayerMatches.map(m => m.dedupKey));
    let added = 0;
    players.forEach(p => {
      const dKey = `${code}|${matchId}|${String(p.seatId || p.studentName || '')}`;
      if (existing.has(dKey)) return;
      existing.add(dKey);
      db.multiplayerMatches.push({
        dedupKey: dKey,
        playedAt: ts,
        matchId,
        classCode: code,
        roomName: String(payload.roomName || '多人房間'),
        mpModeLabel: String(payload.mpModeLabel || '3v3 正式賽'),
        subclass: String(payload.subclass || '20cm'),
        className: String(p.className || cls.className),
        seatNo: String(p.seatNo || ''),
        nickname: String(p.studentName || '選手'),
        teamLabel: String(p.teamLabel || ''),
        roleLabel: String(p.roleLabel || ''),
        goals: p.isStriker ? Number(p.goals || 0) : '-',
        offenseFouls: p.isStriker ? Number(p.offenseFouls || 0) : '-',
        successfulDefenses: p.isDefender ? Number(p.successfulDefenses || 0) : '-',
        defenseFouls: p.isDefender ? Number(p.defenseFouls || 0) : '-',
        redScore: Number(payload.redScore || 0),
        blueScore: Number(payload.blueScore || 0),
        resultLabel: String(p.resultLabel || '')
      });
      added++;
    });
    if (added > 0) saveLocalCloudDb(db);
    return { ok: true, appended: added };
  }

  if (action === 'get_leaderboard') {
    const scope = (String(payload.scope || 'global').toLowerCase() === 'class') ? 'class' : 'global';
    const reqCode = String(payload.classCode || '').trim().toUpperCase();
    const teacherById = new Map(db.teachers.map(t => [t.teacherId, t]));
    const classByCode = new Map(db.classes.map(c => [c.classCode, c]));
    let targetStudents = db.students;
    let classInfo = null;
    if (scope === 'class') {
      if (!reqCode || !classByCode.has(reqCode)) {
        return { ok: false, error: '找不到此班級代碼，請先登入班級！' };
      }
      const cls = classByCode.get(reqCode);
      const t = teacherById.get(cls.teacherId);
      classInfo = { classCode: cls.classCode, className: cls.className, schoolName: t ? (t.schoolName || '') : '' };
      targetStudents = db.students.filter(s => s.classCode === reqCode);
    }
    const entries = targetStudents.map(s => {
      const cls = classByCode.get(s.classCode);
      const t = cls ? teacherById.get(cls.teacherId) : null;
      return {
        studentKey: `${s.classCode}|${s.seatNo}`,
        classCode: s.classCode,
        className: s.className || (cls ? cls.className : ''),
        schoolName: t ? (t.schoolName || '') : '',
        seatNo: s.seatNo,
        nickname: s.nickname || '',
        totalStars: Number(s.totalStars || 0),
        stages: (s.stages && typeof s.stages === 'object') ? s.stages : {},
        updatedAt: s.lastLoginAt || ''
      };
    });
    return { ok: true, scope, classInfo, entries };
  }

  return { ok: false, error: 'UNKNOWN_ACTION' };
}

// =========================================================================
// 🏆 v0.06 雲端排行榜聚合、個資姓名中間字遮罩與 45 秒快取引擎（僅含學生，不含老師）
// =========================================================================
const GOALS_STAGE_KEYS = new Set(['DRILL_TIMED_1MIN', 'MP_TIMED_SHOOTING', 'MP_1V1_DUEL']);
const leaderboardCache = new Map(); // cacheKey -> { expiresAt, payload }
const LEADERBOARD_CACHE_TTL_MS = 45000;

function maskStudentDisplayName(raw) {
  const s = String(raw || '').trim();
  if (!s) return '匿名選手';
  if (s.includes('○')) return s; // 已遮罩過不再重複遮罩
  if (/^序號\S+_尚未報到$/.test(s) || /^\d+號選手$/.test(s)) return s;
  // 支援「班級座號＋中文姓名」（如 60105王小明 -> 60105王○明、601-05 王明 -> 601-05 王○）
  const m = s.match(/^([A-Za-z0-9_\-\s]*?)([\u4e00-\u9fff]{2,6})$/);
  if (m) {
    const prefix = m[1];
    const cjk = m[2];
    if (cjk.length === 2) return prefix + cjk[0] + '○';
    return prefix + cjk[0] + '○'.repeat(cjk.length - 2) + cjk[cjk.length - 1];
  }
  if (s.length <= 1) return s;
  if (s.length === 2) return s[0] + '○';
  if (s.length <= 4) return s[0] + '○'.repeat(s.length - 2) + s[s.length - 1];
  return s.slice(0, 2) + '○'.repeat(Math.min(3, s.length - 3)) + s[s.length - 1];
}

function invalidateLeaderboardCache(classCode) {
  leaderboardCache.delete('global');
  if (classCode) leaderboardCache.delete(`class:${String(classCode).trim().toUpperCase()}`);
}

function buildLeaderboardPayload(rawEntries, scope, classInfo) {
  const entries = Array.isArray(rawEntries) ? rawEntries : [];
  const totalList = [];
  const stageMap = {}; // stageKey -> array

  for (const e of entries) {
    const stages = (e && e.stages && typeof e.stages === 'object') ? e.stages : {};
    const stageKeys = Object.keys(stages);
    let calcStars = 0;
    let clearedCount = 0;
    for (const k of stageKeys) {
      const rec = stages[k];
      if (!rec || typeof rec !== 'object') continue;
      const st = Math.max(0, Math.min(3, Number(rec.stars || 0)));
      if (st > 0) {
        calcStars += st;
        clearedCount++;
      }
    }
    const totalStars = Math.max(Number(e.totalStars || 0), calcStars);
    const maskedName = maskStudentDisplayName(e.maskedName || e.nickname || `序號${e.seatNo || ''}`);
    const sKey = String(e.studentKey || `${e.classCode || ''}|${e.seatNo || ''}`);
    const baseInfo = {
      studentKey: sKey,
      maskedName,
      classCode: String(e.classCode || ''),
      className: String(e.className || ''),
      schoolName: String(e.schoolName || ''),
      seatNo: String(e.seatNo || ''),
      updatedAt: String(e.updatedAt || '')
    };

    if (totalStars > 0 || clearedCount > 0) {
      totalList.push({
        ...baseInfo,
        totalStars,
        clearedCount
      });
    }

    for (const k of stageKeys) {
      const rec = stages[k];
      if (!rec || typeof rec !== 'object') continue;
      const st = Math.max(0, Math.min(3, Number(rec.stars || 0)));
      if (st <= 0) continue;
      const isGoals = GOALS_STAGE_KEYS.has(k);
      const bestGoals = Number(rec.bestGoals || 0);
      const bestTimeSec = Number(rec.bestTimeSec || 9999);
      if (!stageMap[k]) stageMap[k] = [];
      stageMap[k].push({
        ...baseInfo,
        stars: st,
        metricType: isGoals ? 'GOALS' : 'TIME',
        goals: bestGoals,
        timeSec: Number(bestTimeSec.toFixed(1)),
        recUpdatedAt: Number(rec.updatedAt || 0)
      });
    }
  }

  const stageBoards = {};
  for (const [k, list] of Object.entries(stageMap)) {
    const isGoals = GOALS_STAGE_KEYS.has(k);
    // 各關卡直接依「進球數由高到低」或「完賽秒數由短到長」精準排名（同成績再比星等）
    list.sort((a, b) => {
      if (isGoals) {
        if (b.goals !== a.goals) return b.goals - a.goals;
        if (b.stars !== a.stars) return b.stars - a.stars;
        return a.timeSec - b.timeSec;
      }
      if (a.timeSec !== b.timeSec) return a.timeSec - b.timeSec;
      return b.stars - a.stars;
    });
    stageBoards[k] = list.slice(0, 25).map((r, i) => ({ ...r, rank: i + 1 }));
  }

  return {
    ok: true,
    scope,
    classInfo: classInfo || null,
    totalStudentsRanked: totalList.length,
    stageBoards,
    generatedAt: formatNowTaipei()
  };
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(obj));
}

function serveStatic(req, res) {
  let reqUrl = req.url.split('?')[0];

  if (reqUrl.startsWith('/api/') && req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    res.end();
    return;
  }

  if (reqUrl === '/api/version' && req.method === 'GET') {
    ensureSystemSettingsLoaded(false).then(() => {
      const mCfg = loadMasterCloudConfig();
      const pubSettings = getPublicSystemSettings();
      const adminCheck = verifyAdminAccess(req);
      sendJson(res, 200, {
        version: APP_VERSION,
        cloudDbMode: mCfg.url ? 'GOOGLE_DRIVE' : 'LOCAL_BACKUP',
        isCloudProduction: IS_CLOUD_PRODUCTION,
        googleClientId: mCfg.googleClientId || '',
        googleAuthEnabled: !!mCfg.googleClientId,
        teacherInviteRequired: pubSettings.teacherInviteRequired,
        allowTeacherRegister: pubSettings.allowTeacherRegister,
        isAdmin: !!adminCheck.ok,
        adminMode: adminCheck.ok ? adminCheck.mode : '',
        systemSettings: pubSettings
      });
    }).catch(() => {
      const mCfg = loadMasterCloudConfig();
      const pubSettings = getPublicSystemSettings();
      sendJson(res, 200, {
        version: APP_VERSION,
        cloudDbMode: mCfg.url ? 'GOOGLE_DRIVE' : 'LOCAL_BACKUP',
        isCloudProduction: IS_CLOUD_PRODUCTION,
        googleClientId: mCfg.googleClientId || '',
        googleAuthEnabled: !!mCfg.googleClientId,
        teacherInviteRequired: pubSettings.teacherInviteRequired,
        allowTeacherRegister: pubSettings.allowTeacherRegister,
        isAdmin: false,
        adminMode: '',
        systemSettings: pubSettings
      });
    });
    return;
  }

  // ==================== 🛡️ 公開系統設定 & 管理員控制 API (v0.15) ====================
  if (reqUrl === '/api/system-settings' && req.method === 'GET') {
    ensureSystemSettingsLoaded(false).then(() => {
      const adminCheck = verifyAdminAccess(req);
      sendJson(res, 200, {
        ok: true,
        isCloudProduction: IS_CLOUD_PRODUCTION,
        isAdmin: !!adminCheck.ok,
        adminMode: adminCheck.ok ? adminCheck.mode : '',
        settings: getPublicSystemSettings()
      });
    }).catch(err => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/admin/settings' && req.method === 'GET') {
    const adminCheck = verifyAdminAccess(req);
    if (!adminCheck.ok) return sendJson(res, adminCheck.status || 403, { ok: false, error: adminCheck.error });
    ensureSystemSettingsLoaded(true).then((fullSettings) => {
      sendJson(res, 200, {
        ok: true,
        adminMode: adminCheck.mode,
        roleLabel: adminCheck.roleLabel,
        isCloudProduction: IS_CLOUD_PRODUCTION,
        cloudPersisted: systemSettingsCloudPersisted,
        settings: fullSettings,
        onlineClients: allClients.size,
        rooms: serializeAdminRoomList()
      });
    }).catch(err => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/admin/settings' && req.method === 'POST') {
    const adminCheck = verifyAdminAccess(req);
    if (!adminCheck.ok) return sendJson(res, adminCheck.status || 403, { ok: false, error: adminCheck.error });
    readJsonBody(req).then(async (body) => {
      await ensureSystemSettingsLoaded(false);
      const incoming = (body && body.settings && typeof body.settings === 'object') ? body.settings : body;
      const next = sanitizeSystemSettings(incoming, systemSettingsCache);
      // 公告內容有變更且開啟時，自動標記發布者與時間戳
      const prevAnn = (systemSettingsCache && systemSettingsCache.announcement) || {};
      if (next.announcement.enabled && (
        next.announcement.title !== prevAnn.title ||
        next.announcement.content !== prevAnn.content ||
        !prevAnn.enabled ||
        !next.announcement.updatedAt
      )) {
        next.announcement.updatedAt = formatNowTaipei();
        next.announcement.author = adminCheck.mode === 'LOCAL_HOST' ? '教室老師' : '系統管理員';
      }
      const saved = await persistSystemSettings(next);
      sendJson(res, 200, {
        ok: true,
        persisted: saved.persisted,
        storage: saved.storage,
        cloudNote: saved.cloudNote || '',
        settings: saved.settings,
        onlineClients: allClients.size,
        rooms: serializeAdminRoomList()
      });
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/admin/status' && req.method === 'GET') {
    const adminCheck = verifyAdminAccess(req);
    if (!adminCheck.ok) return sendJson(res, adminCheck.status || 403, { ok: false, error: adminCheck.error });
    sendJson(res, 200, {
      ok: true,
      adminMode: adminCheck.mode,
      onlineClients: allClients.size,
      rooms: serializeAdminRoomList()
    });
    return;
  }

  if (reqUrl === '/api/admin/rooms/close' && req.method === 'POST') {
    const adminCheck = verifyAdminAccess(req);
    if (!adminCheck.ok) return sendJson(res, adminCheck.status || 403, { ok: false, error: adminCheck.error });
    readJsonBody(req).then((body) => {
      const roomId = String((body && body.roomId) || '').trim();
      if (!roomId) return sendJson(res, 400, { ok: false, error: '缺少房間代碼' });
      const closed = forceCloseRoomByAdmin(roomId, '⚠️ 此房間已被老師／系統管理員結束，已返回多人大廳！');
      sendJson(res, 200, { ok: true, closed, rooms: serializeAdminRoomList() });
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  // ==================== 🎧 自動掃描外部競賽音檔歌單 (/audio/*.mp3|ogg|wav|m4a) ====================
  if (reqUrl === '/api/audio-tracks' && req.method === 'GET') {
    const audioDir = path.join(__dirname, 'audio');
    const AUDIO_EXT_RE = /\.(mp3|ogg|wav|m4a|aac)$/i;
    const tracks = [];
    try {
      if (fs.existsSync(audioDir)) {
        const entries = fs.readdirSync(audioDir, { withFileTypes: true });
        entries
          .filter(e => e.isFile() && AUDIO_EXT_RE.test(e.name) && !/^(lobby_theme|race_anthem_3min)\./i.test(e.name))
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'))
          .forEach(e => {
            const full = path.join(audioDir, e.name);
            let sizeKB = 0;
            try { sizeKB = Math.round(fs.statSync(full).size / 1024); } catch (_) {}
            const cleanName = e.name.replace(AUDIO_EXT_RE, '').replace(/[_-]+/g, ' ').trim() || e.name;
            tracks.push({
              id: `AUDIO_FILE:${e.name}`,
              name: cleanName,
              filename: e.name,
              url: `/audio/${encodeURIComponent(e.name)}`,
              sizeKB
            });
          });
      }
    } catch (_) {}
    sendJson(res, 200, { ok: true, tracks });
    return;
  }

  // ==================== 👩‍🏫 老師後台 API (v0.08) ====================
  if (reqUrl === '/api/teacher/register' && req.method === 'POST') {
    readJsonBody(req).then(async (body) => {
      const sysCfg = await ensureSystemSettingsLoaded(false);
      if (sysCfg && sysCfg.allowTeacherRegister === false) {
        return sendJson(res, 403, { ok: false, error: '目前系統管理員已暫停開放新老師帳號註冊！' });
      }
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const displayName = String(body.displayName || '').trim().slice(0, 24);
      const schoolName = String(body.schoolName || '').trim().slice(0, 30);
      const inviteCode = String(body.inviteCode || '').trim();
      if (!isAllowedTeacherGoogleEmail(email)) {
        return sendJson(res, 400, { ok: false, error: '老師帳號限用 Google 帳號（@gmail.com 或 .edu.tw 教育帳號，以教育帳號為佳）！' });
      }
      const activeInviteCode = (sysCfg && sysCfg.teacherInviteRequired) ? String(sysCfg.teacherInviteCode || '').trim() : '';
      if (activeInviteCode && inviteCode !== activeInviteCode) {
        return sendJson(res, 403, { ok: false, error: '老師註冊邀請碼不正確，請向系統管理者索取邀請碼！' });
      }
      if (password.length < 4) return sendJson(res, 400, { ok: false, error: '老師密碼至少需 4 個字元！' });
      if (!displayName) return sendJson(res, 400, { ok: false, error: '請輸入老師姓名或稱呼！' });

      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = hashTeacherPassword(password, salt);
      const regRes = await callMasterCloudDb('register_teacher', { email, displayName, schoolName, passwordHash, salt });
      if (!regRes.ok) return sendJson(res, 400, regRes);

      const token = regRes.teacher.status === 'APPROVED' ? signTeacherToken(regRes.teacher) : '';
      sendJson(res, 200, { ok: true, token, teacher: regRes.teacher, classes: [] });
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/login' && req.method === 'POST') {
    readJsonBody(req).then(async (body) => {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) return sendJson(res, 400, { ok: false, error: '請輸入老師帳號與密碼！' });
      const found = await callMasterCloudDb('find_teacher', { email });
      if (!found.ok || !found.teacher) return sendJson(res, 401, { ok: false, error: '帳號或密碼錯誤！' });
      const t = found.teacher;
      const calcHash = hashTeacherPassword(password, t.salt);
      if (calcHash !== t.passwordHash) return sendJson(res, 401, { ok: false, error: '帳號或密碼錯誤！' });
      if (t.status !== 'APPROVED') return sendJson(res, 403, { ok: false, error: '帳號審核中，請待管理者核准後再登入！' });

      const token = signTeacherToken(t);
      const ov = await callMasterCloudDb('get_teacher_overview', { teacherId: t.teacherId });
      const isAdmin = isTeacherSuperAdmin(t.email) || isLocalhostRequest(req);
      sendJson(res, 200, {
        ok: true,
        token,
        isAdmin,
        adminMode: isTeacherSuperAdmin(t.email) ? 'CLOUD_SUPER_ADMIN' : (isLocalhostRequest(req) ? 'LOCAL_HOST' : ''),
        teacher: (ov && ov.teacher) || { teacherId: t.teacherId, email: t.email, displayName: t.displayName, schoolName: t.schoolName, spreadsheetUrl: t.spreadsheetUrl || '' },
        classes: (ov && ov.classes) || []
      });
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/overview' && req.method === 'GET') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    const isAdmin = isTeacherSuperAdmin(auth.email) || isLocalhostRequest(req);
    const adminMode = isTeacherSuperAdmin(auth.email) ? 'CLOUD_SUPER_ADMIN' : (isLocalhostRequest(req) ? 'LOCAL_HOST' : '');
    callMasterCloudDb('get_teacher_overview', { teacherId: auth.teacherId })
      .then(r => sendJson(res, r.ok ? 200 : 400, r.ok ? { ...r, isAdmin, adminMode } : r))
      .catch(err => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/classes' && req.method === 'POST') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    readJsonBody(req).then(async (body) => {
      const r = await callMasterCloudDb('create_class', {
        teacherId: auth.teacherId,
        className: body.className,
        studentCount: body.studentCount,
        allowSelfRegister: !!body.allowSelfRegister,
        customCode: body.customCode
      });
      sendJson(res, r.ok ? 200 : 400, r);
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/classes' && req.method === 'GET') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    const queryStr = req.url.includes('?') ? req.url.split('?')[1] : '';
    const params = new URLSearchParams(queryStr);
    const code = String(params.get('code') || '').trim().toUpperCase();
    if (!code) return sendJson(res, 400, { ok: false, error: '請指定班級代碼' });
    callMasterCloudDb('get_class_detail', { teacherId: auth.teacherId, classCode: code })
      .then(r => sendJson(res, r.ok ? 200 : 403, r))
      .catch(err => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/classes/students/add' && req.method === 'POST') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    readJsonBody(req).then(async (body) => {
      const r = await callMasterCloudDb('add_class_students', {
        teacherId: auth.teacherId,
        classCode: body.classCode,
        count: body.count,
        specificSeatNo: body.specificSeatNo
      });
      if (r && !r.ok && r.error === 'UNKNOWN_ACTION') {
        return sendJson(res, 400, {
          ok: false,
          needsScriptUpgrade: true,
          error: '雲端 Google 總管試算表 Apps Script 尚未升級至 v0.08，尚不支援「新增／刪減班級人數」！請管理者更新總管 Apps Script（詳見 v0.08 升級教學）並重新部署新版本。'
        });
      }
      sendJson(res, r && r.ok ? 200 : 400, r || { ok: false, error: '新增人數失敗' });
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/classes/students/remove' && req.method === 'POST') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    readJsonBody(req).then(async (body) => {
      const r = await callMasterCloudDb('remove_class_students', {
        teacherId: auth.teacherId,
        classCode: body.classCode,
        seatNos: body.seatNos,
        trimCount: body.trimCount,
        onlyPending: !!body.onlyPending
      });
      if (r && !r.ok && r.error === 'UNKNOWN_ACTION') {
        return sendJson(res, 400, {
          ok: false,
          needsScriptUpgrade: true,
          error: '雲端 Google 總管試算表 Apps Script 尚未升級至 v0.08，尚不支援「新增／刪減班級人數」！請管理者更新總管 Apps Script（詳見 v0.08 升級教學）並重新部署新版本。'
        });
      }
      if (r && r.ok) invalidateLeaderboardCache(body.classCode);
      sendJson(res, r && r.ok ? 200 : 400, r || { ok: false, error: '刪減人數失敗' });
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/classes/delete' && req.method === 'POST') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    readJsonBody(req).then(async (body) => {
      const code = String(body.classCode || '').trim().toUpperCase();
      if (!code) return sendJson(res, 400, { ok: false, error: '請指定要刪除的班級代碼' });
      const r = await callMasterCloudDb('delete_class', {
        teacherId: auth.teacherId,
        classCode: code
      });
      if (r && !r.ok && r.error === 'UNKNOWN_ACTION') {
        return sendJson(res, 400, {
          ok: false,
          needsScriptUpgrade: true,
          error: '雲端 Google 總管試算表 Apps Script 尚未升級至 v0.09，尚不支援「刪除班級」！請管理者更新總管 Apps Script（詳見 v0.09 升級教學）並重新部署新版本。'
        });
      }
      if (r && r.ok) invalidateLeaderboardCache(code);
      sendJson(res, r && r.ok ? 200 : 400, r || { ok: false, error: '刪除班級失敗' });
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/reset-pin' && req.method === 'POST') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    readJsonBody(req).then(async (body) => {
      const r = await callMasterCloudDb('reset_student_pin', {
        teacherId: auth.teacherId,
        classCode: body.classCode,
        seatNo: body.seatNo,
        newPin: body.newPin
      });
      sendJson(res, r.ok ? 200 : 400, r);
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/pilot-save' && req.method === 'POST') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    readJsonBody(req, 131072).then(async (body) => {
      const r = await callMasterCloudDb('teacher_save_pilot', {
        teacherId: auth.teacherId,
        totalStars: Number(body.totalStars || 0),
        stages: body.stages || {},
        customAppearance: body.customAppearance || {}
      });
      sendJson(res, r.ok ? 200 : 400, r);
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/teacher/unbind-google' && req.method === 'POST') {
    const auth = verifyTeacherToken(req);
    if (!auth) return sendJson(res, 401, { ok: false, error: '請先登入老師後台' });
    readJsonBody(req).then(async (body) => {
      const r = await callMasterCloudDb('unbind_student_google', {
        teacherId: auth.teacherId,
        classCode: body.classCode,
        seatNo: body.seatNo
      });
      sendJson(res, r.ok ? 200 : 400, r);
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  // ==================== 🎓 學生雲端帳號登入、Google 綁定與永久存檔 API (v0.05) ====================
  if (reqUrl === '/api/cloud/class-info' && req.method === 'GET') {
    const queryStr = req.url.includes('?') ? req.url.split('?')[1] : '';
    const params = new URLSearchParams(queryStr);
    const code = String(params.get('code') || '').trim().toUpperCase();
    callMasterCloudDb('lookup_class_code', { classCode: code })
      .then(r => sendJson(res, r.ok ? 200 : 404, r))
      .catch(err => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/student/login' && req.method === 'POST') {
    readJsonBody(req).then(async (body) => {
      const r = await callMasterCloudDb('student_login', {
        classCode: body.classCode,
        seatNo: body.seatNo,
        pin: body.pin,
        nickname: body.nickname
      });
      sendJson(res, r.ok ? 200 : 401, r);
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/student/bind-google' && req.method === 'POST') {
    readJsonBody(req).then(async (body) => {
      const v = await verifyGoogleIdToken(body.idToken);
      if (!v.ok) return sendJson(res, 401, { ok: false, error: v.error });
      const r = await callMasterCloudDb('bind_student_google', {
        classCode: body.classCode,
        seatNo: body.seatNo,
        pin: body.pin,
        googleSub: v.sub,
        googleEmail: v.email,
        googleName: v.name,
        appUrl: String(body.appUrl || '').trim().slice(0, 200)
      });
      sendJson(res, r.ok ? 200 : 400, r);
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/student/google-login' && req.method === 'POST') {
    readJsonBody(req).then(async (body) => {
      const v = await verifyGoogleIdToken(body.idToken);
      if (!v.ok) return sendJson(res, 401, { ok: false, error: v.error });
      const r = await callMasterCloudDb('student_google_login', {
        googleSub: v.sub,
        googleEmail: v.email
      });
      sendJson(res, r.ok ? 200 : (r.notBound ? 404 : 401), r);
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/student/save' && req.method === 'POST') {
    readJsonBody(req, 131072).then(async (body) => {
      const r = await callMasterCloudDb('student_save', {
        classCode: body.classCode,
        seatNo: body.seatNo,
        pin: body.pin,
        nickname: body.nickname,
        totalStars: body.totalStars,
        stages: body.stages,
        customAppearance: body.customAppearance
      });
      if (r && r.ok) invalidateLeaderboardCache(body.classCode);
      sendJson(res, r.ok ? 200 : 400, r);
    }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/leaderboard' && req.method === 'GET') {
    const queryStr = req.url.includes('?') ? req.url.split('?')[1] : '';
    const params = new URLSearchParams(queryStr);
    const scope = (String(params.get('scope') || 'global').toLowerCase() === 'class') ? 'class' : 'global';
    const classCode = String(params.get('classCode') || '').trim().toUpperCase();
    const forceRefresh = params.get('refresh') === '1';
    if (scope === 'class' && !classCode) {
      return sendJson(res, 400, { ok: false, error: '請先登入班級後再查看本班排行榜！' });
    }
    const cacheKey = scope === 'class' ? `class:${classCode}` : 'global';
    const cached = leaderboardCache.get(cacheKey);
    if (!forceRefresh && cached && Date.now() < cached.expiresAt) {
      return sendJson(res, 200, { ...cached.payload, cached: true });
    }
    callMasterCloudDb('get_leaderboard', { scope, classCode })
      .then(r => {
        if (!r || !r.ok) {
          return sendJson(res, 400, r || { ok: false, error: '無法讀取雲端排行榜' });
        }
        const payload = buildLeaderboardPayload(r.entries || [], scope, r.classInfo || null);
        leaderboardCache.set(cacheKey, { expiresAt: Date.now() + LEADERBOARD_CACHE_TTL_MS, payload });
        sendJson(res, 200, { ...payload, cached: false });
      })
      .catch(err => sendJson(res, 500, { ok: false, error: err.message }));
    return;
  }

  if (reqUrl === '/api/lan-info') {
    const ips = getLocalIpAddresses();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify({
      ips,
      port: activePort,
      urls: ips.map(ip => `http://${ip}:${activePort}/`)
    }));
    return;
  }

  if (reqUrl === '/api/teacher-config' && req.method === 'GET') {
    const cfg = loadLanTeacherConfig();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify({
      isCloudProduction: IS_CLOUD_PRODUCTION,
      hasLocalCsvBackup: !IS_CLOUD_PRODUCTION,
      configured: !!cfg.sheetUrl,
      label: cfg.label || ''
    }));
    return;
  }

  if (reqUrl === '/api/teacher-config' && req.method === 'POST') {
    if (IS_CLOUD_PRODUCTION) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: false, error: '雲端模式請使用「產生學生專屬連結」功能，不覆寫全域設定。' }));
      return;
    }
    readJsonBody(req).then(body => {
      const sheetUrl = String(body.sheetUrl || '').trim();
      const label = String(body.label || '').trim().slice(0, 40);
      if (sheetUrl && !isValidGoogleAppsScriptUrl(sheetUrl)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ ok: false, error: '網址格式不正確，需為 https://script.google.com/macros/s/.../exec' }));
        return;
      }
      saveLanTeacherConfig({ label, sheetUrl });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: true, configured: !!sheetUrl, label }));
    }).catch(err => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  if (reqUrl === '/api/class-code' && req.method === 'GET') {
    const queryStr = req.url.includes('?') ? req.url.split('?')[1] : '';
    const params = new URLSearchParams(queryStr);
    const code = String(params.get('code') || '').trim().toUpperCase();
    const rec = /^[A-Z0-9]{4,8}$/.test(code) ? shortClassCodes.get(code) : null;
    if (!rec) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: false, error: '找不到此班級代碼，請確認代碼是否正確或請老師重新產生！' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      ok: true,
      code: rec.code,
      label: rec.label,
      sheetUrl: rec.sheetUrl,
      permanent: !!rec.permanent
    }));
    return;
  }

  if (reqUrl === '/api/class-code' && req.method === 'POST') {
    readJsonBody(req).then(body => {
      const result = registerShortClassCode({
        label: body.label,
        sheetUrl: body.sheetUrl,
        customCode: body.customCode
      });
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify(result));
    }).catch(err => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  if (reqUrl === '/api/report-score' && req.method === 'POST') {
    readJsonBody(req).then(async (body) => {
      const kind = String(body.kind || '');
      if (kind !== 'personal_best' && kind !== 'multiplayer_match' && kind !== 'ping_test') {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ ok: false, error: 'INVALID_KIND' }));
        return;
      }

      // 1. 教室區網模式：同步寫入本機 Excel (CSV) 離線備份
      if (!IS_CLOUD_PRODUCTION) {
        if (kind === 'personal_best') upsertLocalPersonalBestCsv(body);
        else if (kind === 'multiplayer_match') appendLocalMultiplayerCsv(body);
      }

      // 1.5 v0.02 雲端班級資料庫寫入（個人最佳成績 + 多人競賽依各學生所屬班級代碼自動分流寫入各老師後台！）
      let cloudDbOk = false;
      if (kind === 'personal_best' && body.classCode) {
        const cr = await callMasterCloudDb('report_personal_best', body);
        if (cr && cr.ok) cloudDbOk = true;
      } else if (kind === 'multiplayer_match') {
        const codesInMatch = new Set();
        if (body.classCode) codesInMatch.add(String(body.classCode).trim().toUpperCase());
        if (Array.isArray(body.players)) {
          body.players.forEach(p => {
            if (p && p.classCode) codesInMatch.add(String(p.classCode).trim().toUpperCase());
          });
        }
        if (body.roomId && rooms.has(body.roomId)) {
          const rm = rooms.get(body.roomId);
          if (rm && rm.matchRoster) {
            Object.values(rm.matchRoster).forEach(rec => {
              if (rec && rec.classCode) codesInMatch.add(String(rec.classCode).trim().toUpperCase());
            });
          }
        }
        for (const cCode of codesInMatch) {
          const cr = await callMasterCloudDb('report_multiplayer_match', { ...body, classCode: cCode });
          if (cr && cr.ok) cloudDbOk = true;
        }
      }

      // 2. 收集所有合法的 Google Apps Script 收件網址（學生專屬連結 + 教室區網預設 + 房內同場不同老師網址）
      const targetUrls = new Set();
      if (body.targetSheetUrl && isValidGoogleAppsScriptUrl(body.targetSheetUrl)) {
        targetUrls.add(body.targetSheetUrl.trim());
      } else if (body.targetSheetUrl && !isValidGoogleAppsScriptUrl(body.targetSheetUrl)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ ok: false, error: 'INVALID_SHEET_URL' }));
        return;
      }
      const lanCfg = loadLanTeacherConfig();
      if (lanCfg.sheetUrl) targetUrls.add(lanCfg.sheetUrl);

      // 若為多人比賽，自動補齊該房間開賽名冊中所有不同老師的 Google Apps Script 網址
      if (kind === 'multiplayer_match' && body.roomId && rooms.has(body.roomId)) {
        const rm = rooms.get(body.roomId);
        if (rm && rm.matchRoster) {
          for (const rec of Object.values(rm.matchRoster)) {
            if (rec && rec.teacherSheetUrl && isValidGoogleAppsScriptUrl(rec.teacherSheetUrl)) {
              targetUrls.add(rec.teacherSheetUrl);
            }
          }
        }
      }

      const cleanPayload = { ...body };
      delete cleanPayload.targetSheetUrl;

      const forwardResults = [];
      for (const u of targetUrls) {
        const r = await forwardToGoogleAppsScript(u, cleanPayload);
        forwardResults.push(r);
      }

      const anySheetOk = cloudDbOk || forwardResults.some(r => r.ok);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({
        ok: true,
        localCsvSaved: !IS_CLOUD_PRODUCTION && kind !== 'ping_test',
        cloudDbOk,
        forwardedCount: targetUrls.size,
        sheetOk: anySheetOk
      }));
    }).catch(err => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=UTF-8', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  // Resolve safe path across root, /src, and /drone_soccer_sim/src
  let filePath;
  if (reqUrl === '/' || reqUrl === '' || reqUrl === '/src/index.html' || reqUrl === '/index.html') {
    const rootCandidates = [
      path.join(__dirname, 'fai_f9a_drone_soccer_simulator.html'),
      path.join(__dirname, 'src', 'index.html'),
      path.join(__dirname, 'index.html'),
      path.join(__dirname, 'drone_soccer_sim', 'src', 'index.html')
    ];
    const foundRoot = rootCandidates.find(p => fs.existsSync(p));
    if (foundRoot) {
      filePath = foundRoot;
    }
  }

  if (typeof filePath === 'undefined') {
    let decodedUrl = reqUrl;
    try { decodedUrl = decodeURIComponent(reqUrl); } catch (_) {}
    const sanitizedPath = path.normalize(decodedUrl).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
    // 安全白名單防護：僅允許讀取前端靜態資源，禁止從網頁下載 server.js / package.json / render.yaml / teacher_*.json / master_db_config.json / cloud_db.json / .csv / .bat / .md 等伺服器檔
    const lowerSan = sanitizedPath.replace(/\\/g, '/').toLowerCase();
    const isBlockedFile = /(^|\/)(server\.js|package\.json|render\.yaml|build_bundle\.js|teacher_config\.json|teacher_codes\.json|master_db_config\.json|local_system_settings\.json|cloud_db\.json|.*\.csv|.*\.bat|.*\.md|.*\.zip|.*\.env)$/i.test(lowerSan);
    if (isBlockedFile || lowerSan.includes('..')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=UTF-8' });
      res.end('403 Forbidden');
      return;
    }
    const baseRoot = path.resolve(__dirname);
    const candidates = [
      path.resolve(baseRoot, sanitizedPath),
      path.resolve(baseRoot, 'src', sanitizedPath),
      path.resolve(baseRoot, 'drone_soccer_sim', sanitizedPath),
      path.resolve(baseRoot, 'drone_soccer_sim', 'src', sanitizedPath)
    ].filter(p => p.startsWith(baseRoot + path.sep));
    filePath = candidates.find(p => fs.existsSync(p)) || candidates[0];
    if (!filePath) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=UTF-8' });
      res.end('403 Forbidden');
      return;
    }
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=UTF-8' });
      res.end(`404 Not Found: ${reqUrl}`);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const etag = `W/"${stats.size}-${Math.floor(stats.mtimeMs)}"`;
    const normFp = filePath.replace(/\\/g, '/');
    const isLongCacheAsset = normFp.includes('/vendor/') || normFp.includes('/audio/');
    const cacheControl = isLongCacheAsset ? 'public, max-age=2592000' : 'public, no-cache';
    const isCompressible = COMPRESSIBLE_EXTS.has(ext);
    const acceptsGzip = isCompressible && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));

    // 音檔串流 Range 支援 (206 Partial Content，確保 Chrome/Safari/iOS MP3 無縫循環播放與快轉)
    if (normFp.includes('/audio/') && req.headers.range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range).trim());
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(stats.size - 1, parseInt(m[2], 10)) : (stats.size - 1);
        if (start >= 0 && start <= end && end < stats.size) {
          res.writeHead(206, {
            'Content-Type': contentType,
            'Content-Range': `bytes ${start}-${end}/${stats.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': (end - start) + 1,
            'ETag': etag,
            'Cache-Control': cacheControl,
            'Access-Control-Allow-Origin': '*'
          });
          fs.createReadStream(filePath, { start, end }).pipe(res);
          return;
        }
      }
    }

    // 智慧快取：檔案未更動直接回傳 304 (幾乎 0 流量、瞬間開啟)
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, {
        'ETag': etag,
        'Cache-Control': cacheControl,
        'Vary': 'Accept-Encoding',
        'Access-Control-Allow-Origin': '*'
      });
      res.end();
      return;
    }

    const sendBufferResponse = (entry) => {
      const useGzip = acceptsGzip && entry.gzip;
      const body = useGzip ? entry.gzip : entry.raw;
      const headers = {
        'Content-Type': contentType,
        'Content-Length': body.length,
        'ETag': entry.etag,
        'Cache-Control': cacheControl,
        'Vary': 'Accept-Encoding',
        'X-UA-Compatible': 'IE=edge',
        'Access-Control-Allow-Origin': '*'
      };
      if (useGzip) {
        headers['Content-Encoding'] = 'gzip';
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(body);
      }
    };

    if (stats.size <= STATIC_CACHE_MAX_BYTES) {
      const cached = staticFileCache.get(filePath);
      if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
        sendBufferResponse(cached);
        return;
      }
      fs.readFile(filePath, (readErr, raw) => {
        if (readErr) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=UTF-8' });
          res.end('500 Internal Server Error');
          return;
        }
        let gzipped = null;
        if (isCompressible) {
          try {
            gzipped = zlib.gzipSync(raw, { level: 6 });
          } catch (_) {
            gzipped = null;
          }
        }
        if (staticFileCache.size >= 64) {
          staticFileCache.clear();
        }
        const entry = { mtimeMs: stats.mtimeMs, size: stats.size, etag, raw, gzip: gzipped };
        staticFileCache.set(filePath, entry);
        sendBufferResponse(entry);
      });
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'ETag': etag,
      'Cache-Control': cacheControl,
      'X-UA-Compatible': 'IE=edge',
      'Access-Control-Allow-Origin': '*'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  });
}

function openBrowserUrl(url) {
  console.log(` > Opening browser at ${url} ...`);
  if (process.platform === 'win32') {
    const chromeCandidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
    ];
    const foundChrome = chromeCandidates.find(p => p && fs.existsSync(p));
    if (foundChrome) {
      exec(`start "" "${foundChrome}" "${url}"`);
    } else {
      exec(`start "" "${url}"`);
    }
  } else if (process.platform === 'darwin') {
    exec(`open "${url}"`);
  } else {
    exec(`xdg-open "${url}"`);
  }
}

function printServerBanner(port, isExisting = false) {
  const ips = getLocalIpAddresses();
  console.log('===========================================================');
  console.log(isExisting
    ? `🛸 Drone Soccer LAN Server 已在背景運行中 (Port ${port})`
    : '🛸 Drone Soccer Web Simulator (FAI F9A) + 6-Player LAN Server');
  console.log('===========================================================');
  console.log(` > Local (本機網址):        http://localhost:${port}/`);
  if (ips.length > 0) {
    ips.forEach(ip => {
      console.log(` > Classroom LAN (區網連線網址): http://${ip}:${port}/`);
    });
  } else {
    console.log(' > Classroom LAN: (未偵測到區網 IPv4，請確認已連接 Wi-Fi 或區域網路)');
  }
  console.log(` > WebSocket: ws://0.0.0.0:${port}/ws (3v3 Multi-Room Ready)`);
  console.log('===========================================================');
}

function startLanDiscoveryResponder() {
  try {
    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udp.on('error', () => {
      try { udp.close(); } catch (_) {}
    });
    udp.on('message', (msg, rinfo) => {
      const txt = msg.toString('utf8').trim();
      if (txt === 'F9A_DISCOVER') {
        const ips = getLocalIpAddresses();
        // 優先回傳與發問學生端同網段 (/24 或 /16) 的真實區網 IP，避免回傳到虛擬網卡 IP！
        const remoteParts = String(rinfo.address || '').split('.');
        let primaryIp = ips[0] || '127.0.0.1';
        if (remoteParts.length === 4 && rinfo.address !== '127.0.0.1') {
          const same24 = ips.find(ip => {
            const p = ip.split('.');
            return p[0] === remoteParts[0] && p[1] === remoteParts[1] && p[2] === remoteParts[2];
          });
          const same16 = same24 || ips.find(ip => {
            const p = ip.split('.');
            return p[0] === remoteParts[0] && p[1] === remoteParts[1];
          });
          if (same16) primaryIp = same16;
        }
        const reply = JSON.stringify({
          app: 'FAI_F9A_DRONE_SOCCER',
          ip: primaryIp,
          ips,
          port: activePort,
          url: `http://${primaryIp}:${activePort}/`,
          host: os.hostname()
        });
        const buf = Buffer.from(reply, 'utf8');
        udp.send(buf, 0, buf.length, rinfo.port, rinfo.address, () => {});
      }
    });
    udp.bind(DISCOVERY_UDP_PORT, '0.0.0.0', () => {
      try { udp.setBroadcast(true); } catch (_) {}
    });
  } catch (_) {}
}

function startServer(port) {
  const server = http.createServer((req, res) => {
    serveStatic(req, res);
  });

  setupWebSocketUpgrade(server);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      if (process.argv.includes('--open') && port === DEFAULT_PORT) {
        http.get(`http://localhost:${port}/api/lan-info`, (res) => {
          if (res.statusCode === 200) {
            printServerBanner(port, true);
            openBrowserUrl(`http://localhost:${port}/`);
            setTimeout(() => process.exit(0), 1500);
          } else {
            startServer(port + 1);
          }
        }).on('error', () => {
          startServer(port + 1);
        });
        return;
      }
      console.warn(`[Server] Port ${port} is in use, attempting ${port + 1}...`);
      startServer(port + 1);
    } else {
      console.error('[Server] Error:', err);
    }
  });

  server.listen(port, HOST, () => {
    activePort = port;
    ensureSystemSettingsLoaded(true).catch(() => {});
    if (process.env.NODE_ENV !== 'production') {
      startLanDiscoveryResponder();
    }
    printServerBanner(port, false);

    if (process.argv.includes('--open')) {
      openBrowserUrl(`http://localhost:${port}/`);
    }
  });
}

startServer(DEFAULT_PORT);
