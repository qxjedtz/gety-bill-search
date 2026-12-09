import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import BillSearchConnector, {
	canonicalAmount,
	canonicalDirection,
	decodeStatement,
	detectProvider,
	findHeaderRow,
	hashLine,
	lastStateFiles,
	mapColumns,
	mtimeToIso,
	parseCsvLine,
	parseTradeTime,
	rowToDoc,
	splitCsvLines,
	type State,
} from './index.ts';

const testdataDir = fileURLToPath(new URL('../testdata', import.meta.url));

async function readFixture(name: string): Promise<Uint8Array> {
	return await Deno.readFile(`${testdataDir}/${name}`);
}

function fixtureText(name: string): Promise<string> {
	return readFixture(name).then(decodeStatement);
}

Deno.test('decodeStatement: UTF-8, BOM and GBK fallback', async () => {
	const utf8 = await readFixture('wechat_utf8.csv');
	assert.ok(decodeStatement(utf8).startsWith('微信支付账单明细'));
	const gbk = await readFixture('wechat_gbk.csv');
	assert.ok(decodeStatement(gbk).startsWith('微信支付账单明细'));
	const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
	assert.equal(decodeStatement(bom), 'a');
	// Strictly-invalid UTF-8 must not throw; GB18030 accepts it.
	// D0A1 C3F7 is 小 in GBK.
	const raw = new Uint8Array([0xd0, 0xa1, 0xc3, 0xf7]);
	assert.equal(decodeStatement(raw), '小明');
});

Deno.test('parseCsvLine handles quotes, commas and escaped quotes', () => {
	assert.deepEqual(
		parseCsvLine('a,"b,c","he said ""hi""",d'),
		['a', 'b,c', 'he said "hi"', 'd'],
	);
	assert.deepEqual(parseCsvLine('x,,y'), ['x', '', 'y']);
});

Deno.test('splitCsvLines keeps quoted newlines inside one record', () => {
	const lines = splitCsvLines('1,"two\nlines",3\nplain\n');
	assert.equal(lines.length, 2);
	assert.equal(lines[0], '1,"two\nlines",3');
	assert.ok(!lines[0]!.includes('\n') || lines[0] === '1,"two\nlines",3');
});

Deno.test('findHeaderRow skips WeChat multi-line preamble', async () => {
	const lines = splitCsvLines(await fixtureText('wechat_utf8.csv'));
	const index = findHeaderRow(lines);
	assert.ok(index >= 1);
	assert.equal(lines[index]!.startsWith('交易时间,'), true);
});

Deno.test('findHeaderRow skips Alipay comment rows', async () => {
	const lines = splitCsvLines(await fixtureText('alipay_gbk.csv'));
	const index = findHeaderRow(lines);
	assert.ok(index >= 1);
	assert.equal(lines[index]!.startsWith('交易号,'), true);
});

Deno.test('findHeaderRow works on UTF-8 bank export', async () => {
	const lines = splitCsvLines(await fixtureText('bank_utf8.csv'));
	const index = findHeaderRow(lines);
	assert.equal(lines[index]!.startsWith('交易日期,'), true);
});

Deno.test('findHeaderRow refuses summary lines', () => {
	const lines = [
		'收入：6笔，2,920.00元,,,,',
		'支出：13笔，1,600.00元,,,,',
		'经手人：张三,机 构:,备 注:,时 间：2026年06月01日',
	];
	assert.equal(findHeaderRow(lines), -1);
});

Deno.test('mapColumns normalizes 微信 aliases', async () => {
	const lines = splitCsvLines(await fixtureText('wechat_utf8.csv'));
	const header = parseCsvLine(lines[findHeaderRow(lines)]!);
	const mapping = mapColumns(header);
	assert.equal(header[mapping.time!], '交易时间');
	assert.equal(header[mapping.counterparty!], '交易对方');
	assert.equal(header[mapping.direction!], '收/支');
	assert.equal(header[mapping.amount!], '金额(元)');
	assert.equal(header[mapping.payMethod!], '支付方式');
	assert.equal(header[mapping.orderNo!], '交易单号');
	assert.equal(header[mapping.merchantNo!], '商户单号');
	assert.equal(header[mapping.note!], '备注');
	assert.equal(detectProvider(header, 'wechat_utf8.csv'), 'wechat');
});

Deno.test('detectProvider uses filename and header shape', () => {
	assert.equal(
		detectProvider(['交易日期', '金额'], '随便起的名字.csv'),
		'bank',
	);
	assert.equal(
		detectProvider(
			['交易创建时间', '金额（元）', '交易来源地', '资金状态'],
			'导出.csv',
		),
		'alipay',
	);
});

