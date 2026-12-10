/** Shared execution functions loaded by jiti and injected into generated transforms. */
export const transformRuntimeSource = `() => {
  const ensure = (condition, message) => { if (!condition) throw new Error(message); };
  const bool = value => { ensure(typeof value === "boolean", "Condition requires booleans"); return value; };
  const key = value => {
    ensure(!["__proto__","prototype","constructor","eval","Function","require","process","globalThis","__args","__key","__result"].includes(String(value)), "unsafe property");
    return value;
  };
  const get = (value, property) => {
    if (Array.isArray(value)) ensure(Number.isInteger(property) && property >= 0 && property < value.length, "Array index not found");
    else {
      ensure(value !== null && typeof value === "object" && typeof property === "string", "Object requires string key");
      key(property);
    }
    ensure(Object.hasOwn(value, property), "Object key not found");
    return value[property];
  };
  const canonical = value => JSON.stringify(value === null || typeof value !== "object" ? value
    : Array.isArray(value) ? value.map(item => JSON.parse(canonical(item)))
    : Object.fromEntries(Object.keys(value).sort().map(property => [property, JSON.parse(canonical(value[property]))])));
  const collection = value => ensure(value !== null && typeof value === "object", "Array or table required");
  const callback = fn => ensure(typeof fn === "function", "Function required");
  const array = value => ensure(Array.isArray(value), "Array required");
  const map = (value, fn) => {
    collection(value); callback(fn);
    return Array.isArray(value) ? value.map((item,index) => fn(item,index))
      : Object.fromEntries(Object.entries(value).map(([property,item]) => [property,fn(property,item)]));
  };
  const filter = (value, fn) => {
    collection(value); callback(fn);
    return Array.isArray(value) ? value.filter((item,index) => bool(fn(item,index)))
      : Object.fromEntries(Object.entries(value).filter(([property,item]) => bool(fn(property,item))));
  };
  const unique = (value, fn) => {
    array(value); if (fn !== undefined) callback(fn);
    const seen = new Set();
    return value.filter((item,index) => {
      const encoded = canonical(fn ? fn(item,index) : item);
      if (seen.has(encoded)) return false;
      seen.add(encoded); return true;
    });
  };
  const sort = (value, fn) => {
    array(value); if (fn !== undefined) callback(fn);
    const entries = value.map((item,index) => ({item,index,key:fn ? fn(item,index) : item}));
    ensure(!entries.some(entry => !["number","string"].includes(typeof entry.key) || typeof entry.key !== typeof entries[0].key), "Sort keys must have one comparable type");
    return entries.sort((a,b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || a.index-b.index).map(entry => entry.item);
  };
  const fold = (value, fn, initial) => {
    array(value); callback(fn);
    return value.reduce((acc,item,index) => fn(acc,item,index), initial);
  };
  return Object.freeze({ bool, key, get, map, filter, unique, sort, fold });
}`;
