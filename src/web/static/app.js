"use strict";

/* ------------------------------------------------------------------ *
 * Battleship — static two-player P2P client (GitHub Pages friendly).
 *
 * There is no game server at runtime. The host registers the PeerJS id
 * "battleship-<CODE>" with the public PeerJS broker, the guest connects
 * to that id, and the two browsers then talk directly over a WebRTC
 * DataConnection. Each browser keeps its own fleet locally and resolves
 * the shots fired at it, so neither side ever sends its ship positions.
 *
 * JSON events exchanged over the DataConnection:
 *   join      { name }                          both ways (handshake)
 *   ready     { ready, round }                  fleet placed / un-readied
 *   shot      { r, c, round }                   attacker -> defender
 *   result    { r, c, outcome, shipName, cells, round }
 *                                               defender -> attacker;
 *                                               outcome: miss|hit|sink,
 *                                               cells only when sunk
 *   game_over { winner }                        loser -> winner
 *   rematch   { round }                         either side, from banner
 *
 * The host takes the first turn once both players are ready.
 * (src/web/server.py is untouched; it can still serve these files, but
 * this client no longer polls it.)
 * ------------------------------------------------------------------ */

const BOARD_SIZE = 10;

const STATE = {
  room: null,
  slot: null,            // 0 = host, 1 = guest
  isHost: false,
  name: "",
  opponentName: "Opponent",
  phase: "lobby",        // lobby -> placing -> battle -> over
  round: 1,
  // placement editor (local only; ship positions never leave this browser)
  placed: {},            // name -> {row,col,orientation}
  currentShip: null,     // ship name being placed next
  orientation: "horizontal",
  // battle state (local view)
  youReady: false,
  opponentReady: false,
  yourTurn: false,
  awaitingResult: false, // a shot of ours is in flight
  winner: null,          // winner's name, when phase === "over"
  winnerIsMe: false,
  disconnected: false,
  log: [],
  incomingShots: new Set(),   // "r,c" the opponent has fired at us
  ownShipHits: {},            // ship name -> hits taken
  enemyShots: new Map(),      // "r,c" -> "miss" | "hit" | "sink"
  enemyShipHits: {},          // enemy ship name -> hits we have scored
  enemySunkShips: {},         // enemy ship name -> cells, once sunk
  lastIncoming: null,         // {r,c,outcome,at} for bomb animation
  lastOutgoing: null,
  unlitCells: new Set(),      // "own:r,c"/"enemy:r,c" hit but fire not lit yet
  impactAt: 0,                // when our fired weapon lands (camera timing)
  opponentCountry: "us",
  vsComputer: null,
  offlineCode: false,   // plane mode: 2 devices, codes read aloud, no network      // null | "easy" | "normal" | "hard"
  opponentFlagDesign: null,
  turnCount: 0,               // shots we have fired this round
  specialLastUsed: {},        // special id -> turnCount when last used
  armedSpecial: null,         // special armed for our next shot
  revealedCells: new Set(),   // enemy cells shown by Spy Satellite
  // PeerJS plumbing
  peer: null,
  conn: null,
  connected: false,      // join handshake completed
  leaving: false,
};

const FLEET = [
  { name: "Carrier", length: 5 },
  { name: "Battleship", length: 4 },
  { name: "Cruiser", length: 3 },
  { name: "Submarine", length: 3 },
  { name: "Destroyer", length: 2 },
];

// Bump this whenever app.js changes so the browser fetches the new file (it is
// loaded via app.js?v=<BUILD>) and so we can tell which code is actually
// running from the little badge on the landing screen.
const BUILD = "v66";

// ICE servers for NAT traversal. PeerJS's defaults only offer UDP TURN,
// which fails on networks that block UDP; the extra relays below include
// TURN over TCP/TLS on port 443 so restrictive networks can still connect.
const PEER_OPTS = {
  config: {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      {
        urls: [
          "turn:openrelay.metered.ca:80",
          "turn:openrelay.metered.ca:443",
          "turn:openrelay.metered.ca:443?transport=tcp",
          "turns:openrelay.metered.ca:443?transport=tcp",
        ],
        username: "openrelayproject",
        credential: "openrelayproject",
      },
    ],
  },
};

/* -------------------------- DOM helpers -------------------------- */
const $ = (sel) => document.querySelector(sel);
const els = {
  landing: $("#landing"),
  lobby: $("#lobby"),
  game: $("#game"),
  name: $("#name"),
  btnCreate: $("#btn-create"),
  btnJoin: $("#btn-join"),
  joinBox: $("#join-box"),
  code: $("#code"),
  btnJoinGo: $("#btn-join-go"),
  landingMsg: $("#landing-msg"),
  lobbyCode: $("#lobby-code"),
  btnCopy: $("#lobby-copy"),
  lobbyWait: $("#lobby-wait"),
  tbPhase: $("#tb-phase"),
  tbTurn: $("#tb-turn"),
  btnLeave: $("#btn-leave"),
  ownBoard: $("#own-board"),
  enemyBoard: $("#enemy-board"),
  capOwnSub: $("#cap-own-sub"),
  capEnemySub: $("#cap-enemy-sub"),
  placement: $("#placement"),
  placeFleet: $("#place-fleet"),
  btnOrient: $("#btn-orient"),
  orientLabel: $("#orient-label"),
  btnRandom: $("#btn-random"),
  btnClear: $("#btn-clear"),
  btnReady: $("#btn-ready"),
  placeHint: $("#place-hint"),
  banner: $("#banner"),
  ownFleet: $("#own-fleet"),
  enemyFleet: $("#enemy-fleet"),
  log: $("#log"),
  build: $("#build-badge"),
};

/* ---------------- DEBUG (visible on-page + console) ---------------- */
// Phones (Safari) have no JS console, so we ALSO show a live readout pinned to
// the bottom of the page.  The pinned bar covers the action buttons (it was
// blocking the Ready button), so it is OFF by default.  Flip DEBUG back to true
// to re-show the on-screen log; dbg() calls below stay in place as no-ops.
const DEBUG =
  typeof location !== "undefined" &&
  new URLSearchParams(location.search).has("debug");
let _dbgEl = null;
function dbg(tag, data) {
  if (!DEBUG) return;
  const line = `[${tag}] ` + (data === undefined ? "" : JSON.stringify(data));
  if (typeof console !== "undefined") console.log(line);
  if (!_dbgEl) {
    _dbgEl = document.createElement("div");
    _dbgEl.id = "debug-bar";
    _dbgEl.style.cssText =
      "position:fixed;left:0;right:0;bottom:0;z-index:99999;" +
      "background:#000c;color:#7CFC00;font:11px/1.4 monospace;" +
      "white-space:pre-wrap;max-height:34vh;overflow:auto;padding:4px 8px;" +
      "border-top:1px solid #333;";
    document.body.appendChild(_dbgEl);
  }
  _dbgEl.textContent += line + "\n";
  const lines = _dbgEl.textContent.split("\n");
  if (lines.length > 31) _dbgEl.textContent = lines.slice(-30).join("\n");
}
// eslint-disable-next-line no-unused-expressions
dbg("boot", { build: BUILD, url: location.href });

function setMsg(text, kind) {
  els.landingMsg.textContent = text || "";
  els.landingMsg.className = "msg" + (kind ? " " + kind : "");
  if (text && els.landingMsg.scrollIntoView)
    try { els.landingMsg.scrollIntoView({ block: "nearest" }); } catch (e) {}
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function coordLabel(r, c) {
  return String.fromCharCode(65 + c) + (r + 1);
}

function addLog(msg) {
  STATE.log.push(msg);
  if (STATE.log.length > 40) STATE.log = STATE.log.slice(-40);
}

/* --------------------- Game rules (ported) ----------------------- *
 * Minimal port of src/game/types.py + src/game/board.py, plus the
 * no-touching placement rule the web server enforced: 10x10 grid, the
 * standard fleet, ships may not touch even diagonally, and hit / miss /
 * sunk / win detection.                                              */

function inBounds(r, c) {
  return r >= 0 && r < BOARD_SIZE && c >= 0 && c < BOARD_SIZE;
}

function shipCells(name, length, row, col, orientation) {
  const cells = [];
  for (let i = 0; i < length; i++) {
    const rr = orientation === "horizontal" ? row : row + i;
    const cc = orientation === "horizontal" ? col + i : col;
    cells.push([rr, cc]);
  }
  return cells;
}

// Returns {ok, reason}.  reason is one of "oob" | "touch" | null so the UI can
// tell the player *why* a placement was rejected (off the edge vs. too close),
// which is the difference between "I can't place anything" and "this spot is
// just invalid".
function fleetValid(list) {
  const occ = new Set();
  const seen = new Set();
  for (const it of list) {
    const def = FLEET.find((f) => f.name === it.name);
    if (!def || seen.has(it.name)) return { ok: false, reason: "touch" };
    seen.add(it.name);
    const cells = shipCells(it.name, def.length, it.row, it.col, it.orientation);
    for (const [r, c] of cells) {
      if (!inBounds(r, c)) return { ok: false, reason: "oob" };
    }
    for (const [r, c] of cells) {
      if (occ.has(r + "," + c)) return { ok: false, reason: "touch" };
      for (let dr = -1; dr <= 1; dr++)
        for (let dc = -1; dc <= 1; dc++) {
          const key = (r + dr) + "," + (c + dc);
          if (key !== r + "," + c && occ.has(key))
            return { ok: false, reason: "touch" };
        }
    }
    for (const [r, c] of cells) occ.add(r + "," + c);
  }
  return { ok: true, reason: null };
}

function currentFleetSpecs() {
  return Object.entries(STATE.placed).map(([name, p]) => ({
    name, row: p.row, col: p.col, orientation: p.orientation,
  }));
}

function fleetComplete() {
  return Object.keys(STATE.placed).length === FLEET.length &&
    fleetValid(currentFleetSpecs()).ok;
}

// Resolve a shot fired at OUR fleet. Returns {outcome, shipName, cells}
// where outcome is "miss" | "hit" | "sink" ("invalid" for a duplicate or
// out-of-bounds shot), shipName is null on a miss, and cells lists the
// sunk ship's cells (empty otherwise).
function resolveIncomingShot(r, c, oneShot) {
  if (!inBounds(r, c) || STATE.incomingShots.has(r + "," + c)) {
    return { outcome: "invalid", shipName: null, cells: [] };
  }
  STATE.incomingShots.add(r + "," + c);
  for (const f of FLEET) {
    const p = STATE.placed[f.name];
    if (!p) continue;
    const cells = shipCells(f.name, f.length, p.row, p.col, p.orientation);
    if (cells.some(([rr, cc]) => rr === r && cc === c)) {
      if (STATE.shieldUp) {
        STATE.shieldUp = false;
        return { outcome: "miss", shipName: null, cells: [], shieldBlocked: true };
      }
      STATE.ownShipHits[f.name] = oneShot ? f.length
        : (STATE.ownShipHits[f.name] || 0) + 1;
      const sunk = STATE.ownShipHits[f.name] >= f.length;
      return {
        outcome: sunk ? "sink" : "hit",
        shipName: f.name,
        cells: sunk ? cells : [],
      };
    }
  }
  return { outcome: "miss", shipName: null, cells: [] };
}

function ownFleetSunk() {
  return fleetComplete() && FLEET.every(
    (f) => (STATE.ownShipHits[f.name] || 0) >= f.length);
}

// Random non-touching fleet, ported from server.py's random_fleet():
// retry whole fleets, then fall back to a guaranteed-valid layout so
// "Random" can never report an invalid fleet.
function randomFleetSpecs() {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const specs = tryRandomFleet();
    if (specs) return specs;
  }
  const rows = [0, 2, 4, 6, 8];
  return FLEET.map((f, i) => ({
    name: f.name, row: rows[i], col: 0, orientation: "horizontal",
  }));
}

function tryRandomFleet() {
  const occupied = new Set();
  const blocked = (r, c) => {
    for (let dr = -1; dr <= 1; dr++)
      for (let dc = -1; dc <= 1; dc++)
        if (occupied.has((r + dr) + "," + (c + dc))) return true;
    return false;
  };
  const out = [];
  for (const f of FLEET) {
    let placed = false;
    for (let i = 0; i < 500 && !placed; i++) {
      const orientation = Math.random() < 0.5 ? "horizontal" : "vertical";
      const row = Math.floor(Math.random() *
        (orientation === "vertical" ? BOARD_SIZE - f.length + 1 : BOARD_SIZE));
      const col = Math.floor(Math.random() *
        (orientation === "horizontal" ? BOARD_SIZE - f.length + 1 : BOARD_SIZE));
      const cells = shipCells(f.name, f.length, row, col, orientation);
      if (cells.every(([r, c]) => inBounds(r, c) && !blocked(r, c))) {
        for (const [r, c] of cells) occupied.add(r + "," + c);
        out.push({ name: f.name, row, col, orientation });
        placed = true;
      }
    }
    if (!placed) return null;
  }
  return out;
}

/* --------------------- Play vs Computer (AI) --------------------- *
 * The computer is a local opponent: send() routes our messages to
 * aiReceive() instead of PeerJS, and the AI answers through the same
 * handleMessage() a human opponent would use. Levels:
 *   easy   - fires at random, ignores hits
 *   normal - hunts on a checkerboard, targets around hits
 *   hard   - probability-density targeting (counts every placement)   */
const AI = { fleet: [], hits: {}, shots: new Map(), unsunkHits: new Set(),
             sunkShips: new Set(), timer: null };
function aiNewFleet() {
  AI.fleet = randomFleetSpecs();
  AI.hits = {}; AI.shots = new Map(); AI.unsunkHits = new Set();
  AI.sunkShips = new Set();
  if (AI.timer) { clearTimeout(AI.timer); AI.timer = null; }
}
function startVsComputer(level) {
  destroyPeer();
  STATE.offlineCode = false;
  STATE.vsComputer = level;
  STATE.name = els.name.value.trim() || "Sailor";
  STATE.isHost = true;
  STATE.room = null;
  STATE.opponentName = "Computer · " + level[0].toUpperCase() + level.slice(1);
  STATE.opponentCountry = COUNTRIES[Math.floor(Math.random() * COUNTRIES.length)].id;
  STATE.opponentFlagDesign = null;
  STATE.log = [];
  STATE.disconnected = false;
  aiNewFleet();
  resetRound(1);
  STATE.opponentReady = true;
  addLog("🤖 Playing vs " + STATE.opponentName + ". Place your fleet, then Ready!");
  showScreen("game");
  render();
}
/* Offline 2-player (plane mode): no internet, so the two devices trade
   short codes read aloud — FIRE-E5, then MISS-E5 / HIT-E5 / SINK-... */
function startOffline(first) {
  destroyPeer();
  STATE.vsComputer = null;
  STATE.offlineCode = true;
  STATE.name = els.name.value.trim() || "Sailor";
  STATE.isHost = !!first;
  STATE.room = null;
  STATE.opponentName = "Opponent (offline)";
  STATE.opponentCountry = "us";
  STATE.opponentFlagDesign = null;
  STATE.log = [];
  STATE.disconnected = false;
  resetRound(1);
  STATE.opponentReady = true;
  addLog("✈️ Offline 2-player: both place fleets + Ready. " +
    (first ? "You shoot first." : "Opponent shoots first — enter their FIRE code below."));
  showScreen("game");
  render();
  offlinePanel("Place your fleet, then Ready. Codes appear here.");
}
function offlinePanel(codeText) {
  const panel = document.querySelector("#offline-panel");
  const code = document.querySelector("#offline-code");
  if (panel) panel.classList.toggle("hidden", !STATE.offlineCode);
  if (code && codeText) code.textContent = codeText;
  if (panel && STATE.offlineCode && panel.scrollIntoView) panel.scrollIntoView({ block: "nearest" });
}
function offlineSend(msg) {
  if (msg.type === "shot") {
    offlinePanel("Tell your opponent:  FIRE-" + coordLabel(msg.r, msg.c) +
      "   — then enter the result code they give you.");
  } else if (msg.type === "result") {
    let code = msg.outcome.toUpperCase() + "-" + coordLabel(msg.r, msg.c);
    if (msg.outcome === "sink" && msg.shipName)
      code += "-" + msg.shipName + "-" + (msg.cells || []).map(([r, c]) => coordLabel(r, c)).join("-");
    STATE._offlineResultCode = code;
    offlinePanel("Tell your opponent:  " + code + "   — then take your shot.");
  } else if (msg.type === "game_over") {
    offlinePanel("Tell your opponent:  " + (STATE._offlineResultCode || "SINK") + "-WIN  🏆 They win!");
  } else if (msg.type === "rematch") {
    offlinePanel("Offline rematch: place your fleet, then Ready.");
  } else if (msg.type === "ready") {
    offlinePanel(STATE.phase === "battle"
      ? (STATE.yourTurn ? "Your turn — tap Enemy Waters to fire."
                        : "Opponent's turn — enter their FIRE code below.")
      : "Ready! Waiting for the first FIRE code / your first shot.");
  } else {
    addLog("✈️ That needs a connection — not available in offline mode.");
  }
  return true;
}
function parseCoord(s) {
  const m = /^([A-J])(10|[1-9])$/.exec(s || "");
  return m ? [parseInt(m[2], 10) - 1, m[1].charCodeAt(0) - 65] : null;
}
function offlineEnter(raw) {
  const parts = String(raw || "").toUpperCase().trim().split(/[\s-]+/).filter(Boolean);
  if (!parts.length) return;
  if (parts[0] === "FIRE") {
    const rc = parseCoord(parts[1]);
    if (!rc) { offlinePanel("That FIRE code looks wrong — example: FIRE-E5"); return; }
    handleMessage({ type: "shot", r: rc[0], c: rc[1], round: STATE.round });
    return;
  }
  if (["MISS", "HIT", "SINK"].includes(parts[0])) {
    const rc = parseCoord(parts[1]);
    if (!rc) { offlinePanel("That result code looks wrong — example: HIT-E5"); return; }
    let shipName = null, cells = [];
    if (parts[0] === "SINK") {
      shipName = FLEET.map((f) => f.name).find((n) => n.toUpperCase() === parts[2]) || null;
      cells = parts.slice(3).map(parseCoord).filter(Boolean);
    }
    handleMessage({ type: "result", r: rc[0], c: rc[1],
      outcome: parts[0].toLowerCase(), shipName, cells, extra: [], round: STATE.round });
    if (parts.includes("WIN")) handleMessage({ type: "game_over" });
    else offlinePanel("Got it. Opponent's turn — enter their FIRE code when they shoot.");
    return;
  }
  offlinePanel("Enter a FIRE code (FIRE-E5) or a result code (MISS-E5 / HIT-E5 / SINK-...).");
}

/* Continue this match offline (airport -> plane): both tap Go offline
   while still connected; then the same board/turn continues by codes.
   If the opponent has not tapped it, a waiting page names them. */
