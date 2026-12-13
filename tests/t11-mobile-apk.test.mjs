import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";

test("Android download uses existing auth and streams the installed release with optional metadata", async t => {
  delete process.env.AGENT_COMPANY_AUTH_TOKEN;
  const companyDir = fs.mkdtempSync(path.join(os.tmpdir(), "company-apk-"));
  const token = randomBytes(24).toString("hex");
  fs.writeFileSync(path.join(companyDir, ".env.local"), "AGENT_COMPANY_AUTH_TOKEN=" + token);
  const app = createCompanyApp({ companyDir, startBackground: false });
  t.after(() => { app.close(); fs.rmSync(companyDir, { recursive: true, force: true }); });
  await app.checksReady;
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + app.server.address().port;
  const url = origin + "/api/mobile/apk";
  const bearer = { headers: { Authorization: "Bearer " + token } };
  for (const route of [url, url + "/meta"]) assert.equal((await fetch(route)).status, 401);

  const empty = await fetch(url + "/meta", bearer);
  assert.equal(empty.status, 200);
  assert.equal((await empty.json()).available, false);
  assert.equal((await fetch(url, bearer)).status, 404);

  const dir = path.join(companyDir, "runtime", "releases");
  fs.mkdirSync(dir, { recursive: true });
  const filename = "agent-company-android.apk";
  const bytes = randomBytes(160 * 1024);
  fs.writeFileSync(path.join(dir, filename), bytes);
  const basic = await (await fetch(url + "/meta", bearer)).json();
  assert.ok(basic.available && Number.isFinite(Date.parse(basic.builtAt)));
  assert.equal(basic.size, bytes.length);
  assert.equal(basic.sha256, createHash("sha256").update(bytes).digest("hex"));
  const metadata = { versionCode: 1, versionName: "1.0.0", commit: "abc1234", builtAt: "2026-11-27T12:00:00Z",
    sha256: createHash("sha256").update(bytes).digest("hex") };
  fs.writeFileSync(path.join(dir, "agent-company-android.json"), JSON.stringify({ ...metadata, size: 1 }));
  assert.deepEqual(await (await fetch(url + "/meta", bearer)).json(),
    { available: true, filename, size: bytes.length, downloadUrl: "/api/mobile/apk", ...metadata });

  const login = await fetch(origin + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
  const res = await fetch(url, { headers: { Cookie: login.headers.get("set-cookie").split(";")[0] } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/vnd.android.package-archive");
  assert.equal(res.headers.get("content-length"), String(bytes.length));
  assert.equal(res.headers.get("content-disposition"), 'attachment; filename="' + filename + '"');
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);

  const replacement = randomBytes(bytes.length);
  fs.writeFileSync(path.join(dir, "next.apk"), replacement);
  fs.renameSync(path.join(dir, "next.apk"), path.join(dir, filename));
  const mixed = await (await fetch(url + "/meta", bearer)).json();
  const download = Buffer.from(await (await fetch(url, bearer)).arrayBuffer());
  assert.deepEqual(download, replacement);
  assert.deepEqual(mixed, {
    ...basic, sha256: createHash("sha256").update(download).digest("hex"),
    builtAt: fs.statSync(path.join(dir, filename)).mtime.toISOString(),
    size: replacement.length, versionName: null, versionCode: null, commit: null,
  });
});

test("Android shell ships native sources and the release workflow verifies its APK before publication", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const main = "mobile/app/src/main";
  const names = fs.readdirSync(path.join(root, main, "java/com/agentcompany/mobile")).sort();
  assert.deepEqual(names, ["AlertTracker.kt", "AppConfig.kt", "MainActivity.kt", "SseMonitorService.kt"]);
  for (const dir of ["mobile/node_modules", "mobile/app/node_modules", main + "/assets/www"])
    assert.equal(fs.existsSync(path.join(root, dir)), false);
  const manifest = read(main + "/AndroidManifest.xml");
  assert.match(manifest, /android:name="\.SseMonitorService" android:exported="false" android:foregroundServiceType="remoteMessaging"/);
  assert.deepEqual(fs.readFileSync(path.join(root, main, "res/mipmap-xxxhdpi/ic_launcher_mark.png")), fs.readFileSync(path.join(root, "desktop/assets/app-icon.png")));
  assert.match(read(main + "/res/mipmap-anydpi-v26/ic_launcher.xml"), /<adaptive-icon/);
  assert.doesNotMatch(manifest, /android:roundIcon/);
  assert.match(read(main + "/res/xml/network_security_config.xml"), /base-config cleartextTrafficPermitted="false"/);
  const jobs = read(".github/workflows/android-apk.yml");
  assert.match(jobs, /testReleaseUnitTest assembleRelease lintRelease/);
  assert.match(jobs, /testDebugUnitTest assembleDebug lintRelease/);
  assert.match(jobs, /apksigner" verify[\s\S]*upload-artifact[\s\S]*gh release upload/);
  assert.match(read("mobile/app/build.gradle.kts"), /applicationIdSuffix = "\.debug"/);
});
