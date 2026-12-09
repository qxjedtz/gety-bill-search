import {
	Connector,
	del,
	type PollResult,
	upsert,
} from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';

export const BUILD_MARKER = '0.1.0';
const DOC_NAMESPACE = 'bill';
const DOCS_PER_BATCH = 200;
const ROWS_PER_YIELD = 800;
const MAX_PREAMBLE_SCAN = 40;

export type Provider = 'wechat' | 'alipay' | 'bank';

export type CanonicalColumn =
	| 'time'
	| 'counterparty'
	| 'direction'
	| 'amount'
	| 'income'
	| 'expense'
	| 'txType'
	| 'payMethod'
	| 'orderNo'
	| 'merchantNo'
	| 'status'
	| 'product'
	| 'note';

export type FileFingerprint = {
	mtime: number;
	size: number;
	hash: string;
	ids: string[];
};

export type State = {
	files?: Record<string, FileFingerprint>;
};

/** Header aliases per canonical column, in normalization order. */
const COLUMN_ALIASES: Record<CanonicalColumn, string[]> = {
	time: [
		'交易时间',
		'交易日期',
		'交易发生时间',
		'交易创建时间',
		'交易成功时间',
		'入账时间',
		'记账日期',
		'发生时间',
		'付款时间',
		'时间',
		'日期',
	],
	counterparty: [
		'交易对方',
		'交易对方户名',
		'对方户名',
		'对方账号',
		'对方',
		'收款方',
		'付款方',
		'商户名称',
		'交易对手',
		'户名',
	],
	direction: [
		'收/支',
		'收支',
		'收支类型',
		'交易方向',
		'借贷标志',
		'借贷',
		'收付标志',
	],
	amount: [
		'金额(元)',
		'交易金额(元)',
		'账户交易金额',
		'交易金额',
		'发生金额',
		'发生额',
		'金额',
	],
	income: [
		'收入',
		'收入金额',
		'收入金额(元)',
		'收入(元)',
		'贷方发生额',
		'存入',
	],
	expense: [
		'支出',
		'支出金额',
		'支出金额(元)',
		'支出(元)',
		'借方发生额',
		'取出',
	],
	txType: ['交易类型', '业务类型', '交易种类', '类型'],
	payMethod: ['支付方式', '支付渠道', '付款方式', '付款银行'],
	orderNo: [
		'交易单号',
		'订单号',
		'交易流水号',
		'流水号',
		'商户订单号',
		'凭证号',
	],
	merchantNo: ['商户单号'],
	status: ['当前状态', '交易状态', '状态'],
	product: ['商品', '商品说明', '商品名称', '交易摘要', '摘要'],
	note: ['备注', '附言', '说明'],
};

const TIME_FALLBACK_OFFSET = '+08:00';

export function normalizeHeader(cell: string): string {
	return cell
		.replace(/^\uFEFF/, '')
		.replace(/[“”＂"'\s]/g, '')
		.replace(/（/g, '(')
		.replace(/）/g, ')')
		.replace(/：/g, ':')
		.replace(/，/g, ',')
		.replace(/[\/:]$/, '')
		.toLowerCase();
}

/** Map each canonical column to its header index (first match wins). */
export function mapColumns(
	headerCells: string[],
): Partial<Record<CanonicalColumn, number>> {
	const mapping: Partial<Record<CanonicalColumn, number>> = {};
	const used = new Set<number>();
	for (const [column, aliases] of Object.entries(COLUMN_ALIASES)) {
		for (let i = 0; i < headerCells.length; i++) {
			if (used.has(i)) continue;
			const cell = normalizeHeader(headerCells[i] ?? '');
			if (aliases.includes(cell)) {
				mapping[column as CanonicalColumn] = i;
				used.add(i);
				break;
			}
		}
	}
	return mapping;
}

/**
 * A header row must have a time-like column plus at least one strong
 * money/party/status column, so summary lines (收/支: …) cannot be
 * mistaken for it.
 */
export function looksLikeHeader(cells: string[]): boolean {
	const mapping = mapColumns(cells);
	if (mapping.time == null) return false;
	return [
		'amount',
		'counterparty',
		'income',
		'expense',
		'direction',
		'orderNo',
		'status',
	].some((column) => mapping[column as CanonicalColumn] != null);
}

export function splitCsvLines(text: string): string[] {
	const lines: string[] = [];
	let current = '';
	let inQuotes = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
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
		} else if (c === '\n') {
			lines.push(current);
			current = '';
		} else if (c === '\r') {
			if (text[i + 1] === '\n') i++;
			lines.push(current);
			current = '';
		} else {
			current += c;
		}
	}
	if (current !== '') lines.push(current);
	return lines;
}