function offlineOverlay(html) {
  const ov = document.querySelector("#offline-wait");
  if (!ov) return;
  if (!html) { ov.classList.add("hidden"); ov.innerHTML = ""; return; }
  ov.innerHTML = html;
  ov.classList.remove("hidden");
}
function activateOfflineContinuation() {
  STATE.offlineWaiting = false;
  STATE.offlineCode = true;
  destroyPeer();
  offlineOverlay(null);
  if (STATE._offlineRematch) {
    STATE._offlineRematch = false;
    resetRound(STATE.round + 1);
  }
  STATE.opponentReady = true;
  addLog("✈️ Now offline — same match continues by codes with " + STATE.opponentName + ".");
  showScreen("game");
  render();
  if (STATE.phase === "placing") offlinePanel("Offline rematch: place your fleet, then Ready. " +
    (STATE.isHost ? "You shoot first." : STATE.opponentName + " shoots first."));
  else if (STATE.awaitingResult && STATE._lastShot)
    offlinePanel("Tell your opponent:  FIRE-" + coordLabel(STATE._lastShot[0], STATE._lastShot[1]) +
      "   — then enter the result code they give you.");
  else if (STATE.yourTurn) offlinePanel("✈️ Offline — your turn, tap Enemy Waters to fire.");
  else offlinePanel("✈️ Offline — " + STATE.opponentName + "'s turn. Enter their FIRE code below.");
  saveResume();
}
function requestGoOffline(rematch) {
  if (STATE.offlineCode) { if (rematch) { STATE._offlineRematch = true; activateOfflineContinuation(); } return; }
  STATE._offlineRematch = !!rematch;
  STATE.offlineWaiting = true;
  const sent = send({ type: "go-offline", rematch: !!rematch });
  offlineOverlay(
    `<div class="offline-wait-card"><h2>✈️ Going offline…</h2>` +
    `<p>Waiting for <b>${escapeHtml(STATE.opponentName || "your opponent")}</b> to tap ` +
    `<b>✈️ Go offline</b> on their device.` +
    (sent ? "" : "<br>(No connection right now — they may already be offline.)") + `</p>` +
    `<p>Once you both tap it, this same match continues with no wifi — ` +
    `you read short codes to each other (FIRE-E5 → HIT-E5).</p>` +
    `<button class="btn btn-primary" id="btn-offline-anyway">Start offline anyway</button> ` +
    `<button class="btn" id="btn-offline-cancel">Cancel</button></div>`);
  const anyway = document.querySelector("#btn-offline-anyway");
  if (anyway) anyway.addEventListener("click", activateOfflineContinuation);
  const cancel = document.querySelector("#btn-offline-cancel");
  if (cancel) cancel.addEventListener("click", () => {
    STATE.offlineWaiting = false; STATE._offlineRematch = false; offlineOverlay(null);
  });
}
function onGoOfflineRequest(msg) {
  if (STATE.offlineCode) return;
  if (STATE.offlineWaiting) {           // we tapped first, they tapped too
    STATE._offlineRematch = STATE._offlineRematch || !!msg.rematch;
    send({ type: "go-offline-ack", rematch: STATE._offlineRematch });
    activateOfflineContinuation();
    return;
  }
  offlineOverlay(
    `<div class="offline-wait-card"><h2>✈️ Continue offline?</h2>` +
    `<p><b>${escapeHtml(STATE.opponentName || "Your opponent")}</b> wants to continue ` +
    `this match offline (no wifi needed — short codes read aloud).</p>` +
    `<button class="btn btn-primary" id="btn-offline-accept">✈️ Go offline</button> ` +
    `<button class="btn" id="btn-offline-decline">Not yet</button></div>`);
  const accept = document.querySelector("#btn-offline-accept");
  if (accept) accept.addEventListener("click", () => {
    STATE._offlineRematch = !!msg.rematch;
    send({ type: "go-offline-ack", rematch: STATE._offlineRematch });
    activateOfflineContinuation();
  });
  const decline = document.querySelector("#btn-offline-decline");
  if (decline) decline.addEventListener("click", () => offlineOverlay(null));
}
function aiReceive(msg) {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "shot") {
    const { r, c } = msg;
    const aiResolve = (rr, cc, oneShot) => {
      for (const spec of AI.fleet) {
        const def = FLEET.find((f) => f.name === spec.name);
        const sc = shipCells(spec.name, def.length, spec.row, spec.col, spec.orientation);
        if (sc.some(([sr, scl]) => sr === rr && scl === cc)) {
          AI.hits[spec.name] = oneShot ? def.length : (AI.hits[spec.name] || 0) + 1;
          const sunk = AI.hits[spec.name] >= def.length;
          return { outcome: sunk ? "sink" : "hit", shipName: spec.name,
                   cells: sunk ? sc : [] };
        }
      }
      return { outcome: "miss", shipName: null, cells: [] };
    };
    const main = aiResolve(r, c, !!msg.oneShot);
    let { outcome, shipName, cells } = main;
    const extra = [];
    if (msg.carpet) {
      for (const [dr, dc] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const nr = r + dr, nc = c + dc;
        if (!inBounds(nr, nc)) continue;
        const er = aiResolve(nr, nc, false);
        extra.push({ r: nr, c: nc, ...er });
      }
    }
    const round = STATE.round;
    setTimeout(() => {
      if (!STATE.vsComputer || STATE.round !== round) return;
      handleMessage({ type: "result", r, c, outcome, shipName, cells, extra, round });
      if (AI.fleet.every((s) => (AI.hits[s.name] || 0) >=
          FLEET.find((f) => f.name === s.name).length)) {
        setTimeout(() => handleMessage({ type: "game_over" }), 600);
      } else if (msg.again || (msg.secondChance && outcome === "miss")) {
        // Special attack: the player fires again, computer waits.
      } else {
        // Let the firing camera finish before the computer shoots back.
        AI.timer = setTimeout(aiFire, 3000);
      }
    }, 350);
  } else if (msg.type === "result") {
    // Result of the computer's own shot at us.
    AI.shots.set(msg.r + "," + msg.c, msg.outcome);
    if (msg.outcome === "hit") AI.unsunkHits.add(msg.r + "," + msg.c);
    if (msg.outcome === "sink") {
      if (msg.shipName) AI.sunkShips.add(msg.shipName);
      (msg.cells || []).forEach(([r, c]) => AI.unsunkHits.delete(r + "," + c));
    }
  } else if (msg.type === "rematch") {
    aiNewFleet();
    setTimeout(() => {
      STATE.opponentReady = true;
      addLog("🤖 " + STATE.opponentName + " is ready.");
      render();
    }, 400);
  } else if (msg.type === "freeze") {
    addLog("❄️ You froze the computer — it loses its next turn!");
  } else if (msg.type === "repair") {
    for (const cell of (msg.cells || []))
      if (Array.isArray(cell)) {
        AI.shots.delete(cell[0] + "," + cell[1]);
        AI.unsunkHits.delete(cell[0] + "," + cell[1]);
      }
  } else if (msg.type === "shield") {
    // Computer notes your shield; your own resolve blocks its hit.
  } else if (msg.type === "reveal-request") {
    const afloat = AI.fleet.filter((s) => (AI.hits[s.name] || 0) <
      FLEET.find((f) => f.name === s.name).length);
    if (afloat.length) {
      const spec = afloat[Math.floor(Math.random() * afloat.length)];
      const def = FLEET.find((f) => f.name === spec.name);
      setTimeout(() => handleMessage({ type: "reveal", name: spec.name,
        cells: shipCells(spec.name, def.length, spec.row, spec.col, spec.orientation) }), 500);
    }
  } else if (msg.type === "chat") {
    const lines = ["Nice shot! 🎯", "Hmm, calculating… 🤖", "You can't hide forever!",
                   "Beep boop. Your move.", "That was luck! 😤"];
    setTimeout(() => handleMessage({ type: "chat",
      text: lines[Math.floor(Math.random() * lines.length)] }), 900);
  } else if (msg.type === "emoji" || msg.type === "anim") {
    setTimeout(() => handleMessage({ type: "emoji", emoji: "🤖" }), 900);
  }
}
function aiPickTarget() {
  const open = [];
  for (let r = 0; r < BOARD_SIZE; r++)
    for (let c = 0; c < BOARD_SIZE; c++)
      if (!AI.shots.has(r + "," + c)) open.push([r, c]);
  if (!open.length) return null;
  const level = STATE.vsComputer;
  const rand = (arr) => arr[Math.floor(Math.random() * arr.length)];
  if (level === "easy") {
    // Extra gentle: purely random, and if the random pick would hit,
    // 60% of the time it "aims badly" and splashes somewhere empty.
    const pick = rand(open);
    const playerCells = new Set();
    for (const f of FLEET) {
      const p = STATE.placed[f.name];
      if (p) for (const [rr, cc] of shipCells(f.name, f.length, p.row, p.col, p.orientation))
        playerCells.add(rr + "," + cc);
    }
    if (playerCells.has(pick[0] + "," + pick[1]) && Math.random() < 0.6) {
      const misses = open.filter(([r, c]) => !playerCells.has(r + "," + c));
      if (misses.length) return rand(misses);
    }
    return pick;
  }
  const hits = [...AI.unsunkHits].map((k) => k.split(",").map(Number));
  const normalPick = () => {
    if (hits.length && Math.random() < 0.55) {
      // Extend a line of 2+ hits, else probe neighbours.
      const cand = [];
      for (const [r, c] of hits)
        for (const [dr, dc] of [[1,0],[-1,0],[0,1],[0,-1]]) {
          const nr = r + dr, nc = c + dc;
          if (inBounds(nr, nc) && !AI.shots.has(nr + "," + nc)) {
            const beyond = AI.unsunkHits.has((r - dr) + "," + (c - dc));
            cand.push({ cell: [nr, nc], w: beyond ? 2 : 1 });
          }
        }
      if (cand.length) {
        const pool = cand.flatMap((x) => Array(x.w).fill(x.cell));
        return rand(pool);
      }
    }
    const checker = open.filter(([r, c]) => (r + c) % 2 === 0);
    return rand(checker.length ? checker : open);
  };
  if (level === "normal") return normalPick();
  // Hard, but not too hard: about a third of its shots are only
  // Normal-smart instead of probability-perfect.
  if (Math.random() < 0.35) return normalPick();
  // hard: probability density over remaining ships
  const score = new Map();
  const blocked = (r, c) => {
    const v = AI.shots.get(r + "," + c);
    return v === "miss" || v === "sink";
  };
  for (const def of FLEET) {
    if (AI.sunkShips.has(def.name)) continue;
    for (const orient of ["horizontal", "vertical"])
      for (let r = 0; r < BOARD_SIZE; r++)
        for (let c = 0; c < BOARD_SIZE; c++) {
          const cells = shipCells(def.name, def.length, r, c, orient);
          if (!cells.every(([rr, cc]) => inBounds(rr, cc) && !blocked(rr, cc))) continue;
          const cover = cells.filter(([rr, cc]) => AI.unsunkHits.has(rr + "," + cc)).length;
          if (hits.length && cover === 0) continue;
          const w = 1 + cover * cover * 4;
          for (const [rr, cc] of cells)
            if (!AI.shots.has(rr + "," + cc))
              score.set(rr + "," + cc, (score.get(rr + "," + cc) || 0) + w);
        }
  }
  let best = -1; const bestCells = [];
  for (const [key, v] of score) {
    if (v > best) { best = v; bestCells.length = 0; bestCells.push(key); }
    else if (v === best) bestCells.push(key);
  }
  if (!bestCells.length) return rand(open);
  return rand(bestCells).split(",").map(Number);
}
function aiFire() {
  if (!STATE.vsComputer || STATE.phase !== "battle" || STATE.yourTurn) return;
  const t = aiPickTarget();
  if (!t) return;
  handleMessage({ type: "shot", r: t[0], c: t[1], round: STATE.round });
}

/* -------------------------- Networking --------------------------- */

