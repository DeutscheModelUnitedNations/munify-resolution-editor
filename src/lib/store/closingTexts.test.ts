import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { ClauseBlock, Resolution, SubClause } from '../schema/resolution';
import { createYjsStore } from '../yjs/yjsStore.svelte';
import { createNativeStore } from './native.svelte';

const text = (id: string): ClauseBlock => ({ type: 'text', id, content: id });
const sub = (id: string, ...more: ClauseBlock[]): SubClause => ({
	id,
	blocks: [text(`${id}-text`), ...more]
});
const list = (id: string, ...items: SubClause[]): ClauseBlock => ({
	type: 'subclauses',
	id,
	items
});

function resolution(...blocks: ClauseBlock[]): Resolution {
	return { committeeName: 'SC', preamble: [], operative: [{ id: 'op', blocks }] };
}

/** Texts as strings, lists as nested arrays. */
type Outline = (string | Outline)[];
function outline(blocks: ClauseBlock[]): Outline {
	return blocks.map((b) =>
		b.type === 'text' ? b.content : b.items.map((item) => outline(item.blocks))
	);
}

const op = { kind: 'operative', clauseId: 'op' } as const;

describe.each([
	['native', (initial: Resolution) => createNativeStore(initial)],
	['yjs', (initial: Resolution) => createYjsStore(new Y.Doc(), { seed: initial })]
])('closing texts in the %s store', (_name, createStore) => {
	const blocksOf = (store: ReturnType<typeof createStore>) =>
		outline(store.snapshot.operative[0].blocks);

	const fourTexts = () =>
		createStore(
			resolution(text('intro'), list('l', sub('a')), text('1'), text('2'), text('3'), text('4'))
		);

	it.each([
		['1', ['2', '3', '4']],
		['2', ['1', '3', '4']],
		['3', ['1', '2', '4']],
		['4', ['1', '2', '3']]
	])('deleting text %s leaves the others separate', (id, rest) => {
		const store = fourTexts();
		store.deleteBlock(op, id);
		expect(blocksOf(store)).toEqual(['intro', [['a-text']], ...rest]);
	});

	it('keeps the first text block', () => {
		const store = fourTexts();
		store.deleteBlock(op, 'intro');
		expect(blocksOf(store)[0]).toBe('intro');
	});

	it('joins the lists around a deleted text', () => {
		const store = createStore(
			resolution(text('intro'), list('l1', sub('a')), text('1'), list('l2', sub('b')))
		);
		store.deleteBlock(op, '1');
		expect(blocksOf(store)).toEqual(['intro', [['a-text'], ['b-text']]]);
	});

	it('keeps the texts separate when the last sub-clause is deleted', () => {
		const store = createStore(resolution(text('intro'), list('l', sub('a')), text('1'), text('2')));
		store.deleteSubClause(op, 'a');
		expect(blocksOf(store)).toEqual(['intro', '1', '2']);
	});

	it('keeps the texts separate when the last sub-clause is outdented', () => {
		const store = createStore(resolution(text('intro'), list('l', sub('a')), text('1'), text('2')));
		store.outdentSubClause(op, 'a');
		expect(blocksOf(store)).toEqual(['intro', '1', '2']);
		expect(outline(store.snapshot.operative[1].blocks)).toEqual(['a-text']);
	});

	it('converts texts to the next sub-clauses, one after the other', () => {
		const store = createStore(resolution(text('intro'), list('l', sub('a')), text('1'), text('2')));
		const id = store.convertTextToSubClause(op, '1');
		expect(blocksOf(store)).toEqual(['intro', [['a-text'], ['1']], '2']);
		const items = store.snapshot.operative[0].blocks[1];
		expect(items.type === 'subclauses' && items.items[1].id).toBe(id);
		store.convertTextToSubClause(op, '2');
		expect(blocksOf(store)).toEqual(['intro', [['a-text'], ['1'], ['2']]]);
	});

	it('starts a list when there is none before the text', () => {
		const store = createStore(resolution(text('intro'), text('1'), list('l', sub('a'))));
		store.convertTextToSubClause(op, '1');
		expect(blocksOf(store)).toEqual(['intro', [['1'], ['a-text']]]);
	});

	it('converts a closing text inside a sub-clause', () => {
		const store = createStore(
			resolution(text('intro'), list('l', sub('a', list('n', sub('i')), text('1'))))
		);
		store.convertTextToSubClause({ kind: 'subclause', subClauseId: 'a' }, '1');
		expect(blocksOf(store)).toEqual(['intro', [['a-text', [['i-text'], ['1']]]]]);
	});

	it('converts neither the clause itself nor anything below the deepest level', () => {
		const deepest = sub('d4', text('1'));
		const initial = resolution(
			text('intro'),
			list('l1', sub('d1', list('l2', sub('d2', list('l3', sub('d3', list('l4', deepest)))))))
		);
		const store = createStore(initial);
		expect(store.convertTextToSubClause(op, 'intro')).toBe('');
		expect(store.convertTextToSubClause({ kind: 'subclause', subClauseId: 'd4' }, '1')).toBe('');
		expect(blocksOf(store)).toEqual(outline(initial.operative[0].blocks));
	});
});
