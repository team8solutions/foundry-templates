// Saved data in Amazon DynamoDB, for #sandbox/db on apps published to AWS: the Node twin of
// _store_dynamodb.py. It reads and writes the same items in the same format, so the two share data.
//
// _store-cosmos.mjs over another database: its optimistic writes, order, cursors and parts of batches. Each app
// has a table of its own, which only its role may use: an item per document, keyed by its collection's path and
// its id, with the fields as one JSON text (DynamoDB's own numbers would not come back as they were).
//
// DynamoDB has no locks either. A write reads the item it changes, and everything a write, batch or transaction
// changes is written in one DynamoDB transaction, each item checked against the version read; when another write
// got in first, the whole of it runs again. A document is at most 400 KB, and one transaction 100 documents and
// 4 MB.
//
// shortcut: a query reads its whole collection (DynamoDB charges for every item a filter looks at, so filtering
// there saves nothing), except an unordered one with a limit, which stops when it has enough. Slow and costly past
// about 10,000 documents in a collection: add an index per ordered field then.
import { appRequire, node } from "./_server.mjs";
import * as cosmos from "./_store-cosmos.mjs";

const FIELDS = ["parent", "doc", "data", "create_time", "update_time", "version"];
const LOST = ["ConditionalCheckFailed", "ConditionalCheckFailedException", "TransactionConflict", "TransactionConflictException"];

const keys = ([parent, doc]) => ({ parent: { S: parent }, doc: { S: doc } });
const idOf = (parent, doc) => JSON.stringify([parent, doc]);

// A stored item in the form _store-cosmos.mjs works on.
function itemOf(stored) {
  const item = Object.fromEntries(FIELDS.map((name) => [name, stored[name].S]));
  return { ...item, id: idOf(item.parent, item.doc), data: JSON.parse(item.data) };
}

class Session extends cosmos.Session {
  async _load(ref) {
    const key = idOf(ref._parent, ref.id);
    if (this._changes.has(key)) return [key, this._changes.get(key)[1]];
    if (!this._read.has(key)) {
      const { Item } = await this.client._call("GetItem", { Key: keys([ref._parent, ref.id]), ConsistentRead: true });
      this._read.set(key, Item ? itemOf(Item) : null);
    }
    return [key, this._read.get(key)];
  }

  // Reads the documents writes will change together, rather than one read each.
  async _prefetch(refs) {
    const wanted = [...new Set(refs.map((ref) => idOf(ref._parent, ref.id)))]
      .filter((key) => !this._read.has(key) && !this._changes.has(key));
    for (const key of wanted) this._read.set(key, null);
    for (const item of (await this.client._readItems(wanted.map((key) => keys(JSON.parse(key))))).map(itemOf)) this._read.set(item.id, item);
  }

  // The items of a query, in its order.
  async _page(query) {
    const { filters, orders, start, end, last, limit, offset } = query._state;
    const first = limit != null && !orders.length && !start && !end && !last;
    const items = [];
    for await (const page of this.client._pages(query._parent)) {
      for (const item of page.map(itemOf)) if (filters.every(([f, op, v]) => cosmos.matches(item.data, f, op, v))) items.push(item);
      if (first && items.length >= Math.trunc(offset || 0) + Math.trunc(limit)) break;
    }
    return cosmos.arrange(query, items);
  }

  async commit() {
    const operations = [];
    for (const [key, [, item]] of this._changes) {
      const base = this._read.get(key);
      if (!item && !base) continue;
      const check = base
        ? { ConditionExpression: "version = :version", ExpressionAttributeValues: { ":version": { S: base.version } } }
        : { ConditionExpression: "attribute_not_exists(parent)" };
      if (!item) operations.push(["Delete", { Key: keys(JSON.parse(key)), ...check }]);
      else {
        const stored = { ...item, data: JSON.stringify(item.data), version: node("crypto").randomUUID() };
        operations.push(["Put", { Item: Object.fromEntries(FIELDS.map((name) => [name, { S: stored[name] }])), ...check }]);
      }
    }
    if (operations.length > cosmos.BATCH_MAX)
      throw new cosmos.NotSupported(`a transaction changes at most ${cosmos.BATCH_MAX} documents here: split it, or use a batch`);
    if (operations.length) await this.client._write(operations);
  }
}

// The app's own DynamoDB table, signed in as the app's role.
export class Client extends cosmos.Client {
  constructor({ table, region, dynamodb } = {}) {
    super();
    this._table = table; this._region = region; this._dynamodb = dynamodb ?? null;
  }

  _session() { return new Session(this); }

  async _request(name, input) {
    const sdk = appRequire("@aws-sdk/client-dynamodb");
    this._dynamodb ??= new sdk.DynamoDBClient({ region: this._region });
    try {
      return await this._dynamodb.send(new sdk[`${name}Command`](input));
    } catch (error) {
      if (LOST.includes(error?.name) || error?.CancellationReasons?.some((reason) => LOST.includes(reason.Code))) throw new cosmos.Conflict();
      if (error?.name === "AccessDeniedException") error.code = 403; // what a first publish waits for (access-check.mjs)
      throw error;
    }
  }

  _call(name, input) { return this._request(name, { TableName: this._table, ...input }); }

  async *_pages(parent) {
    let ExclusiveStartKey;
    do {
      const page = await this._call("Query", { KeyConditionExpression: "parent = :parent",
        ExpressionAttributeValues: { ":parent": { S: parent } }, ConsistentRead: true, ExclusiveStartKey });
      yield page.Items;
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  }

  async _readItems(wanted) {
    const items = [];
    while (wanted.length) {
      const { Responses, UnprocessedKeys } = await this._request("BatchGetItem",
        { RequestItems: { [this._table]: { Keys: wanted.slice(0, 100), ConsistentRead: true } } });
      items.push(...(Responses?.[this._table] ?? []));
      wanted = [...(UnprocessedKeys?.[this._table]?.Keys ?? []), ...wanted.slice(100)];
    }
    return items;
  }

  async _write(operations) {
    if (operations.length === 1) await this._call(`${operations[0][0]}Item`, operations[0][1]); // half the price of a transaction
    else await this._request("TransactWriteItems", { TransactItems: operations.map(([kind, input]) => ({ [kind]: { TableName: this._table, ...input } })) });
  }

  async _count() { return null; } // counted from the documents
}

export function client() {
  const { SYMPOSIA_DYNAMODB_TABLE: table, SYMPOSIA_AWS_REGION: region } = process.env;
  if (!table) throw new Error("this app's database is not configured (SYMPOSIA_DYNAMODB_TABLE unset)");
  return new Client({ table, region });
}
