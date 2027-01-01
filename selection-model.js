// SelectionModel — the one owner of the two competing repeater narrowings,
// extracted from app.js where they lived as two loose fields read at ~70 sites:
//
//   • the SELECTION (one column, toggled by clicking a row/column/dot) — dims
//     everything else and narrows the packet table to that repeater;
//   • the FILTER (comma-separated ID prefixes) — restricts every view.
//
// PRECEDENCE: a selection wins over a filter for the table narrowing (it always
// hides rows lacking that exact repeater, even within an active filter), and
// applying a filter clears any selection (a stale selection under a new filter
// used to page the wrong repeater with no visible cue — its notice is hidden
// while a filter is active). Both rules live HERE now, not in call sites.
//
// matchesFilter() is the single matching semantic: prefix-based, both ways
// ("3E" matches "3E2F1234" and vice versa), per component for "a/b" collision
// columns. Unit-tested in test/selection-model.test.js.

// Two ids that may be of the same repeater: the longer one begins with the other.
const alike = (a, b) => a.startsWith(b) || b.startsWith(a);

export class SelectionModel {
    #col = null;         // selected column key, or null
    #terms = [];         // filter terms, upper-case display prefixes
    #meaning = [];       // the ids that each of them stands for (see #means)
    #meaningFor = null;  // the version of the columns that this goes by
    #deps;               // { displayId: colComponent => display string, columns: () => { list, version } }

    constructor(deps) { this.#deps = { columns: () => ({ list: [], version: 0 }), ...deps }; }

    get col() { return this.#col; }
    get filterTerms() { return this.#terms; }
    get filterActive() { return this.#terms.length > 0; }

    // Select a column (null to deselect). Returns true when the value changed.
    select(col) {
        const v = col ?? null;
        if (v === this.#col) return false;
        this.#col = v;
        return true;
    }

    // Replace the filter terms. Applying a non-empty filter clears the
    // selection (see the precedence note above); returns true when it did.
    // (An empty part, as in "1234/", would fit everything.)
    setFilterTerms(terms) {
        this.#terms = terms.map(term => term.split('/').map(id => id.trim()).filter(Boolean).join('/')).filter(Boolean);
        this.#meaningFor = null;
        if (this.#terms.length && this.#col) { this.#col = null; return true; }
        return false;
    }

    // A term like "1234/1256" means the packets that may be from either, those with
    // the id "12": they are in the column "1234/1256". But when only one of the two
    // has been heard lately, they are in its column, and the term means that one.
    #means() {
        const { list, version } = this.#deps.columns();
        if (version !== this.#meaningFor) {
            const heard = list.flatMap(col => col.split('/')).map(id => this.#display(id));
            this.#meaning = this.#terms.map(term => {
                const ids = term.split('/'), now = ids.filter(id => heard.some(h => alike(h, id)));
                return now.length ? now : ids;
            });
            this.#meaningFor = version;
        }
        return this.#meaning;
    }

    #display(id) { return this.#deps.displayId(id).toUpperCase(); }

    // Does a column pass the active filter? (No filter ⇒ everything passes.)
    // Collision keys like "1234/1256" match if either component does.
    matchesFilter(col) {
        if (!this.#terms.length) return true;
        const comps = col.split('/').map(id => this.#display(id));
        return this.#means().some(ids => ids.every(id => comps.some(c => alike(c, id))));
    }

    // Identity of what the filter stands for ('' = no filter). It changes with the
    // columns, too, see #means.
    get filterKey() {
        return this.#terms.length ? 'f:' + this.#means().map(ids => ids.join('/')).join('\x1f') : '';
    }

    // The column predicate that narrows which packets the table shows, or null
    // when it shows everything. A SELECTION takes precedence over a filter.
    narrowFn() {
        if (this.#col) { const s = this.#col; return c => c === s; }
        if (this.#terms.length) return c => this.matchesFilter(c);
        return null;
    }

    // Identity of the current narrowing (for staleness checks / repagination).
    narrowKey() {
        return this.#col ? 's:' + this.#col : this.filterKey;
    }
}
