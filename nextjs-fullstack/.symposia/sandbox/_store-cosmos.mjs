// Saved data in Azure Cosmos DB (NoSQL, serverless), for #sandbox/db on apps published to Azure: the
// Node twin of _store_cosmos.py. It reads and writes the same items in the same format, so the two
// share data, and the format is the Postgres store's, so archives and exports are the same.
//
// The Firestore-shaped part (references, queries, values and their checks) is _store-postgres.mjs's,
// over one Cosmos container per app: each document is an item keyed by its collection path and id.
//
// Cosmos has no locks. A write reads the item it changes (a batch or transaction reads all the items its
// writes change in one query), and everything a write, batch or transaction changes goes to Cosmos as one
// transactional batch, each item checked against the version (etag) read;
// when another write got in first, the whole of it runs again. All of an app environment's documents
// are one logical partition (its "_env/prod" root), so any of them can be in one batch.
//
// A query sends Cosmos the filters it evaluates exactly (or a superset of them), then applies every
// filter, the order, cursors, offset and limit here, as the Postgres store does in SQL. A page of a query
// with a limit and one orderBy (the usual "newest first, 20 at a time") is sorted and cut in Cosmos, so a
// page reads about a page of documents however large the collection: see Session._page. Other orders
// read every document the filters allow (Cosmos needs an index for each combination of sort fields).
// Strings sort by code point, as in Firestore.
//
// A plain batch over Cosmos's 100 changes per transactional batch is committed in parts of 100, each all
// or nothing; a transaction cannot be split, so it stays within 100 documents.
import { appRequire, node } from "./_server.mjs";
import {
  AlreadyExists, NotFound, NotSupported, FieldValue, Timestamp, DocumentReference, CollectionReference, DocumentSnapshot,
  QuerySnapshot, Query, Transaction, WriteBatch as BaseBatch, WriteResult, apply, dateText, decode, encode, fields, isMap, merge,
  resolve, split,
} from "./_store-postgres.mjs";

export { AlreadyExists, NotFound, NotSupported, FieldValue, Timestamp, DocumentReference };

const ATTEMPTS = 10; // optimistic writes: tries before giving up when other writes keep getting in first
export const BATCH_MAX = 100; // Cosmos's limit on the operations of one transactional batch

export class Conflict extends Error {} // another write changed an item this one read: run the work again

// Cosmos ids are at most 255 characters and cannot hold '/': a hash of the document's path.
const itemId = (parent, id) => node("crypto").createHash("sha256").update(`${parent}/${id}`).digest("hex");

// The logical partition of a collection's documents: the environment root ("_env/prod") for #sandbox/db's
// collections, else the first part of the path.
export function partition(parent) {
  const parts = parent.split("/");
  return parts[0] === "_env" && parts.length > 1 ? parts.slice(0, 2).join("/") : parts[0];
}

const time = (text) => (text ? decode({ $date: text }, null) : undefined);

// The HTTP status of a Cosmos error or batch result. The SDK wraps a failed batch's error (as its cause).
const status = (value) => Number(value?.statusCode ?? value?.code) || (value?.cause ? status(value.cause) : null);

// ── Comparing stored values, as Postgres compares jsonb ─────────────────────────────────────────────
const RANK = { null: 0, string: 1, number: 2, boolean: 3, array: 4, object: 5 };
const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? "object" : typeof v);
const byteKey = (k) => Buffer.from(k);

