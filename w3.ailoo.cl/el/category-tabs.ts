import {getElClient, getIndexName} from "../connections/el.js";
import {buildQueryByCriteria} from "./search.js";
import * as linkHelper from "@ailoo/shared-libs/helpers/LinkHelper";
import logger from "@ailoo/shared-libs/logger";

/**
 * Curated tab groups: a list of category ids, in order of importance (the first ones are the
 * visible tabs, the rest go under "Más"). When the current category is in a group, the group is
 * shown instead of its tree siblings, so a road gear list shows
 * Cascos | Chaquetas | Pantalones | Guantes | Botas | Más, although Cascos and the clothing
 * categories live in different branches of the tree.
 */
export const CATEGORY_TAB_GROUPS: number[][] = [
    // road gear (Cascos is under Motocicleta, the rest under Ropa Calle)
    [4, 103, 3, 2, 6, 7, 13319, 110, 92, 104515, 109],
];

/**
 * Category tabs shown above a product list (e.g. Cascos | Chaquetas | Pantalones | ... | Más).
 *
 * - Category in a curated group (CATEGORY_TAB_GROUPS): the group, the category is the active tab,
 *   tabs keep the group order.
 * - Category whose children are in a group (e.g. Ropa Calle): the group, no active tab.
 * - Category with a parent: its siblings (children of the parent), the category is the active tab.
 * - Top level category: its children, no active tab.
 *
 * Outside a group the tabs are ordered by number of products (most first), then OrderWeight.
 * Only categories with products available on the web are returned (the active one is always kept).
 *
 * Returns { categoryId, activeId, parent: {id, name, url} | null, tabs: [{id, name, url, total}] }
 */
export async function getCategoryTabs(categoryService, categoryId: number, domainId: number) {
    const empty = {categoryId, activeId: null, parent: null, tabs: []};
    if (!categoryId || isNaN(categoryId)) return empty;

    const category = await categoryService.findCategory(categoryId, domainId);
    if (!category) return empty;

    let candidates: any[] = [];
    let activeId = null;
    let owner = null;   // category behind "Ver todo ..." in the "Más" menu
    let curated = false;

    const childIds = new Set((category.children ?? []).map(c => c.id));
    const group = CATEGORY_TAB_GROUPS.find(g => g.includes(category.id))
        ?? CATEGORY_TAB_GROUPS.find(g => g.some(id => childIds.has(id)));

    if (group) {
        curated = true;
        activeId = group.includes(category.id) ? category.id : null;
        const nodes = await Promise.all(group.map(id => categoryService.findCategory(id, domainId)));
        candidates = nodes.filter(Boolean);
    } else {
        const parentId = category.parent?.id ?? 0;
        if (parentId > 0) {
            owner = await categoryService.findCategory(parentId, domainId);
            activeId = category.id;
        }
        if (!owner) {
            // top level category (or parent not found): show its own children
            owner = category;
            activeId = null;
        }
        candidates = owner.children ?? [];
    }

    candidates = candidates.filter(c => c && !c.isDeleted);
    if (candidates.length === 0) return empty;

    const totals = await countProductsByCategory(candidates.map(c => c.id), domainId);

    // when the counts could not be read, show every category instead of hiding them all
    const hasCounts = totals.size > 0;

    let tabs = candidates
        .map(c => ({
            id: c.id,
            name: c.name,
            url: linkHelper.getCategoryUrl(c),
            total: totals.get(c.id) ?? 0,
            orderWeight: Number(c.orderWeight) || 0,
        }))
        .filter(t => !hasCounts || t.total > 0 || t.id === activeId);

    if (!curated)
        tabs.sort((a, b) => b.total - a.total || a.orderWeight - b.orderWeight);

    return {
        categoryId,
        activeId,
        parent: owner && owner.id > 0 ? {id: owner.id, name: owner.name, url: linkHelper.getCategoryUrl(owner)} : null,
        tabs: tabs.map(({orderWeight, ...t}) => t),
    };
}

/**
 * Products available on the web per category id, in one request.
 * categories.id of a product holds its categories and their ancestors, so a category counts
 * its own products and those of its sub categories.
 */
async function countProductsByCategory(ids: number[], domainId: number): Promise<Map<number, number>> {
    const totals = new Map<number, number>();
    try {
        const response: any = await getElClient().search({
            index: getIndexName(domainId),
            size: 0,
            query: buildQueryByCriteria({categories: ids}, domainId),
            aggs: {
                byCategory: {terms: {field: "categories.id", include: ids, size: ids.length}},
            },
        });

        for (const b of response.aggregations?.byCategory?.buckets ?? [])
            totals.set(Number(b.key), b.doc_count);
    } catch (e) {
        logger.error("category tabs: unable to count products " + e);
    }

    return totals;
}