function readRoomFromURL() {
  const q = new URLSearchParams(location.search);
  const qroom = q.get("room");
  const hash = location.hash.replace(/^#/, "");
  const hroom = hash ? new URLSearchParams(hash).get("room") : null;
  return (qroom || hroom || "").toUpperCase();
}

// Shareable link for this room. Built from the current path (not just the
// origin) so it keeps working under a GitHub Pages project subpath such
// as /battleship/?room=XXXX as well as at a domain root.
function roomURL(code) {
  const url = new URL(location.href);
  url.hash = "";
  url.search = "";
  url.searchParams.set("room", code);
  return url.toString();
}

function genCode() {
  // Same unambiguous alphabet the Python server used (no 0/O/1/I).
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return code;
}


/* ------------- Relay transport for watch / no-WebRTC devices -------------
   Watch browsers often have no RTCPeerConnection, so PeerJS Create/Join
   silently did nothing there. Fallback: relay the same JSON events via
   ntfy.sh pub/sub (WebSocket in, HTTPS POST out). The host always also
   listens on the relay, so a watch guest can join a phone/computer host,
   and a watch host can be joined by anyone (guest falls back to relay
   when the PeerJS id is not found). Ship positions are still never sent. */
const FORCE_RELAY = (() => { try {
  return new URLSearchParams(location.search).get("transport") === "relay";
} catch (e) { return false; } })();
const WEBRTC_OK = typeof RTCPeerConnection !== "undefined";
function relayTopics(code) {
  const base = "bs-" + String(code).toLowerCase() + "-x7k2";
  return { toHost: base + "-h", toGuest: base + "-g" };
}
let relaySeq = 0;
/* Minimal MQTT 3.1.1 client over WebSocket to public brokers.
   (ntfy.sh blocks publishing from other websites, so it cannot relay.)
   Connect to several brokers at once, publish to all, dedupe by _id:
   both players just need one broker in common. */
const RELAY_BROKERS = [
  "wss://mqtt.eclipseprojects.io:443/mqtt",
  "wss://broker.emqx.io:8084/mqtt",
  "wss://broker.hivemq.com:8884/mqtt",
  "wss://test.mosquitto.org:8081/mqtt",
];
function mqttStr(s) {
  const b = new TextEncoder().encode(s);
  return [b.length >> 8, b.length & 255, ...b];
}
function mqttPacket(type, body) {
  const out = [type];
  let len = body.length;
  do { let d = len % 128; len = Math.floor(len / 128);
    if (len > 0) d |= 128; out.push(d); } while (len > 0);
  return new Uint8Array([...out, ...body]);
}
function makeRelayConn(topicIn, topicOut, label) {
  const handlers = { open: [], data: [], close: [], error: [] };
  const seen = new Set();
  const sockets = [];
  const queue = [];
  let opened = false, closed = false;
  const conn = {
    peer: label, open: false, isRelay: true,
    on(ev, fn) { if (handlers[ev]) handlers[ev].push(fn); },
    send(obj) {
      const payload = JSON.stringify({ ...obj, _id: Date.now() + "-" + (++relaySeq) });
      const pkt = mqttPacket(0x30, [...mqttStr(topicOut),
        ...new TextEncoder().encode(payload)]);
      let sent = false;
      for (const s of sockets) if (s.ready) { try { s.ws.send(pkt); sent = true; } catch (e) {} }
      if (!sent) queue.push(pkt);
    },
    close() {
      if (closed) return; closed = true; conn.open = false;
      for (const s of sockets) {
        try { s.ws.send(new Uint8Array([0xe0, 0])); } catch (e) {}
        try { s.ws.close(); } catch (e) {}
      }
      handlers.close.forEach((fn) => fn());
    },
  };
  const emitData = (bytes) => {
    try {
      const msg = JSON.parse(new TextDecoder().decode(bytes));
      if (!msg || typeof msg.type !== "string") return;
      if (msg._id) { if (seen.has(msg._id)) return; seen.add(msg._id); }
      handlers.data.forEach((fn) => fn(msg));
    } catch (e) { /* ignore */ }
  };
  for (const url of RELAY_BROKERS) {
    let ws;
    try { ws = new WebSocket(url, "mqtt"); } catch (e) { continue; }
    ws.binaryType = "arraybuffer";
    const s = { ws, ready: false, buf: new Uint8Array(0) };
    sockets.push(s);
    ws.onopen = () => {
      dbg("relay-ws-open", { url });
      const cid = "bs-" + Math.random().toString(36).slice(2, 12);
      ws.send(mqttPacket(0x10, [...mqttStr("MQTT"), 4, 2, 0, 60, ...mqttStr(cid)]));
    };
    ws.onmessage = (ev) => {
      const chunk = new Uint8Array(ev.data);
      const buf = new Uint8Array(s.buf.length + chunk.length);
      buf.set(s.buf); buf.set(chunk, s.buf.length);
      s.buf = buf;
      for (;;) {
        if (s.buf.length < 2) return;
        let len = 0, mult = 1, i = 1;
        for (;;) {
          if (i >= s.buf.length) return;
          const d = s.buf[i++]; len += (d & 127) * mult; mult *= 128;
          if (!(d & 128)) break;
        }
        if (s.buf.length < i + len) return;
        const type = s.buf[0] >> 4;
        const body = s.buf.slice(i, i + len);
        s.buf = s.buf.slice(i + len);
        if (type === 2) {           // CONNACK -> subscribe
          dbg("relay-connack", { url, rc: body[1] });
          ws.send(mqttPacket(0x82, [0, 1, ...mqttStr(topicIn), 0]));
        } else if (type === 9) {    // SUBACK -> ready
          dbg("relay-suback", { url });
          s.ready = true;
          if (!opened) { opened = true; conn.open = true;
            handlers.open.forEach((fn) => fn()); }
          while (queue.length) { try { ws.send(queue.shift()); } catch (e) {} }
        } else if (type === 3) {    // PUBLISH
          const tlen = (body[0] << 8) | body[1];
          emitData(body.slice(2 + tlen));
        }
      }
    };
    ws.onerror = () => dbg("relay-ws-error", { url });
    ws.onclose = (ev) => {
      dbg("relay-ws-close", { url, code: ev && ev.code });
      s.ready = false;
      if (!closed && sockets.every((x) => !x.ready) && opened) {
        conn.open = false; handlers.close.forEach((fn) => fn());
      }
    };
    s.ping = setInterval(() => {
      if (s.ready) { try { ws.send(new Uint8Array([0xc0, 0])); } catch (e) {} }
    }, 30000);
  }
  if (!sockets.length)
    setTimeout(() => handlers.error.forEach((fn) => fn(new Error("relay"))), 0);
  return conn;
}
function peerUsable() { return !FORCE_RELAY && WEBRTC_OK && typeof Peer !== "undefined"; }
let peerLibTried = false;
function ensurePeerLib(done) {
  if (typeof Peer !== "undefined" || peerLibTried || typeof document === "undefined"
      || !document.createElement) return done();
  peerLibTried = true;
  const s = document.createElement("script");
  s.src = "https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js";
  s.onload = () => done();
  s.onerror = () => done();
  (document.head || document.body).appendChild(s);
}

function peerAvailable() {
  if (typeof Peer !== "undefined") return true;
  setMsg("Could not load the PeerJS library — check your connection and reload.", "err");
  return false;
}

function send(msg) {
  if (STATE.offlineCode) return offlineSend(msg);
  if (STATE.vsComputer) { aiReceive(msg); return true; }
  if (STATE.conn && STATE.conn.open) {
    dbg("send", msg);
    STATE.conn.send(msg);
    return true;
  }
  return false;
}

/* ------------- Save & resume (leaving keeps your progress) ------------- */
function saveResume() {
  try {
    if (!["placing", "battle"].includes(STATE.phase)) return;
    if (!STATE.room && !STATE.vsComputer && !STATE.offlineCode) return;
    localStorage.setItem("bs-resume", JSON.stringify({
      room: STATE.room, slot: STATE.slot, name: STATE.name,
      vsComputer: STATE.vsComputer, offlineCode: STATE.offlineCode, phase: STATE.phase, round: STATE.round,
      placed: STATE.placed, youReady: STATE.youReady,
      opponentReady: STATE.opponentReady, yourTurn: STATE.yourTurn,
      ownShipHits: STATE.ownShipHits,
      enemyShots: [...STATE.enemyShots], incomingShots: [...STATE.incomingShots],
      enemyShipHits: STATE.enemyShipHits, enemySunkShips: STATE.enemySunkShips,
      opponentName: STATE.opponentName, opponentCountry: STATE.opponentCountry,
      turnCount: STATE.turnCount, specialLastUsed: STATE.specialLastUsed,
      revealedCells: [...STATE.revealedCells], log: STATE.log.slice(-12),
      ai: STATE.vsComputer ? { fleet: AI.fleet, hits: AI.hits,
        shots: [...AI.shots], unsunkHits: [...AI.unsunkHits],
        sunkShips: [...AI.sunkShips] } : null,
      savedAt: Date.now(),
    }));
  } catch (e) { /* storage optional */ }
}
function loadResume() {
  try {
    const r = JSON.parse(localStorage.getItem("bs-resume") || "null");
    if (r && Date.now() - (r.savedAt || 0) < 7 * 24 * 3600 * 1000) return r;
  } catch (e) { /* ignore */ }
  return null;
}
function clearResume() {
  try { localStorage.removeItem("bs-resume"); } catch (e) { /* ignore */ }
}
function applyResume(r) {
  STATE.room = r.room; STATE.slot = r.slot; STATE.isHost = r.slot === 0;
  STATE.name = r.name; STATE.vsComputer = r.vsComputer; STATE.offlineCode = !!r.offlineCode;
  STATE.phase = r.phase; STATE.round = r.round || 1;
  STATE.placed = r.placed || {}; STATE.youReady = !!r.youReady;
  STATE.opponentReady = !!r.opponentReady; STATE.yourTurn = !!r.yourTurn;
  STATE.awaitingResult = false;
  STATE.ownShipHits = r.ownShipHits || {};
  STATE.enemyShots = new Map(r.enemyShots || []);
  STATE.incomingShots = new Set(r.incomingShots || []);
  STATE.enemyShipHits = r.enemyShipHits || {};
  STATE.enemySunkShips = r.enemySunkShips || {};
  STATE.opponentName = r.opponentName || "Opponent";
  STATE.opponentCountry = r.opponentCountry || "us";
  STATE.turnCount = r.turnCount || 0;
  STATE.specialLastUsed = r.specialLastUsed || {};
  STATE.revealedCells = new Set(r.revealedCells || []);
  STATE.log = r.log || [];
  STATE.winner = null; STATE.winnerIsMe = false; STATE.armedSpecial = null;
  if (r.ai) {
    AI.fleet = r.ai.fleet || []; AI.hits = r.ai.hits || {};
    AI.shots = new Map(r.ai.shots || []);
    AI.unsunkHits = new Set(r.ai.unsunkHits || []);
    AI.sunkShips = new Set(r.ai.sunkShips || []);
  }
  refreshChips();
}
function resumeSavedGame() {
  const r = loadResume();
  if (!r) return;
  applyResume(r);
  STATE.leaving = false;
  addLog("▶️ Game resumed — welcome back!");
  if (r.offlineCode) {
    showScreen("game"); render();
    offlinePanel("Offline game resumed — enter the next code, or fire if it's your turn.");
  } else if (r.vsComputer) {
    showScreen("game"); render();
    if (STATE.phase === "battle" && !STATE.yourTurn)
      AI.timer = setTimeout(aiFire, 1500);
  } else if (r.slot === 0) {
    showScreen("game"); render();
    createHost(r.name || "Host", r.room);
  } else {
    STATE.resuming = true;
    showScreen("game"); render();
    joinRoom(r.room, r.name || "Player");
  }
}

function destroyPeer() {
  try { if (STATE.relayListener && STATE.relayListener !== STATE.conn) STATE.relayListener.close(); } catch (e) {}
  STATE.relayListener = null;
  try { if (STATE.conn) STATE.conn.close(); } catch (e) { /* ignore */ }
  try { if (STATE.peer) STATE.peer.destroy(); } catch (e) { /* ignore */ }
  STATE.conn = null;
  STATE.peer = null;
  STATE.connected = false;
}

/* -------------------------- Landing ------------------------------ */
els.btnCreate.addEventListener("click", () => {
  const name = els.name.value.trim() || "Host";
  createHost(name, null);
});

els.btnJoin.addEventListener("click", () => {
  els.joinBox.classList.toggle("hidden");
  if (!els.joinBox.classList.contains("hidden")) els.code.focus();
});

els.btnJoinGo.addEventListener("click", joinFromCode);
const btnComputer = document.querySelector("#btn-computer");
const computerBox = document.querySelector("#computer-box");
if (btnComputer && computerBox) {
  btnComputer.addEventListener("click", () => computerBox.classList.toggle("hidden"));
  (computerBox.querySelectorAll ? computerBox.querySelectorAll("[data-level]") : []).forEach((b) =>
    b.addEventListener("click", () => startVsComputer(b.dataset.level)));
}
const btnGoOffline = document.querySelector("#btn-go-offline");
if (btnGoOffline) btnGoOffline.addEventListener("click", () => requestGoOffline(false));
const btnOffline = document.querySelector("#btn-offline");
const offlineBox = document.querySelector("#offline-box");
if (btnOffline && offlineBox) {
  btnOffline.addEventListener("click", () => offlineBox.classList.toggle("hidden"));
  (offlineBox.querySelectorAll ? offlineBox.querySelectorAll("[data-first]") : []).forEach((b) =>
    b.addEventListener("click", () => startOffline(b.dataset.first === "me")));
}
const btnOfflineGo = document.querySelector("#btn-offline-go");
const offlineInput = document.querySelector("#offline-input");
if (btnOfflineGo && offlineInput) {
  const go = () => { offlineEnter(offlineInput.value); offlineInput.value = ""; };
  btnOfflineGo.addEventListener("click", go);
  offlineInput.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
}
els.code.addEventListener("keydown", (e) => { if (e.key === "Enter") joinFromCode(); });

function joinFromCode() {
  const code = els.code.value.trim().toUpperCase();
  if (!code) return setMsg("Enter the 4-letter room code.", "err");
  const name = els.name.value.trim() || "Player";
  joinRoom(code, name);
}

/* ------------------------ Host / guest setup --------------------- */

// Host: register "battleship-<code>" and wait for the guest to connect.
// A fresh create retries with a new code if the id is already taken on
// the public broker; a restored host (page refresh) retries the same
// code a few times while the old registration expires.
function createHost(name, preferredCode) {
  if (!peerUsable()) {
    ensurePeerLib(() => {
      if (peerUsable()) createHost(name, preferredCode);
      else createHostRelay(name, preferredCode);
    });
    setMsg("Creating room…");
    return;
  }
  destroyPeer();
  STATE.leaving = false;
  setMsg("Creating room…");
  let code = preferredCode || genCode();
  let attempts = 0;

  const attempt = () => {
    attempts++;
    const peer = new Peer('battleship-' + code, PEER_OPTS);
    STATE.peer = peer;
    peer.on("open", () => {
      dbg("host-open", { code });
      enterRoom(code, 0, name);
      els.lobbyCode.textContent = code;
      if (["placing", "battle"].includes(STATE.phase)) {
        showScreen("game"); render();
        addLog("Waiting for " + STATE.opponentName + " to come back…");
      } else showScreen("lobby");
      startRelayHostListener(code);
    });
    peer.on("connection", (conn) => {
      dbg("host-connection", { peer: conn.peer });
      if (STATE.conn && STATE.conn.open) {
        // Room already has two players; turn extra joiners away.
        try { conn.close(); } catch (e) { /* ignore */ }
        return;
      }
      attachConnection(conn);
    });
    peer.on("disconnected", () => {
      // Lost the broker (not necessarily the guest); re-register so a
      // guest who has not joined yet can still find us.
      if (!STATE.leaving && STATE.peer === peer) {
        try { peer.reconnect(); } catch (e) { /* ignore */ }
      }
    });
    peer.on("error", (err) => {
      dbg("host-error", { type: err && err.type, code });
      if (err && err.type === "unavailable-id" && attempts < 6) {
        try { peer.destroy(); } catch (e) { /* ignore */ }
        if (!preferredCode) code = genCode();
        setTimeout(attempt, preferredCode ? 1000 : 0);
        return;
      }
      if (STATE.peer === peer && !STATE.room) {
        createHostRelay(name, preferredCode);
      }
    });
  };
  attempt();
}


function startRelayHostListener(code) {
  if (STATE.relayListener) return;
  const t = relayTopics(code);
  const conn = makeRelayConn(t.toHost, t.toGuest, "relay-guest");
  STATE.relayListener = conn;
  conn.on("data", (msg) => {
    if (!STATE.isHost) return;
    if (msg.type === "join") {
      if (STATE.conn && STATE.conn.open && STATE.conn !== conn) return; // room full
      if (STATE.conn !== conn) attachConnection(conn);
      handleMessage(msg);
    } else if (STATE.conn === conn) handleMessage(msg);
  });
}
function createHostRelay(name, preferredCode) {
  destroyPeer();
  STATE.leaving = false;
  const code = preferredCode || genCode();
  setMsg("Creating room " + code + "…");
  enterRoom(code, 0, name);
  els.lobbyCode.textContent = code;
  if (["placing", "battle"].includes(STATE.phase)) {
    showScreen("game"); render();
    addLog("Waiting for " + STATE.opponentName + " to come back…");
  } else showScreen("lobby");
  startRelayHostListener(code);
}
function joinRoomRelay(code, name, fail) {
  destroyPeer();
  STATE.leaving = false;
  setMsg("Joining room " + code + "…");
  const t = relayTopics(code);
  const conn = makeRelayConn(t.toGuest, t.toHost, "relay-host");
  let settled = false;
  const hello = () => conn.send({ type: "join", name,
    country: myCountry().id, flagDesign: customFlag() });
  const retry = setInterval(() => { if (!settled) hello(); }, 4000);
  const timer = setTimeout(() => {
    if (settled) return;
    clearInterval(retry);
    fail("No answer from room " + code + " — is the host still waiting?");
  }, 30000);
  attachConnection(conn, hello);
  conn.on("data", (msg) => {
    if (msg && msg.type === "join" && !settled) {
      settled = true;
      clearInterval(retry); clearTimeout(timer);
      STATE.resuming = false;
      enterRoom(code, 1, name);
      onOpponentJoin(msg);
    }
  });
  conn.on("error", () => {
    if (!settled) { clearInterval(retry); clearTimeout(timer);
      fail("Could not connect — check your connection and try again."); }
  });
}

// Guest: connect to the host's id and introduce ourselves. The host
// answers with its own join event, which is what moves us to the game.
function joinRoom(code, name) {
  const fail0 = (text) => {
    showScreen("landing");
    els.joinBox.classList.remove("hidden");
    els.code.value = code;
    setMsg(text, "err");
  };
  if (!peerUsable()) {
    ensurePeerLib(() => {
      if (peerUsable()) joinRoom(code, name);
      else joinRoomRelay(code, name, fail0);
    });
    setMsg("Joining room " + code + "…");
    return;
  }
  destroyPeer();
  STATE.leaving = false;
  setMsg("Joining room " + code + "…");
  const peer = new Peer(PEER_OPTS);
  STATE.peer = peer;
  let settled = false;

  const fail = (text) => {
    if (settled) return;
    settled = true;
    destroyPeer();
    if (STATE.resuming && !STATE.leaving) {
      addLog("Host not back yet — retrying…");
      setTimeout(() => { if (STATE.resuming && !STATE.leaving) joinRoom(code, name); }, 4000);
      return;
    }
    try { sessionStorage.removeItem("bs"); } catch (e) { /* ignore */ }
    showScreen("landing");
    els.joinBox.classList.remove("hidden");
    els.code.value = code;
    setMsg(text, "err");
  };

  const timer = setTimeout(
    () => fail("No answer from room " + code + " — is the host still waiting?"),
    20000);

  peer.on("open", () => {
    const conn = peer.connect('battleship-' + code);
    attachConnection(conn, () => {
      // DataConnection open: say hello; the host's join reply settles us.
      send({ type: "join", name, country: myCountry().id, flagDesign: customFlag() });
    });
    conn.on("data", (msg) => {
      if (msg && msg.type === "join" && !settled) {
        settled = true;
        clearTimeout(timer);
        STATE.resuming = false;
        enterRoom(code, 1, name);
        onOpponentJoin(msg);
      }
    });
  });
  peer.on("disconnected", () => {
    if (!STATE.leaving && STATE.peer === peer) {
      try { peer.reconnect(); } catch (e) { /* ignore */ }
    }
  });
  peer.on("error", (err) => {
    dbg("guest-error", { type: err && err.type, code });
    if (!settled) {
      // Host may be on a watch (relay only) — try the relay before failing.
      clearTimeout(timer);
      settled = true;
      joinRoomRelay(code, name, (text) => {
        destroyPeer();
        showScreen("landing");
        els.joinBox.classList.remove("hidden");
        els.code.value = code;
        setMsg(text, "err");
      });
    }
  });
}

// Wire up a DataConnection (either direction) to the event handlers.
function attachConnection(conn, onOpen) {
  STATE.conn = conn;
  conn.on("open", () => {
    dbg("conn-open", { peer: conn.peer });
    if (onOpen) onOpen();
  });
  conn.on("data", (msg) => handleMessage(msg));
  conn.on("close", () => handleDisconnect(conn));
  conn.on("error", (err) => dbg("conn-error", { err: String(err) }));
}

function enterRoom(code, slot, name) {
  STATE.room = code;
  STATE.slot = slot;
  STATE.isHost = slot === 0;
  STATE.name = name;
  STATE.disconnected = false;
  try {
    sessionStorage.setItem("bs", JSON.stringify({ room: code, slot, name }));
  } catch (e) { /* ignore */ }
  history.replaceState(null, "", roomURL(code));
}

// The opponent's join event: for the host this is the guest arriving
// (reply with our own join so they learn our name); for the guest it is
// the host's reply, handled in joinRoom before calling this.
function onOpponentJoin(msg) {
  STATE.opponentName =
    (typeof msg.name === "string" && msg.name.trim().slice(0, 16)) || "Opponent";
  if (typeof msg.country === "string") STATE.opponentCountry = msg.country;
  if (msg.flagDesign) STATE.opponentFlagDesign = msg.flagDesign;
  if (!STATE.isHost && Number.isInteger(msg.round)) STATE.round = msg.round;
  STATE.connected = true;
  STATE.disconnected = false;
  if (STATE.phase === "lobby") STATE.phase = "placing";
  addLog(STATE.opponentName + " joined the game.");
  if (STATE.isHost) {
    send({ type: "join", name: STATE.name, round: STATE.round, country: myCountry().id, flagDesign: customFlag() });
  }
  showScreen("game");
  render();
}

function handleDisconnect(conn) {
  if (STATE.conn !== conn || STATE.leaving) return;
  const wasConnected = STATE.connected;
  STATE.conn = null;
  STATE.connected = false;
  STATE.awaitingResult = false;
  /* keep yourTurn so the game resumes on the same player's turn */
  dbg("disconnect", { wasConnected, isHost: STATE.isHost });
  if (!wasConnected) return; // a join attempt that never landed
  // Leaving, closing the tab, quitting the browser or pressing Back all
  // keep every bit of progress: wait / retry until they come back and
  // resume exactly where the game left off.
  saveResume();
  if (STATE.isHost) {
    addLog("📴 " + STATE.opponentName + " disconnected — progress saved, waiting for them to return…");
    render();
  } else {
    addLog("📴 Host disconnected — progress saved, reconnecting…");
    STATE.resuming = true;
    const room = STATE.room, name = STATE.name;
    destroyPeer();
    setTimeout(() => { if (STATE.resuming && !STATE.leaving) joinRoom(room, name); }, 3000);
    render();
  }
}

/* ------------------------- Event handling ------------------------ */

function handleMessage(msg) {
  if (!msg || typeof msg.type !== "string") return;
  dbg("recv", msg);
  switch (msg.type) {
    case "join":
      // Guest side is settled in joinRoom; here only the host acts.
      if (STATE.isHost && !STATE.connected) onOpponentJoin(msg);
      else if (STATE.isHost) send({ type: "join", name: STATE.name,
        round: STATE.round, country: myCountry().id, flagDesign: customFlag() });
      break;
    case "leave":
      STATE.opponentLeft = true;
      if (STATE.conn) handleDisconnect(STATE.conn);
      break;
    case "shield":
      addLog("🛡️ " + STATE.opponentName + " raised a shield!");
      break;
    case "repair":
      if (msg.name && FLEET.some((f) => f.name === msg.name)) {
        STATE.enemyShipHits[msg.name] = 0;
        for (const cell of (msg.cells || []))
          if (Array.isArray(cell)) STATE.enemyShots.delete(cell[0] + "," + cell[1]);
        addLog("🔧 " + STATE.opponentName + " repaired their " + msg.name + "!");
        render();
      }
      break;
    case "freeze":
      addLog("❄️ " + STATE.opponentName + " froze you — you lose your next turn!");
      break;
    case "reveal-request": {
      const afloat = FLEET.filter((f) => STATE.placed[f.name] &&
        (STATE.ownShipHits[f.name] || 0) < f.length);
      if (afloat.length) {
        const f = afloat[Math.floor(Math.random() * afloat.length)];
        const p = STATE.placed[f.name];
        send({ type: "reveal", name: f.name,
               cells: shipCells(f.name, f.length, p.row, p.col, p.orientation) });
        addLog("🔭 " + STATE.opponentName + "'s spy satellite found your " + f.name + "!");
      }
      break;
    }
    case "reveal":
      if (Array.isArray(msg.cells)) {
        for (const cell of msg.cells)
          if (Array.isArray(cell) && inBounds(cell[0], cell[1]))
            STATE.revealedCells.add(cell[0] + "," + cell[1]);
        addLog("🔭 Spy Satellite found the enemy " + (msg.name || "ship") + " — marked 👁 on Enemy Waters!");
        render();
      }
      break;
    case "chat":
      if (typeof msg.text === "string" && msg.text.trim()) {
        addChatMessage(STATE.opponentName || "Opponent", msg.text.slice(0, 200), false);
      }
      break;
    case "anim":
      if (typeof msg.anim === "string" && ANIMATIONS[msg.anim]) showAnimation(msg.anim, false);
      break;
    case "emoji":
      if (typeof msg.emoji === "string" && msg.emoji.length <= 8) showFloatingEmoji(msg.emoji, false);
      break;
    case "country":
      if (typeof msg.country === "string") {
        STATE.opponentCountry = msg.country;
        if (msg.flagDesign) STATE.opponentFlagDesign = msg.flagDesign;
        render();
      }
      break;
    case "ready":
      if (msg.round !== STATE.round) return;
      STATE.opponentReady = !!msg.ready;
      maybeStartBattle();
      render();
      break;
    case "shot":
      onIncomingShot(msg);
      break;
    case "result":
      onShotResult(msg);
      break;
    case "game_over":
      if (STATE.phase === "battle" || STATE.phase === "over") {
        STATE.phase = "over"; clearResume();
        STATE.winner = STATE.name;
        STATE.winnerIsMe = true;
        STATE.yourTurn = false;
        STATE.awaitingResult = false;
        addLog("🏆 " + STATE.name + " wins! All enemy ships sunk.");
        awardWinCoins();
        showFlagCeremony(true);
        render();
      }
      break;
    case "go-offline":
      onGoOfflineRequest(msg);
      break;
    case "go-offline-ack":
      if (STATE.offlineWaiting) {
        STATE._offlineRematch = STATE._offlineRematch || !!msg.rematch;
        activateOfflineContinuation();
      }
      break;
    case "rematch":
      if (Number.isInteger(msg.round) && msg.round > STATE.round) {
        resetRound(msg.round);
        if (STATE.offlineCode) STATE.opponentReady = true;
        addLog("Rematch! Place your fleets.");
        showScreen("game");
        render();
      }
      break;
  }
}

function maybeStartBattle() {
  if (STATE.phase !== "placing") return;
  if (!STATE.youReady || !STATE.opponentReady) return;
  STATE.phase = "battle";
  // Host takes the first turn.
  STATE.yourTurn = STATE.isHost;
  const hostName = STATE.isHost ? STATE.name : STATE.opponentName;
  addLog(hostName + " goes first.");
}

// Fire lights up only after the bomb lands, not when the result arrives.
function lightFireAfter(board, cells, delay) {
  if (!cells || !cells.length || delay <= 0) return;
  const keys = cells.map(([r, c]) => board + ":" + r + "," + c);
  keys.forEach((k) => STATE.unlitCells.add(k));
  setTimeout(() => {
    keys.forEach((k) => STATE.unlitCells.delete(k));
    render();
  }, delay);
}

function onIncomingShot(msg) {
  const r = msg.r, c = msg.c;
  if (msg.round !== STATE.round || STATE.phase !== "battle" ||
      STATE.yourTurn || STATE.awaitingResult ||
      !Number.isInteger(r) || !Number.isInteger(c)) {
    // Out of turn / stale / malformed: tell the shooter to try again
    // rather than leaving them waiting for a result forever.
    if (Number.isInteger(r) && Number.isInteger(c)) {
      send({ type: "result", r, c, outcome: "invalid",
             shipName: null, cells: [], round: STATE.round });
    }
    return;
  }
  const res = resolveIncomingShot(r, c, !!msg.oneShot);
  let extra = [];
  if (msg.carpet && res.outcome !== "invalid") {
    for (const [dr, dc] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const nr = r + dr, nc = c + dc;
      if (!inBounds(nr, nc) || STATE.incomingShots.has(nr + "," + nc)) continue;
      const er = resolveIncomingShot(nr, nc, false);
      extra.push({ r: nr, c: nc, outcome: er.outcome, shipName: er.shipName, cells: er.cells });
    }
  }
  if (res.outcome !== "invalid") {
    launchBomb(els.enemyBoard, 5, 5, els.ownBoard, r, c);
    if (res.outcome === "hit" || res.outcome === "sink") {
      lightFireAfter("own", res.outcome === "sink" && res.cells ? res.cells : [[r, c]], 700);
    }
    setTimeout(() => {
      STATE.lastIncoming = { r, c, outcome: res.outcome, at: Date.now() };
      playShotSound(res.outcome);
      render();
      setTimeout(() => { if (STATE.lastIncoming && Date.now() - STATE.lastIncoming.at >= 1000) { STATE.lastIncoming = null; render(); } }, 1050);
    }, 700);
    if (res.outcome === "sink") setTimeout(() => nuclearExplosion(els.ownBoard, res.cells), 1050);
  }
  send({ type: "result", r, c, outcome: res.outcome,
         shipName: res.shipName, cells: res.cells, extra,
         shieldBlocked: !!res.shieldBlocked, round: STATE.round });
  if (res.outcome === "invalid") return;

  const label = coordLabel(r, c);
  if (res.shieldBlocked) {
    addLog("🛡️ Your shield blocked " + STATE.opponentName + "'s shot at " + label + "!");
  } else if (res.outcome === "miss") {
    addLog(STATE.opponentName + " fired " + label + " — miss.");
  } else if (res.outcome === "sink") {
    addLog(STATE.opponentName + " SANK your " + res.shipName + "! (" + label + ")");
  } else {
    addLog(STATE.opponentName + " hit " + label + ".");
  }

  if (ownFleetSunk()) {
    STATE.phase = "over"; clearResume();
    STATE.winner = STATE.opponentName;
    STATE.winnerIsMe = false;
    STATE.yourTurn = false;
    addLog("🏆 " + STATE.opponentName + " wins! All enemy ships sunk.");
    send({ type: "game_over", winner: STATE.opponentName });
    showFlagCeremony(false);
  } else if (msg.again || (msg.secondChance && res.outcome === "miss")) {
    // Special attack: the shooter fires again, we stay frozen/waiting.
    STATE.yourTurn = false;
    addLog(msg.again ? "💥 Special attack — " + STATE.opponentName + " fires again!"
                     : "🎯 Second Chance — " + STATE.opponentName + " fires again!");
  } else {
    // One shot per turn, then it passes to us.
    STATE.yourTurn = true;
  }
  render();
}

function onShotResult(msg) {
  const r = msg.r, c = msg.c;
  if (msg.round !== STATE.round || !STATE.awaitingResult ||
      !Number.isInteger(r) || !Number.isInteger(c)) return;
  STATE.awaitingResult = false;

  if (msg.outcome === "invalid") {
    STATE.yourTurn = STATE.phase === "battle";
    render();
    return;
  }
  if (msg.outcome !== "miss" && msg.outcome !== "hit" && msg.outcome !== "sink") {
    STATE.yourTurn = STATE.phase === "battle";
    render();
    return;
  }

  STATE.enemyShots.set(r + "," + c, msg.outcome);
  const sinking = msg.outcome === "sink";
  const [br, bc] = ownBattleshipCell();
  STATE.impactAt = Date.now() + (sinking
    ? (loadShop().weapon === "weapon-laser" ? 1550 : 2550)
    : (loadShop().weapon === "weapon-laser" ? 450 : 700));
  launchBomb(els.ownBoard, br, bc, els.enemyBoard, r, c, true, sinking);
  const impactDelay = Math.max(0, (STATE.impactAt || 0) - Date.now());
  if (msg.outcome === "hit" || msg.outcome === "sink") {
    lightFireAfter("enemy",
      msg.outcome === "sink" && Array.isArray(msg.cells) ? msg.cells : [[r, c]],
      impactDelay);
  }
  setTimeout(() => {
    STATE.lastOutgoing = { r, c, outcome: msg.outcome, at: Date.now() };
    playShotSound(msg.outcome);
    render();
    setTimeout(() => { if (STATE.lastOutgoing && Date.now() - STATE.lastOutgoing.at >= 1000) { STATE.lastOutgoing = null; render(); } }, 1050);
  }, impactDelay);
  if (msg.outcome === "sink" && Array.isArray(msg.cells)) {
    setTimeout(() => nuclearExplosion(els.enemyBoard, msg.cells), impactDelay + 350);
  } else if (msg.outcome === "hit" && loadShop().weapon === "weapon-nuke") {
    setTimeout(() => nuclearExplosion(els.enemyBoard, [[r, c]]), impactDelay + 350);
  }
  if (msg.shipName && FLEET.some((f) => f.name === msg.shipName)) {
    const def = FLEET.find((f) => f.name === msg.shipName);
    STATE.enemyShipHits[msg.shipName] = msg.outcome === "sink"
      ? def.length
      : Math.min(def.length, (STATE.enemyShipHits[msg.shipName] || 0) + 1);
  }
  if (msg.outcome === "sink" && Array.isArray(msg.cells)) {
    if (msg.shipName) STATE.enemySunkShips[msg.shipName] = msg.cells;
    for (const cell of msg.cells) {
      if (Array.isArray(cell) && inBounds(cell[0], cell[1])) {
        STATE.enemyShots.set(cell[0] + "," + cell[1], "sink");
      }
    }
  }

  for (const ex of (msg.extra || [])) {
    if (!Number.isInteger(ex.r) || !Number.isInteger(ex.c)) continue;
    STATE.enemyShots.set(ex.r + "," + ex.c, ex.outcome);
    if (ex.shipName && FLEET.some((f) => f.name === ex.shipName)) {
      const def = FLEET.find((f) => f.name === ex.shipName);
      STATE.enemyShipHits[ex.shipName] = ex.outcome === "sink" ? def.length
        : Math.min(def.length, (STATE.enemyShipHits[ex.shipName] || 0) + 1);
    }
    if (ex.outcome === "sink" && Array.isArray(ex.cells)) {
      if (ex.shipName) STATE.enemySunkShips[ex.shipName] = ex.cells;
      for (const cell of ex.cells)
        if (Array.isArray(cell) && inBounds(cell[0], cell[1]))
          STATE.enemyShots.set(cell[0] + "," + cell[1], "sink");
      addLog("🌊 Carpet Bomb SANK the enemy's " + ex.shipName + "!");
    }
  }
  const label = coordLabel(r, c);
  if (msg.shieldBlocked) {
    addLog("🛡️ " + STATE.opponentName + "'s shield blocked your shot at " + label + "!");
  } else if (msg.outcome === "miss") {
    addLog(STATE.name + " fired " + label + " — miss.");
  } else if (msg.outcome === "sink") {
    addLog(STATE.name + " SANK the enemy's " + msg.shipName + "! (" + label + ")");
  } else {
    addLog(STATE.name + " hit " + label + ".");
  }
  // Turn passes to the opponent, unless a special attack keeps it ours.
  if (STATE.armedSpecial === "special-double") {
    STATE.armedSpecial = null;
    STATE.yourTurn = true;
    addLog("💥 Double Strike — fire your second shot!");
  } else if (STATE.armedSpecial === "special-freeze") {
    STATE.armedSpecial = null;
    STATE.yourTurn = true;
    addLog("❄️ Opponent frozen — fire again!");
  } else if (STATE.armedSpecial === "special-oneshot" ||
             STATE.armedSpecial === "special-carpet") {
    STATE.armedSpecial = null;
    STATE.yourTurn = false;
  } else if (STATE.armedSpecial === "special-second") {
    STATE.armedSpecial = null;
    STATE.yourTurn = msg.outcome === "miss";
    if (STATE.yourTurn) addLog("🎯 Second Chance — fire again!");
  } else {
    STATE.yourTurn = false;
  }
  renderSpecialBar();
  render();
}

function resetRound(round) {
  STATE.round = round;
  STATE.phase = "placing";
  STATE.placed = {};
  STATE.currentShip = null;
  STATE.youReady = false;
  STATE.opponentReady = false;
  STATE.yourTurn = false;
  STATE.awaitingResult = false;
  STATE.winner = null;
  STATE.winnerIsMe = false;
  STATE.incomingShots = new Set();
  STATE.ownShipHits = {};
  STATE.enemyShots = new Map();
  STATE.unlitCells = new Set();
  STATE.impactAt = 0;
  STATE.enemyShipHits = {};
  STATE.enemySunkShips = {};
  STATE.turnCount = 0;
  STATE.specialLastUsed = {};
  STATE.armedSpecial = null;
  STATE.revealedCells = new Set();
  refreshChips();
  setPlaceHint("Click a cell to place your fleet. Ships can't touch.");
}

/* --------------------------- Snapshot ---------------------------- *
 * The renderers below were written against the Python server's
 * per-player snapshot; build the same shape from local P2P state.    */

function snapshot() {
  return {
    phase: STATE.phase,
    opponent_name: STATE.opponentName,
    opponent_ready: STATE.opponentReady,
    you_ready: STATE.youReady,
    your_turn: STATE.phase === "battle" && STATE.yourTurn && !STATE.awaitingResult,
    winner: STATE.winner,
    winner_is_me: STATE.winnerIsMe,
    disconnected: STATE.disconnected,
    log: STATE.log.slice(-12),
    own: buildOwnGrid(),
    enemy: buildEnemyGrid(),
    own_fleet: FLEET.filter((f) => STATE.placed[f.name]).map((f) => ({
      name: f.name,
      length: f.length,
      hits: STATE.ownShipHits[f.name] || 0,
      sunk: (STATE.ownShipHits[f.name] || 0) >= f.length,
    })),
    enemy_fleet: (STATE.phase === "battle" || STATE.phase === "over")
      ? FLEET.map((f) => ({
          name: f.name,
          length: f.length,
          hits: STATE.enemyShipHits[f.name] || 0,
          sunk: (STATE.enemyShipHits[f.name] || 0) >= f.length,
        }))
      : [],
  };
}

function buildOwnGrid() {
  const grid = Array.from({ length: BOARD_SIZE },
    () => Array(BOARD_SIZE).fill("water"));
  for (const f of FLEET) {
    const p = STATE.placed[f.name];
    if (!p) continue;
    const sunk = (STATE.ownShipHits[f.name] || 0) >= f.length;
    for (const [r, c] of shipCells(f.name, f.length, p.row, p.col, p.orientation)) {
      if (!inBounds(r, c)) continue;
      if (sunk) grid[r][c] = STATE.unlitCells.has("own:" + r + "," + c) ? "sink-unlit" : "sink";
      else if (STATE.incomingShots.has(r + "," + c)) grid[r][c] = STATE.unlitCells.has("own:" + r + "," + c) ? "hit-unlit" : "hit";
      else grid[r][c] = "ship";
    }
  }
  return grid;
}

function buildEnemyGrid() {
  const grid = Array.from({ length: BOARD_SIZE },
    () => Array(BOARD_SIZE).fill("water"));
  for (const key of STATE.revealedCells) {
    const [r, c] = key.split(",").map(Number);
    if (inBounds(r, c)) grid[r][c] = "revealed";
  }
  for (const [key, outcome] of STATE.enemyShots) {
    const [r, c] = key.split(",").map(Number);
    if (inBounds(r, c)) grid[r][c] = (outcome !== "miss" && STATE.unlitCells.has("enemy:" + key)) ? outcome + "-unlit" : outcome;
  }
  return grid;
}

/* -------------------------- Rendering ---------------------------- */
function render() {
  const goBtn = document.querySelector("#btn-go-offline");
  if (goBtn) goBtn.classList.toggle("hidden",
    !!STATE.vsComputer || STATE.offlineCode ||
    !["placing", "battle", "over"].includes(STATE.phase));
  if (STATE.mini) { autoPlaceMini(); renderScope(); }
  saveResume();
  const s = snapshot();
  els.tbPhase.textContent = s.phase;
  updateTurnText(s);
  showBanner(s);
  showPlacementUI(s);
  renderBoards(s);
  renderSpecialBar();
  renderFleetStatus(s);
  renderLog(s.log || []);
}

/* Shop side button: opens the same shop as an overlay during the game,
   by moving the #shop node into the overlay and back home on close. */
let shopHome = null;
function openShopOverlay(toWheel) {
  const shop = document.querySelector("#shop");
  const slot = document.querySelector("#shop-slot");
  const overlay = document.querySelector("#shop-overlay");
  if (!shop || !slot || !overlay) return;
  if (!shopHome) shopHome = { parent: shop.parentNode, next: shop.nextSibling };
  slot.appendChild(shop);
  overlay.classList.remove("hidden");
  renderShop();
  const panel = overlay.querySelector ? overlay.querySelector(".shop-panel") : null;
  if (panel) panel.scrollTop = 0;
  if (toWheel) {
    const wheel = shop.querySelector ? shop.querySelector(".daily-wheel") : null;
    if (wheel && wheel.scrollIntoView) wheel.scrollIntoView();
  }
}
function closeShopOverlay() {
  const shop = document.querySelector("#shop");
  const overlay = document.querySelector("#shop-overlay");
  if (overlay) overlay.classList.add("hidden");
  if (shop && shopHome && shopHome.parent) {
    shopHome.parent.insertBefore(shop, shopHome.next);
  }
}

function showScreen(which) {
  els.landing.classList.toggle("hidden", which !== "landing");
  els.lobby.classList.toggle("hidden", which !== "lobby");
  els.game.classList.toggle("hidden", which !== "game");
}

function updateTurnText(s) {
  if (s.phase === "placing") {
    if (s.you_ready && s.opponent_ready) {
      els.tbTurn.textContent = "Both fleets set — starting battle…";
    } else if (s.you_ready) {
      els.tbTurn.textContent = "✓ You're ready — waiting for opponent…";
    } else if (s.opponent_ready) {
      els.tbTurn.textContent = "⚓ Opponent is ready — finish your fleet!";
    } else {
      els.tbTurn.textContent = "Place your fleet (waiting for both players)…";
    }
  } else if (s.phase === "battle") {
    els.tbTurn.textContent = s.your_turn
      ? "⚓ Your turn — fire!"
      : `${s.opponent_name} is firing…`;
  } else if (s.phase === "over") {
    els.tbTurn.textContent = "Game over";
  }
}

function showPlacementUI(s) {
  const placing = s.phase === "placing" || s.phase === "lobby";
  els.placement.classList.toggle("hidden", !placing);
  if (!placing) return;
  els.btnReady.disabled = Object.keys(STATE.placed).length < FLEET.length;
  els.btnReady.textContent = s.you_ready ? "✓ Ready (click to undo)" : "⚓ Ready";
}

function renderBoards(s) {
  renderGrid(els.ownBoard, s.own, false, s);
  const enemyShootable = s.phase === "battle" && s.your_turn;
  els.enemyBoard.classList.toggle("shootable", enemyShootable);
  renderGrid(els.enemyBoard, s.enemy, true, s, enemyShootable);

  // status subtitles
  const ownSunk = s.own_fleet.filter((f) => f.sunk).length;
  els.capOwnSub.textContent = myCountry().flag + " " + (s.own_fleet.length
    ? `${FLEET.length - ownSunk}/${FLEET.length} ships afloat`
    : "placing…");
  const enemySunk = s.enemy_fleet.filter((f) => f.sunk).length;
  els.capEnemySub.textContent = countryById(STATE.opponentCountry).flag + ` ${enemySunk}/${FLEET.length} enemy ships sunk`;
}









/* --------------------- Emoji packs (shop) --------------------- */
// No free emojis: buy packs of 10 for 200 coins, tap during the game
// and the emoji floats up on both players' screens.
function ownedEmojis() {
  const owned = loadShop().owned || [];
  return Object.keys(EMOJI_PACKS).filter((id) => owned.includes(id))
    .flatMap((id) => EMOJI_PACKS[id]);
}
function renderEmojiBar() {
  const bar = document.querySelector("#emoji-bar");
  if (!bar) return;
  const emojis = ownedEmojis();
  bar.innerHTML = emojis.length
    ? emojis.map((e) => `<button class="emoji-btn" data-emoji="${e}">${e}</button>`).join("")
    : `<span class="emoji-hint">None yet — buy a pack in the shop (200)</span>`;
  if (!bar.querySelectorAll) return;
  bar.querySelectorAll(".emoji-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      showFloatingEmoji(btn.dataset.emoji, true);
      send({ type: "emoji", emoji: btn.dataset.emoji });
    });
  });
}
function showFloatingEmoji(emoji, mine) {
  if (!document.body || !document.body.appendChild) return;
  const el = document.createElement("div");
  el.className = "floating-emoji";
  el.textContent = emoji;
  el.style.left = (mine ? 72 : 22) + "vw";
  document.body.appendChild(el);
  setTimeout(() => { if (el.remove) el.remove(); }, 2600);
}

