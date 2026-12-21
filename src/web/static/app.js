"use strict";

/* ------------------------------------------------------------------ *
 * Battleship — browser client.
 * Talks to the authoritative Python server:
 *   GET  /api/state?room&slot   -> per-player view
 *   POST /api/create|join|place|ready|fire|again|leave
 * ------------------------------------------------------------------ */

const STATE = {
  room: null,
  slot: null,
  name: "",
  opponentName: "Opponent",
  phase: "lobby",
  // placement editor (client-side only; sent to server on changes)
  placed: {},          // name -> {row,col,orientation}
  currentShip: null,   // ship name being placed next
  orientation: "horizontal",
  lastSnapshot: null,
};

const FLEET = [
  { name: "Carrier", length: 5 },
  { name: "Battleship", length: 4 },
  { name: "Cruiser", length: 3 },
  { name: "Submarine", length: 3 },
  { name: "Destroyer", length: 2 },
];

// Bump this whenever app.js changes so the browser fetches the new file (it is
// loaded via /app.js?v=<BUILD>) and so we can tell which code is actually
// running from the little badge on the landing screen.
const BUILD = "v6";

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
const DEBUG = false;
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
}

/* -------------------------- Networking -------------------------- */
async function api(path, body, method) {
  const opts = { headers: { "Content-Type": "application/json" } };
  // NOTE: `method` must default to `undefined`, NOT "GET". With a body present
  // we want POST; `method || "POST"` only works if `method` is undefined.
  if (body) { opts.method = method || "POST"; opts.body = JSON.stringify(body); }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    // Genuine network failure: server not running, wrong port, or off Wi-Fi.
    // A malformed request used to throw a TypeError here and get mislabelled
    // as "can't reach" — that's fixed above by not defaulting method to GET.
    if (typeof console !== "undefined") console.warn("fetch failed:", e);
    return { ok: false, net: true,
             error: "Can't reach the server. Is it running on this page's address/port?" };
  }
  try {
    return await res.json();
  } catch (e) {
    return { ok: false, error: "Malformed server response." };
  }
}

