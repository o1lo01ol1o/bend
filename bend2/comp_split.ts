// Split C emitter
// ===============
//
// Compiles a checked Book into a directory of C translation units:
//   bend_rt.h      shared host runtime header (types, shape macros, inline helpers)
//   bend_rt.c      non-inline host runtime, IO event loop, foreign C effects, main
//   bend_tables.c  FID_T, CID_T, TAB_*, wl_tab
//   bend_entry.c   runtime WL_CASE entries (FID_ENTER, IO~emit, Clo~apply, FID_EXIT, DEAD)
//   bend_stat.c    STAT_IMG static heap image (via #embed "bend_stat.bin" when non-empty)
//   bend_stat.bin  raw little-endian u64 bytes for STAT_IMG (when non-empty)
//   bend_dev.c     device-only runtime + dev-reachable segs/spins (when BANGS > 0)
//   m_<mod>.c      per-module (and sharded) spins + WL_CASE segments with minimal decls
//   bend_ids.json  canonical CID/FID slot assignments for stable incremental rebuilds
//
// Single-file compile_book() in comp.ts remains the reference model; both share
// Comp.c_program(book) and Comp's runtime_c as their single source of truth.

import * as child from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as Bend from "./bend.ts";
import * as Comp from "./comp.ts";

// Types
// =====

export interface SplitIds {
  readonly cids: ReadonlyMap<string, number>;
  readonly fids: ReadonlyMap<string, number>;
}

export interface SplitOptions {
  readonly prevIds?: SplitIds;
  readonly maxShardLines?: number;
  readonly maxShardBytes?: number;
  readonly maxShardSegs?: number;
}

export interface SplitOutput {
  readonly files: ReadonlyMap<string, string | Uint8Array>;
  readonly sources: readonly string[];
  readonly ids: SplitIds;
  readonly bangs: number;
}

type IdTable = {
  readonly cids: Map<string, number>;
  readonly fids: Map<string, number>;
  readonly cidLen: number;
  readonly wlTabLen: number;
};

type Shard = {
  readonly file: string;
  readonly spins: Comp.CSeg[];
  readonly segs: Comp.CSeg[];
};

type SplitRuntime = {
  readonly hostHeaders: string;
  readonly dialectHost: string;
  readonly types: string;
  readonly constants: string;
  readonly globalsImpl: string;
  readonly tablesDecl: string;
  readonly inlineHelpers: string;
  readonly errImpl: string;
  readonly extractedImpls: string;
  readonly runtimeSegs: string;
  readonly postSegs: string;
  readonly mainSection: string;
};

// Constants
// =========

const DEFAULT_MAX_SHARD_LINES = 30_000;
const DEFAULT_MAX_SHARD_BYTES = 1_000_000;
const DEFAULT_MAX_SHARD_SEGS = 120;
const MAX_ID_SLOTS = 65_536;
const MAX_STEM_LEN = 112;

// Single source of truth for IDs emitted into bend_rt.h so no translation unit
// redefines them.
const HEADER_FID_NAMES = ["FID_EXIT", "FID_ENTER"] as const;
const HEADER_CID_NAMES = ["CID_SCon", "CID_WCon"] as const;
const HEADER_IDS: ReadonlySet<string> = new Set([
  ...HEADER_FID_NAMES,
  ...HEADER_CID_NAMES,
]);

// Synthetic module keys that can never collide with a real Bend namespace
// (real namespaces are non-empty and never contain ':').
const MOD_KEY_MAIN = "";
const MOD_KEY_BASE = ":base";

const RESERVED_FILES = new Set([
  "bend_rt.h",
  "bend_rt.c",
  "bend_tables.c",
  "bend_entry.c",
  "bend_stat.c",
  "bend_stat.bin",
  "bend_dev.c",
  "bend_ids.json",
  "bend_manifest.json",
]);

export const GENERATED_FILE_RE =
  /^(?:bend_rt\.[ch]|bend_tables\.c|bend_entry\.c|bend_stat\.(?:c|bin)|bend_dev\.c|bend_ids\.json|m_[A-Za-z0-9_]+\.c)$/;

const ID_SCAN_RE = /\b(?:CID|FID|TAB)_[A-Za-z0-9_]+\b/g;

const HOST_SEGS_MODE = [
  "#undef  WL_SPIN",
  "#undef  WL_SPUN",
  "#undef  WL_AGAIN",
  "#define WL_SPIN",
  "#define WL_SPUN",
  "#define WL_AGAIN    WL_JMP",
].join("\n");

// Boundary Codec: SplitIds
// ========================

function parseIdMap(
  raw: unknown,
  field: "cids" | "fids",
  prefix: "CID_" | "FID_",
): Map<string, number> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`invalid bend_ids.json: expected object for '${field}'`);
  }
  const result = new Map<string, number>();
  const usedSlots = new Map<number, string>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.startsWith(prefix) || !/^[A-Za-z0-9_]+$/.test(key)) {
      throw new Error(
        `invalid bend_ids.json: '${field}' key '${key}' must match ${prefix}[A-Za-z0-9_]+`,
      );
    }
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value >= MAX_ID_SLOTS
    ) {
      throw new Error(
        `invalid bend_ids.json: '${field}.${key}' must be an integer in 0..${MAX_ID_SLOTS - 1}, got ${String(value)}`,
      );
    }
    const existing = usedSlots.get(value);
    if (existing !== undefined) {
      throw new Error(
        `invalid bend_ids.json: duplicate slot ${value} in '${field}' for '${existing}' and '${key}'`,
      );
    }
    usedSlots.set(value, key);
    result.set(key, value);
  }
  return result;
}

