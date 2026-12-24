#!/usr/bin/env node
// Arrange a task on the TaroBird todolist board hosted at
// https://aitodo.test.dxkj.online (deployed on srv-deepin-97).
// Reads the owner token from the local todolist config; never prints it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BOARD = "https://aitodo.test.dxkj.online";
const TITLE_MAX = 200;
const BODY_MAX = 20000;

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === "dry-run" || key === "help") { flags[key] = true; continue; }
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for --${key}`);
    flags[key] = value;
    i += 1;
  }
  return flags;
}

function configPath(flags) {
  if (flags.config) return flags.config;
  if (process.env.ARRANGE_TASK_CONFIG) return process.env.ARRANGE_TASK_CONFIG;
  if (process.env.TODO_HOME) return path.join(process.env.TODO_HOME, "config.json");
  throw new Error("todolist config not found: set TODO_HOME or ARRANGE_TASK_CONFIG, or pass --config");
}

function loadBoardConfig(flags) {
  const file = configPath(flags);
  let data;
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { throw new Error(`cannot read todolist config at ${file}: ${error.message}`); }
  const configured = String(data.server || "").replace(/\/+$/, "");
  if (configured !== BOARD) {
    throw new Error(`wrong task board: config.server is ${configured || "(empty)"}, expected ${BOARD}`);
  }
  const token = String(process.env.ARRANGE_TASK_TOKEN || data.token || "").trim();
  if (!token) throw new Error(`todolist token missing in ${file}`);
  return { base: BOARD, token };
}

async function api(board, route, init = {}) {
  let response;
  try {
    response = await fetch(board.base + route, {
      method: init.method || "GET",
      headers: {
        Accept: "application/json",
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        Authorization: `Bearer ${board.token}`,
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new Error(`board unreachable (${BOARD}): ${error.message}`);
  }
  const text = await response.text().catch(() => "");
  let payload;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = undefined; }
  if (!response.ok) {
    const reason = payload && typeof payload === "object" && payload.error ? payload.error : `HTTP ${response.status}`;
    throw new Error(`board rejected ${route}: ${reason}`);
  }
  return payload;
}

async function fetchCatalog(board) {
  const [rawDevices, rawProjects] = await Promise.all([api(board, "/api/devices"), api(board, "/api/projects")]);
  const aliasList = (value) => (typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [])
    .map(entry => String(entry).trim()).filter(Boolean);
  const devices = (Array.isArray(rawDevices) ? rawDevices : rawDevices?.devices || []).map(row => ({
    kind: "device", slug: String(row.slug || ""), name: String(row.name || row.slug || ""),
    aliases: aliasList(row.aliases), note: String(row.note || ""), devices: [],
    local: row.local === 1 || row.local === true,
  })).filter(row => row.slug);
  const projects = (Array.isArray(rawProjects) ? rawProjects : rawProjects?.projects || []).map(row => ({
    kind: "project", slug: String(row.slug || ""), name: String(row.name || row.slug || ""),
    aliases: aliasList(row.aliases), note: String(row.note || ""),
    devices: Array.isArray(row.devices) ? row.devices.map(String) : [],
  })).filter(row => row.slug);
  return { devices, projects };
}

// Matching deliberately mirrors TaroBird's /task proposal logic.
const normalizeText = (value) => value.normalize("NFKC").toLowerCase();
const compactText = (value) => normalizeText(value).replace(/[\s\u3000_\-·]+/g, "");

function searchTerms(target) {
  const values = [];
  const add = (raw, weight) => { const cleaned = String(raw || "").trim(); if (cleaned) values.push({ raw: cleaned, weight }); };
  add(target.name, 100); add(target.slug, 100);
  for (const alias of target.aliases) add(alias, 96);
  for (const part of target.slug.split(/[-_]+/)) if (part.length >= 3) add(part, 55);
  for (const segment of String(target.note || "").split(/[\s，,。.;；、/|]+/)) add(segment, 40);
  if (target.kind === "device" && target.local) for (const word of ["本机", "本地", "localhost", "local"]) add(word, 100);
  const byCompact = new Map();
  for (const { raw, weight } of values) {
    const compact = compactText(raw);
    if (compact.length < 2) continue;
    const existing = byCompact.get(compact);
    if (!existing || existing.weight < weight) byCompact.set(compact, { raw, compact, ascii: /^[a-z0-9]+$/.test(compact), weight });
  }
  return [...byCompact.values()];
}

function hasBoundaryMatch(textNorm, candidate) {
  let from = 0;
  while (from <= textNorm.length) {
    const at = textNorm.indexOf(candidate, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : textNorm[at - 1];
    const after = textNorm[at + candidate.length] ?? "";
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    from = at + 1;
  }
  return false;
}

function matchesTerm(textNorm, textCompact, term) {
  if (term.compact.length < 2) return false;
  if (term.ascii) {
    const raw = term.raw.replace(/\s+/g, " ").trim().toLowerCase();
    if (hasBoundaryMatch(textNorm, raw)) return true;
    const joined = raw.replace(/\s+/g, "");
    if (joined !== raw && hasBoundaryMatch(textNorm, joined)) return true;
    return joined !== term.compact && textCompact.includes(term.compact);
  }
  return textCompact.includes(term.compact);
}

function scoreTarget(target, textNorm, textCompact) {
  let best = 0, hits = 0;
  for (const term of searchTerms(target)) {
    if (!matchesTerm(textNorm, textCompact, term)) continue;
    hits += 1;
    best = Math.max(best, term.weight + Math.min(term.compact.length, 12) * 2);
  }
  if (!hits) return 0;
  return best + Math.min(hits - 1, 3) * 5;
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LEADING_FILLERS = /^(?:请帮我|请你帮我|请帮忙|麻烦帮我|麻烦你|麻烦|帮我|帮忙|请问|请|我想|我要|需要|给我|安排一个任务|安排任务|新建一个任务|新建任务|建一个任务|建个任务|下发一个任务|下发任务|创建任务)[\s,，:：]*/u;
const EDGE_PUNCTUATION = /^[\s，。,.!?！？:：;；、~—-]+|[\s，。,.!?！？:：;；、~—-]+$/gu;

function titleFromDescription(description, targets) {
  const text = description.trim();
  if (!text) return "";
  const ranges = [];
  const seen = new Set();
  for (const target of targets) for (const term of searchTerms(target)) {
    if (term.weight < 90 && !(term.weight >= 55 && term.compact.length >= 5)) continue;
    if (seen.has(`${term.raw}\u0000${term.compact}`)) continue;
    seen.add(`${term.raw}\u0000${term.compact}`);
    const words = term.raw.trim().split(/\s+/).map(escapeRegExp).join("\\s*");
    for (const match of text.matchAll(new RegExp(words, "giu"))) {
      const start = match.index ?? 0, end = start + match[0].length;
      if (term.ascii) {
        const before = start === 0 ? "" : text[start - 1], after = text[end] ?? "";
        if (/[a-z0-9]/i.test(before) || /[a-z0-9]/i.test(after)) continue;
      }
      ranges.push({ start, end });
    }
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  const expanded = [];
  for (const range of merged) {
    let start = range.start, end = range.end;
    let before = start - 1;
    while (before >= 0 && /\s/.test(text[before])) before -= 1;
    if (before >= 0 && "在给为向对到@＠把".includes(text[before])) start = before;
    let after = end;
    while (after < text.length && /\s/.test(text[after])) after += 1;
    if (after < text.length && "上里中下的".includes(text[after])) end = after + 1;
    const last = expanded[expanded.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else expanded.push({ start, end });
  }
  let title = "", cursor = 0;
  for (const range of expanded) {
    if (range.start > cursor) title += text.slice(cursor, range.start);
    title += " ";
    cursor = range.end;
  }
  if (cursor < text.length) title += text.slice(cursor);
  title = title.replace(/\s+/g, " ").trim();
  for (let guard = 0; guard < 8; guard += 1) {
    const next = title.replace(EDGE_PUNCTUATION, "").replace(LEADING_FILLERS, "");
    if (next === title) break;
    title = next;
  }
  title = title.replace(/\s+([，。,.!?！？:：;；])/g, "$1");
  let previous = "";
  while (previous !== title) { previous = title; title = title.replace(/([\u3000-\u9fff])\s+([\u3000-\u9fff])/g, "$1$2"); }
  title = title.trim();
  if (!title) title = text.replace(/\s+/g, " ").trim();
  return title.slice(0, TITLE_MAX).trim();
}

const targetLabel = (target) => {
  const base = target.name && target.name !== target.slug ? `${target.name} · ${target.slug}` : target.slug;
  return target.local ? `${base}（本机）` : base;
};

function propose(catalog, description, extraText = "", limit = 3) {
  const source = description.trim();
  if (!source) return [];
  const matchText = [source, extraText.trim()].filter(Boolean).join("\n");
  const textNorm = normalizeText(matchText), textCompact = compactText(matchText);
  const rankTargets = (targets) => targets
    .map(target => ({ target, score: scoreTarget(target, textNorm, textCompact) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.target.slug.localeCompare(b.target.slug));
  const matchedDevices = rankTargets(catalog.devices), matchedProjects = rankTargets(catalog.projects);
  const titleTargets = [...matchedDevices, ...matchedProjects].map(entry => entry.target);
  if (!matchedDevices.length && !matchedProjects.length) {
    const local = catalog.devices.find(device => device.local);
    if (!local) return [];
    return [{ key: `device:${local.slug}|project:`, title: titleFromDescription(source, titleTargets), score: 0, device: local }];
  }
  const devices = new Map();
  for (const entry of matchedDevices) devices.set(entry.target.slug, entry);
  const local = catalog.devices.find(device => device.local);
  if (local && !devices.has(local.slug)) devices.set(local.slug, { target: local, score: 8 });
  const registered = new Set(matchedProjects.flatMap(entry => entry.target.devices));
  for (const device of catalog.devices) {
    if (devices.has(device.slug) || !registered.has(device.slug)) continue;
    devices.set(device.slug, { target: device, score: 12 });
  }
  const explicitDevices = new Set(matchedDevices.map(entry => entry.target.slug));
  const explicitProjects = new Set(matchedProjects.map(entry => entry.target.slug));
  const pairs = [];
  const compatible = (device, project) => !project.devices.length || project.devices.includes(device.slug);
  if (matchedProjects.length) {
    for (const deviceEntry of devices.values()) for (const projectEntry of matchedProjects) {
      const explicitPair = explicitDevices.has(deviceEntry.target.slug) && explicitProjects.has(projectEntry.target.slug);
      if (!explicitPair && !compatible(deviceEntry.target, projectEntry.target)) continue;
      pairs.push({ device: deviceEntry.target, project: projectEntry.target, score: deviceEntry.score + projectEntry.score + 10 });
    }
    if (!pairs.length) for (const projectEntry of matchedProjects) pairs.push({ project: projectEntry.target, score: projectEntry.score });
  } else if (devices.size) {
    for (const deviceEntry of devices.values()) pairs.push({ device: deviceEntry.target, score: deviceEntry.score });
  } else {
    pairs.push({ score: 0 });
  }
  pairs.sort((a, b) => b.score - a.score
    || Number(!!b.device?.local) - Number(!!a.device?.local)
    || (a.device?.slug ?? "").localeCompare(b.device?.slug ?? "")
    || (a.project?.slug ?? "").localeCompare(b.project?.slug ?? ""));
  const proposals = [], seen = new Set();
  for (const pair of pairs) {
    const key = `device:${pair.device?.slug ?? ""}|project:${pair.project?.slug ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const title = titleFromDescription(source, titleTargets);
    const mentions = [pair.device ? `@${targetLabel(pair.device)}` : null, pair.project ? `@${targetLabel(pair.project)}` : null].filter(Boolean);
    proposals.push({
      key, title, score: pair.score,
      ...(pair.device ? { device: { slug: pair.device.slug, name: pair.device.name, local: !!pair.device.local } } : {}),
      ...(pair.project ? { project: { slug: pair.project.slug, name: pair.project.name } } : {}),
      mentions,
      display: `${mentions.join(" ")}${mentions.length ? " " : ""}${title}`.trim(),
    });
    if (proposals.length >= Math.max(1, Math.min(limit, 5))) break;
  }
  return proposals;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log("用法: arrange-task.mjs propose \"<描述>\" [--extra \"<补充>\"] [--limit 3] [--config PATH]");
    console.log("      arrange-task.mjs dispatch --title T --body B [--device SLUG] [--project SLUG] [--priority P2] [--request-id ID] [--dry-run] [--config PATH]");
    return;
  }
  if (command === "propose") {
    const description = rest[0] && !rest[0].startsWith("--") ? rest.shift() : "";
    if (!description) throw new Error("propose needs a task description as the first argument");
    const flags = parseFlags(rest);
    const board = loadBoardConfig(flags);
    const catalog = await fetchCatalog(board);
    const proposals = propose(catalog, description, flags.extra || "", Number(flags.limit || 3));
    console.log(JSON.stringify({ board: BOARD, description, extra: flags.extra || "", proposals }, null, 2));
    return;
  }
  if (command === "dispatch") {
    const flags = parseFlags(rest);
    const board = loadBoardConfig(flags);
    const catalog = await fetchCatalog(board);
    const title = String(flags.title || "").trim();
    const body = String(flags.body || "").trim();
    const device = flags.device ? String(flags.device).trim() : "";
    const project = flags.project ? String(flags.project).trim() : "";
    const priority = String(flags.priority || "P2").trim();
    if (!title) throw new Error("dispatch needs --title");
    if (title.length > TITLE_MAX) throw new Error(`title exceeds ${TITLE_MAX} characters`);
    if (body.length > BODY_MAX) throw new Error(`body exceeds ${BODY_MAX} characters`);
    if (!device && !project) throw new Error("dispatch needs --device and/or --project");
    if (!["P0", "P1", "P2", "P3"].includes(priority)) throw new Error("priority must be P0, P1, P2 or P3");
    if (device && !catalog.devices.some(row => row.slug === device)) throw new Error(`unknown device slug: ${device}`);
    if (project && !catalog.projects.some(row => row.slug === project)) throw new Error(`unknown project slug: ${project}`);
    const payload = {
      title, body, priority, ...(device ? { device } : {}), ...(project ? { project } : {}),
      client_request_id: String(flags["request-id"] || `arrange-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`),
    };
    if (flags["dry-run"]) {
      console.log(JSON.stringify({ board: BOARD, dryRun: true, payload }, null, 2));
      return;
    }
    const created = await api(board, "/api/tasks", { method: "POST", body: payload });
    console.log(JSON.stringify({
      board: BOARD, taskId: created?.id ?? null, url: created?.url ?? null, deduped: !!created?.deduped,
      title: created?.title ?? title, device: created?.device ?? (device || null), project: created?.project ?? (project || null),
    }, null, 2));
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

main().catch(error => {
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
});