function readRoomFromURL() {
  const q = new URLSearchParams(location.search);
  const qroom = q.get("room");
  const hash = location.hash.replace(/^#/, "");
  const hroom = hash ? new URLSearchParams(hash).get("room") : null;
  return (qroom || hroom || "").toUpperCase();
}

/* -------------------------- Landing -------------------------- */
els.btnCreate.addEventListener("click", async () => {
  const name = els.name.value.trim() || "Host";
  setMsg("Creating room…");
  const r = await api("/api/create", { name });
  if (!r.ok) return setMsg(r.net ? r.error : (r.error || "Could not create room"), "err");
  enterRoom(r.code, 0, name);
});

els.btnJoin.addEventListener("click", () => {
  els.joinBox.classList.toggle("hidden");
  if (!els.joinBox.classList.contains("hidden")) els.code.focus();
});

els.btnJoinGo.addEventListener("click", joinFromCode);
els.code.addEventListener("keydown", (e) => { if (e.key === "Enter") joinFromCode(); });

async function joinFromCode() {
  const code = els.code.value.trim().toUpperCase();
  if (!code) return setMsg("Enter the 4-letter room code.", "err");
  const name = els.name.value.trim() || "Player";
  setMsg("Joining…");
  const r = await api("/api/join", { code, name });
  if (!r.ok) return setMsg(r.error || "Could not join", "err");
  enterRoom(r.code, r.slot, name);
}

/* -------------------------- Room flow -------------------------- */
function enterRoom(code, slot, name) {
  STATE.room = code;
  STATE.slot = slot;
  STATE.name = name;
  try {
    sessionStorage.setItem("bs", JSON.stringify({ room: code, slot, name }));
  } catch (e) { /* ignore */ }
  history.replaceState(null, "", "?room=" + code);
  startPolling();
  // slot 0 with no opponent yet -> lobby; slot 1 -> straight to game.
  refreshLobby();
}

function showScreen(which) {
  els.landing.classList.toggle("hidden", which !== "landing");
  els.lobby.classList.toggle("hidden", which !== "lobby");
  els.game.classList.toggle("hidden", which !== "game");
}

async function refreshLobby() {
  const info = await api(`/api/info?room=${STATE.room}`);
  dbg("refreshLobby", { room: STATE.room, slot: STATE.slot,
                        exists: info.exists, filled: info.filled,
                        phase: info.phase });
  if (!info.exists) {
    try { sessionStorage.removeItem("bs"); } catch (e) { /* ignore */ }
    showScreen("landing");
    setMsg("That room no longer exists.", "err");
    return;
  }
  if (info.filled < 2) {
    els.lobbyCode.textContent = STATE.room;
    showScreen("lobby");
    setTimeout(refreshLobby, 1200);
  } else {
    dbg("refreshLobby", "-> switching to game screen (filled>=2)");
    showScreen("game");
    pollState();
  }
}

/* -------------------------- Polling -------------------------- */
let polling = false;
async function pollState() {
  // NB: slot 0 is the creator — `!STATE.slot` would be true for 0 and
  // permanently block the creator's polling (this was the "creator stuck on
  // Waiting…" bug). Use `== null` so it only blocks a genuine "not yet
  // in a room" state, never slot 0.
  if (polling || !STATE.room || STATE.slot == null) return;
  polling = true;
  try {
    const s = await api(`/api/state?room=${STATE.room}&slot=${STATE.slot}`);
    dbg("poll", { ok: s.ok, joined: s.joined, phase: s.phase,
                  you_ready: s.you_ready, opp_ready: s.opponent_ready,
                  turn: s.turn, your_turn: s.your_turn,
                  placed: Object.keys(STATE.placed).length });
    if (!s.ok || s.joined === false) {
      // room gone or not joined
      if (s.exists === false) { showScreen("lobby"); refreshLobby(); return; }
    }
    if (s.ok) render(s);
  } catch (e) {
    dbg("poll-error", String(e));
  } finally {
    polling = false;
  }
}
function startPolling() {
  pollState();
  setInterval(pollState, 1000);
}

/* -------------------------- Rendering -------------------------- */
function render(s) {
  STATE.lastSnapshot = s;
  STATE.phase = s.phase;
  STATE.opponentName = s.opponent_name;

  els.tbPhase.textContent = s.phase;
  updateTurnText(s);
  showBanner(s);
  showPlacementUI(s);
  renderBoards(s);
  renderFleetStatus(s);
  renderLog(s.log || []);
}

// Redraw the boards + placement UI right away from the current snapshot so a
// placed ship appears the instant you tap, instead of waiting for the next 1s
// poll.
function rerenderPlacement() {
  if (STATE.lastSnapshot) {
    renderBoards(STATE.lastSnapshot);
    showPlacementUI(STATE.lastSnapshot);
  }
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
  // Enable Ready as soon as the LOCAL editor has all 5 ships (instant feedback),
  // even if the server snapshot hasn't caught up yet — the server re-validates
  // the full fleet again on the Ready request.
  const serverCount = s.own_fleet ? s.own_fleet.length : 0;
  const placedCount = Math.max(serverCount, Object.keys(STATE.placed).length);
  els.btnReady.disabled = placedCount < FLEET.length;
  els.btnReady.textContent = s.you_ready ? "✓ Ready (click to undo)" : "⚓ Ready";
}

function renderBoards(s) {
  // Draw the own board from the LOCAL editor so a placed ship appears the
  // instant you tap (not a second later when the next poll lands).  Server
  // hits/sinks are layered on top so battle results still show.
  renderGrid(els.ownBoard, buildOwnGrid(s), false, s);
  const enemyShootable = s.phase === "battle" && s.your_turn;
  els.enemyBoard.classList.toggle("shootable", enemyShootable);
  renderGrid(els.enemyBoard, s.enemy, true, s, enemyShootable);

  // status subtitles
  const ownSunk = s.own_fleet.filter((f) => f.sunk).length;
  els.capOwnSub.textContent = s.own_fleet.length
    ? `${FLEET.length - ownSunk}/${FLEET.length} ships afloat`
    : "placing…";
  const enemySunk = s.enemy_fleet.filter((f) => f.sunk).length;
  els.capEnemySub.textContent = `${enemySunk}/${FLEET.length} enemy ships sunk`;
}

// Own board: draw ships from the LOCAL editor (instant feedback while placing);
// battle hits/sinks come from the server's authoritative grid, layered on top.
function buildOwnGrid(s) {
  const grid = Array.from({ length: 10 }, () => Array(10).fill("water"));
  for (const [name, p] of Object.entries(STATE.placed)) {
    const len = FLEET.find((f) => f.name === name).length;
    for (const [r, c] of shipCells(name, len, p.row, p.col, p.orientation)) {
      if (r >= 0 && r < 10 && c >= 0 && c < 10) grid[r][c] = "ship";
    }
  }
  if (s && s.own) {
    for (let r = 0; r < 10; r++)
      for (let c = 0; c < 10; c++) {
        const st = s.own[r][c];
        if (st === "hit" || st === "sink") grid[r][c] = st;
      }
  }
  return grid;
}

function renderGrid(container, grid, isEnemy, s, shootable) {
  container.innerHTML = "";
  // corner
  const corner = document.createElement("div");
  corner.className = "corner";
  container.appendChild(corner);
  // column labels A..J
  for (let c = 0; c < 10; c++) {
    const d = document.createElement("div");
    d.className = "col-label";
    d.textContent = String.fromCharCode(65 + c);
    container.appendChild(d);
  }
  for (let r = 0; r < 10; r++) {
    const rl = document.createElement("div");
    rl.className = "row-label";
    rl.textContent = String(r + 1);
    container.appendChild(rl);
    for (let c = 0; c < 10; c++) {
      const cell = document.createElement("div");
      const status = grid[r][c] || "water";
      cell.className = "cell" + (isEnemy ? " cell--enemy" : "");
      if (status !== "water") cell.classList.add(status);
      cell.dataset.r = r;
      cell.dataset.c = c;
      if (isEnemy) {
        cell.title = `${String.fromCharCode(65 + c)}${r + 1}`;
        if (shootable && status === "water") {
          cell.addEventListener("click", () => fire(r, c));
        }
      } else {
        // own board: click to place / remove
        cell.addEventListener("click", () => onOwnCellClick(r, c, s));
      }
      container.appendChild(cell);
    }
  }
}

function renderFleetStatus(s) {
  const own = s.own_fleet;
  // If we haven't placed yet, seed from local editor for responsiveness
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
  const win = s.winner === STATE.name;
  els.banner.innerHTML =
    `<div class="banner-inner">` +
    `<p class="banner-title ${win ? "win" : "lose"}">${win ? "🏆 Victory!" : "☠ Defeat"}</p>` +
    `<p class="banner-sub">${win ? "You sank the enemy fleet!" : `${s.opponent_name} sank your fleet.`}</p>` +
    `<button class="btn btn-primary" id="btn-again">Play again</button>` +
    `</div>`;
  els.banner.classList.remove("hidden");
  $("#btn-again").addEventListener("click", () => api("/api/again", { code: STATE.room }));
}

/* -------------------------- Firing -------------------------- */
async function fire(r, c) {
  if (!STATE.lastSnapshot || !STATE.lastSnapshot.your_turn) return;
  const res = await api("/api/fire", {
    code: STATE.room, slot: STATE.slot, row: r, col: c,
  });
  if (!res.ok) {
    alert(res.error || "Invalid shot");
    return;
  }
  pollState();
}

/* -------------------------- Placement editor -------------------------- */
function nextUnplaced() {
  for (const f of FLEET) {
    if (!STATE.placed[f.name]) return f.name;
  }
  return null;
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
  for (const it of list) {
    const def = FLEET.find((f) => f.name === it.name);
    if (!def) continue;  // unknown/missing entry — never throw on bad input
    const len = def.length;
    const cells = shipCells(it.name, len, it.row, it.col, it.orientation);
    let bad = null;
    for (const [r, c] of cells) {
      if (r < 0 || r >= 10 || c < 0 || c >= 10) { bad = "oob"; break; }
    }
    if (bad) return { ok: false, reason: bad };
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

function onOwnCellClick(r, c, s) {
  // Allow placing once a game exists ("lobby" before the 2nd player joins, or
  // "placing" after).  The server accepts placement in both phases.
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
      rerenderPlacement();
      syncPlacement();
      setPlaceHint(`Picked up ${name}. Place it or click Clear.`);
      return;
    }
  }
  // Otherwise place the current ship.
  const name = STATE.currentShip || nextUnplaced();
  if (!name) return;
  const len = FLEET.find((f) => f.name === name).length;
  const cells = shipCells(name, len, r, c, STATE.orientation);
  // quick client-side validation before committing.  Each entry MUST carry its
  // name — STATE.placed is keyed by name, so .values() alone yields objects with
  // no .name, which makes fleetValid's FLEET.find() crash (this was the "can
  // only place the first ship" bug).
  const trial = Object.entries(STATE.placed).map(([nm, p]) => ({
    name: nm, row: p.row, col: p.col, orientation: p.orientation,
  })).concat({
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
  rerenderPlacement();
  syncPlacement();
  if (STATE.currentShip) {
    setPlaceHint(`Now place your ${STATE.currentShip}.`);
  } else {
    setPlaceHint("All ships placed — hit Ready when you're set.");
  }
}

function setPlaceHint(t) { els.placeHint.textContent = t; }

async function syncPlacement() {
  const ships = currentFleetSpecs();
  const r = await api("/api/place", { code: STATE.room, slot: STATE.slot, ships });
  if (!r.ok && !r.net) {
    // The server actively rejected the fleet (overlap/touch/out-of-bounds).
    // Don't wipe the local editor — the user's intent stays on screen and the
    // full fleet is re-sent again on "Ready", which reconciles with the server.
    setPlaceHint(r.error || "Server rejected that placement.");
  }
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

/* -------------------------- Buttons -------------------------- */
els.btnOrient.addEventListener("click", () => {
  STATE.orientation = STATE.orientation === "horizontal" ? "vertical" : "horizontal";
  els.orientLabel.textContent =
    STATE.orientation === "horizontal" ? "Horizontal" : "Vertical";
});

els.btnRandom.addEventListener("click", async () => {
  // Random placement is server-generated and should always succeed; retry a
  // couple of times so a transient hiccup self-corrects instead of failing.
  let res = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await api("/api/place", { code: STATE.room, slot: STATE.slot, random: true });
    if (res.ok) break;
    if (!res.net) break; // a real rejection won't help; stop and report it
  }
  if (!res || !res.ok) {
    setPlaceHint((res && res.error) || "Could not randomize — try again.");
    return;
  }
  STATE.placed = {};
  for (const f of res.fleet || []) STATE.placed[f.name] = {
    row: f.row, col: f.col, orientation: f.orientation,
  };
  STATE.currentShip = null;
  refreshChips();
  rerenderPlacement();
  setPlaceHint("Fleet randomized. Click any ship to move it, or hit Ready.");
  pollState();
});

els.btnClear.addEventListener("click", async () => {
  STATE.placed = {};
  STATE.currentShip = null;
  refreshChips();
  rerenderPlacement();
  setPlaceHint("Board cleared. Place your fleet.");
  await api("/api/place", { code: STATE.room, slot: STATE.slot, clear: true });
});

els.btnReady.addEventListener("click", async () => {
  const s = STATE.lastSnapshot;
  dbg("ready-click", { haveSnap: !!s, placed: Object.keys(STATE.placed).length,
                       wantReady: s ? !s.you_ready : null });
  if (!s) return;
  // Gate on the LOCAL editor (instant); the request carries the full fleet and
  // the server re-validates it, so a lagged snapshot is not a problem.
  if (Object.keys(STATE.placed).length < FLEET.length) return;
  const wantReady = !s.you_ready;
  const r = await api("/api/place", {
    code: STATE.room, slot: STATE.slot,
    ships: currentFleetSpecs(),
    ready: wantReady,
  });
  dbg("ready-resp", { ok: r.ok, error: r.error, ready: r.ready,
                      phase: r.phase, net: r.net });
  pollState();
});

function currentFleetSpecs() {
  return Object.entries(STATE.placed).map(([name, p]) => ({
    name, row: p.row, col: p.col, orientation: p.orientation,
  }));
}

els.btnCopy.addEventListener("click", async () => {
  const url = `${location.origin}/?room=${STATE.room}`;
  try {
    await navigator.clipboard.writeText(url);
    els.btnCopy.textContent = "✓ Copied";
    setTimeout(() => (els.btnCopy.textContent = "Copy link"), 1500);
  } catch (e) {
    prompt("Copy this link:", url);
  }
});

els.btnLeave.addEventListener("click", async () => {
  if (STATE.room) await api("/api/leave", { code: STATE.room, slot: STATE.slot });
  try { sessionStorage.removeItem("bs"); } catch (e) { /* ignore */ }
  location.href = location.origin + "/";
});

// keyboard: R to rotate
document.addEventListener("keydown", (e) => {
  if (e.key === "r" || e.key === "R") els.btnOrient.click();
});

/* -------------------------- Init -------------------------- */
function init() {
  // Show + log which build is running, so a "still broken" report can be
  // checked against a stale cached app.js.
  if (els.build) els.build.textContent = "build " + BUILD;
  if (typeof console !== "undefined") console.log("Battleship build", BUILD);
  // 1) Returning to a saved game (refresh / tab close). Re-enter our own room
  //    without re-joining.
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem("bs") || "null"); } catch (e) {}
  if (saved && saved.room && typeof saved.slot === "number") {
    enterRoom(saved.room, saved.slot, saved.name || "Player");
  }
  // 2) Fresh arrival on a shared ?room= link: prefill and auto-join.
  else {
    const q = readRoomFromURL();
    if (q) {
      els.joinBox.classList.remove("hidden");
      els.code.value = q;
      setMsg("Joining room " + q + "…", "ok");
      setTimeout(joinFromCode, 350);
    } else if (els.landing.classList.contains("hidden") === false) {
      els.name.focus();
    }
  }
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
}

init();