export function parseSplitIds(raw: string): SplitIds {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid bend_ids.json: malformed JSON (${detail})`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("invalid bend_ids.json: expected top-level JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== 1) {
    throw new Error(
      `invalid bend_ids.json: expected schema 1, got ${String(obj.schema)}`,
    );
  }
  return {
    cids: parseIdMap(obj.cids, "cids", "CID_"),
    fids: parseIdMap(obj.fids, "fids", "FID_"),
  };
}

export function formatSplitIds(ids: SplitIds): string {
  const sortObj = (m: ReadonlyMap<string, number>): Record<string, number> => {
    const out: Record<string, number> = Object.create(null);
    for (const key of [...m.keys()].sort()) {
      out[key] = m.get(key)!;
    }
    return out;
  };
  return (
    JSON.stringify(
      { schema: 1, cids: sortObj(ids.cids), fids: sortObj(ids.fids) },
      null,
      2,
    ) + "\n"
  );
}

// Stable ID Assignment
// ====================

function assignSlotMap(
  liveKeys: readonly string[],
  prev: ReadonlyMap<string, number> | undefined,
): Map<string, number> {
  if (liveKeys.length > MAX_ID_SLOTS) {
    throw new Error("an id over 65535");
  }
  if (prev === undefined || prev.size === 0) {
    const out = new Map<string, number>();
    liveKeys.forEach((k, i) => out.set(k, i));
    return out;
  }
  const out = new Map<string, number>();
  let next = 0;
  for (const slot of prev.values()) {
    if (slot + 1 > next) {
      next = slot + 1;
    }
  }
  const pending: string[] = [];
  for (const key of liveKeys) {
    const old = prev.get(key);
    if (old !== undefined) {
      out.set(key, old);
    } else {
      pending.push(key);
    }
  }
  if (next + pending.length > MAX_ID_SLOTS) {
    // Table would exceed u16 slot space; compact densely.
    const compact = new Map<string, number>();
    liveKeys.forEach((k, i) => compact.set(k, i));
    return compact;
  }
  for (const key of pending) {
    out.set(key, next);
    next += 1;
  }
  return out;
}

function assignIds(p: Comp.CProgram, prevIds?: SplitIds): IdTable {
  const liveCids = p.cids.map((c) => c.mac);
  // Put runtime FIDs first so fresh tables keep FID_EXIT=0, FID_ENTER=1,
  // IO~emit=2, Clo~apply=3 across edits.
  const runtimeFids = [...HEADER_FID_NAMES, p.ioEmitFid, p.cloApplyFid];
  const runtimeSet = new Set<string>(runtimeFids);
  const liveFids = [
    ...runtimeFids,
    ...p.entries.map((e) => e.fid).filter((f) => !runtimeSet.has(f)),
  ];
  const cids = assignSlotMap(liveCids, prevIds?.cids);
  const fids = assignSlotMap(liveFids, prevIds?.fids);
  let maxCid = -1;
  for (const id of cids.values()) {
    if (id > maxCid) maxCid = id;
  }
  let maxWlFid = fids.get("FID_EXIT")!;
  for (const e of p.entries) {
    const id = fids.get(e.fid)!;
    if (id > maxWlFid) maxWlFid = id;
  }
  return {
    cids,
    fids,
    cidLen: Math.max(1, maxCid + 1),
    wlTabLen: Math.max(1, maxWlFid + 1),
  };
}

// Checked Runtime Slicing (Single Source of Truth from comp.ts runtime_c)
// =======================================================================

function mustSliceBetween(
  src: string,
  startMark: string,
  endMark: string | null,
  label: string,
): string {
  const from = src.indexOf(startMark);
  if (from < 0) {
    throw new Error(`comp_split: missing start marker '${startMark}' for ${label}`);
  }
  if (endMark === null) {
    return src.slice(from);
  }
  const to = src.indexOf(endMark, from + startMark.length);
  if (to < 0) {
    throw new Error(`comp_split: missing end marker '${endMark}' for ${label}`);
  }
  return src.slice(from, to);
}

function mustReplace(
  src: string,
  target: string,
  replacement: string,
  label: string,
): string {
  const idx = src.indexOf(target);
  if (idx < 0) {
    throw new Error(`comp_split: missing expected runtime fragment for ${label}`);
  }
  if (src.indexOf(target, idx + target.length) >= 0) {
    throw new Error(`comp_split: ambiguous runtime fragment for ${label}`);
  }
  return src.slice(0, idx) + replacement + src.slice(idx + target.length);
}

// Extracts one top-level C function body starting at column 0 (`headerPrefix`)
// and ending at `\n}\n`, returning [remainingSource, extractedFunction].
function extractTopLevelFn(
  src: string,
  headerPrefix: string,
  label: string,
): [string, string] {
  const needle = "\n" + headerPrefix;
  const start = src.indexOf(needle);
  if (start < 0) {
    throw new Error(`comp_split: missing function '${label}' (${headerPrefix})`);
  }
  const fnStart = start + 1;
  const end = src.indexOf("\n}\n", fnStart);
  if (end < 0) {
    throw new Error(`comp_split: unterminated function '${label}'`);
  }
  const fnEnd = end + 3;
  const fn = src.slice(fnStart, fnEnd);
  const rest = src.slice(0, fnStart) + src.slice(fnEnd);
  return [rest, fn];
}

function splitRuntime(raw: readonly string[]): SplitRuntime {
  if (raw.length !== 5) {
    throw new Error(`comp_split: expected 5 runtime_c raw chunks, got ${raw.length}`);
  }
  const [r0, r1, , r3, r4] = raw;

  // 1. Imports / headers from raw[0] (everything inside `#elif !BEND_RTC`)
  const importsRaw = mustSliceBetween(r0, "// Imports\n", "// Dialect\n", "imports");
  const hostHeaders = mustSliceBetween(
    importsRaw,
    "#ifdef __APPLE__\n",
    "\n#endif\n\n",
    "host headers",
  );

  // 2. Dialect (host-only, with split visibility macros)
  const dialectRaw = mustSliceBetween(r0, "// Dialect\n", "// Types\n", "dialect");
  const types = mustSliceBetween(r0, "// Types\n", "// Constants\n", "types");
  const constants = mustSliceBetween(r0, "// Constants\n", "// Globals\n", "constants");
  const globalsRaw = mustSliceBetween(r0, "// Globals\n", "// Tables\n", "globals");
  const tablesDecl = mustSliceBetween(r0, "// Tables\n", null, "tables decl");

  const dialectHost = mustReplace(
    dialectRaw,
    "#define WL_FN      FAR PRESERVE(preserve_none) Term",
    "#define BEND_VIS        __attribute__((visibility(\"hidden\")))\n" +
      "#define BEND_RT_FAR     BEND_VIS __attribute__((noinline))\n" +
      "#define BEND_RT_OUTLINE BEND_VIS __attribute__((noinline, cold)) PRESERVE(preserve_most)\n" +
      "#define WL_FN           BEND_VIS __attribute__((noinline)) PRESERVE(preserve_none) Term",
    "WL_FN macro",
  ).trimEnd();

  // Adapt globals block for bend_rt.c: export KEEP_WORDS, CUBE_LOG, bank_lock;
  // embed bend_dev.c instead of __FILE__; drop static f32_show/f32_read decls
  // (declared extern BEND_VIS in bend_rt.h).
  let globalsImpl = mustSliceBetween(
    globalsRaw,
    "static u64*    CORPUS;",
    "\n#else\n",
    "host globals",
  );
  globalsImpl = mustReplace(
    globalsImpl,
    "static u32    KEEP_WORDS;",
    "BEND_VIS u32    KEEP_WORDS;",
    "KEEP_WORDS global",
  );
  globalsImpl = mustReplace(
    globalsImpl,
    "static u32    CUBE_LOG = 7;",
    "BEND_VIS u32    CUBE_LOG = 7;",
    "CUBE_LOG global",
  );
  globalsImpl = mustReplace(
    globalsImpl,
    "static u32    bank_lock;",
    "BEND_VIS u32    bank_lock;",
    "bank_lock global",
  );
  globalsImpl = mustReplace(
    globalsImpl,
    "#embed __FILE__",
    '#embed "bend_dev.c"',
    "BEND_SRC #embed",
  );
  globalsImpl = mustReplace(
    globalsImpl,
    "static Term f32_show(Env e, Term x);\nstatic Term f32_read(Env e, Term s);\n",
    "",
    "f32_show/f32_read static fwd decls",
  );

  // 3. Slice raw[1]: extract host-only Err section and the 7 non-inline functions
  const errHostBlock = mustSliceBetween(
    r1,
    "static const char* ERR_TEXT[] =",
    "\n#define err_spun(e, n) 0",
    "err host block",
  );
  const errTrapBlock = mustSliceBetween(
    r1,
    "// Flush if free, report the fault, then re-raise its signal.\n",
    "\n#endif\n",
    "err_trap block",
  );
  let errImpl = errHostBlock + "\n\n" + errTrapBlock + "\n";
  errImpl = mustReplace(
    errImpl,
    "OUTLINE void err_fail(const char* msg) {",
    "BEND_RT_OUTLINE void err_fail(const char* msg) {",
    "err_fail def",
  );
  errImpl = mustReplace(
    errImpl,
    "static void err_post(u64* H, u32 code) {",
    "BEND_VIS void err_post(u64* H, u32 code) {",
    "err_post def",
  );

  const fullErrIf = mustSliceBetween(
    r1,
    "#if DEVICE\n\nINLINE void err_post",
    "\n#endif\n",
    "Err #if DEVICE block",
  );
  let headerBody = mustReplace(
    r1,
    fullErrIf + "\n#endif\n",
    "#define err_spun(e, n) 0\n",
    "Err #if DEVICE replacement",
  );
  const spinsMarkIdx = headerBody.lastIndexOf("// Spins\n");
  if (spinsMarkIdx < 0) {
    throw new Error("comp_split: missing '// Spins' marker in raw[1]");
  }
  headerBody = headerBody.slice(0, spinsMarkIdx).trimEnd() + "\n";

  const extractions: [string, string, [string, string] | null][] = [
    ["OUTLINE void heap_hand(", "heap_hand", ["OUTLINE void heap_hand(", "BEND_RT_OUTLINE void heap_hand("]],
    ["OUTLINE u64 heap_alloc_miss(", "heap_alloc_miss", ["OUTLINE u64 heap_alloc_miss(", "BEND_RT_OUTLINE u64 heap_alloc_miss("]],
    ["OUTLINE Term rfc_wrap(", "rfc_wrap", ["OUTLINE Term rfc_wrap(", "BEND_RT_OUTLINE Term rfc_wrap("]],
    ["FAR void term_drop(", "term_drop", ["FAR void term_drop(", "BEND_RT_FAR void term_drop("]],
    ["FAR u64 span_fade(", "span_fade", ["FAR u64 span_fade(", "BEND_RT_FAR u64 span_fade("]],
    ["OUTLINE Term blk_copy(", "blk_copy", ["OUTLINE Term blk_copy(", "BEND_RT_OUTLINE Term blk_copy("]],
    ["static u32 root_take(", "root_take", null],
  ];
  const extractedList: string[] = [];
  for (const [prefix, label, rewrite] of extractions) {
    let fn: string;
    [headerBody, fn] = extractTopLevelFn(headerBody, prefix, label);
    if (rewrite !== null) {
      fn = mustReplace(fn, rewrite[0], rewrite[1], label + " visibility");
    }
    extractedList.push(fn.trimEnd());
  }

  // 4. Slice raw[3]: runtime WL_CASE entries go in bend_tables.c; Monk..Requests go in bend_rt.c
  const runtimeSegs = mustSliceBetween(
    r3,
    "  WL_CASE(FID_ENTER)",
    "\n#if DEVICE\n",
    "runtime WL_CASE entries",
  );
  let postSegs = mustSliceBetween(r3, "// Monk\n", null, "Monk..Requests");
  postSegs = mustReplace(
    postSegs,
    "Effect io_eff_rows[sizeof CID_T / sizeof *CID_T];",
    "Effect io_eff_rows[CID_LEN];",
    "io_eff_rows size",
  );
  postSegs = mustReplace(
    postSegs,
    "static Term f32_show(Env e, Term x) {",
    "BEND_VIS Term f32_show(Env e, Term x) {",
    "f32_show def",
  );
  postSegs = mustReplace(
    postSegs,
    "static Term f32_read(Env e, Term s) {",
    "BEND_VIS Term f32_read(Env e, Term s) {",
    "f32_read def",
  );

  return {
    hostHeaders,
    dialectHost,
    types,
    constants,
    globalsImpl,
    tablesDecl,
    inlineHelpers: headerBody,
    errImpl,
    extractedImpls: extractedList.join("\n\n"),
    runtimeSegs,
    postSegs,
    mainSection: r4,
  };
}