// Compares two stored values in jsonb's order: null < string < number < boolean < array < object;
// arrays and maps by size, then their contents. Strings by code point.
function compare(a, b) {
  const ta = typeOf(a), tb = typeOf(b);
  if (ta !== tb) return RANK[ta] - RANK[tb];
  if (ta === "null") return 0;
  if (ta === "array") {
    if (a.length !== b.length) return a.length - b.length;
    for (let i = 0; i < a.length; i++) { const c = compare(a[i], b[i]); if (c) return c; }
    return 0;
  }
  if (ta === "object") {
    const keys = (o) => Object.keys(o).sort((x, y) => byteKey(x).length - byteKey(y).length || Buffer.compare(byteKey(x), byteKey(y)));
    const ka = keys(a), kb = keys(b);
    if (ka.length !== kb.length) return ka.length - kb.length;
    for (let i = 0; i < ka.length; i++) {
      const c = Buffer.compare(byteKey(ka[i]), byteKey(kb[i])) || compare(a[ka[i]], b[kb[i]]);
      if (c) return c;
    }
    return 0;
  }
  if (ta === "string") {
    const ca = [...a], cb = [...b]; // code points
    for (let i = 0; i < Math.min(ca.length, cb.length); i++) {
      const d = ca[i].codePointAt(0) - cb[i].codePointAt(0);
      if (d) return d;
    }
    return ca.length - cb.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}
const compareRows = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = compare(a[i], b[i]); if (c) return c; }
  return a.length - b.length;
};

function at(data, path) {
  let value = data;
  for (const key of path) {
    if (!isMap(value) || !Object.hasOwn(value, key)) return [false, undefined];
    value = value[key];
  }
  return [true, value];
}

function list(op, value) {
  if (!Array.isArray(value)) throw new TypeError(`'${op}' needs an array of values`);
  return value.map((v) => encode(v, null));
}

export function matches(data, fieldPath, op, value) {
  const [found, field] = at(data, split(fieldPath));
  if (!found) return false;
  if (["in", "not-in", "array-contains-any"].includes(op)) {
    const values = list(op, value), has = (v) => values.some((w) => compare(v, w) === 0);
    if (op === "in") return has(field);
    if (op === "not-in") return !has(field);
    return Array.isArray(field) && field.some(has);
  }
  const wanted = encode(value, null);
  if (op === "==") return compare(field, wanted) === 0;
  if (op === "!=") return compare(field, wanted) !== 0;
  if (op === "array-contains") return Array.isArray(field) && field.some((v) => compare(v, wanted) === 0);
  // As in Firestore, a range only matches values of the same type.
  if (typeOf(field) !== typeOf(wanted)) return false;
  const c = compare(field, wanted);
  return { "<": c < 0, "<=": c <= 0, ">": c > 0, ">=": c >= 0 }[op];
}

// ── What Cosmos is asked ────────────────────────────────────────────────────────────────────────────
const fieldSql = (path) => "c.data" + path.map((key) => `[${JSON.stringify(key)}]`).join("");
// null is left to the check here: Cosmos's comparisons with null are not Postgres's.
const scalar = (v) => ["boolean", "number", "string"].includes(typeof v);

// The WHERE clauses Cosmos can evaluate for this query, and whether together they are exactly its filters
// (then Cosmos can also order by id and page).
function pushed(query, parameters) {
  const param = (value) => { parameters.push({ name: `@p${parameters.length}`, value }); return parameters.at(-1).name; };
  const { filters, orders } = query._state;
  const where = [`c.parent = ${param(query._parent)}`];
  let exact = true;
  for (const [fieldPath, op, value] of filters) {
    const field = fieldSql(split(fieldPath));
    const encoded = ["in", "not-in", "array-contains-any"].includes(op) ? list(op, value) : encode(value, null);
    if (op === "==" && scalar(encoded)) where.push(`${field} = ${param(encoded)}`);
    else if (["<", "<=", ">", ">="].includes(op) && scalar(encoded) && typeof encoded !== "boolean")
      where.push(`${field} ${op} ${param(encoded)}`); // Cosmos leaves out values of another type, as Firestore does
    else if (["==", "<", "<=", ">", ">="].includes(op) && isMap(encoded) && Object.keys(encoded).join() === "$date") {
      where.push(`${field}["$date"] ${op === "==" ? "=" : op} ${param(encoded.$date)}`);
      exact = false; // a map that happens to hold "$date" also matches; checked here
    } else if (op === "in" && encoded.every(scalar)) where.push(`ARRAY_CONTAINS(${param(encoded)}, ${field})`);
    else if (op === "array-contains" && scalar(encoded)) where.push(`ARRAY_CONTAINS(${field}, ${param(encoded)})`);
    else if (op === "array-contains-any" && encoded.every(scalar))
      where.push(`EXISTS(SELECT VALUE v FROM v IN ${field} WHERE ARRAY_CONTAINS(${param(encoded)}, v))`);
    else { where.push(`IS_DEFINED(${field})`); exact = false; }
  }
  // As in Firestore, ordering by a field leaves out documents without it.
  for (const [fieldPath] of orders) where.push(`IS_DEFINED(${fieldSql(split(fieldPath))})`);
  return { where, exact };
}

