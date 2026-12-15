"use strict";
// Unit tests for sanitize-tool-schema.cjs — no dependencies, no network.
//
//   node vps_oracle/compose/ccr/sanitize-tool-schema.test.cjs
//
// Two properties matter most here. First, scope: this middleware sits in
// front of every provider request, so it must rewrite `pattern` values on
// tool definitions and *nothing else* — a `\0` in message text or in a tool
// description must survive untouched. Second, reassembly: the gateway hands
// it an AsyncGenerator of chunks, and the result must be identical whatever
// the chunk boundaries are, including a multi-byte UTF-8 character split
// across two chunks.

const assert = require("node:assert");

// Capture stdout first: a --require script that prints to stdout corrupts
// ccr's nginx token generation (see the compat-lessons doc).
let stdout = "";
const realStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (c, ...a) => {
  stdout += String(c);
  return true;
};

// Stub fetch before requiring, so the module's auto-install wraps the stub
// rather than the real network stack.
let lastInit = null;
globalThis.fetch = (input, init) => {
  lastInit = init;
  return Promise.resolve({ ok: true });
};

process.env.CCR_PARAM_FILTERS = JSON.stringify({
  "*|subq-savant-1.4-free": ["temperature"],
  "api.other.test|other-model": ["top_p", "temperature"],
});

const M = require("./sanitize-tool-schema.cjs");
process.stdout.write = realStdoutWrite;

const drain = async (iterable) => {
  const out = [];
  for await (const chunk of iterable) out.push(Buffer.from(chunk));
  return Buffer.concat(out).toString("utf8");
};

// A body shaped like a real one, and deliberately carrying non-ASCII text so
// a UTF-8 character lands on odd boundaries.
function syntheticBody() {
  const filler = "測試中文字元 — em-dash and 日本語、한국어。".repeat(400);
  return JSON.stringify({
    model: "deepseek-flash",
    system: "a prompt mentioning a literal \\0 which must survive",
    messages: [{ role: "user", content: [{ type: "text", text: filler + " code: char c = '\\0';" }] }],
    tools: [
      {
        name: "Other",
        description: "a description containing \\0 which must survive",
        input_schema: {
          type: "object",
          properties: {
            collection: { type: "string", pattern: "^(?!\\.\\.?(?:\\/|$))[A-Za-z0-9_\\-.~:@+]{1,200}$" },
            contract: { type: "string", pattern: "^(0|[1-9]\\d{0,3})\\.(0|[1-9]\\d{0,5})$" },
          },
        },
      },
      {
        name: "Artifact",
        input_schema: {
          type: "object",
          properties: {
            file_paths: {
              description: "the offending field",
              type: "array",
              minItems: 1,
              maxItems: 25,
              items: { type: "string", minLength: 1, maxLength: 1024, pattern: "^[^\\0]*$" },
            },
            octal_looking: { type: "string", pattern: "^[^\\012]*$" },
          },
        },
      },
    ],
  });
}