export function parseCsvLine(line: string): string[] {
	const cells: string[] = [];
	let current = '';
	let inQuotes = false;
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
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
		} else if (c === ',') {
			cells.push(current);
			current = '';
		} else if (c === '"') {
			inQuotes = true;
		} else {
			current += c;
		}
	}
	cells.push(current);
	return cells;
}

const PREAMBLE_PREFIXES = [
	'微信支付账单明细',
	'微信账单',
	'账单明细',
	'导出时间',
	'起始时间',
	'收支统计',
	'#',
	'---',
];

/** Index of the header row, or -1 when no recognizable CSV table. */
export function findHeaderRow(lines: string[]): number {
	for (let i = 0; i < Math.min(lines.length, MAX_PREAMBLE_SCAN); i++) {
		const trimmed = (lines[i] ?? '').trim();
		if (trimmed === '') continue;
		if (PREAMBLE_PREFIXES.some((p) => trimmed.startsWith(p))) continue;
		const cells = parseCsvLine(trimmed).map((c) => c.trim());
		if (looksLikeHeader(cells)) return i;
	}
	return -1;
}

export function detectProvider(
	headerCells: string[],
	fileName: string,
): Provider {
	const name = fileName.toLowerCase();
	if (name.includes('微信') || name.includes('wechat')) return 'wechat';
	if (name.includes('支付宝') || name.includes('alipay')) return 'alipay';
	const normalized = headerCells.map(normalizeHeader);
	if (normalized.includes('交易来源地') || normalized.includes('资金状态')) {
		return 'alipay';
	}
	if (normalized.includes('交易单号') || normalized.includes('商户单号')) {
		return 'wechat';
	}
	return 'bank';
}

/** Decode statement bytes: strict UTF-8 first, then GB18030 (GBK superset). */
export function decodeStatement(bytes: Uint8Array): string {
	if (
		bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb &&
		bytes[2] === 0xbf
	) {
		return new TextDecoder('utf-8').decode(bytes.subarray(3));
	}
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return new TextDecoder('gb18030').decode(bytes);
	}
}

export function canonicalDirection(raw: string): 'in' | 'out' | '' {
	const v = raw.replace(/[\s""'']/g, '');
	if (v === '') return '';
	if (v.startsWith('不計') || v.startsWith('不计')) return '';
	if (/^(收|收入|入|贷|cr)/i.test(v)) return 'in';
	if (/^(支|支出|费用|出|借|dr)/i.test(v)) return 'out';
	return '';
}

export function canonicalAmount(raw: string): string {
	const cleaned = (raw ?? '').replace(/[¥￥元,\s，、]/g, '');
	const match = cleaned.match(/^([+-]?)(\d+(?:\.\d*)?)$/);
	if (!match) return (raw ?? '').trim();
	const sign = match[1] ?? '';
	const value = Number(match[2]);
	if (!Number.isFinite(value)) return (raw ?? '').trim();
	return `${sign}${value.toFixed(2)}`;
}

export type ParsedTime = { rfc3339: string; date: string; time: string };