/* ------------- Buyable animations to send your opponent ------------- */
const ANIMATIONS = {
  "anim-fireworks": { icon: "🎆", label: "Fireworks", parts: ["🎆","🎇","✨","🎆","💥","✨"] },
  "anim-wave":      { icon: "🌊", label: "Tidal Wave", parts: ["🌊"] },
  "anim-shark":     { icon: "🦈", label: "Shark Attack", parts: ["🦈","💦","🦈"] },
  "anim-heli":      { icon: "🚁", label: "Helicopter", parts: ["🚁","💨"] },
  "anim-volcano":   { icon: "🌋", label: "Volcano", parts: ["🌋","🔥","💥","🔥"] },
  "anim-ufo":       { icon: "🛸", label: "UFO", parts: ["🛸","✨","👽"] },
  "anim-kraken":    { icon: "🐙", label: "Kraken", parts: ["🐙","💦","🫧","💦"] },
  "anim-whale":     { icon: "🐳", label: "Whale Breach", parts: ["🐳","💦","💦"] },
  "anim-tornado":   { icon: "🌪️", label: "Tornado", parts: ["🌪️","🍃","💨"] },
  "anim-lightning": { icon: "⚡", label: "Lightning Storm", parts: ["⛈️","⚡","⚡","⚡"] },
  "anim-confetti":  { icon: "🎉", label: "Confetti Cannon", parts: ["🎉","🎊","✨","🎊","🎉","✨"] },
  "anim-dragon":    { icon: "🐉", label: "Dragon", parts: ["🐉","🔥","🔥"] },
  "anim-rocket":    { icon: "🚀", label: "Rocket Launch", parts: ["🚀","🔥","💨"] },
  "anim-snow":      { icon: "☃️", label: "Snowstorm", parts: ["☃️","❄️","❄️","❄️","❄️","❄️"] },
};
function ownedAnimations() {
  const owned = loadShop().owned || [];
  return Object.keys(ANIMATIONS).filter((id) => owned.includes(id));
}
function renderAnimBar() {
  const bar = document.querySelector("#anim-bar");
  if (!bar) return;
  const anims = ownedAnimations();
  bar.innerHTML = anims.length
    ? anims.map((id) =>
        `<button class="emoji-btn anim-btn" data-anim="${id}" title="${ANIMATIONS[id].label}">${ANIMATIONS[id].icon}</button>`).join("")
    : `<span class="emoji-hint">None yet — buy one in the shop (500)</span>`;
  if (!bar.querySelectorAll) return;
  bar.querySelectorAll(".anim-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      showAnimation(btn.dataset.anim, true);
      send({ type: "anim", anim: btn.dataset.anim });
    });
  });
}
function renderAnimPicker() {
  const box = document.querySelector("#anim-picker");
  if (!box) return;
  const anims = ownedAnimations();
  box.innerHTML = anims.length
    ? anims.map((id) =>
        `<button class="btn anim-pick-btn" data-anim="${id}">${ANIMATIONS[id].icon} ${ANIMATIONS[id].label}</button>`).join("")
    : `<p class="emoji-hint">No animations yet — buy one in the 🛒 Shop (500 coins), then send it from here.</p>`;
  if (!box.querySelectorAll) return;
  box.querySelectorAll(".anim-pick-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      showAnimation(btn.dataset.anim, true);
      send({ type: "anim", anim: btn.dataset.anim });
      box.classList.add("hidden");
    });
  });
}
function showAnimation(id, mine) {
  const anim = ANIMATIONS[id];
  if (!anim || !document.body || !document.body.appendChild) return;
  const stage = document.createElement("div");
  stage.className = "anim-stage anim-stage--" + id.replace("anim-", "");
  stage.innerHTML = anim.parts.map((p, i) =>
    `<span class="anim-part anim-part--${i}">${p}</span>`).join("") +
    `<span class="anim-caption">${mine ? "You sent" : STATE.opponentName + " sent"}: ${anim.label}!</span>`;
  document.body.appendChild(stage);
  setTimeout(() => { if (stage.remove) stage.remove(); }, 3400);
}