Deno.test('canonicalDirection covers 微信/借贷/不计', () => {
	assert.equal(canonicalDirection('收入'), 'in');
	assert.equal(canonicalDirection('支出'), 'out');
	assert.equal(canonicalDirection('借'), 'out');
	assert.equal(canonicalDirection('贷'), 'in');
	assert.equal(canonicalDirection('不计收入'), '');
	assert.equal(canonicalDirection('交易成功'), '');
});

Deno.test('canonicalAmount strips currency, fullwidth ￥ and thousands', () => {
	assert.equal(canonicalAmount('¥35.00'), '35.00');
	assert.equal(canonicalAmount('￥1,234.50'), '1234.50');
	assert.equal(canonicalAmount('-2000.00'), '-2000.00');
	assert.equal(canonicalAmount('120'), '120.00');
	assert.equal(canonicalAmount('not-a-number'), 'not-a-number');
});

Deno.test('parseTradeTime handles separators and compact forms', () => {
	assert.equal(
		parseTradeTime('2026-05-01 12:34:56')?.rfc3339,
		'2026-05-01T12:34:56+08:00',
	);
	assert.equal(
		parseTradeTime('2026/5/1')?.rfc3339,
		'2026-05-01T00:00:00+08:00',
	);
	assert.equal(
		parseTradeTime('2026年05月01日 08:30')?.date,
		'2026-05-01',
	);
	assert.equal(
		parseTradeTime('T2026-05-02 13:00:00')?.rfc3339,
		'2026-05-02T13:00:00+08:00',
	);
	assert.equal(parseTradeTime('20260505123000')?.date, '2026-05-05');
	assert.equal(parseTradeTime('garbage'), null);
	assert.equal(parseTradeTime('2026-13-40'), null);
});

Deno.test('rowToDoc maps the WeChat expense row (title and content)', async () => {
	const text = await fixtureText('wechat_utf8.csv');
	const lines = splitCsvLines(text);
	const headerIndex = findHeaderRow(lines);
	const header = parseCsvLine(lines[headerIndex]!);
	const mapping = mapColumns(header);
	const doc = rowToDoc(
		lines[headerIndex + 1]!,
		'wechat',
		'wechat.csv',
		mapping,
		mtimeToIso(Date.now()),
	);
	assert.ok(doc);
	assert.match(doc.id, /^wechat:wechat\.csv:[0-9a-f]{16}$/);
	assert.equal(doc.title, '-35.00 支出 星巴克咖啡 2026-05-01');
	assert.equal(doc.doc_type, 'bill:wechat');
	assert.equal(doc.doc_updated_at, '2026-05-01T12:34:56+08:00');
	assert.ok(doc.content.includes('支付方式: 零钱'));
	assert.ok(doc.content.includes('商品: 拿铁咖啡'));
	assert.equal(doc.metadata.amount, '-35.00');
});

Deno.test('rowToDoc handles quoted comma + newline + escaped quotes', async () => {
	const text = await fixtureText('wechat_utf8.csv');
	const lines = splitCsvLines(text);
	const headerIndex = findHeaderRow(lines);
	const header = parseCsvLine(lines[headerIndex]!);
	const mapping = mapColumns(header);
	const doc = rowToDoc(
		lines[headerIndex + 3]!,
		'wechat',
		'wechat.csv',
		mapping,
		mtimeToIso(Date.now()),
	);
	assert.ok(doc);
	assert.equal(doc.title, '-1234.50 支出 某某超市 2026-05-03');
	// Quotes are stripped and "" unescaped by the parser itself.
	assert.ok(doc.content.includes('商品: 商品A,商品B'));
	assert.ok(doc.content.includes('备注: 备注含"引号"与\n换行的字段'));
});

Deno.test('rowToDoc derives direction from income/expense bank columns', async () => {
	const text = await fixtureText('bank_utf8.csv');
	const lines = splitCsvLines(text);
	const headerIndex = findHeaderRow(lines);
	const header = parseCsvLine(lines[headerIndex]!);
	const mapping = mapColumns(header);
	const docs = lines.slice(headerIndex + 1)
		.map((line) =>
			rowToDoc(line, 'bank', 'bank.csv', mapping, '2026-06-01T00:00:00+08:00')
		)
		.filter((doc) => doc != null);
	assert.equal(docs.length, 5);
	assert.equal(docs[0]!.title, '+15000.00 收入 某某科技有限公司 2026-05-01');
	assert.equal(docs[1]!.title, '-356.80 支出 电力公司 2026-05-02');
	// Plain expense column value: outflow, counterparty missing.
	assert.equal(docs[2]!.title, '-1000.00 支出 未知对方 2026-05-05');
	// Negative expense (冲正 reversal) is treated as an inflow.
	assert.equal(docs[3]!.title, '+2000.00 收入 王五 2026-05-10');
	assert.equal(docs[4]!.title, '-6888.88 支出 某某银行理财 2026-05-12');
});

