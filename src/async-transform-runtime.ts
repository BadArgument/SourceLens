/** Async operations report measured work and periodically yield to terminal rendering. */
export const asyncTransformRuntimeSource = `(onProgress = () => {}, yieldControl) => {
  let completed = 0, total = 0;
  const report = () => onProgress({ completed, total });
  const step = async () => { completed++; report(); if (completed % 128 === 0) await yieldControl(); };
  const ensure = (condition, message) => { if (!condition) throw new Error(message); };
  const bool = value => { ensure(typeof value === "boolean", "Condition requires booleans"); return value; };
  const key = value => { ensure(!["__proto__","prototype","constructor","eval","Function","require","process","globalThis","__args","__key","__result"].includes(String(value)), "unsafe property"); return value; };
  const get = (value, property) => {
    if (Array.isArray(value)) ensure(Number.isInteger(property) && property >= 0 && property < value.length, "Array index not found");
    else { ensure(value !== null && typeof value === "object" && typeof property === "string", "Object requires string key"); key(property); }
    ensure(Object.hasOwn(value, property), "Object key not found"); return value[property];
  };
  const canonical = value => JSON.stringify(value === null || typeof value !== "object" ? value
    : Array.isArray(value) ? value.map(item => JSON.parse(canonical(item)))
    : Object.fromEntries(Object.keys(value).sort().map(property => [property, JSON.parse(canonical(value[property]))])));
  const field = async build => { total++; report(); const value = await build(); await step(); return value; };
  const operation = fn => async (value, ...args) => {
    total += (value !== null && typeof value === "object" ? Object.keys(value).length : 0) + 1; report();
    const result = await fn(value, ...args); await step(); return result;
  };
  const callback = fn => ensure(typeof fn === "function", "Function required");
  const array = value => ensure(Array.isArray(value), "Array required");
  const transform = filter => async (value, fn) => {
    ensure(value !== null && typeof value === "object", "Array or table required"); callback(fn);
    const result = [];
    const entries = Array.isArray(value) ? value.map((item,index) => [index,item]) : Object.entries(value);
    for (const [property,item] of entries) {
      const output = await (Array.isArray(value) ? fn(item,property) : fn(property,item)); await step();
      if (filter ? bool(output) : true) result.push(Array.isArray(value) ? (filter ? item : output) : [property,filter ? item : output]);
    }
    return Array.isArray(value) ? result : Object.fromEntries(result);
  };
  const unique = async (value, fn) => {
    array(value); if (fn !== undefined) callback(fn);
    const seen = new Set(), result = [];
    for (let index = 0; index < value.length; index++) {
      const item = value[index], encoded = canonical(fn ? await fn(item,index) : item); await step();
      if (!seen.has(encoded)) { seen.add(encoded); result.push(item); }
    }
    return result;
  };
  const sort = async (value, fn) => {
    array(value); if (fn !== undefined) callback(fn);
    const entries = [];
    for (let index = 0; index < value.length; index++) {
      const item = value[index], key = fn ? await fn(item,index) : item;
      ensure(["number","string"].includes(typeof key) && (!entries.length || typeof key === typeof entries[0].key), "Sort keys must have one comparable type");
      entries.push({item,index,key}); await step();
    }
    return entries.sort((a,b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || a.index-b.index).map(entry => entry.item);
  };
  const fold = async (value, fn, initial) => {
    array(value); callback(fn); let result = initial;
    for (let index = 0; index < value.length; index++) { result = await fn(result,value[index],index); await step(); }
    return result;
  };
  return Object.freeze({ field, bool, key, get, map: operation(transform(false)), filter: operation(transform(true)), unique: operation(unique), sort: operation(sort), fold: operation(fold) });
}`;