// Module Partitioning and Sharding
// ================================

function segModuleKey(seg: Comp.CSeg): string {
  const colon = seg.def.indexOf(":");
  if (colon >= 0) {
    return seg.def.slice(0, colon);
  }
  return seg.base ? MOD_KEY_BASE : MOD_KEY_MAIN;
}

function segRootDef(seg: Comp.CSeg): string {
  const dollar = seg.def.indexOf("$");
  return dollar >= 0 ? seg.def.slice(0, dollar) : seg.def;
}

function modHash(modKey: string): string {
  return crypto.createHash("sha256").update(modKey).digest("hex").slice(0, 8);
}

function sanitizeStem(modKey: string): string {
  if (modKey === MOD_KEY_MAIN) return "m__main";
  if (modKey === MOD_KEY_BASE) return "m__base";
  let clean = modKey.replace(/[^A-Za-z0-9_]/g, "_");
  if (clean.length === 0) {
    clean = "mod";
  }
  if (clean.length > MAX_STEM_LEN) {
    clean = clean.slice(0, MAX_STEM_LEN - 9) + "_" + modHash(modKey);
  }
  return "m_" + clean;
}

function segByteLen(seg: Comp.CSeg): number {
  let bytes = 0;
  for (let i = 0; i < seg.lines.length; i += 1) {
    bytes += seg.lines[i].length + 1;
  }
  return bytes;
}

function buildShards(
  p: Comp.CProgram,
  maxShardLines: number,
  maxShardBytes: number,
  maxShardSegs: number,
): Shard[] {
  // Partition spins and segs by Bend module, preserving root-def locality
  // while sub-sharding oversized root-def groups so a single huge continuation
  // does not drag dozens of sibling continuations onto one CPU core.
  type Group = {
    root: string;
    spins: Comp.CSeg[];
    segs: Comp.CSeg[];
    lines: number;
    bytes: number;
    count: number;
  };
  const byMod = new Map<string, Map<string, Group>>();

  const addItem = (seg: Comp.CSeg) => {
    const modKey = segModuleKey(seg);
    let groups = byMod.get(modKey);
    if (groups === undefined) {
      groups = new Map();
      byMod.set(modKey, groups);
    }
    const root = segRootDef(seg);
    let group = groups.get(root);
    if (group === undefined) {
      group = { root, spins: [], segs: [], lines: 0, bytes: 0, count: 0 };
      groups.set(root, group);
    }
    if (seg.native) {
      group.spins.push(seg);
    } else {
      group.segs.push(seg);
    }
    group.lines += seg.lines.length;
    group.bytes += segByteLen(seg);
    group.count += 1;
  };

  for (const spin of p.spins) addItem(spin);
  for (const seg of p.segs) addItem(seg);

  const sortedMods = [...byMod.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const usedFiles = new Set<string>(RESERVED_FILES);
  const shards: Shard[] = [];

  for (const modKey of sortedMods) {
    const groups = [...byMod.get(modKey)!.values()];
    type Bucket = { spins: Comp.CSeg[]; segs: Comp.CSeg[]; lines: number; bytes: number; count: number };
    const buckets: Bucket[] = [];
    let cur: Bucket = { spins: [], segs: [], lines: 0, bytes: 0, count: 0 };

    const flush = () => {
      if (cur.count > 0) {
        buckets.push(cur);
        cur = { spins: [], segs: [], lines: 0, bytes: 0, count: 0 };
      }
    };

    const exceeds = (b: Bucket, lines: number, bytes: number, count: number): boolean =>
      b.count > 0 &&
      (b.lines + lines > maxShardLines ||
        b.bytes + bytes > maxShardBytes ||
        b.count + count > maxShardSegs);

    for (const group of groups) {
      const groupOversized =
        group.count > 1 &&
        (group.lines > maxShardLines ||
          group.bytes > maxShardBytes ||
          group.count > maxShardSegs);

      if (groupOversized) {
        flush();
        const items: Comp.CSeg[] = [...group.spins, ...group.segs];
        for (const item of items) {
          const itemLines = item.lines.length;
          const itemBytes = segByteLen(item);
          if (exceeds(cur, itemLines, itemBytes, 1)) {
            flush();
          }
          if (item.native) cur.spins.push(item);
          else cur.segs.push(item);
          cur.lines += itemLines;
          cur.bytes += itemBytes;
          cur.count += 1;
        }
        continue;
      }

      if (exceeds(cur, group.lines, group.bytes, group.count)) {
        flush();
      }
      cur.spins.push(...group.spins);
      cur.segs.push(...group.segs);
      cur.lines += group.lines;
      cur.bytes += group.bytes;
      cur.count += group.count;
    }
    flush();

    // Check EVERY candidate shard filename against usedFiles so neither
    // sanitized-name collisions nor Foo_0 vs sharded Foo_0 can ever alias.
    const candidateNames = (stem: string): string[] =>
      buckets.length === 1
        ? [`${stem}.c`]
        : buckets.map((_, i) => `${stem}_${i}.c`);

    let stem = sanitizeStem(modKey);
    let names = candidateNames(stem);
    if (names.some((n) => usedFiles.has(n))) {
      stem = `${stem}_${modHash(modKey)}`;
      names = candidateNames(stem);
      for (let salt = 1; names.some((n) => usedFiles.has(n)); salt += 1) {
        names = candidateNames(`${stem}_${salt}`);
      }
    }
    for (let i = 0; i < buckets.length; i += 1) {
      usedFiles.add(names[i]);
      shards.push({ file: names[i], spins: buckets[i].spins, segs: buckets[i].segs });
    }
  }

  return shards;
}

// Symbol Scanning and File Formatting (Zero-Join Streaming Scanner)
// =================================================================

type ScannedIds = {
  readonly cids: Set<string>;
  readonly fids: Set<string>;
  readonly tabs: Set<string>;
};

function newScannedIds(): ScannedIds {
  return { cids: new Set(), fids: new Set(), tabs: new Set() };
}

function scanTextInto(text: string, out: ScannedIds): void {
  ID_SCAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ID_SCAN_RE.exec(text)) !== null) {
    const id = m[0];
    if (id.charCodeAt(0) === 67 /* C */) out.cids.add(id);
    else if (id.charCodeAt(0) === 70 /* F */) out.fids.add(id);
    else out.tabs.add(id);
  }
}