export function parseTradeTime(raw: string): ParsedTime | null {
	const v = (raw ?? '').trim().replace(/^[Tt]/, '');
	if (v === '') return null;
	const m = v.match(
		/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/,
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
	if (
		!(y >= 1970 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)
	) {
		return null;
	}
	const hh = String(Number(hour ?? 0)).padStart(2, '0');
	const mi = String(Number(minute ?? 0)).padStart(2, '0');
	const ss = String(Number(second ?? 0)).padStart(2, '0');
	const date = `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${
		String(d).padStart(2, '0')
	}`;
	const time = `${hh}:${mi}:${ss}`;
	return { date, time, rfc3339: `${date}T${time}${TIME_FALLBACK_OFFSET}` };
}

/** Deterministic 16-hex hash (double-seeded FNV-1a) over the raw line. */
export function hashLine(input: string): string {
	const seeds = [0x811c9dc5, 0x01000193];
	const parts: string[] = [];
	for (const seed of seeds) {
		let h = seed;
		for (let i = 0; i < input.length; i++) {
			h ^= input.charCodeAt(i) & 0xff;
			h = Math.imul(h, 0x01000193);
			h ^= (input.charCodeAt(i) >> 8) & 0xff;
			h = Math.imul(h, 0x01000193);
		}
		parts.push((h >>> 0).toString(16).padStart(8, '0'));
	}
	return parts.join('');
}

export type TransactionDoc = {
	id: string;
	title: string;
	content: string;
	doc_updated_at: string;
	doc_type: string;
	metadata: Record<string, string>;
};

/**
 * Net signed amount: prefer the single money column; otherwise derive it
 * from separate income/expense columns (expense is outflow, its sign is
 * inverted; a negative expense is treated as a reversal inflow).
 */
export function resolveAmount(
	pick: (column: CanonicalColumn) => string,
): string {
	const direct = pick('amount');
	if (direct.trim() !== '') return canonicalAmount(direct);
	const income = canonicalAmount(pick('income')).trim();
	const expense = canonicalAmount(pick('expense')).trim();
	const isNumeric = (v: string) => /^[+-]?\d+(?:\.\d+)?$/.test(v);
	const incomeValue = isNumeric(income) ? Number(income) : null;
	const expenseValue = isNumeric(expense) ? Number(expense) : null;
	if (incomeValue == null && expenseValue == null) return '';
	const net = (incomeValue ?? 0) - (expenseValue ?? 0);
	return toSignedFixed(net);
}

function toSignedFixed(value: number): string {
	const rounded = Math.round(value * 100) / 100;
	const abs = Math.abs(rounded).toFixed(2);
	if (Object.is(rounded, -0)) return abs;
	return `${rounded < 0 ? '-' : '+'}${abs}`;
}

export function rowToDoc(
	line: string,
	provider: Provider,
	relPath: string,
	mapping: Partial<Record<CanonicalColumn, number>>,
	fallbackTime: string,
): TransactionDoc | null {
	const cells = parseCsvLine(line).map((c) => c.trim());
	const nonEmpty = cells.filter((c) => c !== '').length;
	if (nonEmpty < 2) return null;
	const pick = (column: CanonicalColumn): string => {
		const idx = mapping[column];
		return idx == null ? '' : cells[idx] ?? '';
	};
	const directionRaw = pick('direction');
	const amount = resolveAmount(pick);
	let direction = canonicalDirection(directionRaw);
	if (direction === '' && amount.startsWith('-')) direction = 'out';
	if (direction === '' && amount.startsWith('+')) direction = 'in';
	const signedAmount = direction === 'in'
		? `+${amount.replace(/^[+-]/, '')}`
		: direction === 'out'
		? `-${amount.replace(/^[+-]/, '')}`
		: amount;
	const parsedTime = parseTradeTime(pick('time')) ??
		parseTradeTime(fallbackTime) ??
		null;
	const rfc3339 = parsedTime?.rfc3339 ?? fallbackTime;
	const counterparty = pick('counterparty');
	const dirLabel = direction === 'in'
		? '收入'
		: direction === 'out'
		? '支出'
		: directionRaw;
	const titleParts = [
		signedAmount,
		dirLabel,
		counterparty || '未知对方',
		parsedTime?.date ?? '',
	];
	const labelPairs: Array<[string, string]> = [
		[
			'时间',
			parsedTime ? `${parsedTime.date} ${parsedTime.time}` : pick('time'),
		],
		['交易对方', counterparty],
		['收/支', dirLabel],
		['金额', signedAmount],
		['交易类型', pick('txType')],
		['支付方式', pick('payMethod')],
		['商品', pick('product')],
		['当前状态', pick('status')],
		['订单号', pick('orderNo')],
		['商户单号', pick('merchantNo')],
		['备注', pick('note')],
	];
	const content = labelPairs
		.filter(([, value]) => value !== '')
		.map(([label, value]) => `${label}: ${value}`)
		.join(' | ');
	if (content === '') return null;
	return {
		id: `${provider}:${relPath}:${hashLine(line)}`,
		title: titleParts.filter((p) => p !== '').join(' '),
		content,
		doc_updated_at: rfc3339,
		doc_type: `${DOC_NAMESPACE}:${provider}`,
		metadata: {
			provider,
			source_file: relPath,
			amount: signedAmount,
			counterparty,
		},
	};
}

export function mtimeToIso(mtimeMs: number): string {
	const d = new Date(mtimeMs);
	const pad = (n: number, w = 2) => String(n).padStart(w, '0');
	const offsetMinutes = -d.getTimezoneOffset();
	const sign = offsetMinutes >= 0 ? '+' : '-';
	const abs = Math.abs(offsetMinutes);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${
		pad(d.getHours())
	}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(abs / 60 | 0)}:${
		pad(abs % 60)
	}`;
}

async function* walkCsvFiles(
	dir: string,
): AsyncGenerator<{ path: string; relPath: string }> {
	for await (const entry of Deno.readDir(dir)) {
		const path = `${dir}/${entry.name}`;
		const relPath = entry.name;
		if (entry.isDirectory) {
			for await (const nested of walkCsvFiles(path)) {
				yield {
					path: nested.path,
					relPath: `${relPath}/${nested.relPath}`,
				};
			}
			continue;
		}
		if (entry.isFile && entry.name.toLowerCase().endsWith('.csv')) {
			yield { path, relPath };
		}
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export default class BillSearchConnector extends Connector<
	ManifestConfig,
	State
> {
	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		const root = (this.config?.statements_dir ?? '').trim();
		if (root === '') {
			throw new Error(
				'statements_dir 未配置：请在连接器设置中选择账单 CSV 文件夹。',
			);
		}
		console.info(`账单搜索 build ${BUILD_MARKER}: scanning ${root}`);
		const previous = lastStateFiles(this.lastState);
		const nextFiles: Record<string, FileFingerprint> = {};
		const seenRelPaths = new Set<string>();

		for await (const file of walkCsvFiles(root)) {
			this.signal.throwIfAborted();
			seenRelPaths.add(file.relPath);
			const stat = await Deno.stat(file.path);
			const bytes = await Deno.readFile(file.path);
			const fingerprint: FileFingerprint = {
				mtime: Math.round(stat.mtime?.getTime() ?? 0),
				size: bytes.length,
				hash: hashLine(decodeStatement(bytes)).slice(0, 16),
				ids: [],
			};
			const before = previous[file.relPath];
			if (
				before != null && before.size === fingerprint.size &&
				before.hash === fingerprint.hash
			) {
				nextFiles[file.relPath] = before;
				continue;
			}
			const { updates, ids } = await this.indexFile(
				bytes,
				file.relPath,
				fingerprint,
			);
			fingerprint.ids = ids;
			nextFiles[file.relPath] = fingerprint;
			console.info(
				`索引 ${file.relPath}：${ids.length} 笔交易` +
					(before == null ? '（新文件）' : '（内容变化）'),
			);
			for (let i = 0; i < updates.length; i += DOCS_PER_BATCH) {
				const chunk = updates.slice(i, i + DOCS_PER_BATCH);
				const last = i + DOCS_PER_BATCH >= updates.length;
				yield last
					? { updates: chunk, state: { files: nextFiles } }
					: { updates: chunk };
				this.signal.throwIfAborted();
				await sleep(0);
			}
			if (updates.length === 0) {
				yield { updates: [], state: { files: nextFiles } };
			}
		}

		// Files that disappeared: delete the docs they contributed.
		const deletes: ReturnType<typeof del>[] = [];
		for (const [relPath, old] of Object.entries(previous)) {
			if (!seenRelPaths.has(relPath)) {
				deletes.push(...old.ids.map((id) => del(id)));
			}
		}
		if (deletes.length > 0) {
			console.info(`删除已移除文件的 ${deletes.length} 条记录`);
			for (let i = 0; i < deletes.length; i += DOCS_PER_BATCH) {
				const chunk = deletes.slice(i, i + DOCS_PER_BATCH);
				const last = i + DOCS_PER_BATCH >= deletes.length;
				yield last
					? { updates: chunk, state: { files: nextFiles } }
					: { updates: chunk };
			}
		}
		// Final frame so the committed state always covers every tracked file,
		// including unchanged ones enumerated after the last change.
		yield { updates: [], state: { files: nextFiles } };
		console.info(
			`账单搜索同步完成：跟踪 ${Object.keys(nextFiles).length} 个文件` +
				(deletes.length > 0 ? `，删除 ${deletes.length} 条` : ''),
		);
	}

	private async indexFile(
		bytes: Uint8Array,
		relPath: string,
		fingerprint: FileFingerprint,
	): Promise<{ updates: ReturnType<typeof upsert>[]; ids: string[] }> {
		const text = decodeStatement(bytes);
		const lines = splitCsvLines(text);
		const headerIndex = findHeaderRow(lines);
		const fallbackTime = mtimeToIso(fingerprint.mtime);
		const updates: ReturnType<typeof upsert>[] = [];
		const ids: string[] = [];
		if (headerIndex < 0) {
			console.warn(`跳过 ${relPath}：未识别到表头，可能不是账单 CSV`);
			return { updates, ids };
		}
		const headerCells = parseCsvLine(lines[headerIndex] ?? '').map((c) =>
			c.trim()
		);
		const mapping = mapColumns(headerCells);
		const provider = detectProvider(headerCells, relPath);
		for (let i = headerIndex + 1; i < lines.length; i++) {
			if ((i - headerIndex) % ROWS_PER_YIELD === 0) {
				this.signal.throwIfAborted();
				console.info(`解析 ${relPath}：第 ${i - headerIndex} 行…`);
				await sleep(0);
			}
			const line = (lines[i] ?? '').trim();
			if (
				line === '' || line.startsWith('#') ||
				line.startsWith('---')
			) {
				continue;
			}
			const doc = rowToDoc(
				line,
				provider,
				relPath,
				mapping,
				fallbackTime,
			);
			if (doc == null) continue;
			ids.push(doc.id);
			updates.push(upsert(doc));
		}
		return { updates, ids };
	}
}

export function lastStateFiles(state: State | null | undefined): Record<
	string,
	FileFingerprint
> {
	const files = state?.files;
	if (files == null || typeof files !== 'object') return {};
	return files as Record<string, FileFingerprint>;
}
