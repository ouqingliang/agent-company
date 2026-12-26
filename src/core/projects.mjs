import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const DEFAULT_BRIEF_PATH = "daily-notes/briefing-latest.json";

export function normalizeProjectSlug(raw) {
  const slug = String(raw || "").trim();
  if (!slug) return "";
  if (slug === "_template" || !PROJECT_SLUG_RE.test(slug)) {
    throw Object.assign(new Error(`非法项目 slug: "${slug}"（仅支持小写字母、数字、连字符和下划线）`), { status: 400 });
  }
  return slug;
}

export function projectsRootDir(companyDir) {
  return path.join(companyDir, "projects");
}

export function projectDir(companyDir, slug) {
  const clean = normalizeProjectSlug(slug);
  return path.join(projectsRootDir(companyDir), clean);
}

export function projectManifestPath(companyDir, slug) {
  return path.join(projectDir(companyDir, slug), "project.json");
}

function uniqueRoleIds(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((x) => String(x || "").trim()).filter(Boolean))];
}

function normalizeManifest(raw, fallbackSlug = "") {
  const slug = String(raw?.slug || fallbackSlug || "").trim();
  if (!slug || slug === "_template" || !PROJECT_SLUG_RE.test(slug)) return null;
  const members = uniqueRoleIds(raw?.members);
  const tempMembers = uniqueRoleIds(raw?.tempMembers).filter((id) => !members.includes(id));
  const status = raw?.status === "archived" ? "archived" : "active";
  return {
    slug,
    name: String(raw?.name || slug).trim() || slug,
    status,
    stage: String(raw?.stage || "").trim(),
    rules: uniqueRoleIds(raw?.rules),
    lead: String(raw?.lead || "ceo").trim() || "ceo",
    members,
    tempMembers,
    briefPath: String(raw?.briefPath || DEFAULT_BRIEF_PATH).trim() || DEFAULT_BRIEF_PATH,
    summary: String(raw?.summary || "").trim(),
    createdAt: raw?.createdAt || new Date().toISOString().slice(0, 10),
    archivedAt: status === "archived" ? (raw?.archivedAt || new Date().toISOString()) : null,
  };
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function readProjectManifest(companyDir, rawSlug) {
  const slug = String(rawSlug || "").trim();
  if (!companyDir || !slug || slug === "_template" || !PROJECT_SLUG_RE.test(slug)) return null;
  const filePath = path.join(projectsRootDir(companyDir), slug, "project.json");
  try {
    if (!fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    return normalizeManifest(raw, slug);
  } catch {
    return null;
  }
}

export function listProjects(companyDir, { includeArchived = true } = {}) {
  const root = projectsRootDir(companyDir);
  if (!companyDir || !fs.existsSync(root)) return [];
  const projects = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name === "_template" || ent.name.startsWith(".")) continue;
    const manifest = readProjectManifest(companyDir, ent.name);
    if (!manifest) continue;
    if (!includeArchived && manifest.status === "archived") continue;
    projects.push(manifest);
  }
  return projects.sort((a, b) => {
    if (a.status !== b.status) return a.status === "active" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function createOrBindProject(companyDir, spec = {}) {
  const slug = normalizeProjectSlug(spec.slug);
  if (!slug) throw Object.assign(new Error("项目 slug 不能为空"), { status: 400 });
  const dir = projectDir(companyDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  const existing = readProjectManifest(companyDir, slug);
  const name = String(spec.name ?? existing?.name ?? slug).trim() || slug;
  const lead = String(spec.lead ?? existing?.lead ?? "ceo").trim() || "ceo";
  const members = uniqueRoleIds([...(existing?.members || []), ...(spec.members || [])]);
  const tempMembers = uniqueRoleIds([...(existing?.tempMembers || []), ...(spec.tempMembers || [])])
    .filter((id) => !members.includes(id));
  const manifest = normalizeManifest(
    {
      slug,
      name,
      status: spec.status === "archived" ? "archived" : "active",
      stage: spec.stage !== undefined ? spec.stage : (existing?.stage ?? ""),
      rules: spec.rules !== undefined ? spec.rules : (existing?.rules ?? []),
      lead,
      members,
      tempMembers,
      briefPath: spec.briefPath ?? existing?.briefPath ?? DEFAULT_BRIEF_PATH,
      summary: spec.summary ?? existing?.summary ?? "",
      createdAt: existing?.createdAt || new Date().toISOString().slice(0, 10),
      archivedAt: spec.status === "archived" ? (existing?.archivedAt || new Date().toISOString()) : null,
    },
    slug
  );
  writeJsonAtomic(projectManifestPath(companyDir, slug), manifest);
  return { manifest, dir };
}

export function addProjectMember(companyDir, rawSlug, roleId, { isTemp = false } = {}) {
  const slug = normalizeProjectSlug(rawSlug);
  const cleanRoleId = String(roleId || "").trim();
  if (!cleanRoleId) throw Object.assign(new Error("成员 roleId 不能为空"), { status: 400 });
  const existing = readProjectManifest(companyDir, slug);
  if (!existing) throw Object.assign(new Error(`项目不存在或缺少 project.json: ${slug}`), { status: 404 });
  const members = isTemp ? existing.members.filter((id) => id !== cleanRoleId) : uniqueRoleIds([...existing.members, cleanRoleId]);
  const tempMembers = isTemp ? uniqueRoleIds([...existing.tempMembers, cleanRoleId]) : existing.tempMembers.filter((id) => id !== cleanRoleId);
  const next = { ...existing, members, tempMembers };
  writeJsonAtomic(projectManifestPath(companyDir, slug), next);
  return next;
}

export function archiveProjectManifest(companyDir, rawSlug) {
  const slug = normalizeProjectSlug(rawSlug);
  const existing = readProjectManifest(companyDir, slug);
  if (!existing) throw Object.assign(new Error(`项目不存在或缺少 project.json: ${slug}`), { status: 404 });
  const next = {
    ...existing,
    status: "archived",
    archivedAt: existing.archivedAt || new Date().toISOString(),
  };
  writeJsonAtomic(projectManifestPath(companyDir, slug), next);
  return next;
}

export function getProjectMemberSet(manifest) {
  if (!manifest) return null;
  const set = new Set([...(manifest.members || []), ...(manifest.tempMembers || [])]);
  if (manifest.lead && manifest.lead !== "owner") set.add(manifest.lead);
  return set;
}

function collectFilesRecursive(dir, baseDir, out, limit = 100) {
  if (out.length >= limit || !fs.existsSync(dir)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= limit) return;
    const full = path.join(dir, ent.name);
    const rel = path.relative(baseDir, full).split(path.sep).join("/");
    if (rel === "AGENTS.md") continue;
    if (ent.isDirectory()) collectFilesRecursive(full, baseDir, out, limit);
    else out.push(rel);
  }
}

export function listRoleWorkspaceLeftovers(companyDir, roleIds = []) {
  const result = [];
  for (const roleId of uniqueRoleIds(roleIds)) {
    const wsDir = path.join(companyDir, "workspaces", roleId);
    if (!fs.existsSync(wsDir)) continue;
    const files = [];
    collectFilesRecursive(wsDir, wsDir, files, 50);
    for (const rel of files) {
      result.push(`workspaces/${roleId}/${rel}`);
    }
  }
  return result;
}