/* ------------- Special attacks (buy once, use every 10 turns) ------------- */
const SPECIALS = {
  "special-double": { icon: "💥", label: "Double Strike" },
  "special-second": { icon: "🎯", label: "Second Chance" },
  "special-freeze": { icon: "❄️", label: "Freeze" },
  "special-spy":    { icon: "🔭", label: "Spy Satellite" },
  "special-oneshot": { icon: "☠️", label: "One Shot One Sink" },
  "special-carpet": { icon: "🌊", label: "Carpet Bomb" },
  "special-shield": { icon: "🛡️", label: "Shield" },
  "special-repair": { icon: "🔧", label: "Repair" },
};
const SPECIAL_COOLDOWN = 10;
function specialReadyIn(id) {
  const last = STATE.specialLastUsed[id];
  if (last === undefined) return 0;
  return Math.max(0, SPECIAL_COOLDOWN - (STATE.turnCount - last));
}
function renderSpecialBar() {
  const bar = document.querySelector("#special-bar");
  if (!bar) return;
  const owned = (loadShop().owned || []).filter((id) => SPECIALS[id]);
  bar.innerHTML = owned.length
    ? owned.map((id) => {
        const wait = specialReadyIn(id);
        const armed = STATE.armedSpecial === id;
        const usable = wait === 0 && STATE.phase === "battle" && STATE.yourTurn && !STATE.awaitingResult;
        return `<button class="emoji-btn special-btn${armed ? " special-armed" : ""}" data-special="${id}" ${usable ? "" : "disabled"} title="${SPECIALS[id].label}">${SPECIALS[id].icon}${armed ? " ✓" : wait ? " ⏳" + wait : ""}</button>`;
      }).join("")
    : `<span class="emoji-hint">None yet — buy one in the shop</span>`;
  if (!bar.querySelectorAll) return;
  bar.querySelectorAll(".special-btn").forEach((btn) => {
    btn.addEventListener("click", () => useSpecial(btn.dataset.special));
  });
}
function useSpecial(id) {
  if (!SPECIALS[id] || specialReadyIn(id) > 0) return;
  if (STATE.phase !== "battle" || !STATE.yourTurn || STATE.awaitingResult) return;
  STATE.specialLastUsed[id] = STATE.turnCount;
  if (id === "special-shield") {
    STATE.shieldUp = true;
    send({ type: "shield" });
    addLog("🛡️ Shield up — the next enemy hit will be blocked!");
  } else if (id === "special-repair") {
    const damaged = FLEET.filter((f) => STATE.placed[f.name] &&
      (STATE.ownShipHits[f.name] || 0) > 0 &&
      (STATE.ownShipHits[f.name] || 0) < f.length)
      .sort((x, y) => (STATE.ownShipHits[y.name] || 0) - (STATE.ownShipHits[x.name] || 0))[0];
    if (!damaged) { addLog("🔧 No damaged ship to repair."); STATE.specialLastUsed[id] = undefined; delete STATE.specialLastUsed[id]; renderSpecialBar(); return; }
    const p = STATE.placed[damaged.name];
    const cells = shipCells(damaged.name, damaged.length, p.row, p.col, p.orientation);
    STATE.ownShipHits[damaged.name] = 0;
    for (const [rr, cc] of cells) STATE.incomingShots.delete(rr + "," + cc);
    send({ type: "repair", name: damaged.name, cells });
    addLog("🔧 Repaired your " + damaged.name + " — good as new!");
  } else if (id === "special-spy") {
    addLog("🔭 Spy Satellite scanning the enemy fleet…");
    send({ type: "reveal-request" });
  } else {
    STATE.armedSpecial = id;
    if (id === "special-freeze") send({ type: "freeze" });
    addLog(SPECIALS[id].icon + " " + SPECIALS[id].label + " armed — fire when ready!");
  }
  renderSpecialBar(); render();
}

/* ------------- Flag ceremony: winner rises, loser lowers ------------- */
function flagFace(countryId, design) {
  if (countryId === "custom" && design) return flagPreviewHTML(design, true);
  return `<span class="ceremony-emoji">${countryById(countryId).flag}</span>`;
}
function showFlagCeremony(winnerIsMe) {
  if (!document.body || !document.body.appendChild) return;
  const mine = myCountry();
  const overlay = document.createElement("div");
  overlay.className = "flag-ceremony";
  overlay.innerHTML =
    `<div class="pole-wrap"><div class="pole"></div>` +
    `<div class="ceremony-flag ${winnerIsMe ? "flag-rise" : "flag-lower"}">${flagFace(mine.id, customFlag())}</div>` +
    `<div class="pole-label">${mine.flag} You</div></div>` +
    `<div class="pole-wrap"><div class="pole"></div>` +
    `<div class="ceremony-flag ${winnerIsMe ? "flag-lower" : "flag-rise"}">${flagFace(STATE.opponentCountry, STATE.opponentFlagDesign)}</div>` +
    `<div class="pole-label">${countryById(STATE.opponentCountry).flag} ${STATE.opponentName}</div></div>`;
  overlay.addEventListener("click", () => { if (overlay.remove) overlay.remove(); });
  document.body.appendChild(overlay);
  setTimeout(() => { if (overlay.remove) overlay.remove(); }, 4600);
}

/* --------------------- Custom flag maker --------------------- */
function customFlag() {
  try { return JSON.parse(localStorage.getItem("bs-flag") || "null"); } catch (e) { return null; }
}
function flagPreviewHTML(f, big) {
  if (!f) return "";
  const size = big ? "width:96px;height:64px;font-size:34px" : "width:30px;height:20px;font-size:12px";
  return `<span class="custom-flag" style="${size};background:linear-gradient(180deg, ${f.bg} 0 62%, ${f.stripe} 62% 100%)">${f.symbol}</span>`;
}
function renderFlagEditor(box) {
  const shop = loadShop();
  if (!(shop.owned || []).includes("flag-custom")) return;
  const f = customFlag() || { bg: "#2b6cb0", stripe: "#e53e3e", symbol: "⭐" };
  const symbols = ["⭐","⚓","🦅","🐉","🔥","💀","🌊","⚡","🦁","🌙"];
  const ed = document.createElement("div");
  ed.className = "flag-editor";
  ed.innerHTML = `<div class="flag-preview">${flagPreviewHTML(f, true)}</div>` +
    `<label>Top color <input type="color" id="flag-bg" value="${f.bg}"></label>` +
    `<label>Stripe color <input type="color" id="flag-stripe" value="${f.stripe}"></label>` +
    `<div class="flag-symbols">${symbols.map((sym) =>
      `<button class="flag-sym${sym === f.symbol ? " active" : ""}" data-sym="${sym}">${sym}</button>`).join("")}</div>` +
    `<button class="btn" id="flag-equip">${shop.flag === "flag-custom" ? "Flag equipped ✓ (tap to unequip)" : "Use my flag"}</button>`;
  box.appendChild(ed);
  const save = (patch) => {
    const next = Object.assign({}, customFlag() || f, patch);
    try { localStorage.setItem("bs-flag", JSON.stringify(next)); } catch (e) {}
    renderShop(); renderCountryPicker(); render();
  };
  const bg = ed.querySelector("#flag-bg"), stripe = ed.querySelector("#flag-stripe");
  if (bg) bg.addEventListener("input", () => save({ bg: bg.value }));
  if (stripe) stripe.addEventListener("input", () => save({ stripe: stripe.value }));
  if (ed.querySelectorAll) ed.querySelectorAll(".flag-sym").forEach((b) =>
    b.addEventListener("click", () => save({ symbol: b.dataset.sym })));
  const equip = ed.querySelector("#flag-equip");
  if (equip) equip.addEventListener("click", () => {
    const shop2 = loadShop();
    shop2.flag = shop2.flag === "flag-custom" ? null : "flag-custom";
    if (!customFlag()) { try { localStorage.setItem("bs-flag", JSON.stringify(f)); } catch (e) {} }
    saveShop(shop2);
    send({ type: "country", country: shop2.flag ? "custom" : myCountry().id, flagDesign: customFlag() });
    renderShop(); renderCountryPicker(); render();
  });
}

/* --------------------- Choose your country --------------------- */
// Picked while placing ships (default: America). Sets your flag and
// fleet colors, and your opponent sees your flag too.
const COUNTRIES = [
  { id: "us", flag: "🇺🇸", name: "America",  pal: { hull: "#8fa9bc", deck: "#748ea3", block: "#5b7489" } },
  { id: "tw", flag: "🇹🇼", name: "Taiwan",   pal: { hull: "#7fa8c9", deck: "#5b84ab", block: "#c94f4f" } },
  { id: "jp", flag: "🇯🇵", name: "Japan",    pal: { hull: "#b8c4cc", deck: "#93a5b1", block: "#c94f4f" } },
  { id: "gb", flag: "🇬🇧", name: "Britain",  pal: { hull: "#6d84a3", deck: "#4f688a", block: "#a33b3b" } },
  { id: "fr", flag: "🇫🇷", name: "France",   pal: { hull: "#7d97b8", deck: "#5d7a9e", block: "#3b5fa3" } },
  { id: "de", flag: "🇩🇪", name: "Germany",  pal: { hull: "#9aa3ab", deck: "#767f88", block: "#3a3f45" } },
  { id: "cn", flag: "🇨🇳", name: "China",    pal: { hull: "#a39a8f", deck: "#857b6d", block: "#b03a2e" } },
  { id: "ru", flag: "🇷🇺", name: "Russia",   pal: { hull: "#7e8b94", deck: "#5f6d76", block: "#8a3b3b" } },
  { id: "kr", flag: "🇰🇷", name: "Korea",    pal: { hull: "#93a9b8", deck: "#718a9c", block: "#3b6ea3" } },
  { id: "au", flag: "🇦🇺", name: "Australia", pal: { hull: "#8aa88f", deck: "#68876e", block: "#c9a23a" } },
];
function myCountry() {
  const shop = loadShop();
  const f = customFlag();
  if (shop.flag === "flag-custom" && f) {
    return { id: "custom", flag: f.symbol, name: "My Flag",
             pal: { hull: f.bg, deck: f.stripe, block: f.bg } };
  }
  let id = "us";
  try { id = localStorage.getItem("bs-country") || "us"; } catch (e) {}
  return COUNTRIES.find((c) => c.id === id) || COUNTRIES[0];
}
function countryById(id) { if (id === "custom") return { id, flag: "🏴", name: "Custom Flag" }; return COUNTRIES.find((c) => c.id === id) || COUNTRIES[0]; }
function renderCountryPicker() {
  const box = document.querySelector("#country-picker");
  if (!box) return;
  const mine = myCountry().id;
  box.innerHTML = `<span class="country-label">Your country:</span>` + COUNTRIES.map((c) =>
    `<button class="country-btn${c.id === mine ? " active" : ""}" data-country="${c.id}" title="${c.name}">${c.flag} ${c.name}</button>`
  ).join("");
  if (!box.querySelectorAll) return;
  box.querySelectorAll(".country-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      try { localStorage.setItem("bs-country", btn.dataset.country); } catch (e) {}
      send({ type: "country", country: btn.dataset.country, flagDesign: customFlag() });
      renderCountryPicker();
  renderEmojiBar(); renderAnimBar(); renderSpecialBar();
      render();
    });
  });
}

/* ---------------- Bomb projectile + nuclear explosion ---------------- */
function cellCenter(boardEl, r, c) {
  if (!boardEl || !boardEl.querySelector) return null;
  const cell = boardEl.querySelector(`.cell[data-r="${r}"][data-c="${c}"]`);
  if (!cell || !cell.getBoundingClientRect) return null;
  const rect = cell.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}
