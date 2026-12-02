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
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json'
};

function getLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push(iface.address);
      }
    }
  }
  return addresses;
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
      foulMode: normalizeFoulMode(opts.foulMode || 'PENALTY_SHOOTOUT'),
      hasPassword: !!opts.hasPassword && String(opts.password || '').length > 0,
      password: opts.hasPassword ? String(opts.password || '').slice(0, 20) : '',
      aiFill: typeof opts.aiFill === 'boolean' ? opts.aiFill : true,
      difficulty: opts.difficulty || 'BASIC',
      hostClientId: null,
      matchActive: false,
      matchHumanSeats: new Set(), // 開賽時由真人佔用的席位快照（中途離線時保持停駐原地，不轉交 AI）
      createdAt: Date.now(),
      seats: new Map(), // 'RED_0' .. 'BLUE_2' or 'STRIKER_1'..'STRIKER_40' -> clientId
      clients: new Map(), // clientId -> clientObj
      pendingSwaps: new Map(), // requestId -> { fromClientId, toClientId, fromSeat, toSeat, createdAt }
      timedScores: new Map() // clientId -> { clientId, name, seat, goals, fouls, finished, updatedAt }
    });
  }
  return rooms.get(roomId);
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
    const hostClient = room.hostClientId ? room.clients.get(room.hostClientId) : null;
    list.push({
      id: room.id,
      roomName: room.roomName || room.id,
      mpMode: room.mpMode,
      subclass: room.subclass,
      foulMode: normalizeFoulMode(room.foulMode),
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
      hasGamepad: c.hasGamepad,
      ready: c.ready
    } : null;
  }
  const players = [];
  for (const c of room.clients.values()) {
    players.push({
      id: c.id,
      name: c.name,
      seat: c.seat,
      hasGamepad: c.hasGamepad,
      isHost: c.id === room.hostClientId
    });
  }
  return {
    type: 'room_state',
    roomId: room.id,
    roomName: room.roomName || room.id,
    hasPassword: !!room.hasPassword,
    mpMode: room.mpMode,
    subclass: room.subclass,
    foulMode: normalizeFoulMode(room.foulMode),
    aiFill: room.aiFill,
    difficulty: room.difficulty,
    hostClientId: room.hostClientId,
    matchActive: room.matchActive,
    matchHumanSeats: room.matchActive && room.matchHumanSeats ? Array.from(room.matchHumanSeats) : [],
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
  if (room.hostClientId === client.id) {
    room.hostClientId = null;
    ensureRoomHost(room);
  }
  if (room.clients.size === 0) {
    room.matchActive = false;
    if (room.matchHumanSeats) room.matchHumanSeats.clear();
    rooms.delete(room.id);
  } else {
    broadcastRoom(room, serializeRoomState(room));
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
    if (msg.name) client.name = String(msg.name).slice(0, 20);
    sendWs(client, { type: 'room_list', rooms: serializeRoomList() });
    return;
  }

  if (msg.type === 'leave_room') {
    removeClientFromRoom(client);
    sendWs(client, { type: 'left_room' });
    return;
  }

  if (msg.type === 'create_room') {
    if (msg.deviceId) client.deviceId = String(msg.deviceId).slice(0, 40);
    if (msg.name) client.name = String(msg.name).slice(0, 20);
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

    sendWs(client, { type: 'welcome', clientId: client.id, seat: client.seat, roomId: room.id, roomName: room.roomName });
    broadcastRoom(room, serializeRoomState(room));
    broadcastRoomListToAll();
    return;
  }

  if (msg.type === 'join_room') {
    const targetRoomId = String(msg.roomId || '').trim().slice(0, 40);
    if (msg.deviceId) client.deviceId = String(msg.deviceId).slice(0, 40);
    if (msg.name) client.name = String(msg.name).slice(0, 20);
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

    // 密碼驗證
    if (room.hasPassword && String(msg.password || '').trim() !== room.password) {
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

    // 防幽靈機制：同一裝置重新整理連入，立即移除舊幽靈連線
    if (client.deviceId) {
      for (const existing of Array.from(room.clients.values())) {
        if (existing.id !== client.id && existing.deviceId && existing.deviceId === client.deviceId) {
          existing.closed = true;
          removeClientFromRoom(existing);
          try { existing.socket.destroy(); } catch (_) {}
        }
      }
    }

    // 確認房間是否已滿
    const seatOrder = getSeatOrderForMode(room.mpMode);
    let freeSeat = null;
    for (const s of seatOrder) {
      if (!room.seats.has(s)) {
        freeSeat = s;
        break;
      }
    }
    if (!freeSeat && !room.clients.has(client.id)) {
      sendWs(client, { type: 'join_error', reason: 'ROOM_FULL', roomId: room.id, message: '此房間人數已滿！' });
      return;
    }

    client.roomId = room.id;
    room.clients.set(client.id, client);

    if (!client.seat || !seatOrder.includes(client.seat) || (room.seats.get(client.seat) && room.seats.get(client.seat) !== client.id)) {
      const assigned = freeSeat || 'SPECTATOR';
      if (assigned !== 'SPECTATOR') {
        room.seats.set(assigned, client.id);
      }
      client.seat = assigned;
    }

    ensureRoomHost(room);
    sendWs(client, { type: 'welcome', clientId: client.id, seat: client.seat, roomId: room.id, roomName: room.roomName });
    broadcastRoom(room, serializeRoomState(room));
    broadcastRoomListToAll();
    return;
  }

  const room = client.roomId ? rooms.get(client.roomId) : null;
  if (!room) return;

  if (msg.type === 'claim_seat') {
    const desiredSeat = String(msg.seat || '');
    if (!VALID_SEATS.includes(desiredSeat)) return;
    if (msg.name) client.name = String(msg.name).slice(0, 20);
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
    if (msg.name) client.name = String(msg.name).slice(0, 20);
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
          hostName: newHost ? newHost.name : '選手'
        });
      }
    }
    return;
  }

  if (msg.type === 'update_profile') {
    if (msg.name) client.name = String(msg.name).slice(0, 20);
    if (typeof msg.hasGamepad === 'boolean') client.hasGamepad = msg.hasGamepad;
    broadcastRoom(room, serializeRoomState(room));
    broadcastRoomListToAll();
    return;
  }

  if (msg.type === 'room_config') {
    if (msg.roomName) room.roomName = String(msg.roomName).trim().slice(0, 28) || room.roomName;
    if (msg.subclass === 'F9A-A' || msg.subclass === 'F9A-B') room.subclass = msg.subclass;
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
    room.timedScores.set(client.id, {
      clientId: client.id,
      name: client.name || '選手',
      seat: client.seat || '',
      goals: Math.max(0, Number(msg.goals || 0)),
      fouls: Math.max(0, Number(msg.fouls || 0)),
      finished: false,
      updatedAt: Date.now()
    });
    // 比賽進行中僅靜默儲存成績於伺服器，不向其他選手廣播，避免干擾獨立球場專注度
    return;
  }

  if (msg.type === 'timed_score_submit') {
    if (room.mpMode !== 'MP_TIMED_SHOOTING') return;
    if (!room.timedScores) room.timedScores = new Map();
    room.timedScores.set(client.id, {
      clientId: client.id,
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
      if (room.matchHumanSeats) room.matchHumanSeats.clear();
      broadcastRoomListToAll();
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
    room.matchActive = false;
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
    room.hostClientId = client.id;
    room.matchActive = true;
    if (msg.mpMode && msg.mpMode !== room.mpMode) {
      room.mpMode = String(msg.mpMode);
      reassignRoomSeatsForMode(room);
    }
    if (msg.subclass === 'F9A-A' || msg.subclass === 'F9A-B') room.subclass = msg.subclass;
    if (msg.foulMode === 'DEDUCT_POINT' || msg.foulMode === 'PENALTY_SHOOTOUT') {
      room.foulMode = msg.foulMode;
    }
    if (typeof msg.aiFill === 'boolean') room.aiFill = msg.aiFill;
    if (msg.difficulty) room.difficulty = String(msg.difficulty);

    // 若為「多人 1 分鐘穿環競賽」，重置所有參賽選手的獨立球場計分表
    if (room.mpMode === 'MP_TIMED_SHOOTING') {
      room.timedScores = new Map();
      for (const c of room.clients.values()) {
        if (!c.closed && c.seat && c.seat !== 'SPECTATOR') {
          room.timedScores.set(c.id, {
            clientId: c.id,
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

    // 快照本場開賽時的所有真人席位：比賽途中若有人斷線或離開，其球機將停駐原地而不轉由 AI 接管
    room.matchHumanSeats = new Set();
    for (const [seat, cid] of room.seats.entries()) {
      const occ = room.clients.get(cid);
      if (occ && !occ.closed && seat !== 'SPECTATOR') {
        room.matchHumanSeats.add(seat);
      }
    }

    broadcastRoom(room, serializeRoomState(room));
    broadcastRoomListToAll();
    broadcastRoom(room, {
      type: 'match_start',
      mpMode: room.mpMode,
      subclass: room.subclass,
      foulMode: normalizeFoulMode(room.foulMode),
      aiFill: room.aiFill,
      difficulty: room.difficulty,
      hostClientId: room.hostClientId,
      matchHumanSeats: Array.from(room.matchHumanSeats),
      seats: serializeRoomState(room).seats
    });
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
    // Host broadcasts authoritative match & 6-drone state to all peers in the room
    if (room.hostClientId !== client.id) {
      room.hostClientId = client.id;
    }
    broadcastRoom(room, {
      type: 'world_state',
      hostClientId: client.id,
      state: msg.state
    }, client.id);
    return;
  }

  if (msg.type === 'match_event') {
    broadcastRoom(room, {
      type: 'match_event',
      from: client.id,
      event: msg.event
    }, client.id);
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
    // 連線瞬間主動推送目前所有線上房間列表給大廳瀏覽者
    sendWs(client, { type: 'room_list', rooms: serializeRoomList() });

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
        }
      }
    });

    socket.on('close', () => {
      client.closed = true;
      allClients.delete(client);
      removeClientFromRoom(client);
    });

    socket.on('error', () => {
      client.closed = true;
      allClients.delete(client);
      removeClientFromRoom(client);
    });
  });

  // 伺服器端幽靈連線清道夫 (每 3 秒檢查一次：送出 WebSocket Ping 並踢除 9 秒無回應的斷線幽靈)
  setInterval(() => {
    const now = Date.now();
    const pingFrame = Buffer.from([0x89, 0x00]);
    for (const c of Array.from(allClients)) {
      if (c.closed || !c.socket || c.socket.destroyed || (now - (c.lastActivityAt || 0)) > 9000) {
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

function serveStatic(req, res) {
  let reqUrl = req.url.split('?')[0];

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
    // 安全白名單防護：僅允許讀取前端靜態資源，禁止從網頁下載 server.js / package.json / render.yaml / .bat / .md 等伺服器檔
    const lowerSan = sanitizedPath.replace(/\\/g, '/').toLowerCase();
    const isBlockedFile = /(^|\/)(server\.js|package\.json|render\.yaml|build_bundle\.js|.*\.bat|.*\.md|.*\.zip|.*\.env)$/i.test(lowerSan);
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
    const isVendorAsset = filePath.replace(/\\/g, '/').includes('/vendor/');
    const cacheControl = isVendorAsset ? 'public, max-age=86400' : 'public, no-cache';
    const isCompressible = COMPRESSIBLE_EXTS.has(ext);
    const acceptsGzip = isCompressible && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));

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
        const primaryIp = ips[0] || '127.0.0.1';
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
