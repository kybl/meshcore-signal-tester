// Unit tests for SelectionModel (selection-model.js): the selection/filter
// precedence rules and the prefix-both-ways filter matching. `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SelectionModel } from '../selection-model.js';

const make = () => new SelectionModel({ displayId: id => id });

test('select toggling reports changes; null deselects', () => {
    const s = make();
    assert.equal(s.select('AB'), true);
    assert.equal(s.col, 'AB');
    assert.equal(s.select('AB'), false, 'same value → unchanged');
    assert.equal(s.select(null), true);
    assert.equal(s.col, null);
});

test('applying a filter clears the selection (filter becomes the sole narrowing)', () => {
    const s = make();
    s.select('AB');
    assert.equal(s.setFilterTerms(['3E']), true, 'reports the cleared selection');
    assert.equal(s.col, null);
    assert.ok(s.filterActive);
    assert.equal(s.setFilterTerms([]), false, 'clearing the filter clears nothing else');
});

test('matchesFilter: prefix works both ways, per collision component; no filter passes all', () => {
    const s = make();
    assert.ok(s.matchesFilter('anything'), 'no filter → pass');
    s.setFilterTerms(['3E']);
    assert.ok(s.matchesFilter('3E2F1234'), 'term is a prefix of the column');
    s.setFilterTerms(['3E2F1234']);
    assert.ok(s.matchesFilter('3E'), 'column is a prefix of the term');
    s.setFilterTerms(['99']);
    assert.ok(!s.matchesFilter('3E2F'));
    assert.ok(s.matchesFilter('3E2F/9911'), 'collision column matches via either component');
});

test('a filter for a merged column takes only what may be from either of its repeaters', () => {
    const columns = { list: [], version: 0 };
    const s = new SelectionModel({ displayId: id => id, columns: () => columns });
    const takes = list => {
        Object.assign(columns, { list, version: columns.version + 1 });
        return list.filter(c => s.matchesFilter(c)).join(' ');
    };
    s.setFilterTerms(['12AB/12CD']);
    assert.equal(takes(['12AB', '12CD', '12AB/12CD', '5E']), '12AB/12CD');
    assert.equal(takes(['12AB34', '12CD', '12EF', '12AB34/12CD/12EF']), '12AB34/12CD/12EF', 'one more, and a longer id');
    const both = s.narrowKey();
    // Only one of them is still heard: what may have been from either is in its column.
    assert.equal(takes(['12AB', '5E']), '12AB');
    assert.notEqual(s.narrowKey(), both, 'another key: the table looks for the packets again');
    assert.equal(takes(['12CD', '5E']), '12CD');
    assert.equal(takes(['12', '5E']), '12', 'neither: the short id only');
    assert.equal(takes(['5E']), '', 'nothing at all');
    assert.equal(takes(['12AB', '12CD', '5E']), '', 'both, but no packet that may be from either');
    assert.equal(takes(['12AB/12CD', '12CD', '5E']), '12AB/12CD', 'one of them has no packets of its own');
    assert.equal(s.narrowKey(), both);
    assert.deepEqual(s.filterTerms, ['12AB/12CD'], 'the filter itself stays as it was entered');
    s.setFilterTerms(['5E']);
    assert.ok(s.matchesFilter('5E') && !s.matchesFilter('12AB'), 'a new filter with the same columns');
});

test('an unfinished filter for a merged column ("1234/") takes what is there of it, not everything', () => {
    const columns = { list: ['12AB', '12CD', '12AB/12CD', '5E'], version: 1 };
    const s = new SelectionModel({ displayId: id => id, columns: () => columns });
    const takes = text => { s.setFilterTerms([text]); return columns.list.filter(c => s.matchesFilter(c)).join(' '); };
    assert.equal(takes('12AB/'), '12AB 12AB/12CD');
    assert.equal(takes('/12CD'), '12CD 12AB/12CD');
    assert.equal(takes('99/'), '');
    assert.equal(takes('12AB / 12CD'), '12AB/12CD');
    assert.equal(takes('/'), '12AB 12CD 12AB/12CD 5E');
    assert.equal(s.filterActive, false, 'nothing but a slash is no filter');
});

test('narrowFn precedence: selection wins over filter; exact match for selection', () => {
    const s = make();
    assert.equal(s.narrowFn(), null);
    s.setFilterTerms(['3E']);
    let fn = s.narrowFn();
    assert.ok(fn('3E2F') && !fn('99'), 'filter narrowing');
    s.select('99AA');               // select while a filter is active
    fn = s.narrowFn();
    assert.ok(fn('99AA') && !fn('3E2F'), 'selection narrows exactly, beating the filter');
});

test('narrowKey identifies the narrowing distinctly', () => {
    const s = make();
    assert.equal(s.narrowKey(), '');
    s.setFilterTerms(['3E', '99']);
    assert.equal(s.narrowKey(), 'f:3E\x9999'.replace('\x99', '\x1f'));
    const filter = s.filterKey;
    s.select('AB');
    assert.equal(s.narrowKey(), 's:AB');
    assert.equal(s.filterKey, filter, 'the filter is still there');
    s.setFilterTerms([]);
    assert.equal(s.filterKey, '');
});
