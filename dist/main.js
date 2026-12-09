// src/index.ts
import {
  Connector,
  del,
  upsert
} from "@gety-ai/connector-sdk";
var BUILD_MARKER = "0.1.0";
var DOC_NAMESPACE = "bill";
var DOCS_PER_BATCH = 200;
var ROWS_PER_YIELD = 800;
var MAX_PREAMBLE_SCAN = 40;
var COLUMN_ALIASES = {
  time: [
    "\u4EA4\u6613\u65F6\u95F4",
    "\u4EA4\u6613\u65E5\u671F",
    "\u4EA4\u6613\u53D1\u751F\u65F6\u95F4",
    "\u4EA4\u6613\u521B\u5EFA\u65F6\u95F4",
    "\u4EA4\u6613\u6210\u529F\u65F6\u95F4",
    "\u5165\u8D26\u65F6\u95F4",
    "\u8BB0\u8D26\u65E5\u671F",
    "\u53D1\u751F\u65F6\u95F4",
    "\u4ED8\u6B3E\u65F6\u95F4",
    "\u65F6\u95F4",
    "\u65E5\u671F"
  ],
  counterparty: [
    "\u4EA4\u6613\u5BF9\u65B9",
    "\u4EA4\u6613\u5BF9\u65B9\u6237\u540D",
    "\u5BF9\u65B9\u6237\u540D",
    "\u5BF9\u65B9\u8D26\u53F7",
    "\u5BF9\u65B9",
    "\u6536\u6B3E\u65B9",
    "\u4ED8\u6B3E\u65B9",
    "\u5546\u6237\u540D\u79F0",
    "\u4EA4\u6613\u5BF9\u624B",
    "\u6237\u540D"
  ],
  direction: [
    "\u6536/\u652F",
    "\u6536\u652F",
    "\u6536\u652F\u7C7B\u578B",
    "\u4EA4\u6613\u65B9\u5411",
    "\u501F\u8D37\u6807\u5FD7",
    "\u501F\u8D37",
    "\u6536\u4ED8\u6807\u5FD7"
  ],
  amount: [
    "\u91D1\u989D(\u5143)",
    "\u4EA4\u6613\u91D1\u989D(\u5143)",
    "\u8D26\u6237\u4EA4\u6613\u91D1\u989D",
    "\u4EA4\u6613\u91D1\u989D",
    "\u53D1\u751F\u91D1\u989D",
    "\u53D1\u751F\u989D",
    "\u91D1\u989D"
  ],
  income: [
    "\u6536\u5165",
    "\u6536\u5165\u91D1\u989D",
    "\u6536\u5165\u91D1\u989D(\u5143)",
    "\u6536\u5165(\u5143)",
    "\u8D37\u65B9\u53D1\u751F\u989D",
    "\u5B58\u5165"
  ],
  expense: [
    "\u652F\u51FA",
    "\u652F\u51FA\u91D1\u989D",
    "\u652F\u51FA\u91D1\u989D(\u5143)",
    "\u652F\u51FA(\u5143)",
    "\u501F\u65B9\u53D1\u751F\u989D",
    "\u53D6\u51FA"
  ],
  txType: ["\u4EA4\u6613\u7C7B\u578B", "\u4E1A\u52A1\u7C7B\u578B", "\u4EA4\u6613\u79CD\u7C7B", "\u7C7B\u578B"],
  payMethod: ["\u652F\u4ED8\u65B9\u5F0F", "\u652F\u4ED8\u6E20\u9053", "\u4ED8\u6B3E\u65B9\u5F0F", "\u4ED8\u6B3E\u94F6\u884C"],
  orderNo: [
    "\u4EA4\u6613\u5355\u53F7",
    "\u8BA2\u5355\u53F7",
    "\u4EA4\u6613\u6D41\u6C34\u53F7",
    "\u6D41\u6C34\u53F7",
    "\u5546\u6237\u8BA2\u5355\u53F7",
    "\u51ED\u8BC1\u53F7"
  ],
  merchantNo: ["\u5546\u6237\u5355\u53F7"],
  status: ["\u5F53\u524D\u72B6\u6001", "\u4EA4\u6613\u72B6\u6001", "\u72B6\u6001"],
  product: ["\u5546\u54C1", "\u5546\u54C1\u8BF4\u660E", "\u5546\u54C1\u540D\u79F0", "\u4EA4\u6613\u6458\u8981", "\u6458\u8981"],
  note: ["\u5907\u6CE8", "\u9644\u8A00", "\u8BF4\u660E"]
};
var TIME_FALLBACK_OFFSET = "+08:00";
function normalizeHeader(cell) {
  return cell.replace(/^\uFEFF/, "").replace(/[“”＂"'\s]/g, "").replace(/（/g, "(").replace(/）/g, ")").replace(/：/g, ":").replace(/，/g, ",").replace(/[\/:]$/, "").toLowerCase();
}
function mapColumns(headerCells) {
  const mapping = {};
  const used = /* @__PURE__ */ new Set();
  for (const [column, aliases] of Object.entries(COLUMN_ALIASES)) {
    for (let i = 0; i < headerCells.length; i++) {
      if (used.has(i)) continue;
      const cell = normalizeHeader(headerCells[i] ?? "");
      if (aliases.includes(cell)) {
        mapping[column] = i;
        used.add(i);
        break;
      }
    }
  }
  return mapping;
}
function looksLikeHeader(cells) {
  const mapping = mapColumns(cells);
  if (mapping.time == null) return false;
  return [
    "amount",
    "counterparty",
    "income",
    "expense",
    "direction",
    "orderNo",
    "status"
  ].some((column) => mapping[column] != null);
}
function splitCsvLines(text) {
  const lines = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      current += c;
      if (c === '"') {
        if (text[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      }
    } else if (c === '"') {
      current += c;
      inQuotes = true;
    } else if (c === "\n") {
      lines.push(current);
      current = "";
    } else if (c === "\r") {
      if (text[i + 1] === "\n") i++;
      lines.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  if (current !== "") lines.push(current);
  return lines;
}
function parseCsvLine(line) {
  const cells = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += c;
      }
    } else if (c === ",") {
      cells.push(current);
      current = "";
    } else if (c === '"') {
      inQuotes = true;
    } else {
      current += c;
    }
  }
  cells.push(current);
  return cells;
}
var PREAMBLE_PREFIXES = [
  "\u5FAE\u4FE1\u652F\u4ED8\u8D26\u5355\u660E\u7EC6",
  "\u5FAE\u4FE1\u8D26\u5355",
  "\u8D26\u5355\u660E\u7EC6",
  "\u5BFC\u51FA\u65F6\u95F4",
  "\u8D77\u59CB\u65F6\u95F4",
  "\u6536\u652F\u7EDF\u8BA1",
  "#",
  "---"
];
function findHeaderRow(lines) {
  for (let i = 0; i < Math.min(lines.length, MAX_PREAMBLE_SCAN); i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "") continue;
    if (PREAMBLE_PREFIXES.some((p) => trimmed.startsWith(p))) continue;
    const cells = parseCsvLine(trimmed).map((c) => c.trim());
    if (looksLikeHeader(cells)) return i;
  }
  return -1;
}
function detectProvider(headerCells, fileName) {
  const name = fileName.toLowerCase();
  if (name.includes("\u5FAE\u4FE1") || name.includes("wechat")) return "wechat";
  if (name.includes("\u652F\u4ED8\u5B9D") || name.includes("alipay")) return "alipay";
  const normalized = headerCells.map(normalizeHeader);
  if (normalized.includes("\u4EA4\u6613\u6765\u6E90\u5730") || normalized.includes("\u8D44\u91D1\u72B6\u6001")) {
    return "alipay";
  }
  if (normalized.includes("\u4EA4\u6613\u5355\u53F7") || normalized.includes("\u5546\u6237\u5355\u53F7")) {
    return "wechat";
  }
  return "bank";
}
function decodeStatement(bytes) {
  if (bytes.length >= 3 && bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}
function canonicalDirection(raw) {
  const v = raw.replace(/[\s""'']/g, "");
  if (v === "") return "";
  if (v.startsWith("\u4E0D\u8A08") || v.startsWith("\u4E0D\u8BA1")) return "";
  if (/^(收|收入|入|贷|cr)/i.test(v)) return "in";
  if (/^(支|支出|费用|出|借|dr)/i.test(v)) return "out";
  return "";
}
function canonicalAmount(raw) {
  const cleaned = (raw ?? "").replace(/[¥￥元,\s，、]/g, "");
  const match = cleaned.match(/^([+-]?)(\d+(?:\.\d*)?)$/);
  if (!match) return (raw ?? "").trim();
  const sign = match[1] ?? "";
  const value = Number(match[2]);
  if (!Number.isFinite(value)) return (raw ?? "").trim();
  return `${sign}${value.toFixed(2)}`;
}
function parseTradeTime(raw) {
  const v = (raw ?? "").trim().replace(/^[Tt]/, "");
  if (v === "") return null;
  const m = v.match(
    /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/
  );
  let year, month, day, hour, minute, second;
  if (m) {
    [, year, month, day, hour, minute, second] = m;
  } else {
    const compact = v.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?$/);
    if (!compact) return null;
    [, year, month, day, hour, minute, second] = compact;
  }
  const y = Number(year);
  const mo = Number(month);
  const d = Number(day);
  if (!(y >= 1970 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) {
    return null;
  }
  const hh = String(Number(hour ?? 0)).padStart(2, "0");
  const mi = String(Number(minute ?? 0)).padStart(2, "0");
  const ss = String(Number(second ?? 0)).padStart(2, "0");
  const date = `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const time = `${hh}:${mi}:${ss}`;
  return { date, time, rfc3339: `${date}T${time}${TIME_FALLBACK_OFFSET}` };
}
function hashLine(input) {
  const seeds = [2166136261, 16777619];
  const parts = [];
  for (const seed of seeds) {
    let h = seed;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i) & 255;
      h = Math.imul(h, 16777619);
      h ^= input.charCodeAt(i) >> 8 & 255;
      h = Math.imul(h, 16777619);
    }
    parts.push((h >>> 0).toString(16).padStart(8, "0"));
  }
  return parts.join("");
}
function resolveAmount(pick) {
  const direct = pick("amount");
  if (direct.trim() !== "") return canonicalAmount(direct);
  const income = canonicalAmount(pick("income")).trim();
  const expense = canonicalAmount(pick("expense")).trim();
  const isNumeric = (v) => /^[+-]?\d+(?:\.\d+)?$/.test(v);
  const incomeValue = isNumeric(income) ? Number(income) : null;
  const expenseValue = isNumeric(expense) ? Number(expense) : null;
  if (incomeValue == null && expenseValue == null) return "";
  const net = (incomeValue ?? 0) - (expenseValue ?? 0);
  return toSignedFixed(net);
}
function toSignedFixed(value) {
  const rounded = Math.round(value * 100) / 100;
  const abs = Math.abs(rounded).toFixed(2);
  if (Object.is(rounded, -0)) return abs;
  return `${rounded < 0 ? "-" : "+"}${abs}`;
}
function rowToDoc(line, provider, relPath, mapping, fallbackTime) {
  const cells = parseCsvLine(line).map((c) => c.trim());
  const nonEmpty = cells.filter((c) => c !== "").length;
  if (nonEmpty < 2) return null;
  const pick = (column) => {
    const idx = mapping[column];
    return idx == null ? "" : cells[idx] ?? "";
  };
  const directionRaw = pick("direction");
  const amount = resolveAmount(pick);
  let direction = canonicalDirection(directionRaw);
  if (direction === "" && amount.startsWith("-")) direction = "out";
  if (direction === "" && amount.startsWith("+")) direction = "in";
  const signedAmount = direction === "in" ? `+${amount.replace(/^[+-]/, "")}` : direction === "out" ? `-${amount.replace(/^[+-]/, "")}` : amount;
  const parsedTime = parseTradeTime(pick("time")) ?? parseTradeTime(fallbackTime) ?? null;
  const rfc3339 = parsedTime?.rfc3339 ?? fallbackTime;
  const counterparty = pick("counterparty");
  const dirLabel = direction === "in" ? "\u6536\u5165" : direction === "out" ? "\u652F\u51FA" : directionRaw;
  const titleParts = [
    signedAmount,
    dirLabel,
    counterparty || "\u672A\u77E5\u5BF9\u65B9",
    parsedTime?.date ?? ""
  ];
  const labelPairs = [
    [
      "\u65F6\u95F4",
      parsedTime ? `${parsedTime.date} ${parsedTime.time}` : pick("time")
    ],
    ["\u4EA4\u6613\u5BF9\u65B9", counterparty],
    ["\u6536/\u652F", dirLabel],
    ["\u91D1\u989D", signedAmount],
    ["\u4EA4\u6613\u7C7B\u578B", pick("txType")],
    ["\u652F\u4ED8\u65B9\u5F0F", pick("payMethod")],
    ["\u5546\u54C1", pick("product")],
    ["\u5F53\u524D\u72B6\u6001", pick("status")],
    ["\u8BA2\u5355\u53F7", pick("orderNo")],
    ["\u5546\u6237\u5355\u53F7", pick("merchantNo")],
    ["\u5907\u6CE8", pick("note")]
  ];
  const content = labelPairs.filter(([, value]) => value !== "").map(([label, value]) => `${label}: ${value}`).join(" | ");
  if (content === "") return null;
  return {
    id: `${provider}:${relPath}:${hashLine(line)}`,
    title: titleParts.filter((p) => p !== "").join(" "),
    content,
    doc_updated_at: rfc3339,
    doc_type: `${DOC_NAMESPACE}:${provider}`,
    metadata: {
      provider,
      source_file: relPath,
      amount: signedAmount,
      counterparty
    }
  };
}
function mtimeToIso(mtimeMs) {
  const d = new Date(mtimeMs);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const offsetMinutes = -d.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(abs / 60 | 0)}:${pad(abs % 60)}`;
}
async function* walkCsvFiles(dir) {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    const relPath = entry.name;
    if (entry.isDirectory) {
      for await (const nested of walkCsvFiles(path)) {
        yield {
          path: nested.path,
          relPath: `${relPath}/${nested.relPath}`
        };
      }
      continue;
    }
    if (entry.isFile && entry.name.toLowerCase().endsWith(".csv")) {
      yield { path, relPath };
    }
  }
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
var BillSearchConnector = class extends Connector {
  async *poll() {
    const root = (this.config?.statements_dir ?? "").trim();
    if (root === "") {
      throw new Error(
        "statements_dir \u672A\u914D\u7F6E\uFF1A\u8BF7\u5728\u8FDE\u63A5\u5668\u8BBE\u7F6E\u4E2D\u9009\u62E9\u8D26\u5355 CSV \u6587\u4EF6\u5939\u3002"
      );
    }
    console.info(`\u8D26\u5355\u641C\u7D22 build ${BUILD_MARKER}: scanning ${root}`);
    const previous = lastStateFiles(this.lastState);
    const nextFiles = {};
    const seenRelPaths = /* @__PURE__ */ new Set();
    for await (const file of walkCsvFiles(root)) {
      this.signal.throwIfAborted();
      seenRelPaths.add(file.relPath);
      const stat = await Deno.stat(file.path);
      const bytes = await Deno.readFile(file.path);
      const fingerprint = {
        mtime: Math.round(stat.mtime?.getTime() ?? 0),
        size: bytes.length,
        hash: hashLine(decodeStatement(bytes)).slice(0, 16),
        ids: []
      };
      const before = previous[file.relPath];
      if (before != null && before.size === fingerprint.size && before.hash === fingerprint.hash) {
        nextFiles[file.relPath] = before;
        continue;
      }
      const { updates, ids } = await this.indexFile(
        bytes,
        file.relPath,
        fingerprint
      );
      fingerprint.ids = ids;
      nextFiles[file.relPath] = fingerprint;
      console.info(
        `\u7D22\u5F15 ${file.relPath}\uFF1A${ids.length} \u7B14\u4EA4\u6613` + (before == null ? "\uFF08\u65B0\u6587\u4EF6\uFF09" : "\uFF08\u5185\u5BB9\u53D8\u5316\uFF09")
      );
      for (let i = 0; i < updates.length; i += DOCS_PER_BATCH) {
        const chunk = updates.slice(i, i + DOCS_PER_BATCH);
        const last = i + DOCS_PER_BATCH >= updates.length;
        yield last ? { updates: chunk, state: { files: nextFiles } } : { updates: chunk };
        this.signal.throwIfAborted();
        await sleep(0);
      }
      if (updates.length === 0) {
        yield { updates: [], state: { files: nextFiles } };
      }
    }
    const deletes = [];
    for (const [relPath, old] of Object.entries(previous)) {
      if (!seenRelPaths.has(relPath)) {
        deletes.push(...old.ids.map((id) => del(id)));
      }
    }
    if (deletes.length > 0) {
      console.info(`\u5220\u9664\u5DF2\u79FB\u9664\u6587\u4EF6\u7684 ${deletes.length} \u6761\u8BB0\u5F55`);
      for (let i = 0; i < deletes.length; i += DOCS_PER_BATCH) {
        const chunk = deletes.slice(i, i + DOCS_PER_BATCH);
        const last = i + DOCS_PER_BATCH >= deletes.length;
        yield last ? { updates: chunk, state: { files: nextFiles } } : { updates: chunk };
      }
    }
    yield { updates: [], state: { files: nextFiles } };
    console.info(
      `\u8D26\u5355\u641C\u7D22\u540C\u6B65\u5B8C\u6210\uFF1A\u8DDF\u8E2A ${Object.keys(nextFiles).length} \u4E2A\u6587\u4EF6` + (deletes.length > 0 ? `\uFF0C\u5220\u9664 ${deletes.length} \u6761` : "")
    );
  }
  async indexFile(bytes, relPath, fingerprint) {
    const text = decodeStatement(bytes);
    const lines = splitCsvLines(text);
    const headerIndex = findHeaderRow(lines);
    const fallbackTime = mtimeToIso(fingerprint.mtime);
    const updates = [];
    const ids = [];
    if (headerIndex < 0) {
      console.warn(`\u8DF3\u8FC7 ${relPath}\uFF1A\u672A\u8BC6\u522B\u5230\u8868\u5934\uFF0C\u53EF\u80FD\u4E0D\u662F\u8D26\u5355 CSV`);
      return { updates, ids };
    }
    const headerCells = parseCsvLine(lines[headerIndex] ?? "").map(
      (c) => c.trim()
    );
    const mapping = mapColumns(headerCells);
    const provider = detectProvider(headerCells, relPath);
    for (let i = headerIndex + 1; i < lines.length; i++) {
      if ((i - headerIndex) % ROWS_PER_YIELD === 0) {
        this.signal.throwIfAborted();
        console.info(`\u89E3\u6790 ${relPath}\uFF1A\u7B2C ${i - headerIndex} \u884C\u2026`);
        await sleep(0);
      }
      const line = (lines[i] ?? "").trim();
      if (line === "" || line.startsWith("#") || line.startsWith("---")) {
        continue;
      }
      const doc = rowToDoc(
        line,
        provider,
        relPath,
        mapping,
        fallbackTime
      );
      if (doc == null) continue;
      ids.push(doc.id);
      updates.push(upsert(doc));
    }
    return { updates, ids };
  }
};
function lastStateFiles(state) {
  const files = state?.files;
  if (files == null || typeof files !== "object") return {};
  return files;
}
export {
  BUILD_MARKER,
  canonicalAmount,
  canonicalDirection,
  decodeStatement,
  BillSearchConnector as default,
  detectProvider,
  findHeaderRow,
  hashLine,
  lastStateFiles,
  looksLikeHeader,
  mapColumns,
  mtimeToIso,
  normalizeHeader,
  parseCsvLine,
  parseTradeTime,
  resolveAmount,
  rowToDoc,
  splitCsvLines
};
//# sourceMappingURL=main.js.map