export function arrange(query, items) {
  const { filters, orders, start, end, last, limit, offset } = query._state;
  const paths = orders.map(([fieldPath, direction]) => [split(fieldPath), direction]);
  const row = (item) => paths.map(([path]) => at(item.data, path)[1]);
  items = items.filter((i) => filters.every(([f, op, v]) => matches(i.data, f, op, v)) && paths.every(([path]) => at(i.data, path)[0]));
  for (const cursor of [start, end]) {
    if (!cursor) continue;
    const [values, exclusive, kind] = cursor;
    if (new Set(paths.map(([, d]) => d)).size > 1) throw new NotSupported("cursors need every orderBy in the same direction");
    const descending = paths.length > 0 && paths[0][1] === "desc";
    const wanted = values.slice(0, paths.length).map((v) => encode(v, null));
    const withId = values.length > paths.length; // a snapshot cursor also compares the document id
    if (withId) wanted.push(values.at(-1));
    const after = (kind === "start") !== descending;
    items = items.filter((item) => {
      const have = [...row(item).slice(0, wanted.length - withId), ...(withId ? [item.doc] : [])];
      const c = compareRows(have, wanted);
      return after ? (exclusive ? c > 0 : c >= 0) : (exclusive ? c < 0 : c <= 0);
    });
  }
  items.sort((a, b) => {
    const ra = row(a), rb = row(b);
    for (let i = 0; i < paths.length; i++) {
      const c = compare(ra[i], rb[i]);
      if (c) return (paths[i][1] === "desc") !== last ? -c : c;
    }
    // Ties by id, as in Firestore in the direction of the last orderBy.
    const c = compare(a.doc, b.doc);
    return paths.length && (paths.at(-1)[1] === "desc") !== last ? -c : c;
  });
  if (offset) items = items.slice(offset);
  if (limit != null) items = items.slice(0, limit);
  if (last) items.reverse();
  return items;
}

const SELECT = "SELECT c.id, c.doc, c.data, c.create_time, c.update_time, c._etag FROM c WHERE ";

// ── Sorting and paging in Cosmos ────────────────────────────────────────────────────────────────────
// A sort field's values fall into kinds. Cosmos orders the values of one kind as the store does (strings
// by code point, numbers, false before true, dates by their fixed-width text); the order across kinds, and
// arrays and other maps (which Cosmos does not order), are applied here. Each kind: its Cosmos condition,
// what Cosmos orders it by (null: not ordered there), and the jsonb ranks its values have (see RANK).
const KINDS = {
  null: [(f) => `IS_NULL(${f})`, null, [0, 0]],
  string: [(f) => `IS_STRING(${f})`, (f) => f, [1, 1]],
  number: [(f) => `IS_NUMBER(${f})`, (f) => f, [2, 2]],
  boolean: [(f) => `IS_BOOL(${f})`, (f) => f, [3, 3]],
  date: [(f) => `IS_STRING(${f}["$date"])`, (f) => `${f}["$date"]`, [5, 5]],
  other: [(f) => `(IS_ARRAY(${f}) OR (IS_OBJECT(${f}) AND NOT IS_STRING(${f}["$date"])))`, null, [4, 5]],
};
const SKIP = Symbol("skip"), UNPUSHABLE = Symbol("unpushable");

