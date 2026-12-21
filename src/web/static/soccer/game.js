"use strict";
/* Soccer — 2 player, static + PeerJS (same idea as Battleship).
   Host runs the physics; the guest sends key presses and receives
   the game state about 30 times a second. No server needed. */

const $ = (s) => document.querySelector(s);
const canvas = $("#game");
const ctx = canvas.getContext("2d");

const W = 960, H = 600;
const FIELD = { x: 56, y: 48, w: 848, h: 504 };        // playing lines
const GOAL_H = 176;                                     // goal mouth height
const GOAL_Y = H / 2 - GOAL_H / 2;
const PLAYER_R = 24, BALL_R = 15;
const GAME_SECONDS = 120;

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

/* ---------------- state ---------------- */
let mode = "menu";           // menu | host | guest | cpu | local
let peer = null, conn = null, roomCode = "";
let myIndex = 0;             // 0 = blue (left), 1 = red (right)
let names = ["Blue", "Red"];
let lastScore = [0, 0];
let confetti = [];
let guestTarget = null;      // latest state from host (guest smooths toward it)
let sendTimer = 0, inputTimer = 0;

const blankInput = () => ({ up: false, down: false, left: false, right: false, kick: false, jump: false, sprint: false });
let inputs = [blankInput(), blankInput()];   // what each player is pressing
let prevKick = [false, false];
let prevJump = [false, false];

function newPlayer(i) {
  return {
    x: i === 0 ? FIELD.x + 150 : FIELD.x + FIELD.w - 150,
    y: H / 2, vx: 0, vy: 0,
    dir: i === 0 ? 0 : Math.PI,   // facing angle
    kickCd: 0, runPhase: 0, moving: false, z: 0, vz: 0,
  };
}
let game = null;
function resetGame(keepScore) {
  game = {
    players: [newPlayer(0), newPlayer(1)],
    ball: { x: W / 2, y: H / 2, vx: 0, vy: 0, spin: 0 },
    score: keepScore && game ? game.score : [0, 0],
    timeLeft: keepScore && game ? game.timeLeft : GAME_SECONDS,
    phase: "play",          // play | goal | over
    phaseT: 0,
    scorer: -1,
  };
  prevKick = [false, false];
  prevJump = [false, false];
  updateScoreboard();
}
resetGame(false);

/* ---------------- sound ---------------- */
let audio = null;
function beep(freq, dur, type, vol, when) {
  try {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === "suspended") audio.resume();
    const t = audio.currentTime + (when || 0);
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = type || "sine"; o.frequency.value = freq;
    g.gain.setValueAtTime(vol || 0.12, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(audio.destination);
    o.start(t); o.stop(t + dur);
  } catch (e) { /* no sound, no problem */ }
}
const sndKick = () => beep(140, 0.12, "triangle", 0.2);
const sndWhistle = () => { beep(2200, 0.16, "square", 0.05); beep(2200, 0.22, "square", 0.05, 0.2); };
const sndGoal = () => [523, 659, 784, 1047].forEach((f, i) => beep(f, 0.28, "triangle", 0.16, i * 0.13));

/* ---------------- physics (host / cpu / local) ---------------- */
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function stepPlayer(p, inp, dt) {
  let dx = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
  let dy = (inp.down ? 1 : 0) - (inp.up ? 1 : 0);
  const len = Math.hypot(dx, dy);
  p.moving = len > 0;
  if (len > 0) {
    dx /= len; dy /= len;
    p.dir = Math.atan2(dy, dx);
    p.runPhase += dt * (inp.sprint ? 16 : 11);
  }
  const speed = inp.sprint ? 355 : 255;
  const accel = 2400;
  p.vx += (dx * speed - p.vx) * Math.min(1, accel * dt / speed);
  p.vy += (dy * speed - p.vy) * Math.min(1, accel * dt / speed);
  p.x += p.vx * dt;
  p.y += p.vy * dt;
  p.x = clamp(p.x, FIELD.x + PLAYER_R - 14, FIELD.x + FIELD.w - PLAYER_R + 14);
  p.y = clamp(p.y, FIELD.y + PLAYER_R, FIELD.y + FIELD.h - PLAYER_R);
  // jumping: z is height above the grass
  if (p.z > 0 || p.vz > 0) {
    p.z += p.vz * dt;
    p.vz -= 1550 * dt;
    if (p.z <= 0) { p.z = 0; p.vz = 0; }
  }
  if (p.kickCd > 0) p.kickCd -= dt;
}

