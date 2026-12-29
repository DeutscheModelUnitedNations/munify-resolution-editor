/**
 * Y.js-backed implementation of `ResolutionStore`.
 *
 * The Y.Doc is canonical. This store maintains a reactive plain-JSON
 * mirror that updates via two paths:
 *
 *   1. Text changes (Y.Text events) → granular `snapshot.path.to.content`
 *      assignment. Does NOT rebuild parent arrays, so editor components
 *      and their `{@attach}` bindings don't churn on remote keystrokes.
 *
 *   2. Structural changes (Y.Array insert/delete/reorder, Y.Map key set)
 *      → rebuild the affected branch (preamble/operative) from the
 *      Y.Doc. The keyed `{#each}` reuses children by id, so existing
 *      editors keep their textarea bindings on the same Y.Text.
 *
 * `getTextHandle` memoizes per-locator so repeated calls with the same
 * id return the same handle reference; this lets `{@attach}` see prop
 * stability and avoid teardown-rebind on every refresh.
 *
 * Per-clause `Y.Text` enables real character-level co-typing: the
 * `TextHandle` returned by `getTextHandle` installs a CRDT binding
 * (`bindYTextToTextarea`) that preserves cursor position across remote
 * inserts/deletes.
 */

import * as Y from 'yjs';
import {
	type Resolution,
	type OperativeClause,
	type PreambleClause,
	type SubClause,
	createEmptyOperativeClause,
	createEmptyPreambleClause,
	createEmptySubClause,
	createSubclausesBlock,
	createTextBlock,
	tidyBlocksAfterEdit,
	convertTextBlockToSubClause,
	appendNestedSubClause,
	subClauseToOperativeClause,
	MAX_SUBCLAUSE_DEPTH
} from '../schema/resolution';
import type {
	ClausePath,
	OutdentResult,
	ResolutionStore,
	SubclausesBlockPath,
	TextHandle,
	TextLocation
} from '../store/types';
import { bindYTextToTextarea } from './bindYTextToTextarea';
import { jsonToYDoc, replaceResolution as replaceYDoc, yDocToJson, ROOT_KEY } from './conversion';

export interface YjsStoreOptions {
	/**
	 * If the Y.Doc's root map is empty when the store is created, seed it
	 * with this Resolution. (Servers seed before clients connect; clients
	 * usually pass nothing and let the WS sync deliver the initial state.)
	 */
	seed?: Resolution;
}