// The kind of a stored value. (A map holding "$date" and other keys counts as a date: the store never
// writes one, so its place in Cosmos's order is not checked.)
function kindOf(value) {
  const type = typeOf(value);
  if (type === "object") return typeof value.$date === "string" ? "date" : "other";
  return type === "array" ? "other" : type;
}

// The kinds the order field can hold, given the filters on that field.
function kindsOf(query, path) {
  let kinds = new Set(Object.keys(KINDS));
  const keep = (allowed) => { kinds = new Set([...kinds].filter((k) => allowed.includes(k))); };
  for (const [fieldPath, op, value] of query._state.filters) {
    if (JSON.stringify(split(fieldPath)) !== JSON.stringify(path)) continue;
    if (op === "==") keep([kindOf(encode(value, null))]);
    else if (op === "in") keep(list(op, value).map(kindOf));
    else if (["<", "<=", ">", ">="].includes(op)) { // a range matches values of the same jsonb type
      const type = typeOf(encode(value, null));
      keep({ object: ["date", "other"], array: ["other"] }[type] ?? [type]);
    } else if (["array-contains", "array-contains-any"].includes(op)) keep(["other"]);
  }
  return Object.keys(KINDS).filter((k) => kinds.has(k));
}

// What a cursor leaves of one kind, as arrange applies it: SKIP (nothing), null (all), a Cosmos
// condition, or UNPUSHABLE (Cosmos cannot tell).
function bound(kind, expression, [values, exclusive, which], descending, param) {
  if (!values.length) return UNPUSHABLE;
  const wanted = encode(values[0], null);
  const withId = values.length > 1; // a snapshot cursor also compares the document id
  const after = (which === "start") !== descending;
  if (kindOf(wanted) === kind && kind !== "other") {
    const op = (after ? ">" : "<") + (exclusive ? "" : "=");
    if (kind === "null") return withId ? `c.doc ${op} ${param(values.at(-1))}` : exclusive ? SKIP : null; // only the id can tell
    const value = param(kind === "date" ? wanted.$date : wanted);
    if (!withId) return `${expression} ${op} ${value}`;
    const strict = after ? ">" : "<";
    return `(${expression} ${strict} ${value} OR (${expression} = ${value} AND c.doc ${op} ${param(values.at(-1))}))`;
  }
  const [low, high] = KINDS[kind][2], rank = RANK[typeOf(wanted)];
  if (high < rank) return after ? SKIP : null; // the whole kind sorts before the cursor
  if (low > rank) return after ? null : SKIP;
  return kind === "other" ? null : UNPUSHABLE; // "other" is read whole and checked here
}

// ── The database ────────────────────────────────────────────────────────────────────────────────────
// One write's (or transaction's) reads and the changes it will commit.
export class Session {
  constructor(client) {
    this.client = client;
    this._read = new Map(); // item id -> the stored item, or null, as first read
    this._changes = new Map(); // item id -> [partition, the new item or null to delete]
  }

  async _load(ref) {
    const key = itemId(ref._parent, ref.id);
    if (this._changes.has(key)) return [key, this._changes.get(key)[1]];
    if (!this._read.has(key)) this._read.set(key, await this.client._readItem(key, partition(ref._parent)));
    return [key, this._read.get(key)];
  }

  // Reads the documents writes will change in one query per environment, rather than one read each.
  async _prefetch(refs) {
    const wanted = new Map();
    for (const ref of refs) {
      const key = itemId(ref._parent, ref.id);
      if (this._read.has(key) || this._changes.has(key)) continue;
      const pk = partition(ref._parent);
      if (!wanted.has(pk)) wanted.set(pk, new Set());
      wanted.get(pk).add(key);
    }
    for (const [pk, keys] of wanted) {
      const ids = [...keys].sort();
      const items = await this.client._queryItems(`${SELECT}ARRAY_CONTAINS(@ids, c.id)`, [{ name: "@ids", value: ids }], pk);
      const found = new Map(items.map((item) => [item.id, item]));
      for (const key of ids) this._read.set(key, found.get(key) ?? null);
    }
  }