function tryKick(i) {
  const p = game.players[i], b = game.ball;
  if (p.kickCd > 0) return;
  const d = Math.hypot(b.x - p.x, b.y - p.y);
  const airborne = p.z > 26;
  if (d > PLAYER_R + BALL_R + (airborne ? 30 : 18)) return;
  p.kickCd = 0.35;
  const power = airborne ? 940 : 760;   // a header flies faster!
  if (airborne) beep(520, 0.14, "triangle", 0.16);
  b.vx = Math.cos(p.dir) * power + p.vx * 0.35;
  b.vy = Math.sin(p.dir) * power + p.vy * 0.35;
  sndKick();
}

function stepBall(dt) {
  const b = game.ball;
  b.x += b.vx * dt;
  b.y += b.vy * dt;
  const friction = Math.pow(0.32, dt);        // grass slows the ball
  b.vx *= friction; b.vy *= friction;
  if (Math.hypot(b.vx, b.vy) < 6) { b.vx = 0; b.vy = 0; }
  b.spin += Math.hypot(b.vx, b.vy) * dt / BALL_R;

  const inGoalMouth = b.y > GOAL_Y + 6 && b.y < GOAL_Y + GOAL_H - 6;
  // top / bottom walls
  if (b.y < FIELD.y + BALL_R) { b.y = FIELD.y + BALL_R; b.vy = Math.abs(b.vy) * 0.72; }
  if (b.y > FIELD.y + FIELD.h - BALL_R) { b.y = FIELD.y + FIELD.h - BALL_R; b.vy = -Math.abs(b.vy) * 0.72; }
  // left / right: goal or bounce
  if (b.x < FIELD.x + BALL_R) {
    if (inGoalMouth) {
      if (b.x < FIELD.x - 26) return goalScored(1);
    } else { b.x = FIELD.x + BALL_R; b.vx = Math.abs(b.vx) * 0.72; }
  }
  if (b.x > FIELD.x + FIELD.w - BALL_R) {
    if (inGoalMouth) {
      if (b.x > FIELD.x + FIELD.w + 26) return goalScored(0);
    } else { b.x = FIELD.x + FIELD.w - BALL_R; b.vx = -Math.abs(b.vx) * 0.72; }
  }
  // goal posts
  for (const px of [FIELD.x, FIELD.x + FIELD.w]) {
    for (const py of [GOAL_Y, GOAL_Y + GOAL_H]) {
      const dx = b.x - px, dy = b.y - py, d = Math.hypot(dx, dy);
      if (d > 0 && d < BALL_R + 7) {
        const nx = dx / d, ny = dy / d;
        b.x = px + nx * (BALL_R + 7); b.y = py + ny * (BALL_R + 7);
        const dot = b.vx * nx + b.vy * ny;
        if (dot < 0) { b.vx -= 1.8 * dot * nx; b.vy -= 1.8 * dot * ny; beep(900, 0.08, "square", 0.05); }
      }
    }
  }
  // players dribble / block the ball
  for (const p of game.players) {
    if (p.z > 38) continue;   // jumped clean over the ball
    const dx = b.x - p.x, dy = b.y - p.y;
    const d = Math.hypot(dx, dy), min = PLAYER_R + BALL_R;
    if (d > 0 && d < min) {
      const nx = dx / d, ny = dy / d;
      b.x = p.x + nx * min; b.y = p.y + ny * min;
      const push = Math.max(0, p.vx * nx + p.vy * ny);
      b.vx = nx * (push * 1.15 + 40) + b.vx * 0.25;
      b.vy = ny * (push * 1.15 + 40) + b.vy * 0.25;
    }
  }
}

function goalScored(scorer) {
  game.score[scorer]++;
  game.scorer = scorer;
  game.phase = "goal";
  game.phaseT = 2.4;
  sndGoal(); sndWhistle();
  burstConfetti(scorer === 0 ? FIELD.x + FIELD.w : FIELD.x);
  updateScoreboard();
}

function kickoff() {
  const score = game.score, timeLeft = game.timeLeft;
  game.players = [newPlayer(0), newPlayer(1)];
  game.ball = { x: W / 2, y: H / 2, vx: 0, vy: 0, spin: 0 };
  game.score = score; game.timeLeft = timeLeft;
  game.phase = "play"; game.scorer = -1;
  prevKick = [false, false];
  prevJump = [false, false];
}