export function createYjsStore(yDoc: Y.Doc, opts: YjsStoreOptions = {}): ResolutionStore {
	if (opts.seed) jsonToYDoc(yDoc, opts.seed);

	const snapshot = $state<Resolution>(yDocToJson(yDoc));

	// Walk the doc tree on every mutation. Classify events into
	// granular-text vs structural-rebuild so we only rebuild branches
	// that actually had structural changes.
	const onDeepEvents = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
		let rootStructural = false;
		let preambleStructural = false;
		let operativeStructural = false;
		const textEvents: { path: ReadonlyArray<string | number>; text: string }[] = [];

		for (const event of events) {
			const path = event.path;
			if (event.target instanceof Y.Text) {
				textEvents.push({ path, text: event.target.toString() });
				continue;
			}
			// Y.Array delta or Y.Map keys change → structural for that branch.
			if (path.length === 0) {
				rootStructural = true;
			} else if (path[0] === 'preamble') {
				preambleStructural = true;
			} else if (path[0] === 'operative') {
				operativeStructural = true;
			}
		}

		// Structural rebuilds wipe their branches; do these first.
		if (rootStructural) {
			const fresh = yDocToJson(yDoc);
			snapshot.committeeName = fresh.committeeName;
			snapshot.preamble = fresh.preamble;
			snapshot.operative = fresh.operative;
		} else {
			if (preambleStructural) snapshot.preamble = yDocToJson(yDoc).preamble;
			if (operativeStructural) snapshot.operative = yDocToJson(yDoc).operative;
		}

		// Granular text updates for branches that weren't rebuilt.
		for (const { path, text } of textEvents) {
			if (rootStructural) continue;
			if (path.length === 0) continue;
			const top = path[0];
			if (top === 'preamble' && preambleStructural) continue;
			if (top === 'operative' && operativeStructural) continue;
			applySnapshotText(path, text);
		}
	};

	function applySnapshotText(path: ReadonlyArray<string | number>, newText: string) {
		if (path.length === 1) {
			if (path[0] === 'committeeName') snapshot.committeeName = newText;
			return;
		}
		let node: unknown = snapshot;
		for (let i = 0; i < path.length - 1; i++) {
			if (node == null || typeof node !== 'object') return;
			node = (node as Record<string | number, unknown>)[path[i]];
		}
		if (node == null || typeof node !== 'object') return;
		const last = path[path.length - 1];
		(node as Record<string | number, unknown>)[last] = newText;
	}

	yDoc.getMap<unknown>(ROOT_KEY).observeDeep(onDeepEvents);

	// ===================================================================
	// Internal Y lookups
	// ===================================================================

	function root(): Y.Map<unknown> {
		return yDoc.getMap<unknown>(ROOT_KEY);
	}

	function preambleArr(): Y.Array<Y.Map<unknown>> | null {
		const v = root().get('preamble');
		return v instanceof Y.Array ? (v as Y.Array<Y.Map<unknown>>) : null;
	}

	function operativeArr(): Y.Array<Y.Map<unknown>> | null {
		const v = root().get('operative');
		return v instanceof Y.Array ? (v as Y.Array<Y.Map<unknown>>) : null;
	}

	function findIndexById(arr: Y.Array<Y.Map<unknown>>, id: string): number {
		for (let i = 0; i < arr.length; i++) {
			const item = arr.get(i);
			if (item instanceof Y.Map && String(item.get('id')) === id) return i;
		}
		return -1;
	}

	type SubLoc = { container: Y.Array<Y.Map<unknown>>; index: number; depth: number };

	function findSubClauseY(id: string): SubLoc | null {
		function walkBlocks(blocks: Y.Array<Y.Map<unknown>>, depth: number): SubLoc | null {
			for (let i = 0; i < blocks.length; i++) {
				const block = blocks.get(i);
				if (!(block instanceof Y.Map)) continue;
				if (block.get('type') !== 'subclauses') continue;
				const items = block.get('items');
				if (!(items instanceof Y.Array)) continue;
				const arr = items as Y.Array<Y.Map<unknown>>;
				for (let j = 0; j < arr.length; j++) {
					const sub = arr.get(j);
					if (sub instanceof Y.Map) {
						if (String(sub.get('id')) === id) {
							return { container: arr, index: j, depth };
						}
						const subBlocks = sub.get('blocks');
						if (subBlocks instanceof Y.Array) {
							const found = walkBlocks(subBlocks as Y.Array<Y.Map<unknown>>, depth + 1);
							if (found) return found;
						}
					}
				}
			}
			return null;
		}
		const ops = operativeArr();
		if (!ops) return null;
		for (let i = 0; i < ops.length; i++) {
			const op = ops.get(i);
			if (!(op instanceof Y.Map)) continue;
			const blocks = op.get('blocks');
			if (!(blocks instanceof Y.Array)) continue;
			const found = walkBlocks(blocks as Y.Array<Y.Map<unknown>>, 1);
			if (found) return found;
		}
		return null;
	}

	function clauseBlocksFor(path: ClausePath): Y.Array<Y.Map<unknown>> | null {
		if (path.kind === 'operative') {
			const ops = operativeArr();
			if (!ops) return null;
			const idx = findIndexById(ops, path.clauseId);
			if (idx === -1) return null;
			const op = ops.get(idx);
			if (!(op instanceof Y.Map)) return null;
			const blocks = op.get('blocks');
			return blocks instanceof Y.Array ? (blocks as Y.Array<Y.Map<unknown>>) : null;
		}
		const sub = findSubClauseY(path.subClauseId);
		if (!sub) return null;
		const subItem = sub.container.get(sub.index);
		if (!(subItem instanceof Y.Map)) return null;
		const blocks = subItem.get('blocks');
		return blocks instanceof Y.Array ? (blocks as Y.Array<Y.Map<unknown>>) : null;
	}

	type SubclausesYLoc = {
		items: Y.Array<Y.Map<unknown>>;
		parentBlocks: Y.Array<Y.Map<unknown>>;
		blockIndex: number;
		depth: number;
	};

	function findSubclausesY(path: SubclausesBlockPath): SubclausesYLoc | null {
		if (path.kind === 'operative') {
			const ops = operativeArr();
			if (!ops) return null;
			const idx = findIndexById(ops, path.clauseId);
			if (idx === -1) return null;
			const op = ops.get(idx);
			if (!(op instanceof Y.Map)) return null;
			const blocks = op.get('blocks');
			if (!(blocks instanceof Y.Array)) return null;
			const blocksArr = blocks as Y.Array<Y.Map<unknown>>;
			for (let i = 0; i < blocksArr.length; i++) {
				const b = blocksArr.get(i);
				if (b instanceof Y.Map && b.get('type') === 'subclauses') {
					const items = b.get('items');
					if (items instanceof Y.Array) {
						return {
							items: items as Y.Array<Y.Map<unknown>>,
							parentBlocks: blocksArr,
							blockIndex: i,
							depth: 1
						};
					}
				}
			}
			return null;
		}
		const sub = findSubClauseY(path.subClauseId);
		if (!sub) return null;
		const subItem = sub.container.get(sub.index);
		if (!(subItem instanceof Y.Map)) return null;
		const blocks = subItem.get('blocks');
		if (!(blocks instanceof Y.Array)) return null;
		const blocksArr = blocks as Y.Array<Y.Map<unknown>>;
		for (let i = 0; i < blocksArr.length; i++) {
			const b = blocksArr.get(i);
			if (b instanceof Y.Map && b.get('type') === 'subclauses') {
				const items = b.get('items');
				if (items instanceof Y.Array) {
					return {
						items: items as Y.Array<Y.Map<unknown>>,
						parentBlocks: blocksArr,
						blockIndex: i,
						depth: sub.depth + 1
					};
				}
			}
		}
		return null;
	}

	// ===================================================================
	// Y.Map builders (for inserting new items)
	// ===================================================================

	function buildYBlock(b: {
		type: string;
		id: string;
		content?: string;
		items?: SubClause[];
	}): Y.Map<unknown> {
		const map = new Y.Map<unknown>();
		map.set('id', b.id);
		map.set('type', b.type);
		if (b.type === 'text') {
			map.set('content', new Y.Text(b.content ?? ''));
		} else {
			const items = new Y.Array<Y.Map<unknown>>();
			items.insert(0, (b.items ?? []).map(buildYSubClause));
			map.set('items', items);
		}
		return map;
	}

	function buildYSubClause(s: SubClause): Y.Map<unknown> {
		const map = new Y.Map<unknown>();
		map.set('id', s.id);
		const blocks = new Y.Array<Y.Map<unknown>>();
		blocks.insert(
			0,
			s.blocks.map((b) =>
				buildYBlock({
					type: b.type,
					id: b.id,
					content: b.type === 'text' ? b.content : undefined,
					items: b.type === 'subclauses' ? b.items : undefined
				})
			)
		);
		map.set('blocks', blocks);
		return map;
	}

	function buildYPreamble(c: PreambleClause): Y.Map<unknown> {
		const map = new Y.Map<unknown>();
		map.set('id', c.id);
		map.set('content', new Y.Text(c.content));
		return map;
	}

	function buildYOperative(c: OperativeClause): Y.Map<unknown> {
		const map = new Y.Map<unknown>();
		map.set('id', c.id);
		const blocks = new Y.Array<Y.Map<unknown>>();
		blocks.insert(
			0,
			c.blocks.map((b) =>
				buildYBlock({
					type: b.type,
					id: b.id,
					content: b.type === 'text' ? b.content : undefined,
					items: b.type === 'subclauses' ? b.items : undefined
				})
			)
		);
		map.set('blocks', blocks);
		return map;
	}

	// ===================================================================
	// Mutations
	// ===================================================================

	function tx<T>(fn: () => T): T {
		let result!: T;
		yDoc.transact(() => {
			result = fn();
		}, 'local');
		return result;
	}

	function setCommitteeName(name: string) {
		tx(() => {
			const cn = root().get('committeeName');
			if (cn instanceof Y.Text) {
				if (cn.toString() !== name) {
					cn.delete(0, cn.length);
					cn.insert(0, name);
				}
			} else {
				root().set('committeeName', new Y.Text(name));
			}
		});
	}

	function addPreambleClause(clause?: Partial<PreambleClause>): string {
		const next: PreambleClause = { ...createEmptyPreambleClause(), ...clause };
		tx(() => {
			const arr = preambleArr();
			if (arr) arr.insert(arr.length, [buildYPreamble(next)]);
		});
		return next.id;
	}

	function deletePreambleClause(id: string) {
		tx(() => {
			const arr = preambleArr();
			if (!arr) return;
			const idx = findIndexById(arr, id);
			if (idx === -1) return;
			arr.delete(idx, 1);
		});
	}

	function movePreambleClause(id: string, direction: 'up' | 'down') {
		tx(() => {
			const arr = preambleArr();
			if (!arr) return;
			const idx = findIndexById(arr, id);
			if (idx === -1) return;
			const next = direction === 'up' ? idx - 1 : idx + 1;
			if (next < 0 || next >= arr.length) return;
			swap(arr, idx, next);
		});
	}

	function updatePreambleContent(id: string, content: string) {
		tx(() => {
			const arr = preambleArr();
			if (!arr) return;
			const idx = findIndexById(arr, id);
			if (idx === -1) return;
			const item = arr.get(idx);
			if (!(item instanceof Y.Map)) return;
			const c = item.get('content');
			if (c instanceof Y.Text) {
				if (c.toString() !== content) {
					c.delete(0, c.length);
					c.insert(0, content);
				}
			} else {
				item.set('content', new Y.Text(content));
			}
		});
	}

	function insertPreambleClauses(at: number, clauses: PreambleClause[]) {
		if (clauses.length === 0) return;
		tx(() => {
			const arr = preambleArr();
			if (!arr) return;
			const clamped = Math.max(0, Math.min(at, arr.length));
			arr.insert(clamped, clauses.map(buildYPreamble));
		});
	}

	function addOperativeClause(clause?: Partial<OperativeClause>): string {
		const next: OperativeClause = { ...createEmptyOperativeClause(), ...clause };
		tx(() => {
			const arr = operativeArr();
			if (arr) arr.insert(arr.length, [buildYOperative(next)]);
		});
		return next.id;
	}

	function deleteOperativeClause(id: string) {
		tx(() => {
			const arr = operativeArr();
			if (!arr) return;
			const idx = findIndexById(arr, id);
			if (idx === -1) return;
			arr.delete(idx, 1);
		});
	}

	function moveOperativeClause(id: string, direction: 'up' | 'down') {
		tx(() => {
			const arr = operativeArr();
			if (!arr) return;
			const idx = findIndexById(arr, id);
			if (idx === -1) return;
			const next = direction === 'up' ? idx - 1 : idx + 1;
			if (next < 0 || next >= arr.length) return;
			swap(arr, idx, next);
		});
	}

	function insertOperativeClauseAfter(afterId: string, clause: OperativeClause) {
		tx(() => {
			const arr = operativeArr();
			if (!arr) return;
			const idx = findIndexById(arr, afterId);
			const insertAt = idx === -1 ? arr.length : idx + 1;
			arr.insert(insertAt, [buildYOperative(clause)]);
		});
	}

	function insertOperativeClauses(at: number, clauses: OperativeClause[]) {
		if (clauses.length === 0) return;
		tx(() => {
			const arr = operativeArr();
			if (!arr) return;
			const clamped = Math.max(0, Math.min(at, arr.length));
			arr.insert(clamped, clauses.map(buildYOperative));
		});
	}

	function updateTextBlock(path: ClausePath, blockId: string, content: string) {
		tx(() => {
			const blocks = clauseBlocksFor(path);
			if (!blocks) return;
			const idx = findIndexById(blocks, blockId);
			if (idx === -1) return;
			const block = blocks.get(idx);
			if (!(block instanceof Y.Map) || block.get('type') !== 'text') return;
			const c = block.get('content');
			if (c instanceof Y.Text) {
				if (c.toString() !== content) {
					c.delete(0, c.length);
					c.insert(0, content);
				}
			} else {
				block.set('content', new Y.Text(content));
			}
		});
	}

	function appendTextBlock(path: ClausePath): string {
		const block = createTextBlock();
		tx(() => {
			const blocks = clauseBlocksFor(path);
			if (!blocks) return;
			blocks.insert(blocks.length, [buildYBlock({ type: 'text', id: block.id, content: '' })]);
		});
		return block.id;
	}

	/** Rebuilds the blocks only when tidying changed something, so untouched texts keep their cursors. */
	function tidyBlocks(blocks: Y.Array<Y.Map<unknown>>) {
		const tidied = tidyBlocksAfterEdit(readBlocksAsJson(blocks));
		if (tidied.length !== blocks.length) replaceBlocks(blocks, tidied);
	}

	function deleteBlock(path: ClausePath, blockId: string) {
		tx(() => {
			const blocks = clauseBlocksFor(path);
			if (!blocks) return;
			const idx = findIndexById(blocks, blockId);
			if (idx <= 0) return; // first text block is required
			blocks.delete(idx, 1);
			tidyBlocks(blocks);
		});
	}

	function convertTextToSubClause(path: ClausePath, blockId: string): string {
		let subClauseId = '';
		tx(() => {
			if (path.kind === 'subclause') {
				const loc = findSubClauseY(path.subClauseId);
				if (!loc || loc.depth >= MAX_SUBCLAUSE_DEPTH) return;
			}
			const blocks = clauseBlocksFor(path);
			if (!blocks) return;
			const converted = convertTextBlockToSubClause(readBlocksAsJson(blocks), blockId);
			if (!converted) return;
			replaceBlocks(blocks, converted.blocks);
			subClauseId = converted.subClauseId;
		});
		return subClauseId;
	}

	function appendSubclausesBlock(path: ClausePath, initialItems?: SubClause[]): string {
		const items = initialItems && initialItems.length > 0 ? initialItems : [createEmptySubClause()];
		const block = createSubclausesBlock(items);
		tx(() => {
			const blocks = clauseBlocksFor(path);
			if (!blocks) return;
			blocks.insert(blocks.length, [buildYBlock({ type: 'subclauses', id: block.id, items })]);
		});
		return block.id;
	}

	function addSubClause(path: SubclausesBlockPath, after?: string): string {
		const sub = createEmptySubClause();
		tx(() => {
			const existing = findSubclausesY(path);
			if (!existing) {
				if (path.kind === 'operative') {
					const ops = operativeArr();
					if (!ops) return;
					const idx = findIndexById(ops, path.clauseId);
					if (idx === -1) return;
					const op = ops.get(idx);
					if (!(op instanceof Y.Map)) return;
					const blocks = op.get('blocks');
					if (!(blocks instanceof Y.Array)) return;
					const blocksArr = blocks as Y.Array<Y.Map<unknown>>;
					const newBlock = createSubclausesBlock([sub]);
					blocksArr.insert(blocksArr.length, [
						buildYBlock({ type: 'subclauses', id: newBlock.id, items: [sub] })
					]);
				} else {
					const subLoc = findSubClauseY(path.subClauseId);
					if (!subLoc) return;
					if (subLoc.depth + 1 > MAX_SUBCLAUSE_DEPTH) return;
					const subItem = subLoc.container.get(subLoc.index);
					if (!(subItem instanceof Y.Map)) return;
					const blocks = subItem.get('blocks');
					if (!(blocks instanceof Y.Array)) return;
					const blocksArr = blocks as Y.Array<Y.Map<unknown>>;
					const newBlock = createSubclausesBlock([sub]);
					blocksArr.insert(blocksArr.length, [
						buildYBlock({ type: 'subclauses', id: newBlock.id, items: [sub] })
					]);
				}
				return;
			}
			if (after) {
				const idx = findIndexById(existing.items, after);
				const insertAt = idx === -1 ? existing.items.length : idx + 1;
				existing.items.insert(insertAt, [buildYSubClause(sub)]);
			} else {
				existing.items.insert(existing.items.length, [buildYSubClause(sub)]);
			}
		});
		return sub.id;
	}

	function deleteSubClause(path: SubclausesBlockPath, id: string) {
		tx(() => {
			const block = findSubclausesY(path);
			if (!block) return;
			const idx = findIndexById(block.items, id);
			if (idx === -1) return;
			block.items.delete(idx, 1);
			if (block.items.length === 0) {
				block.parentBlocks.delete(block.blockIndex, 1);
				tidyBlocks(block.parentBlocks);
			}
		});
	}

	function moveSubClause(path: SubclausesBlockPath, id: string, direction: 'up' | 'down') {
		tx(() => {
			const block = findSubclausesY(path);
			if (!block) return;
			const idx = findIndexById(block.items, id);
			if (idx === -1) return;
			const next = direction === 'up' ? idx - 1 : idx + 1;
			if (next < 0 || next >= block.items.length) return;
			swap(block.items, idx, next);
		});
	}

	function indentSubClause(path: SubclausesBlockPath, id: string) {
		tx(() => {
			const block = findSubclausesY(path);
			if (!block) return;
			const idx = findIndexById(block.items, id);
			if (idx <= 0) return;
			if (block.depth >= MAX_SUBCLAUSE_DEPTH) return;
			const targetJson = readSubClauseJson(block.items.get(idx) as Y.Map<unknown>);
			const previousJson = readSubClauseJson(block.items.get(idx - 1) as Y.Map<unknown>);
			const updatedPrevious = appendNestedSubClause(previousJson, targetJson);
			block.items.delete(idx - 1, 2);
			block.items.insert(idx - 1, [buildYSubClause(updatedPrevious)]);
		});
	}

	function outdentSubClause(path: SubclausesBlockPath, id: string): OutdentResult {
		let result: OutdentResult = { kind: 'noop' };
		tx(() => {
			const block = findSubclausesY(path);
			if (!block) return;
			const idx = findIndexById(block.items, id);
			if (idx === -1) return;
			const targetJson = readSubClauseJson(block.items.get(idx) as Y.Map<unknown>);

			if (block.depth === 1) {
				if (path.kind !== 'operative') return;
				const ops = operativeArr();
				if (!ops) return;
				const opIdx = findIndexById(ops, path.clauseId);
				if (opIdx === -1) return;
				block.items.delete(idx, 1);
				if (block.items.length === 0) {
					block.parentBlocks.delete(block.blockIndex, 1);
					tidyBlocks(block.parentBlocks);
				}
				const newOperative = subClauseToOperativeClause(targetJson);
				ops.insert(opIdx + 1, [buildYOperative(newOperative)]);
				result = { kind: 'toOperative', clause: newOperative };
				return;
			}

			if (path.kind !== 'subclause') return;
			const parentLoc = findSubClauseY(path.subClauseId);
			if (!parentLoc) return;
			block.items.delete(idx, 1);
			if (block.items.length === 0) {
				block.parentBlocks.delete(block.blockIndex, 1);
				tidyBlocks(block.parentBlocks);
			}
			parentLoc.container.insert(parentLoc.index + 1, [buildYSubClause(targetJson)]);
			result = { kind: 'toParent' };
		});
		return result;
	}

	function replaceResolution(next: Resolution) {
		replaceYDoc(yDoc, next);
	}

	// ===================================================================
	// Text handle
	// ===================================================================

	function findYText(loc: TextLocation): Y.Text | null {
		switch (loc.kind) {
			case 'preamble': {
				const arr = preambleArr();
				if (!arr) return null;
				const idx = findIndexById(arr, loc.clauseId);
				if (idx === -1) return null;
				const item = arr.get(idx);
				if (!(item instanceof Y.Map)) return null;
				const c = item.get('content');
				return c instanceof Y.Text ? c : null;
			}
			case 'operative-text': {
				const blocks = clauseBlocksFor({ kind: 'operative', clauseId: loc.clauseId });
				if (!blocks) return null;
				const idx = findIndexById(blocks, loc.blockId);
				if (idx === -1) return null;
				const block = blocks.get(idx);
				if (!(block instanceof Y.Map) || block.get('type') !== 'text') return null;
				const c = block.get('content');
				return c instanceof Y.Text ? c : null;
			}
			case 'subclause-text': {
				const blocks = clauseBlocksFor({ kind: 'subclause', subClauseId: loc.subClauseId });
				if (!blocks) return null;
				const idx = findIndexById(blocks, loc.blockId);
				if (idx === -1) return null;
				const block = blocks.get(idx);
				if (!(block instanceof Y.Map) || block.get('type') !== 'text') return null;
				const c = block.get('content');
				return c instanceof Y.Text ? c : null;
			}
		}
	}

	// Memoize handles per locator so consumers passing
	// `handle={store.getTextHandle({...})}` inline get a stable reference
	// across renders. `{@attach}` and prop diffing both compare by
	// identity, so unstable handles caused teardown-rebind on every
	// remote keystroke before this.
	// Plain Map — this cache is store-internal and must NOT be reactive.
	// `getTextHandle()` is called from template expressions
	// (`handle={store.getTextHandle({...})}`) which Svelte treats as a
	// `$derived` context. A SvelteMap.set() there throws
	// `state_unsafe_mutation`, abandoning the call before the handle is
	// returned — leaving textareas unbound on first mount.
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const handleCache = new Map<string, TextHandle>();
	function locatorKey(loc: TextLocation): string {
		switch (loc.kind) {
			case 'preamble':
				return `p:${loc.clauseId}`;
			case 'operative-text':
				return `o:${loc.clauseId}:${loc.blockId}`;
			case 'subclause-text':
				return `s:${loc.subClauseId}:${loc.blockId}`;
		}
	}

	function getTextHandle(loc: TextLocation): TextHandle {
		const key = locatorKey(loc);
		const cached = handleCache.get(key);
		if (cached) return cached;
		const handle: TextHandle = {
			get() {
				// Read from the reactive snapshot so component effects re-run.
				switch (loc.kind) {
					case 'preamble': {
						const c = snapshot.preamble.find((p) => p.id === loc.clauseId);
						return c?.content ?? '';
					}
					case 'operative-text': {
						const c = snapshot.operative.find((o) => o.id === loc.clauseId);
						const b = c?.blocks.find((bl) => bl.id === loc.blockId);
						return b?.type === 'text' ? b.content : '';
					}
					case 'subclause-text': {
						const targetSubId = loc.subClauseId;
						const targetBlockId = loc.blockId;
						function walk(items: SubClause[]): string | null {
							for (const item of items) {
								if (item.id === targetSubId) {
									const b = item.blocks.find((bl) => bl.id === targetBlockId);
									return b?.type === 'text' ? b.content : '';
								}
								for (const block of item.blocks) {
									if (block.type === 'subclauses') {
										const inner = walk(block.items);
										if (inner !== null) return inner;
									}
								}
							}
							return null;
						}
						for (const op of snapshot.operative) {
							for (const b of op.blocks) {
								if (b.type === 'subclauses') {
									const inner = walk(b.items);
									if (inner !== null) return inner;
								}
							}
						}
						return '';
					}
				}
			},
			set(content) {
				const yText = findYText(loc);
				if (!yText) return;
				if (yText.toString() === content) return;
				yDoc.transact(() => {
					yText.delete(0, yText.length);
					yText.insert(0, content);
				}, 'local');
			},
			bindTextarea(el) {
				// Reordering a clause can't move its Y.Text in place — Yjs has
				// no move op, so the clause map (and its Y.Text) is deleted and
				// re-created under the same id. The deleted Y.Text fires an
				// observe event that blanks the still-bound textarea, and the
				// `@attach` never re-runs because the {#each} is keyed by clause
				// id (the DOM node is preserved). So we must detect the swap and
				// rebind to the freshly-resolved Y.Text ourselves.
				let bound = findYText(loc);
				let teardown = bound ? bindYTextToTextarea(bound, el) : () => {};
				const rootMap = yDoc.getMap<unknown>(ROOT_KEY);
				const onStructure = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
					// Text-only edits keep the same Y.Text instance; skip them.
					if (events.every((e) => e.target instanceof Y.Text)) return;
					const current = findYText(loc);
					if (current === bound) return;
					teardown();
					bound = current;
					teardown = current ? bindYTextToTextarea(current, el) : () => {};
				};
				rootMap.observeDeep(onStructure);
				return () => {
					rootMap.unobserveDeep(onStructure);
					teardown();
				};
			}
		};
		handleCache.set(key, handle);
		return handle;
	}

	function destroy() {
		yDoc.getMap<unknown>(ROOT_KEY).unobserveDeep(onDeepEvents);
		handleCache.clear();
	}

	return {
		get snapshot() {
			return snapshot;
		},
		getTextHandle,
		setCommitteeName,
		addPreambleClause,
		deletePreambleClause,
		movePreambleClause,
		updatePreambleContent,
		insertPreambleClauses,
		addOperativeClause,
		deleteOperativeClause,
		moveOperativeClause,
		insertOperativeClauseAfter,
		insertOperativeClauses,
		updateTextBlock,
		appendTextBlock,
		deleteBlock,
		convertTextToSubClause,
		appendSubclausesBlock,
		addSubClause,
		deleteSubClause,
		moveSubClause,
		indentSubClause,
		outdentSubClause,
		replaceResolution,
		destroy
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// A Yjs shared type can only be integrated into a document once. Once it is
// removed from its parent it is tombstoned, and re-inserting the same instance
// yields an empty/detached node (the clause's text disappears). Reordering must
// therefore insert fresh deep clones rather than the original instances.
function cloneClauseMap(src: Y.Map<unknown>): Y.Map<unknown> {
	const map = new Y.Map<unknown>();
	map.set('id', String(src.get('id')));

	const content = src.get('content');
	if (content !== undefined) {
		// Preamble clause: { id, content: Y.Text }
		const text = content instanceof Y.Text ? content.toString() : String(content ?? '');
		map.set('content', new Y.Text(text));
		return map;
	}

	// Operative clause or subclause: { id, blocks: Y.Array<Y.Map> }
	const blocks = src.get('blocks');
	const blocksArr = blocks instanceof Y.Array ? (blocks as Y.Array<Y.Map<unknown>>) : null;
	const json = blocksArr ? blocksArr.toArray().map((m) => readBlockJson(m as Y.Map<unknown>)) : [];
	const newBlocks = new Y.Array<Y.Map<unknown>>();
	newBlocks.insert(0, json.map(buildBlockMapFromJson));
	map.set('blocks', newBlocks);
	return map;
}

function swap(arr: Y.Array<Y.Map<unknown>>, i: number, j: number) {
	if (i === j) return;
	const lo = Math.min(i, j);
	const hi = Math.max(i, j);
	const cloneHi = cloneClauseMap(arr.get(hi));
	const cloneLo = cloneClauseMap(arr.get(lo));
	arr.delete(hi, 1);
	arr.delete(lo, 1);
	arr.insert(lo, [cloneHi]);
	arr.insert(hi, [cloneLo]);
}

function readBlocksAsJson(
	blocks: Y.Array<Y.Map<unknown>>
): import('../schema/resolution').ClauseBlock[] {
	return blocks.toArray().map((m) => readBlockJson(m as Y.Map<unknown>));
}

function readBlockJson(map: Y.Map<unknown>): import('../schema/resolution').ClauseBlock {
	const id = String(map.get('id'));
	const type = map.get('type');
	if (type === 'text') {
		const content = map.get('content');
		const text = content instanceof Y.Text ? content.toString() : String(content ?? '');
		return { type: 'text', id, content: text };
	}
	const items = map.get('items');
	const arr = items instanceof Y.Array ? (items as Y.Array<Y.Map<unknown>>) : null;
	const subItems: SubClause[] = arr
		? arr.toArray().map((m) => readSubClauseJson(m as Y.Map<unknown>))
		: [];
	return { type: 'subclauses', id, items: subItems };
}

function readSubClauseJson(map: Y.Map<unknown>): SubClause {
	const id = String(map.get('id'));
	const blocks = map.get('blocks');
	const arr = blocks instanceof Y.Array ? (blocks as Y.Array<Y.Map<unknown>>) : null;
	return {
		id,
		blocks: arr ? arr.toArray().map((m) => readBlockJson(m as Y.Map<unknown>)) : []
	};
}

function replaceBlocks(
	arr: Y.Array<Y.Map<unknown>>,
	target: import('../schema/resolution').ClauseBlock[]
) {
	if (arr.length > 0) arr.delete(0, arr.length);
	arr.insert(
		0,
		target.map((b) => {
			const map = new Y.Map<unknown>();
			map.set('id', b.id);
			map.set('type', b.type);
			if (b.type === 'text') {
				map.set('content', new Y.Text(b.content));
			} else {
				const items = new Y.Array<Y.Map<unknown>>();
				items.insert(
					0,
					b.items.map((s) => {
						const sm = new Y.Map<unknown>();
						sm.set('id', s.id);
						const sb = new Y.Array<Y.Map<unknown>>();
						sb.insert(0, s.blocks.map(buildBlockMapFromJson));
						sm.set('blocks', sb);
						return sm;
					})
				);
				map.set('items', items);
			}
			return map;
		})
	);
}

function buildBlockMapFromJson(b: import('../schema/resolution').ClauseBlock): Y.Map<unknown> {
	const map = new Y.Map<unknown>();
	map.set('id', b.id);
	map.set('type', b.type);
	if (b.type === 'text') {
		map.set('content', new Y.Text(b.content));
	} else {
		const items = new Y.Array<Y.Map<unknown>>();
		items.insert(
			0,
			b.items.map((s) => {
				const sm = new Y.Map<unknown>();
				sm.set('id', s.id);
				const sb = new Y.Array<Y.Map<unknown>>();
				sb.insert(0, s.blocks.map(buildBlockMapFromJson));
				sm.set('blocks', sb);
				return sm;
			})
		);
		map.set('items', items);
	}
	return map;
}