(async () => {
  // 1. the escape is rewritten on a tool pattern, and nowhere else
  const one = JSON.stringify({
    tools: [{ name: "T", input_schema: { properties: { p: { pattern: "^[^\\0]*$" } } } }],
  });
  assert.strictEqual(
    M.rewriteJsonText(one),
    JSON.stringify({ tools: [{ name: "T", input_schema: { properties: { p: { pattern: "^[^\\u0000]*$" } } } }] })
  );
  console.log("✓ 1  tool pattern 的 \\0 被改寫成 \\u0000（語義相同）");

  // 2. octal escapes and other backslash escapes are left alone
  const others = JSON.stringify({
    tools: [{ input_schema: { properties: {
      a: { pattern: "^[^\\012]*$" },
      b: { pattern: "^\\d+\\.\\d+$" },
    } } }],
  });
  assert.strictEqual(M.rewriteJsonText(others), null);
  console.log("✓ 2  \\012（八進位）同 \\d \\. 等轉義原封不動");

  // 3. scope: \\0 outside a tool pattern must survive, even inside a tool's
  //    own description
  const prose = JSON.stringify({
    system: "literal \\0 here",
    messages: [{ role: "user", content: "code: '\\0'" }],
    tools: [{ name: "T", description: "describes \\0", input_schema: { properties: { p: { description: "\\0" } } } }],
  });
  assert.strictEqual(M.rewriteJsonText(prose), null, "prose must not be rewritten");
  console.log("✓ 3  對話內容、system prompt、tool description 裡的 \\0 一律唔碰");

  // 4. OpenAI-shaped tool definitions are handled too
  const openai = JSON.stringify({
    tools: [{ type: "function", function: { name: "T", parameters: { properties: { p: { pattern: "^[^\\0]*$" } } } } }],
  });
  const fixedOpenai = M.rewriteJsonText(openai);
  assert.ok(fixedOpenai && JSON.parse(fixedOpenai).tools[0].function.parameters.properties.p.pattern === "^[^\\u0000]*$");
  console.log("✓ 4  OpenAI 形狀（tools[].function.parameters）一樣處理");

  // 5. streamed reassembly equals whole-body rewrite, for every chunk size
  const body = syntheticBody();
  const expected = M.rewriteJsonText(body);
  assert.ok(expected !== null, "synthetic body must contain a rewrite target");
  assert.ok(!expected.includes("must survive") === false, "sanity: prose retained");
  assert.ok(expected.includes("a prompt mentioning a literal \\\\0"), "system prompt text preserved verbatim");
  assert.ok(expected.includes("code: char c = '\\\\0';"), "message text preserved verbatim");
  const bytes = Buffer.from(body, "utf8");
  for (const size of [1, 2, 3, 5, 8, 64, 4096, 65536]) {
    const chunks = [];
    for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
    const got = await drain(M.rewriteStream(chunks, "test"));
    assert.strictEqual(got, expected, `chunk size ${size} must reassemble to the whole-body rewrite`);
  }
  console.log("✓ 5  串流重組：1 byte ~ 64KB 切塊結果全部一致，且 CJK 內容零損傷");

  // 6. binary content types are never touched
  const stream = { async *[Symbol.asyncIterator]() { yield Buffer.from("\\\\0"); } };
  assert.strictEqual(M.rewriteBody(stream, { "content-type": "image/png" }, "test"), stream);
  assert.strictEqual(M.rewriteBody(stream, { "content-type": "multipart/form-data; boundary=x" }, "test"), stream);
  console.log("✓ 6  binary content-type 完全唔碰");

  // 7. over the size cap: forwarded untouched rather than buffered
  process.env.CCR_SCHEMA_SANITIZE_MAX_BYTES = "1024";
  const big = await drain(M.rewriteStream([Buffer.from(body, "utf8")], "test"));
  assert.strictEqual(big, body, "over-cap bodies must be forwarded verbatim");
  delete process.env.CCR_SCHEMA_SANITIZE_MAX_BYTES;
  console.log("✓ 7  超出 size cap 的 body 原樣轉發（唔會無上限緩衝）");

  // 8. non-UTF-8 bytes and unknown chunk types do not throw, and an unknown
  //    chunk is passed through as the same object, in its original position
  await drain(M.rewriteStream([Buffer.from([0xff, 0xfe, 0x5c, 0x5c, 0x30]), "tail"], "test"));
  const weird = { toString: () => "nope" };
  const passthrough = [];
  for await (const c of M.rewriteStream([weird, Buffer.from("{}")], "test")) passthrough.push(c);
  assert.strictEqual(passthrough[0], weird, "unknown chunk must pass through unchanged");
  assert.strictEqual(passthrough.length, 2);
  console.log("✓ 8  非 UTF-8 位元組、未知 chunk 型別唔會拋錯，且原樣保留、次序不變");

  // 9. the fetch wrapper rewrites a dirty body and leaves a clean one alone
  const dirty = '{"tools":[{"input_schema":{"properties":{"p":{"pattern":"^[^\\\\0]*$"}}}}]}';
  const clean = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
  await globalThis.fetch("http://example.test/v1/messages", { body: dirty });
  assert.strictEqual(lastInit.body, '{"tools":[{"input_schema":{"properties":{"p":{"pattern":"^[^\\\\u0000]*$"}}}}]}');
  const untouched = { body: clean };
  await globalThis.fetch("http://example.test/v1/messages", untouched);
  assert.strictEqual(lastInit, untouched, "a request that needs no rewrite must be forwarded as the same object");
  console.log("✓ 9  fetch wrapper：要改嘅改、唔使改嘅原物件通過");

  // 10. per-model parameter filter: exact model only, top-level only
  const subq = JSON.stringify({
    model: "subq-savant-1.4-free",
    temperature: 0.7,
    top_p: 0.9,
    max_tokens: 128,
    messages: [{ role: "user", content: "keep me", nested: { temperature: "keep" } }],
  });
  const subqFixed = M.rewriteJsonText(subq, { origin: "https://opencode.ai/zen/go/v1/chat/completions" });
  assert.ok(subqFixed !== null, "subq model temperature must be removed");
  const subqDoc = JSON.parse(subqFixed);
  assert.strictEqual("temperature" in subqDoc, false);
  assert.strictEqual(subqDoc.top_p, 0.9, "parameters not listed in the rule stay untouched");
  assert.strictEqual(subqDoc.messages[0].content, "keep me");
  assert.strictEqual(subqDoc.messages[0].nested.temperature, "keep", "only top-level fields are removed");
  assert.strictEqual(
    M.rewriteJsonText(JSON.stringify({ model: "subq-savant-1.4-free-2", temperature: 0.7 }),
      { origin: "https://opencode.ai/v1" }),
    null,
    "model matching is exact (not a prefix match)"
  );
  assert.strictEqual(
    M.rewriteJsonText(JSON.stringify({ model: "other-model", temperature: 0.7 }),
      { origin: "https://unrelated.test/v1" }),
    null,
    "a model with no matching rule stays untouched"
  );
  console.log("✓ 10 參數過濾：只針對指定 model，只刪 top-level listed 欄位，其他 model 不變");

  // 11. host scoping and globs separate providers that share a model id
  const scoped = JSON.stringify({ model: "other-model", temperature: 0.5, top_p: 0.9 });
  const scopedFixed = M.rewriteJsonText(scoped, { origin: "https://api.other.test/v1/chat/completions" });
  assert.ok(scopedFixed !== null);
  assert.strictEqual(JSON.parse(scopedFixed).temperature, undefined);
  assert.strictEqual(JSON.parse(scopedFixed).top_p, undefined);
  const globRules = M.parseParamFilterRules(JSON.stringify({
    "*.example.test|glm-4.6*": ["temperature"],
    "*|bad-model": ["model", "temperature"],
  }));
  assert.ok(M.globMatches("*.example.test", "api.example.test", true));
  const badRule = globRules.find((r) => r.key === "*|bad-model");
  assert.ok(badRule, "the rule keeps its non-protected parameters");
  assert.deepStrictEqual(badRule.params, ["temperature"], "protected parameters are rejected");
  const gd = { model: "glm-4.6-air", temperature: 1 };
  assert.strictEqual(M.stripParamsForModel(gd, "api.example.test", globRules), 1);
  assert.strictEqual(gd.temperature, undefined);
  assert.strictEqual(M.stripParamsForModel({ model: "glm-4.6-air", temperature: 1 }, "elsewhere.test", globRules), 0);
  console.log("✓ 11 規則支援 host 限定與 glob，並拒絕刪除 model/messages 等核心欄位");

  // 12. streamed body with matched model filters correctly at every chunk size
  const subqBody = JSON.stringify({
    model: "subq-savant-1.4-free",
    temperature: 0.3,
    max_tokens: 64,
    messages: [{ role: "user", content: "測試內容 — chunk boundary 測試" }],
  });
  const subqBytes = Buffer.from(subqBody, "utf8");
  const expectedSubq = JSON.stringify({
    model: "subq-savant-1.4-free",
    max_tokens: 64,
    messages: [{ role: "user", content: "測試內容 — chunk boundary 測試" }],
  });
  for (const size of [1, 3, 17, 4096]) {
    const chunks = [];
    for (let i = 0; i < subqBytes.length; i += size) chunks.push(subqBytes.subarray(i, i + size));
    const got = await drain(M.rewriteStream(chunks, "test", { origin: "https://api.example.test/v1" }));
    assert.strictEqual(got, expectedSubq, `parameter filter stream reassembly failed at chunk ${size}`);
  }
  console.log("✓ 12 參數過濾串流重組：各 chunk 大小結果一致，內容零損傷");

  // 13. fetch wrapper strips the field and stale content-length for a matched model
  const subqInit = {
    body: subqBody,
    headers: { "content-type": "application/json", "content-length": String(subqBytes.length) },
  };
  await globalThis.fetch("https://api.example.test/v1/chat/completions", subqInit);
  assert.strictEqual(lastInit.body, expectedSubq);
  assert.strictEqual("content-length" in lastInit.headers, false, "stale content-length must be dropped");
  console.log("✓ 13 fetch wrapper：命中 model 時刪 temperature 並清掉過期 content-length");

  // 14. stdout stayed clean
  assert.strictEqual(stdout, "", "module wrote to stdout: " + JSON.stringify(stdout));
  console.log("✓ 14 stdout 乾淨（--require 腳本的硬性要求）");

  console.log("\nAll tests passed.");
})().catch((e) => {
  process.stdout.write = realStdoutWrite;
  console.error("FAIL:", (e && e.message) || e);
  process.exit(1);
});