function simulate(dt) {
  if (game.phase === "goal") {
    game.phaseT -= dt;
    game.ball.x += game.ball.vx * dt * 0.3;
    game.ball.y += game.ball.vy * dt * 0.3;
    if (game.phaseT <= 0) {
      if (game.timeLeft <= 0) endGame(); else kickoff();
    }
    return;
  }
  if (game.phase !== "play") return;

  game.timeLeft -= dt;
  if (game.timeLeft <= 0) { game.timeLeft = 0; endGame(); return; }

  for (let i = 0; i < 2; i++) {
    const pl = game.players[i];
    if (inputs[i].jump && !prevJump[i] && pl.z === 0) { pl.vz = 560; beep(300, 0.1, "sine", 0.06); }
    prevJump[i] = inputs[i].jump;
    stepPlayer(pl, inputs[i], dt);
    if (inputs[i].kick && !prevKick[i]) tryKick(i);
    prevKick[i] = inputs[i].kick;
  }
  // players bump into each other
  const [a, b] = game.players;
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
  if (d > 0 && d < PLAYER_R * 2 && a.z < 38 && b.z < 38) {
    const push = (PLAYER_R * 2 - d) / 2, nx = dx / d, ny = dy / d;
    a.x -= nx * push; a.y -= ny * push;
    b.x += nx * push; b.y += ny * push;
  }
  stepBall(dt);
}

function endGame() {
  game.phase = "over";
  sndWhistle();
  showEnd();
}

/* ---------------- computer player (red) ---------------- */
function cpuThink(dt) {
  const me = game.players[1], b = game.ball;
  const inp = blankInput();
  if (game.phase !== "play") { inputs[1] = inp; return; }
  // Aim: get behind the ball (on the right side of it), then shoot left.
  const targetGoal = { x: FIELD.x, y: H / 2 };
  const gx = targetGoal.x - b.x, gy = targetGoal.y - b.y;
  const gl = Math.hypot(gx, gy) || 1;
  const behindX = b.x - (gx / gl) * (PLAYER_R + BALL_R - 4);
  const behindY = b.y - (gy / gl) * (PLAYER_R + BALL_R - 4);
  const ballComingFast = b.vx > 260 && b.x > W * 0.55;
  let tx = behindX, ty = behindY;
  if (ballComingFast) { tx = b.x + 30; ty = b.y; }          // block the shot
  const dx = tx - me.x, dy = ty - me.y;
  if (dx < -8) inp.left = true; else if (dx > 8) inp.right = true;
  if (dy < -8) inp.up = true; else if (dy > 8) inp.down = true;
  inp.sprint = Math.hypot(dx, dy) > 190;
  const distBall = Math.hypot(b.x - me.x, b.y - me.y);
  const aligned = me.x > b.x - 6;                            // ball is goal-side of me
  if (distBall < 86 && Math.hypot(b.vx, b.vy) > 430 && me.z === 0) inp.jump = true;
  if (distBall < PLAYER_R + BALL_R + 14 && aligned) {
    // face the goal before kicking
    me.dir = Math.atan2(targetGoal.y - me.y, targetGoal.x - me.x);
    inp.kick = true;
  }
  inputs[1] = inp;
}