  async read(ref) {
    const [, item] = await this._load(ref);
    return new DocumentSnapshot(ref, item ? item.data : null, time(item?.create_time), time(item?.update_time));
  }

  async _write(ref, data, now) {
    const [key, current] = await this._load(ref);
    const pk = partition(ref._parent);
    this._changes.set(key, [pk, { id: key, pk, parent: ref._parent, doc: ref.id, data: encode(data, now),
      create_time: current ? current.create_time : dateText(now), update_time: dateText(now) }]);
    return new WriteResult(now);
  }

  async set(ref, data, mergeFields = false) {
    const now = Timestamp.now();
    if (!mergeFields) return this._write(ref, resolve(fields(data), now), now);
    const [, current] = await this._load(ref);
    const decoded = current ? decode(current.data, this.client) : {};
    merge(decoded, fields(data), now);
    return this._write(ref, decoded, now);
  }

  async create(ref, data) {
    const now = Timestamp.now();
    const [, current] = await this._load(ref);
    if (current) throw new AlreadyExists(`Document already exists: ${ref.path}`);
    return this._write(ref, resolve(fields(data), now), now);
  }

  async update(ref, updates) {
    const now = Timestamp.now();
    const [, current] = await this._load(ref);
    if (!current) throw new NotFound(`No document to update: ${ref.path}`);
    const decoded = decode(current.data, this.client);
    for (const [fieldPath, value] of Object.entries(fields(updates))) apply(decoded, split(fieldPath), value, now);
    return this._write(ref, decoded, now);
  }

  async delete(ref) {
    const [key] = await this._load(ref);
    this._changes.set(key, [partition(ref._parent), null]);
    return new WriteResult(Timestamp.now());
  }

  async query(query) {
    let items = await this._page(query);
    if (!items) {
      const parameters = [];
      const { where, exact } = pushed(query, parameters);
      const { orders, start, end, last, limit, offset } = query._state;
      let sql = SELECT + where.join(" AND ");
      const paged = exact && !orders.length && !start && !end && !last;
      if (paged) {
        sql += " ORDER BY c.doc";
        if (limit != null || offset) sql += ` OFFSET ${Math.trunc(offset || 0)} LIMIT ${Math.trunc(limit ?? 2 ** 31 - 1)}`;
      }
      items = await this.client._queryItems(sql, parameters, partition(query._parent));
      if (!paged) items = arrange(query, items);
    }
    for (const item of items) if (!this._read.has(item.id)) this._read.set(item.id, item); // a write to it is checked against this version
    return items.map((item) => new DocumentSnapshot(new DocumentReference(this.client, query._parent, item.doc), item.data,
      time(item.create_time), time(item.update_time)));
  }