function ownBattleshipCell() {
  const p = STATE.placed["Battleship"] || Object.values(STATE.placed)[0];
  return p ? [p.row, p.col] : [5, 5];
}
// Realistic drawn weapons (solid fills only, no gradients in SVG).
function weaponSVG(weapon) {
  if (weapon === "weapon-missile") return `<svg width="92" height="36" viewBox="0 0 86 34"><g class="weapon-flame"><path d="M14 17 L0 10 L4 17 L0 24 Z" fill="#ffcf4d"/><path d="M14 17 L5 13 L8 17 L5 21 Z" fill="#ff7a2f"/></g><path d="M16 8 L20 2 L28 8 Z" fill="#c0392b"/><path d="M16 26 L20 32 L28 26 Z" fill="#c0392b"/><rect x="14" y="9" width="46" height="16" rx="7" fill="#dfe6ec"/><rect x="14" y="9" width="46" height="6" rx="3" fill="#ffffff"/><path d="M58 9 Q82 17 58 25 Z" fill="#e74c3c"/><rect x="34" y="9" width="6" height="16" fill="#2c3e50"/><circle cx="48" cy="17" r="3.4" fill="#2c3e50"/></svg>`;
  if (weapon === "weapon-torpedo") return `<svg width="86" height="28" viewBox="0 0 80 26"><path d="M8 13 L2 5 L14 8 Z" fill="#7f8c9b"/><path d="M8 13 L2 21 L14 18 Z" fill="#7f8c9b"/><rect x="10" y="7" width="48" height="12" rx="6" fill="#95a5b5"/><rect x="10" y="7" width="48" height="5" rx="2.5" fill="#cfd9e2"/><path d="M56 7 Q78 13 56 19 Z" fill="#e67e22"/><rect x="26" y="7" width="5" height="12" fill="#34495e"/></svg>`;
  if (weapon === "weapon-nuke") return `<svg width="82" height="44" viewBox="0 0 76 40"><path d="M12 20 L2 6 L18 12 Z" fill="#5d6d7e"/><path d="M12 20 L2 34 L18 28 Z" fill="#5d6d7e"/><ellipse cx="42" cy="20" rx="30" ry="14" fill="#3f4c59"/><ellipse cx="42" cy="15" rx="26" ry="8" fill="#5d7183"/><path d="M66 10 Q76 20 66 30 Q60 20 66 10Z" fill="#2c3844"/><text x="35" y="27" font-size="16" fill="#ffd75e">☢</text></svg>`;
  if (weapon === "weapon-cannon") return `<svg width="52" height="52" viewBox="0 0 52 52"><circle cx="26" cy="26" r="19" fill="#232a31"/><ellipse cx="19" cy="18" rx="8" ry="5" fill="#5d6d7e"/><path d="M26 8 Q30 0 38 2" stroke="#8a6d3b" stroke-width="3" fill="none"/><circle cx="39" cy="2" r="3.4" fill="#ffcf4d"/></svg>`;
  if (weapon === "weapon-soccer") return `<svg width="56" height="56" viewBox="0 0 56 56"><circle cx="27" cy="30" r="21" fill="#ffffff" stroke="#1c2733" stroke-width="3"/><path d="M27 20 L36 27 L32.5 37 L21.5 37 L18 27 Z" fill="#1c2733"/><path d="M27 20 L27 10 M36 27 L46 24 M32.5 37 L37 46 M21.5 37 L17 46 M18 27 L8 24" stroke="#1c2733" stroke-width="3"/><path d="M13 15 L20 12 L18 20 Z M41 15 L46 21 L38 21 Z M12 42 L18 39 L20 47 Z M42 42 L36 39 L34 47 Z" fill="#1c2733"/><path d="M27 9 Q31 1 39 2" stroke="#8a6d3b" stroke-width="3" fill="none"/><circle cx="40" cy="2" r="3.6" fill="#ffcf4d"/><circle cx="40" cy="2" r="1.6" fill="#ff7a2f"/></svg>`;
  if (weapon === "weapon-rocket") return `<svg width="96" height="64" viewBox="0 0 96 64">${[6,24,42].map((y,i)=>`<g transform="translate(${i*7},${y})"><path d="M14 8 L0 3 L4 8 L0 13 Z" fill="#ffcf4d"/><path d="M16 2 L20 -2 L26 2 Z" fill="#7d3c98"/><path d="M16 14 L20 18 L26 14 Z" fill="#7d3c98"/><rect x="14" y="2" width="42" height="12" rx="6" fill="#e8e2f2"/><path d="M54 2 Q76 8 54 14 Z" fill="#7d3c98"/><rect x="32" y="2" width="5" height="12" fill="#4a235a"/></g>`).join("")}</svg>`;
  if (weapon === "weapon-shark") return `<svg width="92" height="40" viewBox="0 0 92 40"><path d="M14 20 L2 8 L20 14 Z" fill="#5d7d94"/><path d="M14 20 L2 32 L20 26 Z" fill="#5d7d94"/><ellipse cx="48" cy="20" rx="36" ry="13" fill="#7fa3bc"/><ellipse cx="50" cy="25" rx="30" ry="7" fill="#eaf2f8"/><path d="M42 9 L52 -2 L58 10 Z" fill="#5d7d94"/><circle cx="74" cy="16" r="3" fill="#10222f"/><path d="M66 27 L70 31 L74 27 L78 31 L82 26" stroke="#fff" stroke-width="2.4" fill="none"/></svg>`;
  if (weapon === "weapon-plasma") return `<svg width="58" height="58" viewBox="0 0 58 58"><circle cx="29" cy="29" r="24" fill="#7d3ff2" opacity=".45"/><circle cx="29" cy="29" r="17" fill="#a86bff"/><circle cx="29" cy="29" r="10" fill="#e6d4ff"/><circle cx="24" cy="23" r="4" fill="#ffffff"/></svg>`;
  if (weapon === "weapon-railgun") return `<svg width="104" height="24" viewBox="0 0 104 24"><path d="M0 12 L64 12" stroke="#7ce7ff" stroke-width="3"/><path d="M10 6 L58 12 L10 18" stroke="#bffcff" stroke-width="2" fill="none" opacity=".8"/><path d="M62 5 L100 12 L62 19 L70 12 Z" fill="#dff9ff"/><path d="M70 8 L92 12 L70 16 Z" fill="#37b6ff"/></svg>`;
  // default artillery shell
  return `<svg width="64" height="26" viewBox="0 0 64 26"><path d="M10 13 L2 6 L14 9 Z" fill="#8a6d3b"/><path d="M10 13 L2 20 L14 17 Z" fill="#8a6d3b"/><rect x="10" y="8" width="34" height="10" rx="5" fill="#b08d4f"/><rect x="10" y="8" width="34" height="4" rx="2" fill="#d9bc7f"/><path d="M42 8 Q62 13 42 18 Z" fill="#6e5636"/><rect x="20" y="8" width="4" height="10" fill="#5d4a2a"/></svg>`;
}
function muzzleFlash(parent, x, y) {
  const flash = document.createElement("div");
  flash.className = "muzzle-flash";
  flash.style.left = x + "px";
  flash.style.top = y + "px";
  parent.appendChild(flash);
  const smoke = document.createElement("div");
  smoke.className = "launch-smoke";
  smoke.style.left = x + "px";
  smoke.style.top = y + "px";
  parent.appendChild(smoke);
  setTimeout(() => { if (flash.remove) flash.remove(); if (smoke.remove) smoke.remove(); }, 900);
}
// Firing camera: zoom in on your battleship, follow the weapon to the
// target cell, hold on impact, zoom back out. Runs inside .boards so the
// boards and projectile move together.
function firingCamera(fromBoard, fr, fc, toBoard, tr, tc, weapon) {
  const boards = document.querySelector(".boards");
  if (!boards || !boards.getBoundingClientRect || !boards.animate) return false;
  const from = cellCenter(fromBoard, fr, fc);
  const to = cellCenter(toBoard, tr, tc);
  if (!from || !to) return false;
  const rect = boards.getBoundingClientRect();
  const fx = from.x - rect.left, fy = from.y - rect.top;
  const tx = to.x - rect.left, ty = to.y - rect.top;
  const cx = rect.width / 2, cy = Math.min(rect.height / 2, window.innerHeight / 2);
  const S = 1.9;
  const cam = (x, y) => `translate(${cx - S * x}px, ${cy - S * y}px) scale(${S})`;
  const arc = !["weapon-torpedo","weapon-laser","weapon-shark","weapon-railgun"].includes(weapon);
  const lift = arc ? Math.max(90, Math.abs(ty - fy) * 0.35) : 0;
  const pt = (t) => ({
    x: fx + (tx - fx) * t,
    y: fy + (ty - fy) * t - lift * 4 * t * (1 - t),
  });
  const ZOOM = 750, FLIGHT = weapon === "weapon-laser" ? 800 : 1800, HOLD = 700, BACK = 700;
  const total = ZOOM + FLIGHT + HOLD + BACK;
  const camFrames = [
    { transform: "translate(0px,0px) scale(1)", offset: 0 },
    { transform: cam(fx, fy), offset: ZOOM / total },
  ];
  for (let i = 1; i <= 4; i++) {
    const p = pt(i / 4);
    camFrames.push({ transform: cam(p.x, p.y), offset: (ZOOM + FLIGHT * i / 4) / total });
  }
  camFrames.push({ transform: cam(tx, ty), offset: (ZOOM + FLIGHT + HOLD) / total });
  camFrames.push({ transform: "translate(0px,0px) scale(1)", offset: 1 });
  boards.style.transformOrigin = "0 0";
  boards.style.zIndex = "55";
  boards.style.position = "relative";
  const camAnim = boards.animate(camFrames, { duration: total, easing: "ease-in-out" });
  camAnim.onfinish = () => { boards.style.transform = ""; boards.style.zIndex = ""; };

  setTimeout(() => muzzleFlash(boards, fx, fy), ZOOM - 60);
  if (weapon === "weapon-laser") {
    const beam = document.createElement("div");
    beam.className = "laser-beam laser-beam--inboard";
    beam.style.left = fx + "px";
    beam.style.top = fy + "px";
    beam.style.width = Math.hypot(tx - fx, ty - fy) + "px";
    beam.style.transform = `rotate(${Math.atan2(ty - fy, tx - fx)}rad)`;
    boards.appendChild(beam);
    tone(0.35, 1400, 180, 0.18, "sawtooth");
    setTimeout(() => { if (beam.remove) beam.remove(); }, ZOOM + FLIGHT + HOLD);
    return true;
  }
  const proj = document.createElement("div");
  proj.className = "weapon-projectile" + (weapon === "weapon-nuke" ? " weapon-projectile--nuke" : "");
  proj.innerHTML = weaponSVG(weapon) +
    ((weapon === "weapon-torpedo" || weapon === "weapon-shark") ? `<span class="torpedo-wake"></span>` :
     `<span class="weapon-smoke"></span><span class="weapon-smoke weapon-smoke--2"></span>`);
  proj.style.left = fx + "px";
  proj.style.top = fy + "px";
  proj.style.opacity = "0";
  boards.appendChild(proj);
  const frames = [];
  for (let i = 0; i <= 8; i++) {
    const t = i / 8, p = pt(t), q = pt(Math.min(1, t + 0.02));
    const ang = Math.atan2(q.y - p.y, q.x - p.x) * 180 / Math.PI;
    frames.push({
      transform: `translate(${p.x - fx}px, ${p.y - fy}px) translate(-50%,-50%) rotate(${ang}deg)`,
      opacity: 1, offset: t,
    });
  }
  setTimeout(() => {
    proj.style.opacity = "1";
    if (proj.animate) proj.animate(frames, { duration: FLIGHT, easing: "linear", fill: "forwards" });
  }, ZOOM);
  setTimeout(() => { if (proj.remove) proj.remove(); }, ZOOM + FLIGHT + HOLD);
  return true;
}
// A weapon fires out of your battleship and lands on the target cell.
// Your own shots get the firing camera; incoming enemy shots arc in.
function launchBomb(fromBoard, fr, fc, toBoard, tr, tc, useWeapon, withCamera) {
  const weapon = useWeapon ? loadShop().weapon : null;
  playLaunchSound(weapon);
  if (useWeapon && withCamera && firingCamera(fromBoard, fr, fc, toBoard, tr, tc, weapon)) return;
  const from = cellCenter(fromBoard, fr, fc);
  const to = cellCenter(toBoard, tr, tc);
  if (!from || !to || !document.body || !document.body.appendChild) return;
  if (weapon === "weapon-laser") {
    const dx = to.x - from.x, dy = to.y - from.y;
    const beam = document.createElement("div");
    beam.className = "laser-beam";
    beam.style.left = from.x + "px";
    beam.style.top = from.y + "px";
    beam.style.width = Math.hypot(dx, dy) + "px";
    beam.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
    document.body.appendChild(beam);
    tone(0.35, 1400, 180, 0.18, "sawtooth");
    setTimeout(() => { if (beam.remove) beam.remove(); }, 450);
    return;
  }
  const bomb = document.createElement("div");
  bomb.className = "bomb-projectile weapon-projectile-fixed";
  bomb.innerHTML = weaponSVG(weapon);
  bomb.style.left = from.x + "px";
  bomb.style.top = from.y + "px";
  bomb.style.setProperty("--dx", (to.x - from.x) + "px");
  bomb.style.setProperty("--dy", (to.y - from.y) + "px");
  document.body.appendChild(bomb);
  setTimeout(() => { if (bomb.remove) bomb.remove(); }, 720);
}
// Huge nuclear explosion when a whole ship is destroyed.
function nuclearExplosion(boardEl, cells) {
  if (!cells || !cells.length || !document.body || !document.body.appendChild) return;
  const mid = cells[Math.floor(cells.length / 2)];
  const center = cellCenter(boardEl, mid[0], mid[1]);
  if (!center) return;
  const flash = document.createElement("div");
  flash.className = "nuke-flash";
  document.body.appendChild(flash);
  const cloud = document.createElement("div");
  cloud.className = "nuke-cloud";
  cloud.textContent = "🍄";
  cloud.style.left = center.x + "px";
  cloud.style.top = center.y + "px";
  document.body.appendChild(cloud);
  const ring = document.createElement("div");
  ring.className = "nuke-ring";
  ring.style.left = center.x + "px";
  ring.style.top = center.y + "px";
  document.body.appendChild(ring);
  document.body.classList.add("screen-shake");
  setTimeout(() => {
    [flash, cloud, ring].forEach((el) => { if (el.remove) el.remove(); });
    document.body.classList.remove("screen-shake");
  }, 1900);
}

/* --------------------- Coins and shop --------------------- */
// Coins persist in this browser. Win a match: +50 coins.
// Spend them on ship skins and ocean themes (cosmetic, local only).
const SHOP_ITEMS = [
  { id: "skin-camo",  kind: "skin",  name: "Camo Fleet",   price: 200, desc: "Green camouflage warships" },
  { id: "skin-gold",  kind: "skin",  name: "Golden Fleet", price: 500, desc: "Solid gold flagship look" },
  { id: "skin-neon",  kind: "skin",  name: "Neon Fleet",   price: 300, desc: "Glowing neon hulls" },
  { id: "skin-candy",   kind: "skin",  name: "🍬 Candy Fleet",   price: 250, desc: "Pink candy-coated warships" },
  { id: "skin-ice",     kind: "skin",  name: "🧊 Ice Fleet",     price: 300, desc: "Frozen pale-blue warships" },
  { id: "skin-pirate",  kind: "skin",  name: "🏴‍☠️ Pirate Fleet",  price: 350, desc: "Black pirate warships" },
  { id: "skin-lava",    kind: "skin",  name: "🌋 Lava Fleet",    price: 450, desc: "Molten red-hot warships" },
  { id: "skin-rainbow", kind: "skin",  name: "🌈 Rainbow Fleet", price: 600, desc: "Bright rainbow warships" },
  { id: "skin-stealth", kind: "skin",  name: "🕶️ Stealth Fleet", price: 700, desc: "Dark stealth warships" },
  { id: "skin-crystal", kind: "skin",  name: "💎 Crystal Fleet", price: 900, desc: "Sparkling crystal warships" },
  { id: "ocean-sunset", kind: "ocean", name: "Sunset Ocean", price: 250, desc: "Orange sunset waters" },
  { id: "ocean-night",  kind: "ocean", name: "Night Ocean",  price: 250, desc: "Dark moonlit waters" },
  { id: "ocean-coral",   kind: "ocean", name: "🪸 Coral Reef Ocean", price: 250, desc: "Warm turquoise reef waters" },
  { id: "ocean-lagoon",  kind: "ocean", name: "🏝️ Emerald Lagoon",   price: 300, desc: "Green tropical lagoon" },
  { id: "ocean-arctic",  kind: "ocean", name: "🧊 Arctic Ocean",     price: 300, desc: "Icy pale polar waters" },
  { id: "ocean-deep",    kind: "ocean", name: "🌌 Deep Sea Ocean",   price: 350, desc: "Dark mysterious deep waters" },
  { id: "ocean-storm",   kind: "ocean", name: "⛈️ Storm Ocean",      price: 400, desc: "Grey stormy seas" },
  { id: "ocean-lava",    kind: "ocean", name: "🌋 Lava Ocean",       price: 450, desc: "Molten lava seas" },
  { id: "ocean-rainbow", kind: "ocean", name: "🌈 Rainbow Ocean",    price: 500, desc: "Magical rainbow waters" },
  { id: "weapon-missile", kind: "weapon", name: "🚀 Missile Launcher", price: 150, desc: "Missiles arc out of your battleship" },
  { id: "weapon-torpedo", kind: "weapon", name: "Torpedo Tubes", price: 200, desc: "Torpedoes skim across the water" },
  { id: "weapon-laser",   kind: "weapon", name: "Laser Cannon",  price: 400, desc: "A laser beam blasts the target" },
  { id: "weapon-nuke",    kind: "weapon", name: "☢️ Nuclear Bombs", price: 600, desc: "Every shot is a mini nuke" },
  { id: "weapon-cannon",  kind: "weapon", name: "💣 Cannonballs", price: 100, desc: "Old-school black cannonballs" },
  { id: "weapon-soccer",  kind: "weapon", name: "⚽ Soccer Bomb", price: 250, desc: "Kick a soccer ball bomb at the enemy" },
  { id: "weapon-rocket",  kind: "weapon", name: "🚀 Rocket Barrage", price: 300, desc: "Three rockets fly together" },
  { id: "weapon-shark",   kind: "weapon", name: "🦈 Shark Torpedo", price: 350, desc: "A shark torpedo hunts the target" },
  { id: "weapon-plasma",  kind: "weapon", name: "🔮 Plasma Cannon", price: 500, desc: "A glowing plasma ball" },
  { id: "weapon-railgun", kind: "weapon", name: "⚡ Railgun", price: 800, desc: "A lightning-fast railgun slug" },
  { id: "anim-fireworks", kind: "anim", name: "🎆 Animation: Fireworks", price: 500, desc: "Send a fireworks show to your opponent" },
  { id: "anim-wave",      kind: "anim", name: "🌊 Animation: Tidal Wave", price: 500, desc: "Send a giant wave across their screen" },
  { id: "anim-shark",     kind: "anim", name: "🦈 Animation: Shark Attack", price: 500, desc: "Send a shark swimming at them" },
  { id: "anim-heli",      kind: "anim", name: "🚁 Animation: Helicopter", price: 500, desc: "Send a helicopter flyby" },
  { id: "anim-volcano",   kind: "anim", name: "🌋 Animation: Volcano", price: 500, desc: "Send an erupting volcano" },
  { id: "anim-ufo",       kind: "anim", name: "🛸 Animation: UFO", price: 500, desc: "Send a UFO with a tractor beam" },
  { id: "anim-kraken",    kind: "anim", name: "🐙 Animation: Kraken", price: 500, desc: "Release the kraken on their screen" },
  { id: "anim-whale",     kind: "anim", name: "🐳 Animation: Whale Breach", price: 500, desc: "A giant whale leaps across their screen" },
  { id: "anim-tornado",   kind: "anim", name: "🌪️ Animation: Tornado", price: 500, desc: "Send a tornado spinning through" },
  { id: "anim-lightning", kind: "anim", name: "⚡ Animation: Lightning Storm", price: 500, desc: "Lightning crashes over their fleet" },
  { id: "anim-confetti",  kind: "anim", name: "🎉 Animation: Confetti Cannon", price: 500, desc: "Blast confetti everywhere" },
  { id: "anim-dragon",    kind: "anim", name: "🐉 Animation: Dragon", price: 500, desc: "A dragon flies by breathing fire" },
  { id: "anim-rocket",    kind: "anim", name: "🚀 Animation: Rocket Launch", price: 500, desc: "Launch a rocket off their screen" },
  { id: "anim-snow",      kind: "anim", name: "☃️ Animation: Snowstorm", price: 500, desc: "Bury them in a snowstorm" },
  { id: "special-double", kind: "special", name: "💥 Special: Double Strike", price: 500, desc: "Fire at two cells in one turn (every 10 turns)" },
  { id: "special-second", kind: "special", name: "🎯 Special: Second Chance", price: 400, desc: "If your shot misses, fire again (every 10 turns)" },
  { id: "special-freeze", kind: "special", name: "❄️ Special: Freeze", price: 600, desc: "Freeze your opponent — they lose a turn (every 10 turns)" },
  { id: "special-spy",    kind: "special", name: "🔭 Special: Spy Satellite", price: 700, desc: "See where one enemy ship is hiding (every 10 turns)" },
  { id: "special-oneshot", kind: "special", name: "☠️ Special: One Shot One Sink", price: 900, desc: "One hit sinks the WHOLE ship (every 10 turns)" },
  { id: "special-carpet", kind: "special", name: "🌊 Special: Carpet Bomb", price: 800, desc: "Blast a cell plus its 4 neighbours (every 10 turns)" },
  { id: "special-shield", kind: "special", name: "🛡️ Special: Shield", price: 500, desc: "Block the next enemy hit (every 10 turns)" },
  { id: "special-repair", kind: "special", name: "🔧 Special: Repair", price: 500, desc: "Repair your most damaged ship (every 10 turns)" },
  { id: "flag-custom",    kind: "flag",   name: "🎨 Make Your Own Flag", price: 250, desc: "Design your own flag and fleet colors" },
  { id: "emoji-faces",    kind: "emoji",  name: "😀 Emoji Pack: Faces",  price: 200, desc: "10 face emojis to use in game" },
  { id: "emoji-sea",      kind: "emoji",  name: "⚓ Emoji Pack: Sea",    price: 200, desc: "10 ocean emojis to use in game" },
  { id: "emoji-battle",   kind: "emoji",  name: "💥 Emoji Pack: Battle", price: 200, desc: "10 battle emojis to use in game" },
  { id: "emoji-animals",  kind: "emoji",  name: "🐶 Emoji Pack: Animals", price: 200, desc: "10 animal emojis to use in game" },
  { id: "emoji-food",     kind: "emoji",  name: "🍕 Emoji Pack: Food",    price: 200, desc: "10 food emojis to use in game" },
  { id: "emoji-sports",   kind: "emoji",  name: "⚽ Emoji Pack: Sports",  price: 200, desc: "10 sports emojis to use in game" },
  { id: "emoji-sky",      kind: "emoji",  name: "🌈 Emoji Pack: Sky",     price: 200, desc: "10 sky & weather emojis to use in game" },
  { id: "emoji-vehicles", kind: "emoji",  name: "🚗 Emoji Pack: Vehicles", price: 200, desc: "10 vehicle emojis to use in game" },
  { id: "emoji-hearts",   kind: "emoji",  name: "❤️ Emoji Pack: Hearts",  price: 200, desc: "10 heart emojis to use in game" },
  { id: "emoji-music",    kind: "emoji",  name: "🎵 Emoji Pack: Music",   price: 200, desc: "10 music emojis to use in game" },
];
const EMOJI_PACKS = {
  "emoji-faces": ["😀","😂","😍","😎","🤔","😱","😡","🥳","😴","🤯"],
  "emoji-sea": ["⚓","🚢","🌊","🐙","🦈","🐳","🏝️","🧭","🔱","🪸"],
  "emoji-battle": ["💥","🔥","🎯","💣","🚀","🛡️","⚔️","🏆","☠️","🚨"],
  "emoji-animals": ["🐶","🐱","🦁","🐼","🦊","🐸","🦄","🐢","🦉","🐺"],
  "emoji-food": ["🍕","🍔","🍟","🌮","🍣","🍩","🍦","🍎","🍓","🥑"],
  "emoji-sports": ["⚽","🏀","🏈","⚾","🎾","🏆","🥇","🏄","🏊","🚴"],
  "emoji-sky": ["☀️","🌙","⭐","🌈","⚡","❄️","🔥","💧","🌪️","☁️"],
  "emoji-vehicles": ["🚗","✈️","🚁","🚀","🚂","🚲","🛸","🚤","🏎️","🚌"],
  "emoji-hearts": ["❤️","💙","💚","💛","💜","🖤","🤍","💔","💖","✨"],
  "emoji-music": ["🎵","🎸","🎹","🥁","🎤","🎧","🎺","🎻","🪕","🎷"],
};
const SKIN_PALETTES = {
  "skin-camo": { hull: "#7d9b6a", deck: "#5c7a4c", block: "#4c6a3e" },
  "skin-gold": { hull: "#e8c65a", deck: "#c9a23a", block: "#a8842c" },
  "skin-neon": { hull: "#39e6d4", deck: "#1fb6a6", block: "#128a7d" },
  "skin-candy": { hull: "#f6a8c9", deck: "#ee7fae", block: "#d94f8c" },
  "skin-ice": { hull: "#cfeef7", deck: "#9fd4e8", block: "#5fa8c9" },
  "skin-pirate": { hull: "#3a3f45", deck: "#23272c", block: "#8a6d3b" },
  "skin-lava": { hull: "#e2542e", deck: "#b03a1a", block: "#ffd75e" },
  "skin-rainbow": { hull: "#f28ba8", deck: "#7ec8e3", block: "#ffd75e" },
  "skin-stealth": { hull: "#2c3844", deck: "#1a232d", block: "#39e6d4" },
  "skin-crystal": { hull: "#bfe9ff", deck: "#8fd0f5", block: "#ffffff" },
};
function loadShop() {
  try { return JSON.parse(localStorage.getItem("bs-shop") || "{}"); } catch (e) { return {}; }
}
function saveShop(shop) { try { localStorage.setItem("bs-shop", JSON.stringify(shop)); } catch (e) {} }
function getCoins() { try { return parseInt(localStorage.getItem("bs-coins") || "0", 10) || 0; } catch (e) { return 0; } }
function setCoins(n) { try { localStorage.setItem("bs-coins", String(n)); } catch (e) {} renderShop(); }
let coinsAwardedRound = -1;
function awardWinCoins() {
  if (coinsAwardedRound === STATE.round) return;
  coinsAwardedRound = STATE.round;
  const reward = STATE.vsComputer === "easy" ? 20
    : STATE.vsComputer === "normal" ? 45
    : STATE.vsComputer === "hard" ? 70 : 50;
  setCoins(getCoins() + reward);
  addLog("🪙 +" + reward + " coins for winning! Balance: " + getCoins());
}
function equippedSkin() { return loadShop().skin || null; }
function applyOceanTheme() {
  if (!document.body || !document.body.classList) return;
  const ocean = loadShop().ocean;
  ["sunset","night","coral","lagoon","arctic","deep","storm","lava","rainbow"]
    .forEach((n) => document.body.classList.toggle("ocean-" + n, ocean === "ocean-" + n));
}