/* ---------------- drawing ---------------- */
function drawField() {
  // grass stripes
  for (let i = 0; i < 12; i++) {
    ctx.fillStyle = i % 2 ? "#2e9e44" : "#35ad4d";
    ctx.fillRect(i * (W / 12), 0, W / 12, H);
  }
  ctx.strokeStyle = "rgba(255,255,255,.92)";
  ctx.lineWidth = 4;
  ctx.strokeRect(FIELD.x, FIELD.y, FIELD.w, FIELD.h);
  // halfway line + center circle
  ctx.beginPath(); ctx.moveTo(W / 2, FIELD.y); ctx.lineTo(W / 2, FIELD.y + FIELD.h); ctx.stroke();
  ctx.beginPath(); ctx.arc(W / 2, H / 2, 78, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = "#fff";
  ctx.beginPath(); ctx.arc(W / 2, H / 2, 6, 0, Math.PI * 2); ctx.fill();
  // penalty boxes
  ctx.strokeRect(FIELD.x, H / 2 - 150, 128, 300);
  ctx.strokeRect(FIELD.x + FIELD.w - 128, H / 2 - 150, 128, 300);
  ctx.strokeRect(FIELD.x, H / 2 - 74, 52, 148);
  ctx.strokeRect(FIELD.x + FIELD.w - 52, H / 2 - 74, 52, 148);
  // corner arcs
  for (const [cx, cy, a0] of [[FIELD.x, FIELD.y, 0], [FIELD.x + FIELD.w, FIELD.y, Math.PI / 2],
                              [FIELD.x + FIELD.w, FIELD.y + FIELD.h, Math.PI], [FIELD.x, FIELD.y + FIELD.h, -Math.PI / 2]]) {
    ctx.beginPath(); ctx.arc(cx, cy, 18, a0, a0 + Math.PI / 2); ctx.stroke();
  }
  drawGoal(FIELD.x, -1, "#1565d8");
  drawGoal(FIELD.x + FIELD.w, 1, "#d8232a");
}
function drawGoal(x, side, color) {
  const depth = 34;
  const gx = side < 0 ? x - depth : x;
  ctx.fillStyle = "rgba(255,255,255,.28)";
  ctx.fillRect(gx, GOAL_Y, depth, GOAL_H);
  ctx.strokeStyle = "rgba(255,255,255,.55)"; ctx.lineWidth = 1.5;
  for (let i = 1; i < 4; i++) {
    ctx.beginPath(); ctx.moveTo(gx + (depth / 4) * i, GOAL_Y); ctx.lineTo(gx + (depth / 4) * i, GOAL_Y + GOAL_H); ctx.stroke();
  }
  for (let i = 1; i < 8; i++) {
    ctx.beginPath(); ctx.moveTo(gx, GOAL_Y + (GOAL_H / 8) * i); ctx.lineTo(gx + depth, GOAL_Y + (GOAL_H / 8) * i); ctx.stroke();
  }
  ctx.strokeStyle = color; ctx.lineWidth = 6;
  ctx.strokeRect(gx, GOAL_Y, depth, GOAL_H);
  ctx.fillStyle = "#fff";
  for (const py of [GOAL_Y, GOAL_Y + GOAL_H]) {
    ctx.beginPath(); ctx.arc(x, py, 7, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = color; ctx.lineWidth = 3; ctx.stroke();
  }
}

function drawPlayer(p, i) {
  const jersey = i === 0 ? "#1565d8" : "#d8232a";
  const shorts = i === 0 ? "#0d3f86" : "#7d1015";
  const groundY = p.y;
  const lift = p.z || 0;
  p = Object.assign({}, p, { y: p.y - lift });   // body rises, shadow stays
  const scale = 1 + lift / 300;
  // shadow (shrinks as you jump higher)
  ctx.fillStyle = "rgba(0,0,0,.25)";
  ctx.beginPath(); ctx.ellipse(p.x, groundY + PLAYER_R - 2, PLAYER_R * 0.95 * (1 - lift / 260), 9 * (1 - lift / 320), 0, 0, Math.PI * 2); ctx.fill();
  ctx.save();
  ctx.translate(p.x, p.y); ctx.scale(scale, scale); ctx.translate(-p.x, -p.y);
  // running legs
  const swing = lift > 10 ? 3 : (p.moving ? Math.sin(p.runPhase) * 11 : 0);
  ctx.strokeStyle = shorts; ctx.lineWidth = 9; ctx.lineCap = "round";
  for (const s of [1, -1]) {
    const lx = p.x + Math.cos(p.dir) * swing * s - Math.sin(p.dir) * 9 * s;
    const ly = p.y + 12 + Math.sin(p.dir) * swing * s + Math.cos(p.dir) * 9 * s;
    ctx.beginPath(); ctx.moveTo(p.x, p.y + 8); ctx.lineTo(lx, ly + 8); ctx.stroke();
    ctx.fillStyle = "#111";
    ctx.beginPath(); ctx.arc(lx, ly + 9, 6, 0, Math.PI * 2); ctx.fill();
  }
  // body
  ctx.fillStyle = jersey;
  ctx.beginPath(); ctx.arc(p.x, p.y, PLAYER_R, 0, Math.PI * 2); ctx.fill();
  ctx.lineWidth = 3.5; ctx.strokeStyle = "rgba(255,255,255,.9)"; ctx.stroke();
  // white stripe + number
  ctx.save();
  ctx.beginPath(); ctx.arc(p.x, p.y, PLAYER_R - 2, 0, Math.PI * 2); ctx.clip();
  ctx.fillStyle = "rgba(255,255,255,.85)";
  ctx.fillRect(p.x - PLAYER_R, p.y + 6, PLAYER_R * 2, 8);
  ctx.restore();
  ctx.fillStyle = "#fff";
  ctx.font = "900 19px system-ui, sans-serif";
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(String(i + 1), p.x, p.y - 6);
  // head, looking the way they run
  const hx = p.x + Math.cos(p.dir) * 7, hy = p.y - 4 + Math.sin(p.dir) * 7;
  ctx.fillStyle = "#f2c094";
  ctx.beginPath(); ctx.arc(hx, hy, 10.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#3a2410";
  ctx.beginPath(); ctx.arc(hx - Math.cos(p.dir) * 3, hy - 3 - Math.sin(p.dir) * 3, 9, Math.PI * 0.95, Math.PI * 2.05); ctx.fill();
  // "you" arrow
  if ((mode === "host" || mode === "guest" || mode === "cpu") && i === myIndex && game.phase === "play") {
    const bob = Math.sin(performance.now() / 220) * 4;
    ctx.fillStyle = "#ffd83d";
    ctx.beginPath();
    ctx.moveTo(p.x, p.y - PLAYER_R - 12 + bob);
    ctx.lineTo(p.x - 10, p.y - PLAYER_R - 26 + bob);
    ctx.lineTo(p.x + 10, p.y - PLAYER_R - 26 + bob);
    ctx.closePath(); ctx.fill();
  }
  ctx.restore();
  // name (on the grass, under the shadow)
  ctx.font = "700 14px system-ui, sans-serif";
  ctx.fillStyle = "rgba(0,0,0,.45)";
  const label = names[i];
  const tw = ctx.measureText(label).width;
  ctx.fillRect(p.x - tw / 2 - 6, groundY + PLAYER_R + 6, tw + 12, 20);
  ctx.fillStyle = "#fff";
  ctx.fillText(label, p.x, groundY + PLAYER_R + 17);
}

function drawBall(b) {
  ctx.fillStyle = "rgba(0,0,0,.28)";
  ctx.beginPath(); ctx.ellipse(b.x, b.y + BALL_R - 1, BALL_R * 0.95, 6, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.beginPath(); ctx.arc(b.x, b.y, BALL_R, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = "#222"; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = "#222";
  for (let k = 0; k < 5; k++) {
    const a = b.spin + (k * Math.PI * 2) / 5;
    ctx.beginPath();
    ctx.arc(b.x + Math.cos(a) * BALL_R * 0.58, b.y + Math.sin(a) * BALL_R * 0.58, 4.2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.beginPath(); ctx.arc(b.x, b.y, 4.6, 0, Math.PI * 2); ctx.fill();
}

function burstConfetti(x) {
  const colors = ["#ffd83d", "#ff5d5d", "#4da3ff", "#7dff8a", "#ff9ff3"];
  for (let i = 0; i < 90; i++) {
    confetti.push({
      x, y: H / 2 + (Math.random() - 0.5) * GOAL_H,
      vx: (Math.random() - 0.5) * 520, vy: -Math.random() * 420 - 60,
      size: 5 + Math.random() * 7, rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 12, color: colors[i % colors.length], life: 2.2,
    });
  }
}
function drawConfetti(dt) {
  confetti = confetti.filter((c) => (c.life -= dt) > 0);
  for (const c of confetti) {
    c.vy += 620 * dt; c.x += c.vx * dt; c.y += c.vy * dt; c.rot += c.vr * dt;
    ctx.save(); ctx.translate(c.x, c.y); ctx.rotate(c.rot);
    ctx.fillStyle = c.color; ctx.fillRect(-c.size / 2, -c.size / 2, c.size, c.size * 0.6);
    ctx.restore();
  }
}

function draw(dt) {
  drawField();
  drawPlayer(game.players[0], 0);
  drawPlayer(game.players[1], 1);
  drawBall(game.ball);
  drawConfetti(dt);
  const banner = $("#banner");
  if (game.phase === "goal") {
    banner.textContent = "⚽ GOAL! " + names[game.scorer] + " scores!";
    banner.classList.remove("hidden");
  } else if (game.phase === "over") {
    banner.classList.add("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

/* ---------------- scoreboard / screens ---------------- */
function fmtClock(s) {
  s = Math.max(0, Math.ceil(s));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function updateScoreboard() {
  $("#score-blue").textContent = game.score[0];
  $("#score-red").textContent = game.score[1];
  $("#name-blue").textContent = names[0];
  $("#name-red").textContent = names[1];
  $("#clock").textContent = fmtClock(game.timeLeft);
}
function showOverlay(show) { $("#overlay").classList.toggle("hidden", !show); }
function setStatus(t) { $("#status").textContent = t || ""; }
function playingUI(on) {
  $("#touch-controls").classList.toggle("playing", on && mode !== "local");
}

function showMenu(msg) {
  mode = "menu";
  teardownPeer();
  names = ["Blue", "Red"];
  resetGame(false);
  $("#panel-title").textContent = "Play soccer with a friend!";
  $("#panel-msg").innerHTML = "Move with the <b>arrow keys</b>. <b>Space</b> jumps, <b>X</b> kicks. Hold <b>Shift</b> to run fast.";
  $("#menu-buttons").classList.remove("hidden");
  $("#name-row").classList.remove("hidden");
  $("#lobby").classList.add("hidden");
  $("#end-buttons").classList.add("hidden");
  setStatus(msg || "");
  showOverlay(true);
  playingUI(false);
}

function showEnd() {
  const [a, b] = game.score;
  const title = a === b ? "🤝 It's a tie!" : "🏆 " + names[a > b ? 0 : 1] + " wins!";
  $("#panel-title").textContent = title;
  $("#panel-msg").innerHTML = "Final score: <b>" + names[0] + " " + a + " — " + b + " " + names[1] + "</b>";
  $("#menu-buttons").classList.add("hidden");
  $("#name-row").classList.add("hidden");
  $("#lobby").classList.add("hidden");
  $("#end-buttons").classList.remove("hidden");
  setStatus("");
  showOverlay(true);
  playingUI(false);
}

function startMatch() {
  resetGame(false);
  showOverlay(false);
  playingUI(true);
  sndWhistle();
  canvas.focus && canvas.focus();
}

/* ---------------- keyboard + touch ---------------- */
const keysDown = new Set();
const GAME_KEYS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " ", "Spacebar"];
window.addEventListener("keydown", (e) => {
  if (GAME_KEYS.includes(e.key) && mode !== "menu") e.preventDefault();
  if (!e.repeat) { keysDown.add(e.key); refreshInputs(true); }
});
window.addEventListener("keyup", (e) => { keysDown.delete(e.key); refreshInputs(true); });
window.addEventListener("blur", () => { keysDown.clear(); refreshInputs(true); });

const touch = blankInput();
function refreshInputs(sendNow) {
  const k = keysDown;
  if (mode === "local") {
    inputs[0] = {
      up: k.has("w") || k.has("W"), down: k.has("s") || k.has("S"),
      left: k.has("a") || k.has("A"), right: k.has("d") || k.has("D"),
      kick: k.has("f") || k.has("F"), jump: k.has("g") || k.has("G"), sprint: k.has("Shift"),
    };
    inputs[1] = {
      up: k.has("ArrowUp"), down: k.has("ArrowDown"),
      left: k.has("ArrowLeft"), right: k.has("ArrowRight"),
      kick: k.has("/") || k.has("Enter"), jump: k.has(".") || k.has(","), sprint: k.has("Shift"),
    };
  } else if (mode === "host" || mode === "cpu" || mode === "guest") {
    const mine = {
      up: k.has("ArrowUp") || k.has("w") || k.has("W") || touch.up,
      down: k.has("ArrowDown") || k.has("s") || k.has("S") || touch.down,
      left: k.has("ArrowLeft") || k.has("a") || k.has("A") || touch.left,
      right: k.has("ArrowRight") || k.has("d") || k.has("D") || touch.right,
      kick: k.has("x") || k.has("X") || k.has("k") || k.has("K") || touch.kick,
      jump: k.has(" ") || touch.jump,
      sprint: k.has("Shift"),
    };
    inputs[myIndex] = mine;
    if (mode === "guest" && sendNow) sendInput();
  }
}

document.querySelectorAll(".dpad-btn").forEach((btn) => {
  const dir = btn.dataset.dir;
  const on = (e) => { e.preventDefault(); touch[dir] = true; refreshInputs(true); };
  const off = (e) => { e.preventDefault(); touch[dir] = false; refreshInputs(true); };
  btn.addEventListener("pointerdown", on);
  btn.addEventListener("pointerup", off);
  btn.addEventListener("pointerleave", off);
  btn.addEventListener("pointercancel", off);
});
const jumpBtn = $("#btn-jump");
jumpBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); touch.jump = true; refreshInputs(true); });
["pointerup", "pointerleave", "pointercancel"].forEach((ev) =>
  jumpBtn.addEventListener(ev, (e) => { e.preventDefault(); touch.jump = false; refreshInputs(true); }));
const kickBtn = $("#btn-kick");
kickBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); touch.kick = true; refreshInputs(true); });
["pointerup", "pointerleave", "pointercancel"].forEach((ev) =>
  kickBtn.addEventListener(ev, (e) => { e.preventDefault(); touch.kick = false; refreshInputs(true); }));

/* ---------------- PeerJS online play ---------------- */
function genCode() {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let c = "";
  for (let i = 0; i < 4; i++) c += chars[Math.floor(Math.random() * chars.length)];
  return c;
}
function myName() {
  return ($("#player-name").value || "").trim().slice(0, 12) || "Player";
}
function teardownPeer() {
  try { if (conn) conn.close(); } catch (e) {}
  try { if (peer) peer.destroy(); } catch (e) {}
  conn = null; peer = null; guestTarget = null;
}

function attachConn(c, isHost) {
  conn = c;
  c.on("open", () => {
    c.send({ t: "hello", name: myName() });
    if (isHost) {
      // guest connected: kick off as soon as we know their name (or right away)
      setTimeout(() => { if (mode === "host" && conn && conn.open) startMatch(); }, 350);
    }
  });
  c.on("data", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "hello") {
      names[isHost ? 1 : 0] = String(msg.name || "Player").slice(0, 12);
      updateScoreboard();
      if (!isHost && mode === "guest") startMatch();
    } else if (msg.t === "input" && isHost) {
      inputs[1] = Object.assign(blankInput(), msg.input);
    } else if (msg.t === "state" && !isHost) {
      guestTarget = msg.state;
      if (msg.names) { names = msg.names; }
    } else if (msg.t === "rematch" && isHost) {
      startMatch();
    } else if (msg.t === "rematch" && !isHost) {
      startMatch();
    }
  });
  c.on("close", () => {
    if (mode === "host" || mode === "guest") {
      showMenu("Your friend disconnected. Create or join a new game!");
    }
  });
  c.on("error", () => {
    if (mode === "host" || mode === "guest") setStatus("Connection problem — try again.");
  });
}

function createOnline() {
  teardownPeer();
  mode = "host"; myIndex = 0;
  names = [myName(), "Red"];
  roomCode = genCode();
  $("#menu-buttons").classList.add("hidden");
  $("#name-row").classList.add("hidden");
  $("#end-buttons").classList.add("hidden");
  $("#lobby").classList.remove("hidden");
  $("#panel-title").textContent = "🌐 Online game";
  $("#panel-msg").textContent = "You are Blue. You shoot at the red goal on the right.";
  $("#room-code").textContent = roomCode;
  $("#lobby-msg").textContent = "Waiting for your friend to join…";
  setStatus("");
  showOverlay(true);
  resetGame(false);

  let attempts = 0;
  const attempt = () => {
    peer = new Peer("alex-soccer-" + roomCode, PEER_OPTS);
    peer.on("connection", (c) => {
      if (conn && conn.open) { try { c.close(); } catch (e) {} return; }
      attachConn(c, true);
    });
    peer.on("disconnected", () => { try { peer.reconnect(); } catch (e) {} });
    peer.on("error", (err) => {
      if (err && err.type === "unavailable-id" && attempts++ < 6) {
        roomCode = genCode();
        $("#room-code").textContent = roomCode;
        try { peer.destroy(); } catch (e) {}
        attempt();
      } else if (mode === "host") {
        setStatus("Could not start the online game. Check your internet and try again.");
      }
    });
  };
  attempt();
}

function joinOnline(code) {
  code = (code || "").trim().toUpperCase();
  if (code.length !== 4) { setStatus("Type the 4-letter code from your friend."); return; }
  teardownPeer();
  mode = "guest"; myIndex = 1;
  names = ["Blue", myName()];
  roomCode = code;
  setStatus("Joining game " + code + "…");
  resetGame(false);

  peer = new Peer(PEER_OPTS);
  let settled = false;
  const fail = (text) => {
    if (settled) return;
    settled = true;
    showMenu(text);
    $("#join-code").value = code;
  };
  const timer = setTimeout(() => fail("Could not find that game. Check the code and try again."), 15000);
  peer.on("open", () => {
    const c = peer.connect("alex-soccer-" + code, { reliable: true });
    attachConn(c, false);
    c.on("open", () => { settled = true; clearTimeout(timer); setStatus(""); });
  });
  peer.on("error", (err) => {
    if (err && err.type === "peer-unavailable") { clearTimeout(timer); fail("No game with code " + code + ". Ask your friend for the code again."); }
    else if (!settled) { clearTimeout(timer); fail("Could not join. Check your internet and try again."); }
  });
}

function sendInput() {
  if (mode === "guest" && conn && conn.open) {
    conn.send({ t: "input", input: inputs[1] });
  }
}
function sendState() {
  if (mode !== "host" || !conn || !conn.open) return;
  conn.send({
    t: "state",
    names,
    state: {
      players: game.players.map((p) => ({ x: p.x, y: p.y, z: p.z, dir: p.dir, moving: p.moving, runPhase: p.runPhase })),
      ball: { x: game.ball.x, y: game.ball.y, spin: game.ball.spin },
      score: game.score, timeLeft: game.timeLeft,
      phase: game.phase, scorer: game.scorer,
    },
  });
}

/* guest: smooth toward the host's latest state */
function applyGuestState(dt) {
  if (!guestTarget) return;
  const s = guestTarget;
  const t = Math.min(1, dt * 18);
  s.players.forEach((sp, i) => {
    const p = game.players[i];
    p.x += (sp.x - p.x) * t;
    p.y += (sp.y - p.y) * t;
    p.z = sp.z || 0;
    p.dir = sp.dir; p.moving = sp.moving; p.runPhase = sp.runPhase;
  });
  game.ball.x += (s.ball.x - game.ball.x) * t;
  game.ball.y += (s.ball.y - game.ball.y) * t;
  game.ball.spin = s.ball.spin;
  if (s.score[0] !== lastScore[0] || s.score[1] !== lastScore[1]) {
    if (s.phase === "goal") { sndGoal(); burstConfetti(s.scorer === 0 ? FIELD.x + FIELD.w : FIELD.x); }
    lastScore = s.score.slice();
  }
  game.score = s.score; game.timeLeft = s.timeLeft;
  const wasOver = game.phase === "over";
  game.phase = s.phase; game.scorer = s.scorer;
  if (game.phase === "over" && !wasOver) { sndWhistle(); showEnd(); }
  updateScoreboard();
}

/* ---------------- buttons ---------------- */
$("#btn-create").addEventListener("click", createOnline);
$("#btn-join").addEventListener("click", () => joinOnline($("#join-code").value));
$("#join-code").addEventListener("keydown", (e) => { if (e.key === "Enter") joinOnline($("#join-code").value); });
$("#btn-cpu").addEventListener("click", () => {
  teardownPeer(); mode = "cpu"; myIndex = 0;
  names = [myName(), "Computer"];
  startMatch();
});
$("#btn-local").addEventListener("click", () => {
  teardownPeer(); mode = "local"; myIndex = 0;
  names = ["Blue (WASD)", "Red (Arrows)"];
  startMatch();
});
$("#btn-copy").addEventListener("click", async () => {
  const link = location.origin + location.pathname + "?room=" + roomCode;
  try {
    await navigator.clipboard.writeText(link);
    $("#btn-copy").textContent = "✅ Link copied!";
  } catch (e) {
    $("#lobby-msg").textContent = "Send your friend this link: " + link;
  }
  setTimeout(() => { $("#btn-copy").textContent = "📋 Copy invite link"; }, 2500);
});
$("#btn-rematch").addEventListener("click", () => {
  if (mode === "host" || mode === "guest") {
    if (conn && conn.open) conn.send({ t: "rematch" });
    startMatch();
  } else if (mode === "cpu" || mode === "local") {
    startMatch();
  } else {
    showMenu("");
  }
});
$("#btn-menu").addEventListener("click", () => showMenu(""));

/* invite link: ?room=ABCD pre-fills the join box */
const roomParam = new URLSearchParams(location.search).get("room");
if (roomParam) {
  $("#join-code").value = roomParam.toUpperCase().slice(0, 4);
  setStatus("Your friend invited you! Type your name, then tap Join game.");
}

/* ---------------- main loop ---------------- */
let lastT = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  let dt = (now - lastT) / 1000;
  lastT = now;
  dt = Math.min(dt, 0.05);

  if (mode === "host" || mode === "cpu" || mode === "local") {
    if (mode === "cpu") cpuThink(dt);
    // fixed-ish substeps keep fast kicks from tunneling through walls
    const steps = 3;
    for (let i = 0; i < steps; i++) simulate(dt / steps);
    updateScoreboard();
    if (mode === "host") {
      sendTimer += dt;
      if (sendTimer > 1 / 30) { sendTimer = 0; sendState(); }
    }
  } else if (mode === "guest") {
    applyGuestState(dt);
    inputTimer += dt;
    if (inputTimer > 0.1) { inputTimer = 0; sendInput(); }
  }
  draw(dt);
}
requestAnimationFrame(frame);
updateScoreboard();