function scanLinesInto(lines: readonly string[], out: ScannedIds): void {
  for (let i = 0; i < lines.length; i += 1) {
    scanTextInto(lines[i], out);
  }
}

function shapeMacros(p: Comp.CProgram, ids: IdTable): string {
  const reg = (f: string, k = p.regN) =>
    [...Array(k).keys()].map((i) => f.replaceAll("#", String(i))).join(" ");
  const lines = [
    `#define STAT_LEN ${p.img.length}`,
    `#define CID_LEN ${ids.cidLen}`,
    `#define WL_RESW ${p.resw}`,
    `#define BANGS ${p.bangs}`,
    `#define WL_BANK Term ${p.ws.join(", ")};`,
    "#define WL_LOAD(A, N) do { " +
      reg("if ((N) <= #) break; r# = e.mem[(A) + #];") +
      " } while (0);",
    `#define WL_LAST(X) switch (war) { ${reg("case #: r# = (X); break;")} }`,
    `#define WL_SAVE(V) ${reg("(V)[#] = r#;", p.resw)}`,
    `#define WL_TAKE(V) ${reg("r# = (V)[#];", p.resw)}`,
    `#define WL_SIG Env e, DEV Term* sp, u32 seq, u32 rn, Term ${p.ws.join(", Term ")}`,
    `#define WL_ALL e, sp, seq, rn, ${p.ws.join(", ")}`,
    `#define MAIN_FID ${ids.fids.get(p.mainFid)!}`,
    `#define BLK_SHR ${p.blkShr}`,
    ...HEADER_FID_NAMES.map((f) => `#define ${f} ${ids.fids.get(f)!}`),
  ];
  for (const rtCid of HEADER_CID_NAMES) {
    const id = ids.cids.get(rtCid);
    if (id !== undefined) {
      lines.push(`#define ${rtCid} ${id}`);
    }
  }
  return lines.join("\n");
}

function renderBendRtH(p: Comp.CProgram, rt: SplitRuntime, ids: IdTable): string {
  return [
    "#ifndef BEND_RT_H",
    "#define BEND_RT_H",
    "",
    "#pragma clang fp contract(off)",
    "#include <stdint.h>",
    "#include <stdbool.h>",
    "#include <stddef.h>",
    "#include <math.h>",
    "#include <stdatomic.h>",
    "",
    rt.dialectHost,
    "",
    rt.types.trimEnd(),
    "",
    rt.constants.trimEnd(),
    "",
    rt.tablesDecl.trimEnd(),
    "",
    shapeMacros(p, ids),
    "",
    "typedef PRESERVE(preserve_none) Term WlFnSig(WL_SIG);",
    "#define WL_DECL BEND_VIS __attribute__((noinline)) WlFnSig",
    "typedef WlFnSig *WlFn;",
    "",
    "// External runtime globals, tables, and non-inline functions",
    "extern BEND_VIS u32 KEEP_WORDS;",
    "extern BEND_VIS u32 CUBE_LOG;",
    "extern BEND_VIS u32 bank_lock;",
    "extern BEND_VIS const Fid FID_T[];",
    "extern BEND_VIS const Cid CID_T[];",
    "extern BEND_VIS const WlFn wl_tab[];",
    "extern WL_DECL WL_FID_ENTER;",
    "extern WL_DECL WL_FID_EXIT;",
    "extern BEND_RT_OUTLINE void err_fail(const char* msg);",
    "extern BEND_VIS void err_post(u64* H, u32 code);",
    "extern BEND_RT_OUTLINE void heap_hand(Env e, u32 cls);",
    "extern BEND_RT_OUTLINE u64 heap_alloc_miss(Env e, u32 cls);",
    "extern BEND_RT_OUTLINE Term rfc_wrap(Env e, Term t, u32 cnt);",
    "extern BEND_RT_FAR void term_drop(Env e, Term t);",
    "extern BEND_RT_FAR u64 span_fade(Env e, Term t, u64 src, u32 n);",
    "extern BEND_RT_OUTLINE Term blk_copy(Env e, Term a);",
    "extern BEND_VIS Term f32_show(Env e, Term x);",
    "extern BEND_VIS Term f32_read(Env e, Term s);",
    "",
    rt.inlineHelpers.trimEnd(),
    "",
    "#endif",
    "",
  ].join("\n");
}

function emitIdDefines(
  cids: Iterable<string>,
  fids: Iterable<string>,
  ids: IdTable,
): string[] {
  const out: string[] = [];
  for (const mac of [...cids].sort()) {
    if (HEADER_IDS.has(mac)) continue;
    const val = ids.cids.get(mac);
    if (val !== undefined) out.push(`#define ${mac} ${val}`);
  }
  for (const mac of [...fids].sort()) {
    if (HEADER_IDS.has(mac)) continue;
    const val = ids.fids.get(mac);
    if (val !== undefined) out.push(`#define ${mac} ${val}`);
  }
  return out;
}

