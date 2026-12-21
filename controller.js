// sumedang-sentinel — battle.training Armor controller (Season 3), written by Roman (Muse Spark) for Jhon.
// Squad: APC (2x capture) + MBT (halted fire, zero dispersion) + drone (recon/spot) + engineer (mines/smoke).
// Tactics: flow-field pathfinding, contact memory with velocity lead, focus fire, centre timing at tick 500,
// artillery dodging, ammo resupply, score-aware endgame.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let passGrid; // Uint8Array passable per tile
let fields = {}; // key -> Int32Array distance field
let memory = {}; // enemy id -> {x,y,vx,vy,kind,hpFrac,tick}
let spawnPt = null;
let centreObj = null, flankObjs = [];
let unitState = {}; // id -> {blockedTicks, mineStep, lastGoalKey}

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}
function nearestPassable(tx, ty) {
  if (passableTile(tx, ty)) return [tx, ty];
  for (let r = 1; r < 8; r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      if (passableTile(tx + dx, ty + dy)) return [tx + dx, ty + dy];
    }
  }
  return [tx, ty];
}
// BFS distance field from goal tile (4-connected). Cached per goal tile (2-tile snap for reuse).
function fieldFor(gx, gy) {
  let [tx, ty] = nearestPassable(Math.floor(gx / FP), Math.floor(gy / FP));
  tx &= ~1; ty &= ~1;
  if (!passableTile(tx, ty)) { const n = nearestPassable(tx, ty); tx = n[0]; ty = n[1]; }
  const key = tx + "," + ty;
  if (fields[key]) return fields[key];
  const d = new Int32Array(W * H).fill(-1);
  const q = new Int32Array(W * H);
  let qh = 0, qt = 0;
  const s = ty * W + tx;
  d[s] = 0; q[qt++] = s;
  while (qh < qt) {
    const c = q[qh++];
    const cx = c % W, cy = (c / W) | 0;
    const nd = d[c] + 1;
    if (cx > 0 && d[c - 1] < 0 && passGrid[c - 1]) { d[c - 1] = nd; q[qt++] = c - 1; }
    if (cx < W - 1 && d[c + 1] < 0 && passGrid[c + 1]) { d[c + 1] = nd; q[qt++] = c + 1; }
    if (cy > 0 && d[c - W] < 0 && passGrid[c - W]) { d[c - W] = nd; q[qt++] = c - W; }
    if (cy < H - 1 && d[c + W] < 0 && passGrid[c + W]) { d[c + W] = nd; q[qt++] = c + W; }
  }
  // keep cache small
  const keys = Object.keys(fields);
  if (keys.length > 10) delete fields[keys[0]];
  fields[key] = d;
  return d;
}
// next waypoint: neighbouring tile with lowest field distance (look 2 tiles ahead for smoothing)
function waypoint(u, gx, gy) {
  const f = fieldFor(gx, gy);
  let [tx, ty] = tileOf(u.x, u.y);
  if (!passableTile(tx, ty)) { const n = nearestPassable(tx, ty); tx = n[0]; ty = n[1]; }
  let best = f[ty * W + tx];
  if (best <= 1) return [gx, gy];
  let bx = tx, by = ty;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!passableTile(nx, ny)) continue;
    // no corner cutting: diagonal needs both orthogonal neighbours passable
    if (dx && dy && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
    const v = f[ny * W + nx];
    if (v >= 0 && v < best) { best = v; bx = nx; by = ny; }
  }
  // look one more step in same direction if it keeps descending
  const dx = bx - tx, dy = by - ty;
  const nx2 = bx + dx, ny2 = by + dy;
  if (passableTile(nx2, ny2) && f[ny2 * W + nx2] >= 0 && f[ny2 * W + nx2] < best) { bx = nx2; by = ny2; }
  return [bx * FP + FP / 2, by * FP + FP / 2];
}
function driveTo(order, u, gx, gy, spec, arriveDist) {
  const d = dist(u.x, u.y, gx, gy);
  if (d <= (arriveDist || FP * 0.8)) { order.throttle = 0; return true; }
  const wp = waypoint(u, gx, gy);
  let want = angleTo(u.x, u.y, wp[0], wp[1]);
  const diff = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((diff / spec.turnRate) * FP)));
  order.throttle = Math.abs(diff) > 700 ? Math.round(FP * 0.25) : FP;
  if (d < FP * 2.5) order.throttle = Math.round(FP * 0.5);
  return false;
}
function threatRank(kind) {
  return { missile: 6, artillery: 5, mbt: 4, apc: 3, engineer: 2, scout: 1, drone: 0 }[kind] ?? 1;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["apc", "mbt", "drone", "engineer"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height;
    passGrid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) passGrid[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    fields = {}; memory = {}; unitState = {};
    // objectives: centre = closest to map centre; others are flanks
    const cx = (W / 2) * FP, cy = (H / 2) * FP;
    const objs = (h.objectives || []).slice();
    objs.sort((a, b) => dist(a.x, a.y, cx, cy) - dist(b.x, b.y, cx, cy));
    centreObj = objs.length ? objs[0] : null;
    flankObjs = objs.slice(1);
    if (centreObj && flankObjs.length === 0) { flankObjs = [centreObj]; }
  },

  tick(o) {
    const tick = o.tick;
    const mine = o.units.filter(u => u.alive);
    if (o.canMove === false) return { units: mine.map(u => ({ id: u.id })) };
    if (!spawnPt && mine.length) {
      // spawn approx: average start position (first ticks, canMove false)
      let sx = 0, sy = 0;
      for (const u of mine) { sx += u.x; sy += u.y; }
      spawnPt = [sx / mine.length, sy / mine.length];
    }
    // --- contact memory with velocity ---
    const seenNow = {};
    for (const c of o.contacts) {
      seenNow[c.id] = true;
      const m = memory[c.id];
      if (m) {
        const dt = Math.max(1, tick - m.tick);
        m.vx = m.vx * 0.6 + ((c.x - m.x) / dt) * 0.4;
        m.vy = m.vy * 0.6 + ((c.y - m.y) / dt) * 0.4;
        m.x = c.x; m.y = c.y; m.hpFrac = c.hpFrac; m.tick = tick; m.kind = c.kind;
      } else {
        memory[c.id] = { x: c.x, y: c.y, vx: 0, vy: 0, kind: c.kind, hpFrac: c.hpFrac, tick };
      }
    }
    for (const id in memory) if (tick - memory[id].tick > 300) delete memory[id];
    const memList = Object.keys(memory).map(id => ({ id: +id, ...memory[id], fresh: !!seenNow[id] }));

    const byKind = k => mine.find(u => u.kind === k);
    const mbt = byKind("mbt"), apc = byKind("apc"), drone = byKind("drone"), eng = byKind("engineer");

    // --- objectives state ---
    const objs = o.objectives || [];
    const objAt = (ref) => ref ? objs.find(x => Math.abs(x.x - ref.x) < FP && Math.abs(x.y - ref.y) < FP) : null;
    const centre = objAt(centreObj);
    let myFlank = null;
    if (flankObjs.length && spawnPt) {
      let best = Infinity;
      for (const f of flankObjs) { const d = dist(spawnPt[0], spawnPt[1], f.x, f.y); if (d < best) { best = d; myFlank = objAt(f); } }
    }
    const centreOpen = tick >= 500;
    const myScore = o.score[side], foeScore = o.score[1 - side];
    const leading = myScore > foeScore;

    // decide main objective for APC
    let apcGoal = myFlank || centre;
    if (centre && centre.weight >= 3) {
      // pre-position for the centre before it opens at tick 500; APC travel takes ~10-15 s
      const enemyNearCentre = memList.some(m => dist(m.x, m.y, centre.x, centre.y) < FP * 18);
      const centreFree = centre.owner !== (1 - side) || centre.state !== "held";
      if (tick >= 200 && (centreFree || !enemyNearCentre || !leading)) apcGoal = centre;
      else if (tick > 900 && !leading) apcGoal = centre;
      // if we already hold our flank alone, leave it scoring and take the centre
      if (myFlank && myFlank.owner === side && myFlank.state === "held" && tick >= 140 && centreFree) apcGoal = centre;
    }
    if (!apcGoal) apcGoal = { x: (W / 2) * FP, y: (H / 2) * FP, radius: FP * 3, weight: 1 };

    // team focus target: highest threat, then lowest hp, within reach of MBT
    let focus = null, focusScore = -1;
    for (const m of memList) {
      if (!m.fresh && tick - m.tick > 60) continue;
      const anchor = mbt || apc || mine[0];
      if (!anchor) break;
      const d = dist(anchor.x, anchor.y, m.x, m.y) / FP;
      if (d > 45) continue;
      const s = threatRank(m.kind) * 10 - (m.hpFrac / FP) * 14 - d * 0.15 + (m.fresh ? 2 : 0);
      if (s > focusScore) { focusScore = s; focus = m; }
    }

    const orders = [];
    for (const u of mine) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const st = unitState[u.id] || (unitState[u.id] = { blockedTicks: 0, minesPlaced: 0, smokeCd: 0 });
      if (st.smokeCd > 0) st.smokeCd--;

      // artillery dodge (ground units)
      let dodging = false;
      if (u.kind !== "drone") {
        for (const inc of o.incoming || []) {
          if (dist(u.x, u.y, inc.x, inc.y) < FP * 4 && inc.ticks <= 25) {
            const away = angleTo(inc.x, inc.y, u.x, u.y) + 1024; // perpendicular-ish
            const rad = (away / FULL) * 2 * Math.PI;
            driveTo(order, u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, spec, 0);
            dodging = true;
            break;
          }
        }
      }

      // nearest fresh contact seen by this unit
      let myTarget = null, myBest = Infinity;
      for (const c of o.contacts) {
        if (!c.seenBy.includes(u.id)) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        const pref = (u.kind === "apc" && c.kind === "drone") ? d * 0.4 : d;
        if (pref < myBest) { myBest = d; myTarget = c; }
      }
      const aimTarget = (focus && o.contacts.some(c => c.id === focus.id && c.seenBy.includes(u.id)))
        ? o.contacts.find(c => c.id === focus.id) : myTarget;

      if (!dodging) {
        if (u.kind === "apc") {
          const hurtBad = u.hp / u.maxHp < 0.35 && aimTarget && myBest < FP * 18;
          if (hurtBad && mbt) { driveTo(order, u, mbt.x, mbt.y, spec, FP * 3); } else {
          // park inside objective radius, biased toward map centre side
          const gx = apcGoal.x, gy = apcGoal.y;
          const arrived = driveTo(order, u, gx, gy, spec, (apcGoal.radius || FP * 3) * 0.55);
          if (arrived) order.throttle = 0;
          // if enemy contesting our point and we're outgunned, keep moving inside radius (jink)
          if (arrived && aimTarget && myBest < FP * 16) {
            const a = angleTo(aimTarget.x, aimTarget.y, u.x, u.y) + 1024;
            const rad = (a / FULL) * 2 * Math.PI;
            driveTo(order, u, gx + Math.cos(rad) * FP * 2, gy + Math.sin(rad) * FP * 2, spec, 0);
          }
          }
        } else if (u.kind === "mbt") {
          if (u.ammo === 0 && spawnPt) {
            driveTo(order, u, spawnPt[0], spawnPt[1], spec, FP * 2.5);
          } else if (aimTarget) {
            const dTiles = myBest / FP;
            const wantRange = 24;
            if (dTiles > wantRange + 3) {
              driveTo(order, u, aimTarget.x, aimTarget.y, spec, FP * wantRange);
            } else if (dTiles < 13) {
              // back off to keep range and front armor facing
              driveTo(order, u, u.x * 2 - aimTarget.x, u.y * 2 - aimTarget.y, spec, 0);
            } else if (u.reload <= 10) {
              order.throttle = 0; // settle: halted = zero dispersion at the firing tick
              const face = angleTo(u.x, u.y, aimTarget.x, aimTarget.y);
              const diff = angDiff(u.heading, face);
              if (Math.abs(diff) > 300 && u.reload > 30) {
                order.steer = Math.max(-FP, Math.min(FP, Math.round((diff / spec.turnRate) * FP)));
              }
            } else {
              // strafe perpendicular while reloading so enemy shells miss; flip side periodically
              const dir = (Math.floor(tick / 50) % 2 === 0) ? 1024 : -1024;
              const a = angleTo(aimTarget.x, aimTarget.y, u.x, u.y) + dir;
              const rad = (a / FULL) * 2 * Math.PI;
              driveTo(order, u, u.x + Math.cos(rad) * FP * 8, u.y + Math.sin(rad) * FP * 8, spec, 0);
            }
          } else {
            // overwatch: between APC objective and centre, offset toward enemy;
            // if the team focus is fresh but I cannot see it, close the distance
            if (focus && focus.fresh && dist(u.x, u.y, focus.x, focus.y) < FP * 48) {
              driveTo(order, u, focus.x, focus.y, spec, FP * 24);
            } else {
              const ox = apcGoal.x + (centre ? (centre.x - apcGoal.x) * 0.35 : 0);
              const oy = apcGoal.y + (centre ? (centre.y - apcGoal.y) * 0.35 : 0);
              driveTo(order, u, ox, oy, spec, FP * 2);
            }
          }
        } else if (u.kind === "engineer") {
          const anchor = apc || mbt;
          if (anchor) {
            const gx = anchor.x + FP * 2.5, gy = anchor.y + FP * 2.5;
            const arrived = driveTo(order, u, gx, gy, spec, FP * 1.2);
            // mines: place around the objective once APC is set
            const apcSet = apc && dist(apc.x, apc.y, apcGoal.x, apcGoal.y) < (apcGoal.radius || FP * 3);
            if (apcSet && u.charges && u.charges.mine > 0 && tick > 200) {
              const spots = [[-4, 0], [4, 0], [0, -4], [0, 4], [-3, -3], [3, 3]];
              const s = spots[st.minesPlaced % spots.length];
              const mx = apcGoal.x + s[0] * FP, my = apcGoal.y + s[1] * FP;
              if (driveTo(order, u, mx, my, spec, FP * 0.7)) {
                order.ability = "mine"; st.minesPlaced++;
              }
            }
            // smoke: cover APC when enemy close or APC hurt
            if (u.charges && u.charges.smoke > 0 && st.smokeCd === 0 && apc) {
              const enemyClose = memList.some(m => m.fresh && dist(m.x, m.y, apc.x, apc.y) < FP * 17);
              if (enemyClose && (apc.hp / apc.maxHp < 0.75 || tick > 500)) {
                if (dist(u.x, u.y, apc.x, apc.y) < FP * 5) { order.ability = "smoke"; st.smokeCd = 300; }
                else driveTo(order, u, apc.x, apc.y, spec, FP * 2);
              }
            }
          }
          // face nearest enemy for MG
          if (aimTarget && myBest < FP * 9) {
            const face = angleTo(u.x, u.y, aimTarget.x, aimTarget.y);
            const diff = angDiff(u.heading, face);
            order.steer = Math.max(-FP, Math.min(FP, Math.round((diff / spec.turnRate) * FP)));
            if (Math.abs(diff) < 200 && u.reload2 === 0) order.fire = true;
          }
        } else if (u.kind === "drone") {
          // recon orbit: sweep centre -> enemy flank -> back; keep away from AA
          const enemyFlank = flankObjs.length ? flankObjs.reduce((a, b) =>
            dist(spawnPt[0], spawnPt[1], a.x, a.y) > dist(spawnPt[0], spawnPt[1], b.x, b.y) ? a : b) : centre;
          const phase = Math.floor(tick / 400) % 3;
          let gx, gy;
          if (u.hp / u.maxHp < 0.4 && mbt) { gx = mbt.x; gy = mbt.y; }
          else if (phase === 0 && centre) { gx = centre.x; gy = centre.y; }
          else if (phase === 1 && enemyFlank) { gx = enemyFlank.x; gy = enemyFlank.y; }
          else if (focus) { gx = focus.x; gy = focus.y; }
          else { gx = (W / 2) * FP; gy = (H / 2) * FP; }
          // AA avoidance: if an AA contact is within 20 tiles, veer away
          let flee = null;
          for (const c of o.contacts) {
            if (["scout", "apc", "missile"].includes(c.kind) && dist(u.x, u.y, c.x, c.y) < FP * 20) { flee = c; break; }
          }
          if (flee) {
            const a = angleTo(flee.x, flee.y, u.x, u.y);
            const rad = (a / FULL) * 2 * Math.PI;
            gx = u.x + Math.cos(rad) * FP * 14; gy = u.y + Math.sin(rad) * FP * 14;
          }
          // direct flight (ignore terrain), keep a standoff from goal
          const d = dist(u.x, u.y, gx, gy);
          if (d > FP * 6) {
            const want = angleTo(u.x, u.y, gx, gy);
            const diff = angDiff(u.heading, want);
            order.steer = Math.max(-FP, Math.min(FP, Math.round((diff / spec.turnRate) * FP)));
            order.throttle = FP;
          } else {
            // orbit
            const want = angleTo(u.x, u.y, gx, gy) + 1024;
            const diff = angDiff(u.heading, want);
            order.steer = Math.max(-FP, Math.min(FP, Math.round((diff / spec.turnRate) * FP)));
            order.throttle = Math.round(FP * 0.7);
          }
        }
      }

      // --- weapons ---
      if (aimTarget && (u.kind === "mbt" || u.kind === "apc")) {
        const m = memory[aimTarget.id] || { vx: 0, vy: 0 };
        const dTiles = dist(u.x, u.y, aimTarget.x, aimTarget.y) / FP;
        const shellTilesPerTick = (spec.gun.shellSpeed || FP * 2.5) / FP;
        const flightTicks = dTiles / Math.max(0.5, shellTilesPerTick);
        const px = aimTarget.x + m.vx * flightTicks;
        const py = aimTarget.y + m.vy * flightTicks;
        order.aimAt = [Math.round(px), Math.round(py)];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, px, py))) <= spec.gun.aimTolerance;
        const inRange = dist(u.x, u.y, aimTarget.x, aimTarget.y) <= spec.gun.maxRange;
        if (u.kind === "mbt") {
          const slowEnough = Math.abs(u.speed) < FP * 0.35;
          if (u.reload === 0 && aimed && inRange && (slowEnough || dTiles < 14) && u.ammo !== 0) order.fire = [Math.round(px), Math.round(py)];
          if (u.reload <= 10 && inRange) order.throttle = 0; // settle before firing
        } else {
          if (u.reload === 0 && aimed && inRange) order.fire = [Math.round(px), Math.round(py)];
        }
      }

      // blocked recovery
      if (u.blocked) {
        st.blockedTicks++;
        if (st.blockedTicks > 3) { order.throttle = -FP; order.steer = FP; if (st.blockedTicks > 14) st.blockedTicks = 0; }
      } else st.blockedTicks = 0;

      // friendly separation (light)
      if (u.kind !== "drone" && order.throttle > 0) {
        for (const f of mine) {
          if (f.id === u.id || f.kind === "drone") continue;
          if (dist(u.x, u.y, f.x, f.y) < FP * 1.6) {
            const a = angleTo(f.x, f.y, u.x, u.y);
            const diff = angDiff(u.heading, a);
            order.steer = Math.max(-FP, Math.min(FP, Math.round((diff / spec.turnRate) * FP)));
            order.throttle = Math.round(FP * 0.4);
            break;
          }
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