Deno.test('rowToDoc keeps Alipay 不计支出 unsigned', async () => {
	const text = await fixtureText('alipay_gbk.csv');
	const lines = splitCsvLines(text);
	const headerIndex = findHeaderRow(lines);
	const header = parseCsvLine(lines[headerIndex]!);
	const mapping = mapColumns(header);
	const doc = rowToDoc(
		lines[headerIndex + 3]!,
		'alipay',
		'alipay.csv',
		mapping,
		mtimeToIso(Date.now()),
	);
	assert.ok(doc);
	assert.equal(doc.title, '1080.00 不计支出 商家B 2026-05-03');
	assert.equal(doc.metadata.amount, '1080.00');
});

Deno.test('hashLine is deterministic 16-hex', () => {
	assert.match(hashLine('abc'), /^[0-9a-f]{16}$/);
	assert.equal(hashLine('abc'), hashLine('abc'));
	assert.notEqual(hashLine('abc'), hashLine('abd'));
});

function makeConnector(
	statementsDir: string,
	lastState: State | null = null,
	signal: AbortSignal = new AbortController().signal,
): BillSearchConnector {
	return Object.assign(new BillSearchConnector(), {
		config: { statements_dir: statementsDir },
		lastState,
		signal,
	});
}

async function runPoll(
	connector: BillSearchConnector,
): Promise<State> {
	const results = await Array.fromAsync(connector.poll());
	for (const result of results) {
		for (const update of result.updates) {
			if (update.kind === 'upsert') {
				assert.ok(update.doc.id && update.doc.title);
				assert.match(
					update.doc.doc_updated_at ?? '',
					/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+zZ]/,
				);
			}
		}
	}
	const last = results.at(-1);
	assert.ok(last?.state, 'expected a state-carrying final batch');
	return structuredClone(last!.state) as State;
}

Deno.test('poll indexes all fixture files on first run', async () => {
	const state = await runPoll(makeConnector(testdataDir));
	const files = lastStateFiles(state);
	assert.equal(Object.keys(files).length, 5);
	const allIds = Object.values(files).flatMap((f) => f.ids);
	// wechat utf8 4 + wechat gbk 4 + alipay utf8 3 + alipay gbk 3 + bank 5
	assert.equal(allIds.length, 19);
	assert.equal(new Set(allIds).size, allIds.length, 'ids must be unique');
	for (const fingerprint of Object.values(files)) {
		assert.ok(fingerprint.hash.length === 16);
		assert.ok(fingerprint.size > 0);
		assert.ok(fingerprint.mtime > 0);
	}
});

Deno.test('poll re-skips unchanged files and is replay-safe', async () => {
	const first = await runPoll(makeConnector(testdataDir));
	const batches = await Array.fromAsync(
		makeConnector(testdataDir, first).poll(),
	);
	const upserts = batches.flatMap((b) => b.updates)
		.filter((u) => u.kind === 'upsert').length;
	const deletes = batches.flatMap((b) => b.updates)
		.filter((u) => u.kind === 'delete').length;
	assert.equal(upserts, 0);
	assert.equal(deletes, 0);
	assert.deepEqual(batches.at(-1)!.state, first);
});

Deno.test('poll deletes docs of files that disappeared', async () => {
	const state = await runPoll(makeConnector(testdataDir));
	const ghostId = 'bank:ghost.csv:0000000000000000';
	const polluted: State = {
		files: {
			...state.files,
			'ghost.csv': { mtime: 1, size: 1, hash: 'x'.repeat(16), ids: [ghostId] },
		},
	};
	const batches = await Array.fromAsync(
		makeConnector(testdataDir, polluted).poll(),
	);
	const deleted = batches.flatMap((b) => b.updates)
		.filter((u) => u.kind === 'delete')
		.map((u) => (u.kind === 'delete' ? u.id : ''));
	assert.deepEqual(deleted, [ghostId]);
	const nextState = batches.at(-1)!.state as State;
	assert.equal(lastStateFiles(nextState)['ghost.csv'], undefined);
});

Deno.test('poll throws without statements_dir', async () => {
	const connector = Object.assign(new BillSearchConnector(), {
		config: { statements_dir: ' ' },
		lastState: null,
	});
	await assert.rejects(connector.poll().next());
});

Deno.test('poll aborts on Gety cancellation', async () => {
	const controller = new AbortController();
	controller.abort();
	const connector = makeConnector(testdataDir, null, controller.signal);
	await assert.rejects(connector.poll().next(), { name: 'AbortError' });
});