/* --------------------- Daily wheel --------------------- */
// One spin per day for 300 coins. The 6 item prizes are picked fresh
// each day (seeded by the date, so they switch daily); 2 of 8 segments
// are "Nothing". Winning an item you already own pays half its price.
const WHEEL_COST = 300;
function todayKey() {
  const d = new Date();
  return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
}
function seededRand(seedStr) {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) { h ^= seedStr.charCodeAt(i); h = Math.imul(h, 16777619); }
  return () => { h = Math.imul(h ^ (h >>> 15), 2246822519); h ^= h >>> 13; return (h >>> 0) / 4294967296; };
}
function wheelPrizes() {
  const rand = seededRand("wheel-" + todayKey());
  const pool = SHOP_ITEMS.slice();
  const picks = [];
  while (picks.length < 7 && pool.length) {
    picks.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
  }
  // 12 segments: 7 items, 4 coin prizes (amounts vary by day), 1 Nothing.
  const coinPrizes = [100, 200, 300, 500, 750, 1000];
  const segs = picks.map((it) => ({ item: it }));
  for (let i = 0; i < 4; i++) {
    segs.push({ coins: coinPrizes[Math.floor(rand() * coinPrizes.length)] });
  }
  segs.splice(Math.floor(rand() * 12), 0, { item: null });
  return segs.slice(0, 12);
}
function wheelState() {
  try { return JSON.parse(localStorage.getItem("bs-wheel") || "{}"); } catch (e) { return {}; }
}
function wheelSpunToday() { return wheelState().date === todayKey(); }
const WHEEL_COLORS = ["#e2542e","#2e86e2","#37b24d","#f2b705","#7d3ff2","#e23e8c","#12b5a5","#5d7183"];
function wheelHTML() {
  const segs = wheelPrizes();
  const spun = wheelSpunToday();
  const coins = getCoins();
  const SEG = 360 / segs.length;
  const wedges = segs.map((s, i) => {
    const a0 = i * SEG, a1 = a0 + SEG;
    const p = (ang, r) => [100 + r * Math.sin(ang * Math.PI / 180), 100 - r * Math.cos(ang * Math.PI / 180)];
    const [x0, y0] = p(a0, 96), [x1, y1] = p(a1, 96);
    const mid = a0 + SEG / 2;
    const [tx, ty] = p(mid, 60);
    const label = s.item ? s.item.name.replace(/^[^A-Za-z]+/, "").split(" ").slice(0, 2).join(" ")
      : s.coins ? s.coins + " coins" : "Nothing";
    const fill = s.item ? WHEEL_COLORS[i % WHEEL_COLORS.length] : s.coins ? "#b8860b" : "#3a4450";
    return `<path d="M100 100 L${x0} ${y0} A96 96 0 0 1 ${x1} ${y1} Z" fill="${fill}" stroke="#0d2138" stroke-width="2"/>` +
      `<text x="${tx}" y="${ty}" fill="#fff" font-size="10" font-weight="700" text-anchor="middle" transform="rotate(${mid} ${tx} ${ty})">${label}</text>` +
      (s.item ? `<text x="${p(mid, 82)[0]}" y="${p(mid, 82)[1]}" fill="#ffe9a8" font-size="9" text-anchor="middle" transform="rotate(${mid} ${p(mid, 82)[0]} ${p(mid, 82)[1]})">${s.item.price}🪙</text>` : "");
  }).join("");
  const disabled = spun || coins < WHEEL_COST ? " disabled" : "";
  const btnLabel = spun ? "🎡 Spun today — come back tomorrow" : `🎡 Spin · ${WHEEL_COST} 🪙`;
  return `<div class="daily-wheel"><h3>🎡 Daily Wheel</h3>` +
    `<p class="shop-hint">One spin per day — and every spin wins <b>3 prizes</b>: where it lands plus 2 bonus prizes! Items and coin prizes change every day.</p>` +
    `<div class="wheel-wrap"><div class="wheel-pointer">▼</div>` +
    `<svg id="wheel-svg" viewBox="0 0 200 200" width="220" height="220">${wedges}<circle cx="100" cy="100" r="17" fill="#0d2138" stroke="#ffd75e" stroke-width="3"/><text x="100" y="106" font-size="15" text-anchor="middle">⚓</text></svg></div>` +
    `<button class="btn btn-primary" id="btn-wheel-spin"${disabled}>${btnLabel}</button>` +
    `<p class="wheel-result" id="wheel-result">${spun && wheelState().result ? wheelState().result : ""}</p></div>`;
}
function spinWheel() {
  if (wheelSpunToday() || getCoins() < WHEEL_COST) return;
  const segs = wheelPrizes();
  const idx = Math.floor(Math.random() * segs.length);
  setCoins(getCoins() - WHEEL_COST);
  try { localStorage.setItem("bs-wheel", JSON.stringify({ date: todayKey(), result: "Spinning…" })); } catch (e) {}
  renderShop();
  const svg = document.querySelector("#wheel-svg");
  const btn = document.querySelector("#btn-wheel-spin");
  if (btn) btn.disabled = true;
  // Land segment idx under the top pointer: rotate so its center is at top.
  const SEG = 360 / segs.length;
  const target = 360 * 6 - (idx * SEG + SEG / 2) + (Math.random() * 20 - 10);
  if (svg && svg.style) {
    svg.style.transition = "transform 4.2s cubic-bezier(.12,.8,.08,1)";
    svg.style.transform = `rotate(${target}deg)`;
  }
  setTimeout(() => {
    // Every spin wins 3 prizes: the landed segment + 2 random bonus segments.
    const wins = [segs[idx]];
    while (wins.length < 3) wins.push(segs[Math.floor(Math.random() * segs.length)]);
    const parts = wins.map((seg) => {
      if (seg.coins) { setCoins(getCoins() + seg.coins); return `${seg.coins} coins`; }
      if (!seg.item) return "Nothing 😢";
      const shop = loadShop();
      shop.owned = shop.owned || [];
      if (shop.owned.includes(seg.item.id)) {
        const refund = Math.floor(seg.item.price / 2);
        setCoins(getCoins() + refund);
        return `${seg.item.name} (already owned, +${refund} coins)`;
      }
      shop.owned.push(seg.item.id);
      saveShop(shop);
      return `${seg.item.name} (worth ${seg.item.price} coins)`;
    });
    const msg = `🎉 You won 3 prizes: ${parts.join(" + ")}!`;
    try { localStorage.setItem("bs-wheel", JSON.stringify({ date: todayKey(), result: msg })); } catch (e) {}
    renderShop();
    renderEmojiBar(); renderAnimBar(); renderSpecialBar();
    render();
  }, 4400);
}

function renderShop() {
  const box = document.querySelector("#shop");
  if (!box) return;
  const shop = loadShop();
  const coins = getCoins();
  box.innerHTML = `<h2>🪙 ${coins} coins</h2><p class="shop-hint">Win a match to earn 50 coins.</p>` + wheelHTML() +
    SHOP_ITEMS.map((it) => {
      const owned = (shop.owned || []).includes(it.id);
      const equipped = shop[it.kind] === it.id;
      const label = (it.kind === "anim" || it.kind === "special") && owned ? "Owned ✓"
        : equipped ? "Equipped ✓" : owned ? "Equip" : `Buy · ${it.price} 🪙`;
      const disabled = !owned && coins < it.price ? " disabled" : "";
      return `<div class="shop-item"><div><b>${it.name}</b><br><span>${it.desc}</span></div>` +
        `<button class="btn shop-btn" data-item="${it.id}"${disabled}>${label}</button></div>`;
    }).join("");
  renderFlagEditor(box);
  const wheelBtn = box.querySelector ? box.querySelector("#btn-wheel-spin") : null;
  if (wheelBtn) wheelBtn.addEventListener("click", spinWheel);
  if (!box.querySelectorAll) return;
  box.querySelectorAll(".shop-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = SHOP_ITEMS.find((i) => i.id === btn.dataset.item);
      const shop2 = loadShop();
      shop2.owned = shop2.owned || [];
      if ((item.kind === "anim" || item.kind === "special") && shop2.owned.includes(item.id)) return;
      if (!shop2.owned.includes(item.id)) {
        if (getCoins() < item.price) return;
        setCoins(getCoins() - item.price);
        shop2.owned.push(item.id);
      }
      shop2[item.kind] = shop2[item.kind] === item.id ? null : item.id;
      saveShop(shop2);
      applyOceanTheme();
      renderShop();
      renderEmojiBar(); renderAnimBar(); renderSpecialBar();
      render();
    });
  });
}

/* --------------------- Chat with opponent --------------------- */
function addChatMessage(who, text, mine) {
  const log = document.querySelector("#chat-log");
  if (!log || !document.createElement) return;
  const li = document.createElement("li");
  li.className = "chat-msg" + (mine ? " chat-mine" : " chat-theirs");
  const name = document.createElement("b");
  name.textContent = who + ": ";
  li.appendChild(name);
  li.appendChild(document.createTextNode(text));
  log.appendChild(li);
  while (log.children && log.children.length > 100) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}
function sendChat() {
  const input = document.querySelector("#chat-input");
  if (!input) return;
  const text = (input.value || "").trim().slice(0, 200);
  if (!text) return;
  input.value = "";
  addChatMessage(STATE.name || "You", text, true);
  send({ type: "chat", text });
}

/* ------------------------- Sound effects ------------------------- */
// Synthesized with WebAudio: no audio files needed.
let audioCtx = null;
function ensureAudio() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch (e) { /* sound is optional */ }
}
document.addEventListener("pointerdown", ensureAudio);
function noiseBurst(dur, freq, gainVal, type) {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  const len = Math.floor(audioCtx.sampleRate * dur);
  const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 1.6);
  const src = audioCtx.createBufferSource(); src.buffer = buf;
  const filter = audioCtx.createBiquadFilter(); filter.type = type || "lowpass";
  filter.frequency.setValueAtTime(freq, t);
  filter.frequency.exponentialRampToValueAtTime(Math.max(40, freq * 0.25), t + dur);
  const gain = audioCtx.createGain();
  gain.gain.setValueAtTime(gainVal, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
  src.connect(filter).connect(gain).connect(audioCtx.destination);
  src.start();
}
function tone(dur, from, to, gainVal, type) {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  const osc = audioCtx.createOscillator(); osc.type = type || "sine";
  osc.frequency.setValueAtTime(from, t);
  osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), t + dur);
  const gain = audioCtx.createGain();
  gain.gain.setValueAtTime(gainVal, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
  osc.connect(gain).connect(audioCtx.destination);
  osc.start(); osc.stop(t + dur);
}
function playShotSound(outcome) {
  ensureAudio();
  if (outcome === "miss") { noiseBurst(0.45, 900, 0.25, "bandpass"); tone(0.3, 320, 90, 0.08); }
  else if (outcome === "hit") { noiseBurst(0.5, 700, 0.5); tone(0.45, 140, 45, 0.5); }
  else if (outcome === "sink") {
    noiseBurst(1.4, 500, 0.8); tone(1.2, 110, 28, 0.8);
    setTimeout(() => noiseBurst(0.8, 350, 0.5), 180);
    setTimeout(() => tone(0.9, 80, 24, 0.5), 260);
  }
}

function playLaunchSound(weapon) {
  ensureAudio();
  if (weapon === "weapon-laser" || weapon === "weapon-railgun") {
    tone(0.4, 1600, 220, 0.16, "sawtooth");
  } else if (weapon === "weapon-torpedo" || weapon === "weapon-shark") {
    noiseBurst(0.5, 600, 0.2, "bandpass"); tone(0.4, 220, 80, 0.12);
  } else {
    // Cannon boom + shell whoosh as it leaves the battleship.
    noiseBurst(0.35, 500, 0.55); tone(0.35, 120, 40, 0.45);
    setTimeout(() => noiseBurst(0.6, 1400, 0.12, "bandpass"), 120);
  }
}

/* --------------------- 3D ship artwork (SVG) --------------------- */
// Solid-filled top-down warships. No gradient paint servers: solid fills
// render identically everywhere and never look hollow/transparent.
// The submarine is the exception: only its sail floats above the ocean,
// the hull stays transparent under the water.
function shipSVG(name, length) {
  const L = length * 100;
  const pal = SKIN_PALETTES[equippedSkin()] || myCountry().pal;
  const hull = `<path d="M6 22 Q2 50 6 78 L${L - 78} 88 Q${L - 18} 76 ${L - 2} 50 Q${L - 18} 24 ${L - 78} 12 Z" fill="${pal.hull}" stroke="#16222e" stroke-width="6"/>`;
  const waterline = `<path d="M8 74 L${L - 80} 84 Q${L - 24} 74 ${L - 6} 54" fill="none" stroke="#7e2a22" stroke-width="5"/>`;
  const deck = `<path d="M16 28 L${L - 84} 20 Q${L - 34} 30 ${L - 18} 50 Q${L - 34} 70 ${L - 84} 80 L16 72 Q10 50 16 28Z" fill="${pal.deck}"/>`;
  const turret = (x, sc = 1, ang = 0) =>
    `<g transform="translate(${x} 50) rotate(${ang}) scale(${sc})"><rect x="8" y="-3" width="34" height="6" rx="3" fill="#223140"/><rect x="8" y="-11" width="30" height="5" rx="2.5" fill="#2c3f52"/><circle r="17" fill="#6d869c" stroke="#243646" stroke-width="2"/><circle r="6" fill="#42586c"/></g>`;
  const block = (x, w, h = 34) =>
    `<g><rect x="${x}" y="${50 - h / 2}" width="${w}" height="${h}" rx="5" fill="${pal.block}" stroke="#31465c" stroke-width="2"/><rect x="${x + 5}" y="${50 - h / 2 + 6}" width="${w - 10}" height="7" fill="#22384e"/><rect x="${x + w / 2 - 3}" y="${50 - h / 2 - 12}" width="6" height="14" fill="#42586c"/></g>`;
  const funnel = (x) =>
    `<g><ellipse cx="${x}" cy="50" rx="15" ry="11" fill="#394c5f"/><ellipse cx="${x}" cy="47" rx="11" ry="7" fill="#101c28"/></g>`;
  let body = "";
  if (name === "Carrier") {
    body = `<rect x="8" y="14" width="${L - 16}" height="72" rx="16" fill="${pal.hull}" stroke="#16222e" stroke-width="6"/>` +
      `<rect x="16" y="20" width="${L - 32}" height="60" rx="10" fill="#2c4154"/>` +
      `<line x1="24" y1="50" x2="${L - 40}" y2="50" stroke="#f2f6f9" stroke-width="4" stroke-dasharray="26 16"/>` +
      `<line x1="30" y1="30" x2="${L - 90}" y2="70" stroke="#ffd75e" stroke-width="3"/>` +
      `<g transform="translate(${L - 120} 22)"><rect width="54" height="26" rx="5" fill="${pal.block}" stroke="#31465c" stroke-width="2"/><rect x="8" y="5" width="38" height="8" fill="#22384e"/><rect x="22" y="-12" width="7" height="14" fill="#42586c"/></g>` +
      `<g fill="#93aabe" stroke="#42586c"><path d="M90 34 l26 6 -26 6 -6 -6z"/><path d="M170 62 l26 6 -26 6 -6 -6z"/><path d="M300 34 l26 6 -26 6 -6 -6z"/></g>`;
  } else if (name === "Submarine") {
    body = `<ellipse cx="${L / 2}" cy="50" rx="${L / 2 - 6}" ry="27" fill="#9fd4f2" fill-opacity="0.30" stroke="#cfeafb" stroke-opacity="0.55" stroke-width="3"/>` +
      `<g><rect x="${L / 2 - 28}" y="30" width="56" height="40" rx="12" fill="#42586c" stroke="#16222e" stroke-width="3"/><rect x="${L / 2 - 4}" y="16" width="7" height="20" fill="#31465c"/><rect x="${L / 2 - 4}" y="16" width="20" height="6" fill="#31465c"/></g>`;
  } else if (name === "Battleship") {
    body = hull + waterline + deck + turret(74) + turret(150, .92) + block(205, 74, 42) + funnel(305) + block(330, 54) + turret(L - 118, .95, 180);
  } else if (name === "Cruiser") {
    body = hull + waterline + deck + turret(70) + block(128, 62, 38) + funnel(218) + turret(L - 72, .9, 180);
  } else {
    body = hull + waterline + deck + turret(62, .88) + block(112, 48) + turret(L - 58, .85, 180);
  }
  return `<svg viewBox="0 0 ${L} 100" width="100%" height="100%" preserveAspectRatio="none" aria-hidden="true">${body}</svg>`;
}

// Overlay one ship graphic on a board at (row, col). Sunk ships fade.
function addShipOverlay(container, name, length, row, col, orientation, sunk) {
  const el = document.createElement("div");
  el.className = "ship3d" + (sunk ? " ship3d--sunk" : "");
  el.style.left = `calc(26px + ${col} * var(--cell))`;
  el.style.top = `calc(26px + ${row} * var(--cell))`;
  el.style.width = `calc(${length} * var(--cell))`;
  el.style.height = "var(--cell)";
  if (orientation === "vertical") {
    el.style.transform = "rotate(90deg)";
    el.style.transformOrigin = "calc(var(--cell) / 2) calc(var(--cell) / 2)";
  }
  el.innerHTML = shipSVG(name, length);
  container.appendChild(el);
}

function renderShipOverlays(container, isEnemy) {
  if (!isEnemy) {
    for (const f of FLEET) {
      const p = STATE.placed[f.name];
      if (!p) continue;
      const sunk = (STATE.ownShipHits[f.name] || 0) >= f.length;
      addShipOverlay(container, f.name, f.length, p.row, p.col, p.orientation, sunk);
    }
  } else {
    for (const f of FLEET) {
      const cells = STATE.enemySunkShips[f.name];
      if (!Array.isArray(cells) || !cells.length) continue;
      const sorted = [...cells].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const vertical = sorted.length > 1 && sorted[0][1] === sorted[1][1];
      addShipOverlay(container, f.name, f.length, sorted[0][0], sorted[0][1],
        vertical ? "vertical" : "horizontal", true);
    }
  }
}