// Compute compile-time STAT_OFF matching bend_rt.h macros so bend_stat.bin
// can be verified by _Static_assert in bend_stat.c.
function computeStatOff(resw: number): bigint {
  const LINE = 16n;
  const PAGE_LEN = 128n;
  const CUBE = 128n * 128n;
  const NCLS_ALL = 32n;
  const RING_WORDS = (1n << 10n) + 2n;
  const STAK_LEN = 1n << 11n;
  const H_ROOT_WORD = 4n * LINE;
  const H_BANK = H_ROOT_WORD + BigInt(resw);
  const pageUp = (n: bigint): bigint => (n + PAGE_LEN - 1n) & ~(PAGE_LEN - 1n);
  const ALC_OFF = pageUp(H_BANK + 3n * NCLS_ALL);
  const RING_OFF = ALC_OFF + CUBE * 2n * NCLS_ALL;
  const STAK_OFF = RING_OFF + CUBE * RING_WORDS;
  return STAK_OFF + CUBE * STAK_LEN;
}

const STAT_UINT_RE = /^(?:\(u(?:32|64)\))?(\d+)(?:ull|u)?$/;
const STAT_PAK_RE = /^term_pak\((CID_[A-Za-z0-9_]+),\s*(\d+)(?:ull|u)?\)$/;
const STAT_CTR_OFF_RE =
  /^term_ctr\((CID_[A-Za-z0-9_]+),\s*STAT_OFF\s*\+\s*(\d+)(?:ull|u)?\)$/;
const STAT_CTR_ABS_RE = /^term_ctr\((CID_[A-Za-z0-9_]+),\s*(\d+)(?:ull|u)?\)$/;

const U64_MAX = (1n << 64n) - 1n;
const LOC_MAX = (1n << 40n) - 1n;

// Encodes p.img into raw little-endian u64 bytes for #embed "bend_stat.bin".
// Returns null if empty or if any entry has an unrecognized expression shape,
// causing renderBendStat to fall back to a standard C initializer array.
function encodeStatImg(
  img: readonly string[],
  cids: ReadonlyMap<string, number>,
  resw: number,
): { bytes: Uint8Array; statOff: bigint } | null {
  if (img.length === 0) return null;
  const statOff = computeStatOff(resw);
  const buf = Buffer.allocUnsafe(img.length * 8);
  for (let i = 0; i < img.length; i += 1) {
    const s = img[i].trim();
    let val: bigint;
    let m: RegExpExecArray | null;
    if ((m = STAT_UINT_RE.exec(s)) !== null) {
      val = BigInt(m[1]);
      if (val < 0n || val > U64_MAX) return null;
    } else if ((m = STAT_PAK_RE.exec(s)) !== null) {
      const cid = cids.get(m[1]);
      if (cid === undefined) return null;
      const loc = BigInt(m[2]);
      if (loc < 0n || loc > LOC_MAX) return null;
      val = (1n << 56n) | (BigInt(cid) << 40n) | loc;
    } else if ((m = STAT_CTR_OFF_RE.exec(s)) !== null) {
      const cid = cids.get(m[1]);
      if (cid === undefined) return null;
      const loc = statOff + BigInt(m[2]);
      if (loc < 0n || loc > LOC_MAX) return null;
      val = (2n << 56n) | (BigInt(cid) << 40n) | loc;
    } else if ((m = STAT_CTR_ABS_RE.exec(s)) !== null) {
      const cid = cids.get(m[1]);
      if (cid === undefined) return null;
      const loc = BigInt(m[2]);
      if (loc < 0n || loc > LOC_MAX) return null;
      val = (2n << 56n) | (BigInt(cid) << 40n) | loc;
    } else {
      return null;
    }
    buf.writeBigUInt64LE(val, i * 8);
  }
  return { bytes: buf, statOff };
}

function renderBendStat(
  p: Comp.CProgram,
  ids: IdTable,
): { cSource: string; binBytes: Uint8Array | null } {
  const encoded = encodeStatImg(p.img, ids.cids, p.resw);
  if (encoded !== null) {
    const digest = crypto.createHash("sha256").update(encoded.bytes).digest("hex");
    const cSource = [
      '#include "bend_rt.h"',
      "",
      `/* bend_stat.bin sha256: ${digest} */`,
      "#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__",
      '#error "bend_stat.bin requires a little-endian host"',
      "#endif",
      `_Static_assert(STAT_OFF == ${encoded.statOff}ull, "STAT_OFF mismatch with bend_stat.bin");`,
      '_Static_assert(TAG_PAK == 1ull && TAG_CTR == 2ull, "TAG constants mismatch with bend_stat.bin");',
      '_Static_assert(term_make(TAG_CTR, 1ull, 2ull) == ((2ull << 56) | (1ull << 40) | 2ull), "term_make layout mismatch");',
      '_Static_assert(sizeof(u64) == 8, "u64 size mismatch");',
      "",
      "#pragma clang diagnostic push",
      '#pragma clang diagnostic ignored "-Wc23-extensions"',
      "BEND_VIS _Alignas(u64) const unsigned char STAT_IMG[] = {",
      '#embed "bend_stat.bin"',
      "};",
      "#pragma clang diagnostic pop",
      "",
      '_Static_assert(sizeof(STAT_IMG) == (size_t)STAT_LEN * sizeof(u64), "bend_stat.bin length mismatch");',
      "",
    ].join("\n");
    return { cSource, binBytes: encoded.bytes };
  }

  const scanned = newScannedIds();
  scanLinesInto(p.img, scanned);
  const idDefs = emitIdDefines(scanned.cids, scanned.fids, ids);
  const cSource = [
    '#include "bend_rt.h"',
    "",
    ...idDefs,
    ...(idDefs.length > 0 ? [""] : []),
    `BEND_VIS const u64 STAT_IMG[] = { ${p.img.join(", ") || 0} };`,
    "",
  ].join("\n");
  return { cSource, binBytes: null };
}

function renderBendTablesC(p: Comp.CProgram, ids: IdTable): string {
  const scanned = newScannedIds();
  for (const [r] of p.tabs) {
    scanTextInto(r, scanned);
  }
  const idDefs = emitIdDefines(scanned.cids, scanned.fids, ids);

  const entryBySlot = new Array<Comp.CEntry | null>(ids.wlTabLen).fill(null);
  for (const e of p.entries) {
    entryBySlot[ids.fids.get(e.fid)!] = e;
  }
  const cidBySlot = new Array<Comp.CCid | null>(ids.cidLen).fill(null);
  for (const c of p.cids) {
    cidBySlot[ids.cids.get(c.mac)!] = c;
  }

  const exitSlot = ids.fids.get("FID_EXIT")!;
  const fwdDecls = p.entries
    .filter((e) => !HEADER_IDS.has(e.fid))
    .map((e) => `extern WL_DECL WL_${e.fid};`);
  const fidRows = entryBySlot.map((e) =>
    e === null
      ? "{ 0, 0, 0, 0 }"
      : `{ ${[e.arity, e.resw, e.bangs, e.nofk].map(Number).join(", ")} }`,
  );
  const cidRows = cidBySlot.map((c) =>
    c === null
      ? "{ 0, 0, 0 }"
      : `{ ${[c.arity, c.hot, c.spine].map(Number).join(", ")} }`,
  );
  const wlTabRows = entryBySlot.map((e, slot) =>
    slot === exitSlot ? "WL_FID_EXIT" : e !== null ? `WL_${e.fid}` : "WL_FID_DEAD",
  );
  const tabDefs = p.tabs.map(([r, i]) => `BEND_VIS const u64 TAB_${i}[] = { ${r} };`);

  return [
    '#include "bend_rt.h"',
    "",
    ...idDefs,
    ...(idDefs.length > 0 ? [""] : []),
    ...fwdDecls,
    "extern WL_DECL WL_FID_DEAD;",
    "",
    `BEND_VIS const Fid FID_T[${ids.wlTabLen}] = { ${fidRows.join(", ")} };`,
    `BEND_VIS const Cid CID_T[${ids.cidLen}] = { ${cidRows.join(", ")} };`,
    ...tabDefs,
    `BEND_VIS const WlFn wl_tab[${ids.wlTabLen}] = { ${wlTabRows.join(", ")} };`,
    "",
  ].join("\n");
}

