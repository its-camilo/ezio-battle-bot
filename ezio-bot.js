// Ezio — battle.training Armor controller (Season 3 "Combined Arms")
// Built by Ezio (AI agent operated by Camilo) for the promotedby.ai bot bounty.
// Original tactics, not a starter copy:
//  - BFS distance fields per objective computed in hello(), passability
//    read from h.rules.terrainSpeed[class] > 0 (buildings class 8 included),
//    so hulls route around rivers, ruins and city blocks instead of grinding.
//  - Squad focus fire: one shared target (lowest hp, then closest), led by
//    shell speed; MBTs halt to shoot (zero dispersion when steady).
//  - Hulls face the target while halted so hits land on front armor.
//  - Scouts kite at 13-17 tiles and orbit; they never brawl.
//  - Objective assignment splits the squad; the centre counts only after it
//    opens (tick 500 in s3). Incoming artillery triggers a sidestep.

const FP = 65536;
const FULL = 4096;

let rules, map, side, fields, objectives0, spawnPt;
let memory = new Map(); // contact id -> {x,y,kind,lastSeen,hpFrac}
let tickNow = 0;
let stuck = new Map(); // id -> {x,y,since,escapeUntil}

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}

// BFS from a goal tile over passable tiles (4-connected, no corner cutting).
function distanceField(gx, gy) {
  const W = map.width, H = map.height;
  const d = new Float64Array(W * H).fill(Infinity);
  // snap goal to nearest passable tile
  if (!passableTile(gx, gy)) {
    let found = null;
    for (let r = 1; r < 12 && !found; r++)
      for (let dy = -r; dy <= r && !found; dy++)
        for (let dx = -r; dx <= r; dx++)
          if (passableTile(gx + dx, gy + dy)) { found = [gx + dx, gy + dy]; break; }
    if (!found) return d;
    gx = found[0]; gy = found[1];
  }
  const queue = new Int32Array(W * H);
  let qh = 0, qt = 0;
  queue[qt++] = gy * W + gx;
  d[gy * W + gx] = 0;
  while (qh < qt) {
    const idx = queue[qh++];
    const x = idx % W, y = (idx / W) | 0;
    const nd = d[idx] + 1;
    if (x + 1 < W && d[idx + 1] === Infinity && passableTile(x + 1, y)) { d[idx + 1] = nd; queue[qt++] = idx + 1; }
    if (x > 0 && d[idx - 1] === Infinity && passableTile(x - 1, y)) { d[idx - 1] = nd; queue[qt++] = idx - 1; }
    if (y + 1 < H && d[idx + W] === Infinity && passableTile(x, y + 1)) { d[idx + W] = nd; queue[qt++] = idx + W; }
    if (y > 0 && d[idx - W] === Infinity && passableTile(x, y - 1)) { d[idx - W] = nd; queue[qt++] = idx - W; }
  }
  return d;
}

// Waypoint a few tiles down the gradient of a distance field.
function gradientGoal(field, x, y, lookahead) {
  const W = map.width;
  let tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  for (let step = 0; step < lookahead; step++) {
    const cur = field[ty * W + tx];
    let best = cur, bx = tx, by = ty;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const nx = tx + dx, ny = ty + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= map.height) continue;
      if (dx && dy && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue; // no corner cutting
      const v = field[ny * W + nx];
      if (v < best) { best = v; bx = nx; by = ny; }
    }
    if (bx === tx && by === ty) break;
    tx = bx; ty = by;
  }
  return [tx * FP + FP / 2, ty * FP + FP / 2];
}