  // A page of a query with a limit and one orderBy, sorted and cut in Cosmos; null when Cosmos cannot
  // (then every document the filters allow is read and arranged here).
  //
  // For each kind of value the order field holds, Cosmos returns the first n documents in the query's
  // order (n: offset + limit) and the cursors' bounds, and one more; when that one ties with the n-th, also
  // the first n documents with the tied value by id (Cosmos does not order ties: ordering by two fields
  // needs an index for them). The page is among these candidates: arrange applies the order across kinds,
  // ties, cursors, offset and limit. Filters Cosmos only narrows (see pushed) are checked on the
  // candidates: when one fails, a candidate the page needed may be missing, so the query is read whole.
  async _page(query) {
    const { filters, orders, start, end, last, limit, offset } = query._state;
    if (limit == null || orders.length !== 1) return null;
    const n = Math.trunc(offset || 0) + Math.trunc(limit);
    if (n <= 0) return [];
    const [fieldPath, direction] = orders[0];
    const path = split(fieldPath), field = fieldSql(path);
    const declared = direction === "desc", descending = declared !== Boolean(last);
    const ties = descending ? "DESC" : "ASC"; // arrange orders ties by id in the query's direction
    const plans = [];
    for (const kind of kindsOf(query, path)) {
      const [condition, order] = KINDS[kind];
      const expression = order ? order(field) : null;
      const parameters = [];
      const { where } = pushed(query, parameters);
      const param = (value) => { parameters.push({ name: `@p${parameters.length}`, value }); return parameters.at(-1).name; };
      where.push(condition(field));
      let skip = false;
      for (const cursor of [start, end]) {
        const limitBy = cursor ? bound(kind, expression, cursor, declared, param) : null;
        if (limitBy === UNPUSHABLE) return null;
        skip ||= limitBy === SKIP;
        if (typeof limitBy === "string") where.push(limitBy);
      }
      if (!skip) plans.push({ kind, expression, where, parameters });
    }
    const pk = partition(query._parent);
    const value = (item, kind) => { const found = at(item.data, path)[1]; return kind === "date" ? found.$date : found; };
    const fetch = async ({ kind, expression, where, parameters }) => {
      const sql = SELECT + where.join(" AND ");
      if (kind === "other") return this.client._queryItems(sql, parameters, pk); // not ordered in Cosmos: all of it
      if (!expression) return this.client._queryItems(`${sql} ORDER BY c.doc ${ties} OFFSET 0 LIMIT ${n}`, parameters, pk); // null: in id order
      let got = await this.client._queryItems(`${sql} ORDER BY ${expression} ${descending ? "DESC" : "ASC"} OFFSET 0 LIMIT ${n + 1}`, parameters, pk);
      if (got.length > n && compare(value(got[n], kind), value(got[n - 1], kind)) === 0) {
        const tied = [...parameters, { name: `@p${parameters.length}`, value: value(got[n - 1], kind) }];
        got = got.concat(await this.client._queryItems(
          `${sql} AND ${expression} = ${tied.at(-1).name} ORDER BY c.doc ${ties} OFFSET 0 LIMIT ${n}`, tied, pk));
      }
      return got;
    };
    const candidates = new Map();
    for (const got of await Promise.all(plans.map(fetch))) for (const item of got) if (!candidates.has(item.id)) candidates.set(item.id, item);
    const items = [...candidates.values()];
    if (!items.every((i) => filters.every(([f, op, v]) => matches(i.data, f, op, v)))) return null;
    return arrange(query, items);
  }

  async commit() {
    const operations = [], partitions = new Set();
    for (const [key, [pk, item]] of this._changes) {
      const base = this._read.get(key);
      if (!item) {
        if (!base) continue;
        operations.push({ operationType: "Delete", id: key, ifMatch: base._etag });
      } else if (!base) operations.push({ operationType: "Create", resourceBody: item });
      else operations.push({ operationType: "Replace", id: key, resourceBody: item, ifMatch: base._etag });
      partitions.add(pk);
    }
    if (!operations.length) return;
    if (partitions.size > 1) throw new NotSupported("a batch or transaction changes documents of one environment only");
    if (operations.length > BATCH_MAX) throw new NotSupported(`a transaction changes at most ${BATCH_MAX} documents here: split it, or use a batch`);
    await this.client._batch(operations, [...partitions][0]);
  }
}

// Like Firestore's batch. Up to 100 writes commit all or nothing; a larger batch commits in parts of 100
// writes, each all or nothing, in order (Cosmos's transactional batches hold 100 operations): when one part
// fails, the parts before it stay written.
// The documents writes change, learnt by running them against a stand-in for a session.
function touched(writes) {
  const refs = [];
  const note = (ref) => { refs.push(ref); };
  const recorder = { set: note, create: note, update: note, delete: note };
  for (const write of writes) write(recorder);
  return refs;
}

class WriteBatch extends BaseBatch {
  async commit() {
    const writes = this._writes;
    this._writes = [];
    const results = [];
    for (let i = 0; i < writes.length; i += BATCH_MAX) {
      const part = writes.slice(i, i + BATCH_MAX);
      const refs = touched(part);
      results.push(...await this._client._atomic(async (db) => {
        await db._prefetch(refs);
        const done = [];
        for (const write of part) done.push(await write(db));
        return done;
      }));
    }
    return results;
  }
}