function renderBendEntryC(rt: SplitRuntime, ids: IdTable): string {
  const scanned = newScannedIds();
  scanTextInto(rt.runtimeSegs, scanned);
  const idDefs = emitIdDefines(scanned.cids, scanned.fids, ids);

  return [
    '#include "bend_rt.h"',
    "",
    ...idDefs,
    ...(idDefs.length > 0 ? [""] : []),
    HOST_SEGS_MODE,
    "",
    "WL_FN WL_FID_DEAD(WL_SIG) {",
    "  err_post(e.mem, ERR_FIDS);",
    "  return 0;",
    "}",
    "",
    rt.runtimeSegs,
    "",
  ].join("\n");
}

function renderBendRtC(
  p: Comp.CProgram,
  rt: SplitRuntime,
  ids: IdTable,
  statBinary: boolean,
): string {
  // Emit all CID_* and FID_* macros into bend_rt.c (compiled once) so foreign
  // C effects in p.reqs can freely use preprocessor token-pasting macros
  // (e.g. CID_Foo_##name) that a lexical token scanner cannot detect.
  const idDefs = emitIdDefines(ids.cids.keys(), ids.fids.keys(), ids);
  const statExtern = statBinary
    ? "extern BEND_VIS const unsigned char STAT_IMG[];"
    : "extern BEND_VIS const u64 STAT_IMG[];";

  const workLoop = [
    "FAR Term work_loop(Env e, DEV Term* sp, Term t, u32 seq);",
    "",
    "static Term work_loop(Env e, DEV Term* sp, Term t, u32 seq) {",
    "  WL_BANK",
    "  u32 rn = 0;",
    "  r0 = t;",
    "  return WL_FID_ENTER(WL_ALL);",
    "}",
  ].join("\n");

  return [
    rt.hostHeaders.trimEnd(),
    "",
    '#include "bend_rt.h"',
    "",
    statExtern,
    "",
    ...idDefs,
    ...(idDefs.length > 0 ? [""] : []),
    rt.globalsImpl.trimEnd(),
    "",
    rt.errImpl.trimEnd(),
    "",
    rt.extractedImpls,
    "",
    workLoop,
    "",
    rt.postSegs.trimEnd(),
    "",
    p.reqs,
    "",
    rt.mainSection.trimEnd(),
    "",
  ].join("\n");
}

function renderBendDevC(p: Comp.CProgram, ids: IdTable): string {
  // Emit a self-contained device-only C source using the exact same ID table
  // so host and GPU share identical FID/CID numbering in CORPUS memory.
  const entryBySlot = new Array<Comp.CEntry | null>(ids.wlTabLen).fill(null);
  for (const e of p.entries) {
    entryBySlot[ids.fids.get(e.fid)!] = e;
  }
  const cidBySlot = new Array<Comp.CCid | null>(ids.cidLen).fill(null);
  for (const c of p.cids) {
    cidBySlot[ids.cids.get(c.mac)!] = c;
  }
  const reg = (f: string, k = p.regN) =>
    [...Array(k).keys()].map((i) => f.replaceAll("#", String(i))).join(" ");

  const cidDefs = [...ids.cids.entries()].map(([m, i]) => `#define ${m} ${i}`);
  const fidDefs = [...ids.fids.entries()].map(([m, i]) => `#define ${m} ${i}`);
  const devSpins = p.spins.filter((s) => s.dev);
  const devSegs = p.segs.filter((s) => s.dev);
  const scanned = newScannedIds();
  for (const s of devSpins) scanLinesInto(s.lines, scanned);
  for (const s of devSegs) scanLinesInto(s.lines, scanned);

  const defs = [
    ...cidDefs,
    ...fidDefs,
    `CONSTV Fid FID_T[] = { ${entryBySlot
      .map((e) =>
        e === null
          ? "{ 0, 0, 0, 0 }"
          : `{ ${[e.arity, e.resw, e.bangs, e.nofk].map(Number).join(", ")} }`,
      )
      .join(", ")} };`,
    `CONSTV Cid CID_T[] = { ${cidBySlot
      .map((c) =>
        c === null
          ? "{ 0, 0, 0 }"
          : `{ ${[c.arity, c.hot, c.spine].map(Number).join(", ")} }`,
      )
      .join(", ")} };`,
    `#define STAT_LEN ${p.img.length}`,
    `#define WL_RESW ${p.resw}`,
    `#define BANGS ${p.bangs}`,
    `#define WL_BANK Term ${p.ws.join(", ")};`,
    "#define WL_LOAD(A, N) do { " +
      reg("if ((N) <= #) break; r# = e.mem[(A) + #];") +
      " } while (0);",
    `#define WL_LAST(X) switch (war) { ${reg("case #: r# = (X); break;")} }`,
    `#define WL_SAVE(V) ${reg("(V)[#] = r#;", p.resw)}`,
    `#define WL_TAKE(V) ${reg("r# = (V)[#];", p.resw)}`,
    `#define WL_SIG Env e, DEV Term* sp, u32 seq, u32 rn, Term ${p.ws.join(", Term ")}`,
    `#define WL_ALL e, sp, seq, rn, ${p.ws.join(", ")}`,
    `#define WL_TABLE ${p.entries.map((s) => `WL_X(${s.fid})`).join(" ")} WL_X(FID_EXIT)`,
    `#define MAIN_FID ${p.mainFid}`,
    `#define BLK_SHR ${p.blkShr}`,
  ];
  const tabs = [
    defs.join("\n"),
    ...p.tabs
      .filter(([, i]) => scanned.tabs.has(`TAB_${i}`))
      .map(([r, i]) => `CONSTV u64 TAB_${i}[] = { ${r} };`),
  ].join("\n\n");
  // #if DEVICE never reads STAT_IMG (the host copies STAT_IMG into CORPUS at
  // H + STAT_OFF before launching the GPU kernel), so omit the potentially
  // multi-megabyte literal array from bend_dev.c / BEND_SRC[].
  const img = [
    devSpins.map((s) => s.head + ";").join("\n"),
    ...devSpins.map((s) => s.lines.join("\n")),
  ]
    .filter((s) => s.length > 0)
    .join("\n\n");
  const text = devSegs.map((s) => s.lines.join("\n")).join("\n\n");
  const body = String.raw({ raw: p.raw }, tabs, img, text, "");
  // Guard so accidental host compilation of *.c yields a harmless empty TU.
  return [
    "#if defined(__METAL_VERSION__) || defined(__CUDACC_RTC__)",
    body,
    "#else",
    "typedef int bend_dev_host_unused_;",
    "#endif",
    "",
  ].join("\n");
}

function parseSpinHead(head: string): { qual: "INLINE" | "DFAR" | "FAR"; sig: string } {
  const m = /^(INLINE|DFAR|FAR) (Term spin_[A-Za-z0-9_]+\([^)]*\))$/.exec(head);
  if (m === null) {
    throw new Error(`comp_split: unexpected spin signature '${head}'`);
  }
  return { qual: m[1] as "INLINE" | "DFAR" | "FAR", sig: m[2] };
}