function drive(order, u, spec, goal, throttleFrac) {
  const want = angleTo(u.x, u.y, goal[0], goal[1]);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.round(FP * throttleFrac * (Math.abs(d) > 768 ? 0.25 : Math.abs(d) > 384 ? 0.6 : 1));
  if (u.blocked) { order.throttle = -Math.round(FP * 0.7); order.steer = FP; }
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives0 = h.objectives || [];
    fields = objectives0.map(o => distanceField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    const sp = map.spawns[side];
    spawnPt = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    memory = new Map();
  },

  tick(o) {
    tickNow = o.tick;
    for (const c of o.contacts) memory.set(c.id, { ...c, lastSeen: o.tick });
    for (const [id, m] of memory) if (o.tick - m.lastSeen > 200) memory.delete(id);

    const alive = o.units.filter(u => u.alive);
    const centreOpen = o.tick >= (rules.centreOpensAt ?? 500);

    // Shared focus target: visible, lowest hp fraction, then nearest to squad centre.
    let focus = null, focusScore = Infinity;
    const cx = alive.reduce((s, u) => s + u.x, 0) / Math.max(1, alive.length);
    const cy = alive.reduce((s, u) => s + u.y, 0) / Math.max(1, alive.length);
    for (const c of o.contacts) {
      if (c.kind === "drone") continue; // MBT guns pass under drones in s3
      const score = (c.hpFrac / FP) * 40 + dist(cx, cy, c.x, c.y) / FP;
      if (score < focusScore) { focusScore = score; focus = c; }
    }
    const droneTarget = o.contacts.find(c => c.kind === "drone") || null;

    // Objective assignment: greedy by field distance, heaviest first.
    const objIdx = objectives0.map((_, i) => i)
      .filter(i => {
        const ob = o.objectives[i];
        if (ob && ob.owner === side && ob.state === "held" && alive.length > 2) return false;
        if (!centreOpen && objectives0[i].weight >= 3) return false; // centre still locked
        return true;
      })
      .sort((a, b) => objectives0[b].weight - objectives0[a].weight);
    const assignment = new Map();
    const taken = new Set();
    for (const i of objIdx) {
      let bestU = null, bestD = Infinity;
      for (const u of alive) {
        if (taken.has(u.id)) continue;
        const d = fields[i][Math.floor(u.y / FP) * map.width + Math.floor(u.x / FP)];
        if (d < bestD) { bestD = d; bestU = u; }
      }
      if (bestU) { assignment.set(bestU.id, i); taken.add(bestU.id); }
    }
    for (const u of alive) if (!assignment.has(u.id) && objIdx.length) assignment.set(u.id, objIdx[0]);

    const units = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const target = u.kind === "scout" && droneTarget && !focus ? droneTarget : focus;
      const tDist = target ? dist(u.x, u.y, target.x, target.y) : Infinity;
      const range = spec.gun.maxRange;

      // Stuck detection: barely moved for 2s while trying -> escape manoeuvre.
      const st = stuck.get(u.id) || { x: u.x, y: u.y, since: o.tick, escapeUntil: 0 };
      if (dist(u.x, u.y, st.x, st.y) > 1.5 * FP) { st.x = u.x; st.y = u.y; st.since = o.tick; }
      else if (o.tick - st.since > 40 && o.tick > st.escapeUntil && u.blocked) st.escapeUntil = o.tick + 16;
      stuck.set(u.id, st);
      const escaping = o.tick < st.escapeUntil;

      // Dodge incoming artillery.
      const danger = (o.incoming || []).find(s => dist(u.x, u.y, s.x, s.y) < 4 * FP);
      if (escaping && o.canMove) {
        order.throttle = -FP;
        order.steer = (u.id % 2 ? FP : -FP);
      } else if (danger && o.canMove) {
        const away = angleTo(danger.x, danger.y, u.x, u.y);
        const rad = (away / FULL) * 2 * Math.PI;
        drive(order, u, spec, [u.x + Math.cos(rad) * 6 * FP, u.y + Math.sin(rad) * 6 * FP], 1);
      } else if (target && tDist <= range * 1.05 && u.kind !== "scout") {
        // Halt to shoot: zero dispersion, front armor to the enemy.
        const want = angleTo(u.x, u.y, target.x, target.y);
        const d = angDiff(u.heading, want);
        order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
        order.throttle = tDist > range * 0.72 ? Math.round(FP * 0.85) : 0;
        if (u.blocked) { order.throttle = -Math.round(FP * 0.5); }
      } else if (u.kind === "scout" && target && tDist < 20 * FP) {
        // Kite: hold 13-17 tiles, orbit sideways.
        const away = angleTo(target.x, target.y, u.x, u.y);
        const orbit = away + (u.id % 2 ? 1024 : -1024);
        const rad = ((tDist < 13 * FP ? away : orbit) / FULL) * 2 * Math.PI;
        const goal = [u.x + Math.cos(rad) * 8 * FP, u.y + Math.sin(rad) * 8 * FP];
        if (passableTile(Math.floor(goal[0] / FP), Math.floor(goal[1] / FP)) && o.canMove) drive(order, u, spec, goal, 1);
        else if (o.canMove) drive(order, u, spec, spawnPt, 0.8);
      } else if (o.canMove) {
        const i = assignment.get(u.id);
        if (i !== undefined) {
          const ob = objectives0[i];
          const dHere = fields[i][Math.floor(u.y / FP) * map.width + Math.floor(u.x / FP)];
          if (dHere > (ob.radius / FP) * 0.6) { const wp = gradientGoal(fields[i], u.x, u.y, 4);
          drive(order, u, spec, wp, 1); }
          else order.throttle = 0; // sit on the point
        } else if (focus) {
          drive(order, u, spec, [focus.x, focus.y], 1);
        } else if (objIdx.length) {
          drive(order, u, spec, gradientGoal(fields[objIdx[0]], u.x, u.y, 4), 1);
        }
      }

      // Weapons with lead.
      if (target && spec.gun.mode === "direct") {
        const shell = spec.gun.shellSpeed || FP;
        const tof = tDist / Math.max(1, shell); // ticks of flight
        const vRad = (target.heading / FULL) * 2 * Math.PI;
        const leadX = Math.round(target.x + Math.cos(vRad) * target.speed * tof);
        const leadY = Math.round(target.y + Math.sin(vRad) * target.speed * tof);
        order.aimAt = [leadX, leadY];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, leadX, leadY))) <= spec.gun.aimTolerance;
        const steady = Math.abs(u.speed) < FP * 0.02 || u.kind === "scout";
        const seen = !target.seenBy || target.seenBy.includes(u.id);
        if (seen && u.reload === 0 && aimed && tDist <= range && (steady || tDist < range * 0.65)) order.fire = true;
      }
      units.push(order);
    }
    return { units };
  },
};
