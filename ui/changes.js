// Shared by the sandboxed page and the local service. Only send modified fields.
const tables = ["collections", "stages", "resources", "edges"];
const byId = (rows) => new Map(rows.map(row => [row.id, row]));
const equal = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const keys = (a, b) => new Set([...Object.keys(a), ...Object.keys(b)]);

export function changesSince(base, next) {
  const out = {};
  for (const table of tables) {
    const before = byId(base[table]), after = byId(next[table]);
    if (after.size !== next[table].length) throw new Error("存在重复 ID，请检查导入文件");
    const add = [], remove = [], update = [];
    for (const [id, row] of after) {
      const old = before.get(id);
      if (!old) { add.push(row); continue; }
      const fields = [];
      for (const k of keys(old, row)) {
        if (!equal(old[k], row[k])) fields.push(row[k] === undefined ? [k] : [k, row[k]]);
      }
      if (fields.length) update.push({ id, fields });
    }
    for (const id of before.keys()) if (!after.has(id)) remove.push(id);
    const order = equal([...before.keys()], [...after.keys()]) ? null : [...after.keys()];
    if (order || update.length) out[table] = { add, remove, update, order };
  }
  return out;
}

export function applyChanges(base, changes) {
  const next = { ...base };
  for (const table of tables) {
    if (!changes[table]) continue;
    const { add, remove, update, order } = changes[table];
    const rows = byId(base[table]);
    for (const id of remove) if (!rows.delete(id)) throw new Error("待删除的记录不存在");
    for (const row of add) {
      if (rows.has(row.id)) throw new Error("新增记录 ID 重复");
      rows.set(row.id, row);
    }
    for (const { id, fields } of update) {
      if (!rows.has(id)) throw new Error("待修改的记录不存在");
      const row = { ...rows.get(id) };
      for (const field of fields) {
        const [k, value] = field;
        if (typeof k !== "string" || k === "id" || k === "__proto__") throw new Error("无效字段");
        if (field.length === 1) delete row[k];
        else row[k] = value;
      }
      rows.set(id, row);
    }
    if (order && (order.length !== rows.size || new Set(order).size !== rows.size ||
      order.some(id => !rows.has(id)))) throw new Error("记录顺序与实际内容不符");
    next[table] = order ? order.map(id => rows.get(id)) : [...rows.values()];
  }
  return next;
}

// A stale tab may have allocated the same numeric id as another writer.
// Remap only its new records (and their references), never an existing id.
function remapNew(base, local, latest, table) {
  const original = byId(base[table]), remote = byId(latest[table]);
  const ids = new Map();
  let max = [...local[table], ...latest[table]].reduce((n, r) => Math.max(n, r.id), 0);
  for (const row of local[table]) {
    if (original.has(row.id) || !remote.has(row.id) || equal(row, remote.get(row.id))) continue;
    ids.set(row.id, ++max);
    row.id = max;
  }
  if (table === "resources") {
    for (const edge of local.edges) {
      edge.from = ids.get(edge.from) ?? edge.from;
      edge.to = ids.get(edge.to) ?? edge.to;
    }
  } else {
    for (const r of local.resources) r.collectionId = ids.get(r.collectionId) ?? r.collectionId;
  }
  return ids;
}

// Three-way merge. A missing row vs an edited row is a conflict too.
export function rebase(base, draft, latest, prefer = "remote") {
  const local = structuredClone(draft);
  remapNew(base, local, latest, "collections");
  const remapped = remapNew(base, local, latest, "resources");
  const merged = { ...latest }, conflicts = [];
  for (const table of tables) {
    const before = byId(base[table]), mine = byId(local[table]), theirs = byId(latest[table]);
    const result = [];
    const choose = (key, prev, own, other, id) => {
      if (equal(own, prev) || equal(own, other)) return other;
      if (equal(other, prev)) return own;
      if (key === "updatedAt") return own > other ? own : other;
      conflicts.push({ table, id, key, own, other });
      return prefer === "local" ? own : other;
    };
    for (const id of new Set([...theirs.keys(), ...mine.keys()])) {
      const a = before.get(id), b = mine.get(id), c = theirs.get(id);
      if (!a || !b || !c || (table === "resources" && (a.uid !== b.uid || a.uid !== c.uid))) {
        const row = choose("", a, b, c, id);
        if (row) result.push(row);
      } else {
        const entries = [];
        for (const k of keys(b, c)) {
          const val = choose(k, a[k], b[k], c[k], id);
          if (val !== undefined) entries.push([k, val]);
        }
        result.push(Object.fromEntries(entries));
      }
    }
    // Preserve an explicit local reorder, unless both sides changed the order.
    const common = id => before.has(id) && mine.has(id) && theirs.has(id);
    const ids = map => [...map.keys()].filter(common);
    const ordered = choose("顺序", ids(before), ids(mine), ids(theirs), "排序");
    const rank = new Map(ordered.map((id, i) => [id, i]));
    const sorted = result.filter(r => rank.has(r.id)).sort((x,y) => rank.get(x.id) - rank.get(y.id));
    let index = 0;
    merged[table] = result.map(row => rank.has(row.id) ? sorted[index++] : row);
  }
  return { merged, conflicts, remapped };
}