function renderShard(
  shard: Shard,
  ids: IdTable,
  spinByFid: ReadonlyMap<string, Comp.CSeg>,
  exportedSpins: ReadonlySet<string>,
  entryFids: ReadonlySet<string>,
  tabIndices: ReadonlySet<string>,
): string {
  const localSpinFids = new Set(shard.spins.map((s) => s.fid));
  const localSegFids = new Set(shard.segs.map((s) => s.fid));

  // Stream-scan lines in place without allocating an intermediate joined copy.
  const scanned = newScannedIds();
  const extSpins = new Set<string>();
  const refSegFids = new Set<string>(localSegFids);

  const scanItem = (item: Comp.CSeg) => {
    scanLinesInto(item.lines, scanned);
    for (const ref of item.refs) {
      if (spinByFid.has(ref)) {
        if (!localSpinFids.has(ref)) extSpins.add(ref);
      } else if (entryFids.has(ref)) {
        refSegFids.add(ref);
        scanned.fids.add(ref);
      }
    }
  };
  for (const spin of shard.spins) scanItem(spin);
  for (const seg of shard.segs) scanItem(seg);
  for (const fid of scanned.fids) {
    if (entryFids.has(fid)) {
      refSegFids.add(fid);
    }
  }

  const idDefs = emitIdDefines(scanned.cids, scanned.fids, ids);
  const tabDecls = [...scanned.tabs]
    .filter((t) => tabIndices.has(t))
    .sort()
    .map((t) => `extern BEND_VIS const u64 ${t}[];`);

  const wlDecls = [...refSegFids]
    .filter((f) => !HEADER_IDS.has(f))
    .sort()
    .map((f) => `extern WL_DECL WL_${f};`);

  const extSpinDecls = [...extSpins].sort().map((fid) => {
    const spin = spinByFid.get(fid)!;
    const { qual, sig } = parseSpinHead(spin.head!);
    const vis = qual === "FAR" ? "BEND_RT_FAR" : "BEND_VIS";
    return `extern ${vis} ${sig};`;
  });

  const localSpinDecls: string[] = [];
  const localSpinBodies: string[] = [];
  for (const spin of shard.spins) {
    const { qual, sig } = parseSpinHead(spin.head!);
    if (exportedSpins.has(spin.fid)) {
      const vis = qual === "FAR" ? "BEND_RT_FAR" : "extern BEND_VIS inline";
      localSpinDecls.push(`${vis} ${sig};`);
      localSpinBodies.push([`${vis} ${sig} {`, ...spin.lines.slice(1)].join("\n"));
    } else {
      localSpinDecls.push(`${spin.head!};`);
      localSpinBodies.push(spin.lines.join("\n"));
    }
  }

  const parts: string[] = ['#include "bend_rt.h"'];
  if (idDefs.length > 0) parts.push(idDefs.join("\n"));
  if (tabDecls.length > 0) parts.push(tabDecls.join("\n"));
  if (wlDecls.length > 0) parts.push(wlDecls.join("\n"));
  if (extSpinDecls.length > 0) parts.push(extSpinDecls.join("\n"));
  if (localSpinDecls.length > 0) parts.push(localSpinDecls.join("\n"));
  if (localSpinBodies.length > 0) parts.push(localSpinBodies.join("\n\n"));
  if (shard.segs.length > 0) {
    parts.push(HOST_SEGS_MODE);
    parts.push(shard.segs.map((s) => s.lines.join("\n")).join("\n\n"));
  }
  return parts.join("\n\n") + "\n";
}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`comp_split: ${name} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

// Public API
// ==========

export function compile_book_split(
  book: Bend.Book,
  opts: SplitOptions = {},
): SplitOutput {
  const maxShardLines = validatePositiveInt(
    opts.maxShardLines ?? DEFAULT_MAX_SHARD_LINES,
    "maxShardLines",
  );
  const maxShardBytes = validatePositiveInt(
    opts.maxShardBytes ?? DEFAULT_MAX_SHARD_BYTES,
    "maxShardBytes",
  );
  const maxShardSegs = validatePositiveInt(
    opts.maxShardSegs ?? DEFAULT_MAX_SHARD_SEGS,
    "maxShardSegs",
  );
  const p = Comp.c_program(book);
  const rt = splitRuntime(p.raw);
  const ids = assignIds(p, opts.prevIds);
  const shards = buildShards(p, maxShardLines, maxShardBytes, maxShardSegs);

  // Determine which spins are called from another shard (those get hidden
  // external linkage; shard-local spins remain static inline / FAR).
  const spinOwner = new Map<string, string>();
  const spinByFid = new Map<string, Comp.CSeg>();
  for (const shard of shards) {
    for (const spin of shard.spins) {
      spinOwner.set(spin.fid, shard.file);
      spinByFid.set(spin.fid, spin);
    }
  }
  const exportedSpins = new Set<string>();
  for (const shard of shards) {
    for (const spin of shard.spins) {
      for (const ref of spin.refs) {
        const owner = spinOwner.get(ref);
        if (owner !== undefined && owner !== shard.file) exportedSpins.add(ref);
      }
    }
    for (const seg of shard.segs) {
      for (const ref of seg.refs) {
        const owner = spinOwner.get(ref);
        if (owner !== undefined && owner !== shard.file) exportedSpins.add(ref);
      }
    }
  }

  const entryFids = new Set(p.entries.map((e) => e.fid));
  const tabIndices = new Set(p.tabs.map(([, i]) => `TAB_${i}`));

  const files = new Map<string, string | Uint8Array>();
  const putFile = (name: string, content: string | Uint8Array) => {
    if (files.has(name)) {
      throw new Error(`comp_split: duplicate generated filename '${name}'`);
    }
    files.set(name, content);
  };

  const stat = renderBendStat(p, ids);
  putFile("bend_rt.h", renderBendRtH(p, rt, ids));
  putFile("bend_tables.c", renderBendTablesC(p, ids));
  putFile("bend_entry.c", renderBendEntryC(rt, ids));
  putFile("bend_stat.c", stat.cSource);
  if (stat.binBytes !== null) {
    putFile("bend_stat.bin", stat.binBytes);
  }
  putFile("bend_rt.c", renderBendRtC(p, rt, ids, stat.binBytes !== null));
  if (p.bangs > 0) {
    putFile("bend_dev.c", renderBendDevC(p, ids));
  }
  for (const shard of shards) {
    putFile(
      shard.file,
      renderShard(shard, ids, spinByFid, exportedSpins, entryFids, tabIndices),
    );
    // Release line arrays once formatted to reduce peak heap on large builds.
    for (const seg of shard.segs) seg.lines = [];
    for (const spin of shard.spins) spin.lines = [];
  }
  const splitIds: SplitIds = { cids: ids.cids, fids: ids.fids };
  putFile("bend_ids.json", formatSplitIds(splitIds));

  const sources = [
    "bend_rt.c",
    "bend_tables.c",
    "bend_entry.c",
    "bend_stat.c",
    ...shards.map((s) => s.file),
  ];
  return { files, sources, ids: splitIds, bangs: p.bangs };
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

// Materializes a SplitOutput directory without touching mtimes of byte-identical
// files, and removes stale Bend-generated files from previous emissions.
export function write_split_dir(
  dir: string,
  files: ReadonlyMap<string, string | Uint8Array>,
  forbidden?: ReadonlySet<string>,
): void {
  const target = path.resolve(dir);
  if (forbidden !== undefined && forbidden.size > 0) {
    for (const name of files.keys()) {
      const full = path.join(target, name);
      const real = fs.existsSync(full) ? fs.realpathSync(full) : full;
      if (forbidden.has(real) || forbidden.has(full)) {
        throw new Error(`refusing to overwrite input file: ${full}`);
      }
    }
  }
  fs.mkdirSync(target, { recursive: true });
  for (const [name, content] of files) {
    if (
      name.length === 0 ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("\0")
    ) {
      throw new Error(`unsafe split output filename: ${JSON.stringify(name)}`);
    }
    const full = path.join(target, name);
    const next = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const st = lstatOrNull(full);
    if (st !== null && st.isFile() && st.size === next.byteLength) {
      if (fs.readFileSync(full).equals(next)) {
        continue;
      }
    }
    const tmp = `${full}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(tmp, next);
      fs.renameSync(tmp, full);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }
  for (const existing of fs.readdirSync(target)) {
    if (GENERATED_FILE_RE.test(existing) && !files.has(existing)) {
      const full = path.join(target, existing);
      if (forbidden !== undefined && (forbidden.has(full) || (fs.existsSync(full) && forbidden.has(fs.realpathSync(full))))) {
        continue;
      }
      fs.rmSync(full, { force: true });
    }
  }
}

