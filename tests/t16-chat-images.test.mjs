import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";
import { renderMarkdown } from "../ui/js/markdown.js";

delete process.env.AGENT_COMPANY_AUTH_TOKEN;

const samples = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAADklEQVR4nGP4DwYMEAoAU7oL9ZisIGcAAAAASUVORK5CYII=",
  jpeg: "/9j/4AAQSkZJRgABAgAAAQABAAD//gARTGF2YzU4LjEzNC4xMDAA/9sAQwAIBAQEBAQFBQUFBQUGBgYGBgYGBgYGBgYGBwcHCAgIBwcHBgYHBwgICAgJCQkICAgICQkKCgoMDAsLDg4OEREU/8QASwABAQAAAAAAAAAAAAAAAAAAAAcBAQAAAAAAAAAAAAAAAAAAAAAQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwC/gA//2Q==",
  webp: "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoCAAIAAgA0JaQAA3AA/vuUAAA=",
};

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat images-"));
  const app = createCompanyApp({ companyDir: path.join(dir, "company"), startBackground: false });
  t.after(() => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(app.configStore.envPath, "AGENT_COMPANY_AUTH_TOKEN=t16-local");
  app.registry.saveRole({ id: "ceo", tier: 1, runtime: "mock" });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + app.server.address().port;
  const call = (url, opts = {}) => fetch(base + url, { ...opts, headers: { Authorization: "Bearer t16-local", ...opts.headers } });
  const upload = (mime, body) => call("/api/ceo/upload-image", { method: "POST", headers: { "Content-Type": mime }, body, duplex: "half" });
  return { app, call, upload, base };
}

test("T16-1. Authenticated binary uploads enforce MIME, signature and streaming size limits; stored bytes round-trip", async t => {
  const { app, base, call, upload } = await fixture(t);
  const png = Buffer.from(samples.png, "base64");
  assert.equal((await fetch(base + "/api/ceo/upload-image", { method: "POST", body: png })).status, 401);
  for (const [type, sample] of Object.entries(samples)) {
    const bytes = Buffer.from(sample, "base64");
    const res = await upload("image/" + type + "; param=x", bytes);
    assert.equal(res.status, 201);
    const saved = await res.json();
    assert.equal(saved.mimeType, "image/" + type);
    assert.equal(saved.size, bytes.length);
    assert.match(saved.name, new RegExp("^img-\\d+-[a-f0-9]{8}\\." + (type === "jpeg" ? "jpg" : type) + "$"));
    const relative = path.relative(path.join(app.paths.runtimeDir, "uploads"), saved.path).split(path.sep);
    assert.equal(relative.length, 2);
    assert.match(relative[0], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(relative[1], saved.name);
    if (process.platform !== "win32") assert.equal(fs.statSync(saved.path).mode & 0o777, 0o600);
    const raw = await call(saved.url);
    assert.equal(raw.status, 200);
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), bytes);
  }
  for (const [mime, bytes] of [["image/gif", png], ["image/jpeg", png], ["image/png", Buffer.alloc(0)], ["image/webp", "RIFF0000WAVE"]]) {
    assert.equal((await upload(mime, bytes)).status, 400);
  }
  const boundary = Buffer.alloc(10 * 1024 * 1024);
  png.copy(boundary);
  assert.equal((await upload("image/png", boundary)).status, 201);
  async function* chunks() { yield boundary; yield Buffer.from([0]); }
  assert.equal((await upload("image/png", chunks())).status, 413);
  const dir = path.join(app.paths.runtimeDir, "uploads");
  assert.equal(fs.readdirSync(dir).flatMap(day => fs.readdirSync(path.join(dir, day))).length, 4);
});

test("T16-2. Owner bubble and SSE show images while both chat endpoints deliver canonical paths to the CEO", { timeout: 10000 }, async t => {
  const { app, call, upload } = await fixture(t);
  const { path: image } = await (await upload("image/png", Buffer.from(samples.png, "base64"))).json();
  const post = (url, body) => call(url, { method: "POST", body: JSON.stringify(body) });
  const reader = (await call("/api/events")).body.getReader();
  try {
    for (const [url, message] of [["/api/ceo/chat", "比较截图"], ["/api/ceo/message", ""]]) {
      const response = await post(url, { message, images: [image], wait: true });
      assert.equal(response.status, 200);
      const { task } = await response.json();
      const saved = app.db.listMessages("ceo").filter(m => m.sender === "owner").at(-1);
      const expected = [message, `![图片](<${image}>)`].filter(Boolean).join("\n");
      assert.equal(saved.content, expected);
      assert.ok(renderMarkdown(saved.content).includes('src="/api/files/raw?path=' + encodeURIComponent(image) + '"'));
      const [run] = app.db.listRunsByTask(task.id);
      assert.ok(run.prompt_preview.includes(image) && run.prompt_preview.includes("read_file"));
      assert.ok(run.prompt_preview.includes(message || "请查看以下老板发送的图片"));
      let events = "";
      const { objective_id, ...payload } = saved;
      const marker = "event: ceo_message\ndata: " + JSON.stringify(payload);
      const decoder = new TextDecoder();
      while (!events.includes(marker)) {
        const { done, value } = await reader.read();
        assert.equal(done, false, "SSE ended before the owner message arrived");
        events += decoder.decode(value, { stream: true });
      }
    }
  } finally { await reader.cancel(); }
  for (const images of [null, image, [42], Array(6).fill(image), [image + ".missing"], ["../outside.png"], []]) {
    assert.equal((await post("/api/ceo/chat", { images })).status, 400);
  }
  assert.equal(app.db.listMessages("ceo").filter(m => m.sender === "owner").length, 2);
  assert.equal((await post("/api/ceo/chat", { message: "仍支持纯文字", wait: true })).status, 200);
  assert.equal(app.db.listMessages("ceo").filter(m => m.sender === "owner").at(-1).content, "仍支持纯文字");
});