function renderGrid(container, grid, isEnemy, s, shootable) {
  container.innerHTML = "";
  // corner
  const corner = document.createElement("div");
  corner.className = "corner";
  container.appendChild(corner);
  // column labels A..J
  for (let c = 0; c < BOARD_SIZE; c++) {
    const d = document.createElement("div");
    d.className = "col-label";
    d.textContent = String.fromCharCode(65 + c);
    container.appendChild(d);
  }
  for (let r = 0; r < BOARD_SIZE; r++) {
    const rl = document.createElement("div");
    rl.className = "row-label";
    rl.textContent = String(r + 1);
    container.appendChild(rl);
    for (let c = 0; c < BOARD_SIZE; c++) {
      const cell = document.createElement("div");
      const status = grid[r][c] || "water";
      cell.className = "cell" + (isEnemy ? " cell--enemy" : "");
      if (status !== "water") cell.classList.add(status);
      cell.dataset.r = r;
      cell.dataset.c = c;
      if (isEnemy) {
        cell.title = coordLabel(r, c);
        if (shootable && status === "water") {
          cell.addEventListener("click", () => {
            if (!STATE.mini) { fire(r, c); return; }
            if (!STATE.zoomed) { STATE.scopeAt = { r, c }; STATE.zoomed = true; applyZoom(); renderScope(); }
            else { STATE.zoomed = false; applyZoom(); fire(r, c); renderScope(); }
          });
        } else if (isEnemy && status !== "water") {
          cell.classList.add("already-fired");
          cell.title = coordLabel(r, c) + " — already fired";
          cell.addEventListener("click", () => {
            addLog("🚫 " + coordLabel(r, c) + " was already fired at — pick another cell.");
            render();
          });
        }
      } else {
        // own board: click to place / remove
        cell.addEventListener("click", () => onOwnCellClick(r, c, s));
      }
      container.appendChild(cell);
    }
  }
  renderShipOverlays(container, isEnemy);
  if (isEnemy && shootable) {
    const scope = document.createElement("div");
    scope.className = "gun-scope";
    scope.style.display = "none";
    container.appendChild(scope);
    container.onmousemove = container.ontouchmove = (ev) => {
      const cellEl = ev.target && ev.target.classList && ev.target.classList.contains("cell") ? ev.target : null;
      if (!cellEl) { scope.style.display = "none"; return; }
      scope.style.display = "block";
      scope.style.left = `calc(26px + ${cellEl.dataset.c} * var(--cell) - var(--cell) * .55)`;
      scope.style.top = `calc(26px + ${cellEl.dataset.r} * var(--cell) - var(--cell) * .55)`;
    };
    container.onmouseleave = () => { scope.style.display = "none"; };
  }
  const bomb = isEnemy ? STATE.lastOutgoing : STATE.lastIncoming;
  if (bomb && Date.now() - bomb.at < 1000) {
    const el = document.createElement("div");
    el.className = "bomb-impact bomb-impact--" + bomb.outcome;
    el.style.left = `calc(26px + ${bomb.c} * var(--cell))`;
    el.style.top = `calc(26px + ${bomb.r} * var(--cell))`;
    el.textContent = bomb.outcome === "miss" ? "💦" : "💥";
    container.appendChild(el);
  }
}

function renderFleetStatus(s) {
  const own = s.own_fleet;
  // If we haven't placed yet, seed from the fleet list for responsiveness
  const ownData = own.length ? own : FLEET.map((f) => ({
    name: f.name, length: f.length,
    hits: 0, sunk: false,
  }));
  els.ownFleet.innerHTML = "";
  for (const f of ownData) {
    els.ownFleet.appendChild(fleetRow(f, "own"));
  }
  els.enemyFleet.innerHTML = "";
  const enemy = s.enemy_fleet;
  if (enemy && enemy.length) {
    for (const f of enemy) els.enemyFleet.appendChild(fleetRow(f, "enemy"));
  } else {
    els.enemyFleet.innerHTML =
      '<li class="fl-name">Fleet hidden until battle</li>';
  }
}

function fleetRow(f, kind) {
  const li = document.createElement("li");
  if (f.sunk) li.classList.add("sunk");
  const pct = f.length ? Math.round((f.hits / f.length) * 100) : 0;
  li.innerHTML =
    `<span class="fl-name"><span class="ship-dot"></span><b>${f.name}</b></span>` +
    `<span class="fl-bar"><span class="fl-fill${pct === 100 ? " full" : ""}" ` +
    `style="width:${pct}%"></span></span>` +
    `<span class="fl-count">${f.hits}/${f.length}</span>`;
  return li;
}

function renderLog(log) {
  els.log.innerHTML = "";
  for (const line of log) {
    const li = document.createElement("li");
    li.textContent = line;
    els.log.appendChild(li);
  }
  els.log.scrollTop = els.log.scrollHeight;
}

function showBanner(s) {
  if (s.phase !== "over") {
    els.banner.classList.add("hidden");
    return;
  }
  const win = s.winner_is_me;
  els.banner.innerHTML =
    `<div class="banner-inner">` +
    `<p class="banner-title ${win ? "win" : "lose"}">${win ? "🏆 Victory!" : "☠ Defeat"}</p>` +
    `<p class="banner-sub">${win ? "You sank the enemy fleet!" : `${escapeHtml(s.opponent_name)} sank your fleet.`}</p>` +
    `<button class="btn btn-primary" id="btn-again">▶️ Play again</button>` +
    (!STATE.vsComputer && !STATE.offlineCode
      ? ` <button class="btn" id="btn-again-offline">✈️ Play again offline</button>` : "") +
    `</div>`;
  els.banner.classList.remove("hidden");
  $("#btn-again").addEventListener("click", () => {
    const round = STATE.round + 1;
    send({ type: "rematch", round });
    resetRound(round);
    if (STATE.offlineCode) {
      STATE.opponentReady = true;
      offlinePanel("Offline rematch: place your fleet, then Ready. " +
        (STATE.isHost ? "You shoot first." : STATE.opponentName + " shoots first."));
    }
    addLog("Rematch! Place your fleets.");
    render();
  });
  const againOffline = $("#btn-again-offline");
  if (againOffline) againOffline.addEventListener("click", () => requestGoOffline(true));
}

/* -------------------------- Firing ------------------------------- */
/* --------------------- Mini mode + zoom scope --------------------- */
// Mini mode: only Enemy Waters on screen, fleet auto-placed at random,
// and a big zoom scope on the side so small-device taps can't misclick:
// tap a cell to aim the scope, then tap the exact big cell to fire.
function setMini(on) {
  STATE.mini = !!on;
  try { localStorage.setItem("bs-mini", on ? "1" : "0"); } catch (e) {}
  if (document.body && document.body.classList) document.body.classList.toggle("mini", STATE.mini);
  const btn = document.querySelector("#btn-mini");
  if (btn) btn.textContent = STATE.mini ? "🖥️ Full" : "🔭 Mini";
  if (STATE.mini) autoPlaceMini();
  renderScope();
  render();
}
function autoPlaceMini() {
  if (!STATE.mini || STATE.youReady) return;
  if (STATE.phase !== "placing" && STATE.phase !== "lobby") return;
  if (STATE.miniAutoRound === STATE.round && fleetComplete()) return;
  STATE.miniAutoRound = STATE.round;
  STATE.placed = {};
  for (const f of randomFleetSpecs()) STATE.placed[f.name] = {
    row: f.row, col: f.col, orientation: f.orientation,
  };
  STATE.currentShip = null;
  refreshChips(); syncPlacement();
  if (fleetComplete()) setReady(true);
  addLog("🔭 Mini mode: fleet auto-placed at random — you're ready!");
}
function applyZoom() {
  const board = els.enemyBoard;
  if (!board || !board.style) return;
  if (STATE.mini && STATE.zoomed && STATE.scopeAt) {
    const x = Math.min(85, Math.max(15, (STATE.scopeAt.c + 0.5) * 10));
    const y = Math.min(85, Math.max(15, (STATE.scopeAt.r + 0.5) * 10));
    board.style.transformOrigin = x + "% " + y + "%";
    board.style.transform = "rotateX(38deg) scale(2.4)";
  } else {
    board.style.transform = "";
    board.style.transformOrigin = "";
  }
}
function renderScope() {
  const box = document.querySelector("#mini-scope");
  if (!box) return;
  if (!STATE.mini) { box.classList.add("hidden"); STATE.zoomed = false; applyZoom(); return; }
  box.classList.remove("hidden");
  const canFire = STATE.phase === "battle" && STATE.yourTurn && !STATE.awaitingResult;
  box.innerHTML = STATE.zoomed
    ? `<p class="scope-hint">🔭 Zoomed in${STATE.scopeAt ? " at " + coordLabel(STATE.scopeAt.r, STATE.scopeAt.c) : ""} — tap the exact cell to fire.</p>` +
      `<button class="btn" id="btn-zoom-out">🔍 Zoom out</button>`
    : `<p class="scope-hint">${canFire ? "🔭 Tap an area of Enemy Waters to zoom in, then tap where to fire." : "🔭 Mini mode — tap an area to zoom in on your turn."}</p>`;
  const out = document.querySelector("#btn-zoom-out");
  if (out) out.addEventListener("click", () => { STATE.zoomed = false; applyZoom(); renderScope(); });
}
function fire(r, c) {
  if (STATE.phase !== "battle" || !STATE.yourTurn || STATE.awaitingResult) return;
  if (STATE.enemyShots.has(r + "," + c)) {
    addLog("🚫 " + coordLabel(r, c) + " was already fired at — pick another cell.");
    return;
  }
  if (STATE.offlineCode && STATE.armedSpecial) {
    STATE.armedSpecial = null;
    addLog("✈️ Special attacks need a connection — plain shot fired.");
  }
  STATE.awaitingResult = true;
  STATE._lastShot = [r, c];
  STATE.turnCount++;
  const again = STATE.armedSpecial === "special-double" ||
                STATE.armedSpecial === "special-freeze";
  const secondChance = STATE.armedSpecial === "special-second";
  // The weapon launches when the result comes back, so the camera can
  // follow it ONLY when the shot sinks a ship (see onShotResult).
  if (!send({ type: "shot", r, c, round: STATE.round, again, secondChance,
              oneShot: STATE.armedSpecial === "special-oneshot",
              carpet: STATE.armedSpecial === "special-carpet" })) {
    STATE.awaitingResult = false;
    alert("Not connected to your opponent.");
    return;
  }
  render();
}

/* -------------------------- Placement editor --------------------- */
function nextUnplaced() {
  for (const f of FLEET) {
    if (!STATE.placed[f.name]) return f.name;
  }
  return null;
}

function onOwnCellClick(r, c, s) {
  if (s.phase !== "placing" && s.phase !== "lobby") return;
  // If clicking on an already-placed ship, remove it and make it current.
  for (const name in STATE.placed) {
    const p = STATE.placed[name];
    const len = FLEET.find((f) => f.name === name).length;
    const cells = shipCells(name, len, p.row, p.col, p.orientation);
    if (cells.some(([rr, cc]) => rr === r && cc === c)) {
      delete STATE.placed[name];
      STATE.currentShip = name;
      refreshChips();
      syncPlacement();
      render();
      setPlaceHint(`Picked up ${name}. Place it or click Clear.`);
      return;
    }
  }
  // Otherwise place the current ship.
  const name = STATE.currentShip || nextUnplaced();
  if (!name) return;
  const len = FLEET.find((f) => f.name === name).length;
  // Quick local validation before committing.  Each entry MUST carry its
  // name — STATE.placed is keyed by name, so .values() alone yields objects
  // with no .name for fleetValid to look up.
  const trial = currentFleetSpecs().concat({
    name, row: r, col: c, orientation: STATE.orientation,
  });
  const chk = fleetValid(trial);
  if (!chk.ok) {
    if (chk.reason === "oob") {
      setPlaceHint(`Off the edge of the board — ${name} won't fit there.`);
    } else {
      setPlaceHint("Too close — ships can't touch, even diagonally. "
        + "Leave at least one water square between them.");
    }
    return;
  }
  STATE.placed[name] = { row: r, col: c, orientation: STATE.orientation };
  STATE.currentShip = nextUnplaced();
  refreshChips();
  syncPlacement();
  render();
  if (STATE.currentShip) {
    setPlaceHint(`Now place your ${STATE.currentShip}.`);
  } else {
    setPlaceHint("All ships placed — hit Ready when you're set.");
  }
}

function setPlaceHint(t) { els.placeHint.textContent = t; }

// Placement is local now — nothing to sync. The one thing the opponent
// needs to know is if we had already readied up: changing the fleet
// un-readies us until we press Ready again.
function syncPlacement() {
  if (STATE.youReady) setReady(false);
}

function setReady(ready) {
  STATE.youReady = ready;
  send({ type: "ready", ready, round: STATE.round });
  maybeStartBattle();
}

function buildFleetChips() {
  els.placeFleet.innerHTML = "";
  for (const f of FLEET) {
    const chip = document.createElement("div");
    chip.className = "chip";
    chip.dataset.name = f.name;
    chip.innerHTML = `<span class="ship-dot"></span>${f.name} (${f.length})`;
    chip.addEventListener("click", () => {
      if (!STATE.placed[f.name]) {
        STATE.currentShip = f.name;
        refreshChips();
        setPlaceHint(`Place your ${f.name}.`);
      }
    });
    els.placeFleet.appendChild(chip);
  }
  refreshChips();
}

function refreshChips() {
  for (const chip of els.placeFleet.children) {
    const name = chip.dataset.name;
    chip.classList.toggle("done", !!STATE.placed[name]);
    chip.classList.toggle("active", STATE.currentShip === name && !STATE.placed[name]);
  }
}

/* -------------------------- Buttons ------------------------------ */
els.btnOrient.addEventListener("click", () => {
  STATE.orientation = STATE.orientation === "horizontal" ? "vertical" : "horizontal";
  els.orientLabel.textContent =
    STATE.orientation === "horizontal" ? "Horizontal" : "Vertical";
});

els.btnRandom.addEventListener("click", () => {
  STATE.placed = {};
  for (const f of randomFleetSpecs()) STATE.placed[f.name] = {
    row: f.row, col: f.col, orientation: f.orientation,
  };
  STATE.currentShip = null;
  refreshChips();
  syncPlacement();
  render();
  setPlaceHint("Fleet randomized. Click any ship to move it, or hit Ready.");
});

els.btnClear.addEventListener("click", () => {
  STATE.placed = {};
  STATE.currentShip = null;
  refreshChips();
  syncPlacement();
  render();
  setPlaceHint("Board cleared. Place your fleet.");
});

els.btnReady.addEventListener("click", () => {
  dbg("ready-click", { placed: Object.keys(STATE.placed).length,
                       wantReady: !STATE.youReady });
  if (!fleetComplete()) {
    setPlaceHint("Place all 5 ships first — ships can't touch, even diagonally.");
    return;
  }
  setReady(!STATE.youReady);
  render();
});

els.btnCopy.addEventListener("click", async () => {
  const url = roomURL(STATE.room);
  try {
    await navigator.clipboard.writeText(url);
    els.btnCopy.textContent = "✓ Copied";
    setTimeout(() => (els.btnCopy.textContent = "Copy link"), 1500);
  } catch (e) {
    prompt("Copy this link:", url);
  }
});

const btnChatSend = document.querySelector("#btn-chat-send");
if (btnChatSend) btnChatSend.addEventListener("click", sendChat);
const chatInput = document.querySelector("#chat-input");
if (chatInput) chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendChat();
});
try { STATE.mini = localStorage.getItem("bs-mini") === "1"; } catch (e) { STATE.mini = false; }
try { if (window.innerWidth && window.innerWidth <= 340) STATE.mini = true; } catch (e) {}
if (STATE.mini && document.body && document.body.classList) document.body.classList.add("mini");
const btnMini = document.querySelector("#btn-mini");
if (btnMini) {
  btnMini.textContent = STATE.mini ? "🖥️ Full" : "🔭 Mini";
  btnMini.addEventListener("click", () => setMini(!STATE.mini));
}
const btnAnimOpen = document.querySelector("#btn-anim-open");
if (btnAnimOpen) btnAnimOpen.addEventListener("click", () => {
  const box = document.querySelector("#anim-picker");
  if (!box) return;
  renderAnimPicker();
  box.classList.toggle("hidden");
});
const btnShopSide = document.querySelector("#btn-shop-side");
if (btnShopSide) btnShopSide.addEventListener("click", () => openShopOverlay(false));
const btnWheelSide = document.querySelector("#btn-wheel-side");
if (btnWheelSide) btnWheelSide.addEventListener("click", () => openShopOverlay(true));
const btnShopClose = document.querySelector("#btn-shop-close");
if (btnShopClose) btnShopClose.addEventListener("click", closeShopOverlay);
const shopOverlayEl = document.querySelector("#shop-overlay");
if (shopOverlayEl) shopOverlayEl.addEventListener("click", (e) => {
  if (e.target === shopOverlayEl) closeShopOverlay();
});

function leaveToLanding() {
  STATE.leaving = true;
  STATE.resuming = false;
  // Progress is saved first: leaving never forgets the game, and the
  // Resume button on the landing screen continues right where you left.
  saveResume();
  try { send({ type: "leave" }); } catch (e) { /* ignore */ }
  destroyPeer();
  const url = new URL(location.href);
  url.search = "";
  url.hash = "";
  setTimeout(() => { location.href = url.toString(); }, 300);
}
els.btnLeave.addEventListener("click", leaveToLanding);
const btnLobbyLeave = document.querySelector("#btn-lobby-leave");
if (btnLobbyLeave) btnLobbyLeave.addEventListener("click", leaveToLanding);

// keyboard: R to rotate (but not while typing a name or room code)
document.addEventListener("keydown", (e) => {
  if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
  if (e.key === "r" || e.key === "R") els.btnOrient.click();
});

/* -------------------------- Init --------------------------------- */
function init() {
  // Show + log which build is running, so a "still broken" report can be
  // checked against a stale cached app.js.
  if (els.build) els.build.textContent = "build " + BUILD;
  applyOceanTheme();
  renderShop();
  renderCountryPicker();
  if (typeof console !== "undefined") console.log("Battleship build", BUILD);

  // Build the placement chips the first time the game screen appears.
  const observer = new MutationObserver(() => {
    if (!els.game.classList.contains("hidden") && !els.placeFleet.children.length) {
      buildFleetChips();
      STATE.currentShip = nextUnplaced();
      STATE.orientation = "horizontal";
      refreshChips();
    }
  });
  observer.observe(els.game, { attributes: true, attributeFilter: ["class"] });

  const q = readRoomFromURL();
  // A saved game (left, tab closed, browser quit, back button) can be
  // resumed with all progress intact.
  const savedGame = loadResume();
  const resumeBtn = document.querySelector("#btn-resume");
  if (resumeBtn && savedGame && (!q || q === savedGame.room)) {
    resumeBtn.classList.remove("hidden");
    resumeBtn.textContent = "▶️ Resume game" +
      (savedGame.vsComputer ? " vs Computer" : " · room " + savedGame.room);
    resumeBtn.addEventListener("click", resumeSavedGame);
  }
  // Fresh arrival on a shared ?room= link: prefill and auto-join.
  if (q) {
    els.joinBox.classList.remove("hidden");
    els.code.value = q;
    setMsg("Joining room " + q + "…", "ok");
    setTimeout(joinFromCode, 350);
  } else if (!els.landing.classList.contains("hidden")) {
    els.name.focus();
  }
}

init();