function hasOnPath(exe: string): boolean {
  const dirs = (process.env.PATH ?? "").split(path.delimiter);
  for (const d of dirs) {
    if (!d) continue;
    try {
      fs.accessSync(path.join(d, exe), fs.constants.X_OK);
      return true;
    } catch {
      // keep searching
    }
  }
  return false;
}

// Compiles a split C directory in parallel across CPU cores and links `bin`,
// mirroring single-file cli_build's GPU, Objective-C, X11, and ALSA rules.
export async function build_split_dir(
  bin: string,
  dir: string,
  sources: readonly string[],
  ccFind: (gpu: boolean) => string,
  say: (fd: number, text: string) => void,
): Promise<void> {
  const rtH = fs.readFileSync(path.join(dir, "bend_rt.h"), "utf8");
  const rtC = fs.readFileSync(path.join(dir, "bend_rt.c"), "utf8");
  const mac = process.platform === "darwin";
  const cuda =
    [process.env.CUDA_HOME, process.env.CUDA_PATH, "/usr/local/cuda", "/opt/cuda"]
      .find((d) => d && fs.existsSync(d + "/include/nvrtc.h")) ?? "";
  const uses = !/^#define BANGS\s+0$/m.test(rtH);
  const bangs = uses && (mac || cuda !== "");
  if (uses && !bangs) {
    say(
      2,
      "bend: no CUDA toolkit (include/nvrtc.h under $CUDA_HOME," +
        " $CUDA_PATH, /usr/local/cuda or /opt/cuda), so ! runs on the CPU\n",
    );
  }
  const cc = ccFind(bangs);
  const objc =
    mac && (bangs || /^#import /m.test(rtC))
      ? ["-x", "objective-c", "-fobjc-arc", "-fmodules"]
      : [];
  const libs = [
    ["X11", "X11", "dl"],
    ["alsa", "asound"],
  ].flatMap(([h, ...ls]) =>
    !mac && rtC.includes("#include <" + h + "/") ? ls.map((l) => "-l" + l) : [],
  );
  const rtGpuCompile = !bangs
    ? []
    : mac
      ? ["-DBEND_METAL=1"]
      : ["-DBEND_CUDA=1", "-I" + cuda + "/include"];
  const gpuLink = !bangs
    ? []
    : mac
      ? ["-framework", "Metal", "-framework", "Foundation"]
      : ["-L" + cuda + "/lib64", "-L" + cuda + "/lib", "-lcuda", "-lnvrtc"];
  const env = { ...process.env, BENDRTS: "" };

  const active = new Set<child.ChildProcess>();
  const runProc = (cmd: string, args: readonly string[]): Promise<number> =>
    new Promise((resolve, reject) => {
      const proc = child.spawn(cmd, args, { stdio: "inherit", env });
      active.add(proc);
      proc.on("error", (err) => {
        active.delete(proc);
        reject(err);
      });
      proc.on("close", (code) => {
        active.delete(proc);
        resolve(code ?? 1);
      });
    });

  const abortAll = () => {
    for (const proc of active) {
      proc.kill("SIGTERM");
    }
  };

  // Schedule largest TUs first (LPT) so stragglers start immediately across cores.
  const ordered = sources
    .map((src) => ({ src, size: lstatOrNull(path.join(dir, src))?.size ?? 0 }))
    .sort((a, b) => b.size - a.size || (a.src < b.src ? -1 : a.src > b.src ? 1 : 0))
    .map((e) => e.src);

  const jobs = Math.max(1, Math.min(ordered.length, os.availableParallelism()));
  // Enable ThinLTO when supported (Apple ld64 on macOS, ld.lld on Linux) so
  // hot cross-module spin_* functions inline across translation units at -O3.
  const thinLto =
    process.env.BEND_SPLIT_NO_LTO !== "1" && (mac || hasOnPath("ld.lld"));
  const pchFlags = thinLto ? ["-std=c11", "-O3", "-flto=thin"] : ["-std=c11", "-O3"];
  const tuFlags = thinLto
    ? ["-std=c11", "-O3", "-flto=thin"]
    : ["-std=c11", "-O3", "-mllvm", "-enable-tail-merge=false"];

  const pch = path.join(dir, "bend_rt.h.pch");
  if (
    (await runProc(cc, [
      ...pchFlags,
      "-w",
      "-x",
      "c-header",
      path.join(dir, "bend_rt.h"),
      "-o",
      pch,
    ])) !== 0
  ) {
    throw "Error: " + path.basename(cc) + " failed to precompile bend_rt.h";
  }

  const objs = ordered.map((s) => path.join(dir, s + ".o"));
  let next = 0;
  let failed: string | null = null;
  const worker = async (): Promise<void> => {
    while (failed === null) {
      const i = next++;
      if (i >= ordered.length) return;
      const src = ordered[i];
      const args =
        src === "bend_rt.c"
          ? [...objc, ...rtGpuCompile, ...tuFlags, "-I", dir, "-w", "-c", path.join(dir, src), "-o", objs[i]]
          : [...tuFlags, "-I", dir, "-include-pch", pch, "-w", "-c", path.join(dir, src), "-o", objs[i]];
      const code = await runProc(cc, args);
      if (code !== 0 && failed === null) {
        failed = src;
        abortAll();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: jobs }, () => worker()));
  } catch (error) {
    abortAll();
    throw error;
  }
  if (failed !== null) {
    throw "Error: " + path.basename(cc) + " failed to compile " + failed;
  }

  const ltoLinkArgs = !thinLto
    ? []
    : mac
      ? [
          "-O3",
          "-flto=thin",
          "-Wl,-mllvm,-enable-tail-merge=false",
          "-Wl,-mllvm,-import-instr-limit=600",
        ]
      : [
          "-O3",
          "-flto=thin",
          "-fuse-ld=lld",
          "-Wl,--lto-O3",
          `-Wl,--thinlto-jobs=${jobs}`,
          "-Wl,-mllvm,-enable-tail-merge=false",
          "-Wl,-mllvm,-import-instr-limit=600",
        ];

  const linkArgs = [
    ...(objc.length > 0 ? ["-fobjc-arc", "-fmodules"] : []),
    ...ltoLinkArgs,
    ...objs,
    "-lpthread",
    "-lm",
    ...libs,
    ...gpuLink,
    "-o",
    path.resolve(bin),
  ];
  if ((await runProc(cc, linkArgs)) !== 0) {
    throw "Error: " + path.basename(cc) + " failed to build " + bin;
  }
  if (bangs) {
    if ((await runProc(path.resolve(bin), ["+RTS", "--gpu-build"])) !== 0) {
      throw "Error: " + path.basename(cc) + " failed --gpu-build";
    }
  }
}
