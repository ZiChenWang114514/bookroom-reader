import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(new URL("./src/index.ts", import.meta.url), "utf8");
for (const required of [
  '"/v1/state"', '"Authorization"', '"SHA-256"', '"Cache-Control": "no-store"',
  "MAX_DATA_BYTES", 'typeof expected !== "number"', 'return response(request, 409, { version });'
]) assert.ok(source.includes(required), required);
const config = fs.readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8");
assert.match(config, /"new_sqlite_classes": \["ReadingState"\]/);
assert.match(config, /"compatibility_date": "2025-04-01"/);
console.log("Static contract checks passed.");