// The app's own Cosmos container, signed in as the app's managed identity.
export class Client {
  constructor({ endpoint, database, container, containerClient } = {}) {
    this._endpoint = endpoint; this._database = database; this._name = container; this._container = containerClient ?? null;
  }

  _containerClient() {
    if (!this._container) {
      const { CosmosClient } = appRequire("@azure/cosmos");
      const { ManagedIdentityCredential } = appRequire("@azure/identity");
      const cosmos = new CosmosClient({ endpoint: this._endpoint,
        aadCredentials: new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID || undefined }) });
      this._container = cosmos.database(this._database).container(this._name);
    }
    return this._container;
  }

  async _readItem(key, pk) {
    try {
      const response = await this._containerClient().item(key, pk).read();
      return response.resource ?? null;
    } catch (error) {
      if (status(error) === 404) return null;
      throw error;
    }
  }

  async _queryItems(query, parameters, pk) {
    return (await this._containerClient().items.query({ query, parameters }, { partitionKey: pk }).fetchAll()).resources;
  }

  async _batch(operations, pk) {
    let response;
    try {
      response = await this._containerClient().items.batch(operations, pk);
    } catch (error) {
      // 409 created meanwhile, 412 changed meanwhile, 404 deleted meanwhile
      if ([404, 409, 412].includes(status(error))) throw new Conflict();
      throw error;
    }
    const failed = (response?.result ?? []).find((r) => status(r) >= 400 && status(r) !== 424);
    if (failed) {
      if ([404, 409, 412].includes(status(failed))) throw new Conflict();
      throw new Error(`Cosmos refused the write (status ${status(failed)})`);
    }
  }

  _session() { return new Session(this); } // _store-dynamodb.mjs has its own

  async _atomic(work) {
    for (let attempt = 1; ; attempt++) {
      const session = this._session();
      try {
        const result = await work(session);
        await session.commit();
        return result;
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
        if (attempt >= ATTEMPTS) throw new Error("other writes kept changing the same documents: try again");
        await new Promise((resolve) => setTimeout(resolve, (10 + Math.random() * 40) * attempt));
      }
    }
  }

  collection(path) { return new CollectionReference(this, path); }
  doc(path) {
    const at = String(path).lastIndexOf("/");
    return new DocumentReference(this, path.slice(0, at), path.slice(at + 1));
  }
  batch() { return new WriteBatch(this); }

  // A count Cosmos can make without returning the documents, or null.
  async _count(query) {
    const { start, end, limit, offset } = query._state;
    if (start || end) return null;
    const parameters = [];
    const { where, exact } = pushed(query, parameters);
    if (!exact) return null;
    const [total] = await this._queryItems(`SELECT VALUE COUNT(1) FROM c WHERE ${where.join(" AND ")}`, parameters, partition(query._parent));
    const left = Math.max(0, total - Math.trunc(offset || 0));
    return limit == null ? left : Math.min(left, Math.trunc(limit));
  }

  // Like Firestore's runTransaction: runs fn(transaction), then applies its writes together, running it
  // again when another write changed what it read.
  runTransaction(fn) {
    return this._atomic(async (db) => {
      const transaction = new Transaction(db);
      const result = await fn(transaction);
      await db._prefetch(touched(transaction._writes));
      for (const write of transaction._writes) await write(db);
      return result;
    });
  }

  collectionGroup() { throw new NotSupported("collectionGroup queries are not supported; query each collection"); }
  async close() {}
}

export function client() {
  const { SYMPOSIA_COSMOS_ENDPOINT: endpoint, SYMPOSIA_COSMOS_DATABASE: database, SYMPOSIA_COSMOS_CONTAINER: container } = process.env;
  if (!endpoint || !database || !container) throw new Error("this app's database is not configured (SYMPOSIA_COSMOS_* unset)");
  return new Client({ endpoint, database, container });
}

export { QuerySnapshot, Query };
