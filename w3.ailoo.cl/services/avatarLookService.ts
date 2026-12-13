import crypto from "crypto";
import ProductImageHelper from "@ailoo/shared-libs/helpers/ProductImageHelper";
import logger from "@ailoo/shared-libs/logger";
import {getElClient, getIndexName} from "../connections/el.js";
import {getLink} from "../helpers/product-helper.js";
import container from "../container/index.js";
import categoryTreeService from "./categoryTreeService.js";

/**
 * "Mi look": the customer dresses an avatar with a helmet, jacket, gloves, pants and boots, picked from the catalog,
 * uploaded, or found with a web image search. The images are made by profile.ailoo.cl (Gemini).
 */

export const SLOTS = [
    {id: "helmet", label: "Casco", friendlyUrl: "cascos-para-moto", keyword: "casco"},
    {id: "jacket", label: "Chaqueta", friendlyUrl: "chaquetas-para-moto", keyword: "chaqueta"},
    {id: "gloves", label: "Guantes", friendlyUrl: "guantes-para-moto", keyword: "guantes"},
    {id: "pants", label: "Pantalones", friendlyUrl: "pantalones-para-moto", keyword: "pantalon"},
    {id: "boots", label: "Botas", friendlyUrl: "botas-para-moto", keyword: "botas"},
] as const;

export type SlotId = (typeof SLOTS)[number]["id"];
export const isSlot = (s: unknown): s is SlotId => SLOTS.some(x => x.id === s);

export const DAILY_LIMIT = () => Math.max(1, parseInt(process.env.AVATAR_LOOK_DAILY_LIMIT || "10") || 10);

const imgHelper = new ProductImageHelper();

/** Product images are served by the CDN (https://cdn.motomundi.cl); profile.ailoo.cl downloads them from there. */
const imageBaseUrl = () => (process.env.PUBLIC_IMAGE_BASE_URL || "https://cdn.motomundi.cl").replace(/\/+$/, "");

/** Turns a relative image path (/content/products/...) into a CDN URL. Absolute URLs are returned as they are. */
export function cdnUrl(path: string | null | undefined): string | null {
    if (!path) return null;
    if (/^https?:\/\//i.test(path)) return path;
    return imageBaseUrl() + (path.startsWith("/") ? path : "/" + path);
}

export function absoluteImageUrl(imageId: string | null | undefined, size: number | string, domainId: number): string | null {
    return cdnUrl(imageId ? imgHelper.getUrl(imageId, size, domainId) : null);
}

export const isImageId = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{32}\.(jpg|jpeg|png|webp)$/i.test(s);

// ---------------------------------------------------------------- categories

const categoryIds = new Map<SlotId, Promise<number | null>>();

/**
 * Category of a slot: AVATAR_LOOK_CATEGORY_HELMET (etc.) if set, otherwise the category behind the slot's
 * friendly URL (/cascos-para-moto...). null when neither works: the catalog is then searched by keyword.
 */
export function getSlotCategoryId(slot: SlotId): Promise<number | null> {
    let p = categoryIds.get(slot);
    if (!p) {
        p = resolveCategory(slot);
        categoryIds.set(slot, p);
        // try again later if it failed (ES down at startup...)
        p.then(id => { if (id === null) setTimeout(() => categoryIds.delete(slot), 10 * 60_000) });
    }
    return p;
}

async function resolveCategory(slot: SlotId): Promise<number | null> {
    const fromEnv = parseInt(process.env[`AVATAR_LOOK_CATEGORY_${slot.toUpperCase()}`] || "");
    if (fromEnv > 0) return fromEnv;

    const def = SLOTS.find(s => s.id === slot)!;
    try {
        const rs: any = await getElClient().search({
            index: "rewrite",
            body: {
                query: {bool: {should: [
                    {term: {"friendlyUrl.keyword": def.friendlyUrl}},
                    {term: {"friendlyUrl.keyword": def.friendlyUrl + "/"}},
                ]}},
                size: 1,
            },
        });
        const route = rs.hits.hits[0]?._source;
        const params = new URLSearchParams((route?.rawUrl || "").split("?")[1] || "");
        for (const key of ["categoryId", "CategoryId", "categoryid", "id", "Id"]) {
            const id = parseInt(params.get(key) || "");
            if (id > 0) return id;
        }
        logger.warn(`avatar-look: no category in friendly url ${def.friendlyUrl}: ${route?.rawUrl}`);
    } catch (e: any) {
        logger.error(`avatar-look: could not resolve category of ${def.friendlyUrl}: ${e.message}`);
    }
    return null;
}

// ---------------------------------------------------------------- items

export interface SavedItem {
    source: "catalog" | "upload" | "web";
    /** catalog: the product photo used (a color variant or the cover) */
    image?: string;
    colorId?: number;
    colorName?: string;
    /** Image sent to the generator. */
    url: string;
    /** Small image for the page. */
    thumbnailUrl: string;
    title: string;
    productId?: number;
    productUrl?: string;
    price?: number;
    imageId?: string;
    pageUrl?: string;
    fallbackUrl?: string;
}

/**
 * Turns what the page sent into the item that is stored and sent to the generator. Catalog items are always
 * looked up again, so a customer cannot pass any URL off as a Motomundi product.
 */
export async function resolveItem(slot: SlotId, raw: any, domainId: number): Promise<SavedItem> {
    const source = raw?.source;
    if (source === "catalog") {
        const productId = parseInt(raw.productId);
        if (!(productId > 0)) throw badRequest(`${slot}: productId is required`);
        const productsService: any = container.resolve("productsService");
        const [p] = await productsService.findProducts([productId], domainId);
        if (!p) throw badRequest(`${slot}: product ${productId} not found`);
        // A color variant photo ({image}) must be one of the product's own photos; otherwise the cover is used.
        const chosen = raw.image ? (p.images || []).find((i: any) => i?.image === raw.image) : null;
        const image = chosen?.image || p.image;
        const url = absoluteImageUrl(image, 800, domainId);
        if (!url) throw badRequest(`${slot}: product ${productId} has no image`);
        const colorId = Number(chosen?.colorId) || 0;
        const color = colorId > 0 ? colorName(p, colorId) : "";
        return {
            source,
            productId,
            image,
            ...(colorId > 0 ? {colorId, colorName: color} : {}),
            url,
            thumbnailUrl: absoluteImageUrl(image, chosen ? 150 : 300, domainId)!,
            title: [p.brand?.name, p.name, color].filter(Boolean).join(" ").slice(0, 160),
            productUrl: getLink(p),
            price: p.minPrice,
        };
    }
    if (source === "upload") {
        if (!isImageId(raw.imageId)) throw badRequest(`${slot}: invalid imageId`);
        return {
            source,
            imageId: raw.imageId,
            url: absoluteImageUrl(raw.imageId, 800, domainId)!,
            thumbnailUrl: absoluteImageUrl(raw.imageId, 150, domainId)!,
            title: String(raw.title || "").slice(0, 160),
        };
    }
    if (source === "web") {
        const url = httpUrl(raw.url);
        if (!url) throw badRequest(`${slot}: invalid url`);
        const thumb = httpUrl(raw.thumbnailUrl);
        return {
            source,
            url,
            thumbnailUrl: thumb || url,
            fallbackUrl: thumb || undefined,
            title: String(raw.title || "").slice(0, 160),
            pageUrl: httpUrl(raw.pageUrl) || undefined,
        };
    }
    throw badRequest(`${slot}: source must be catalog, upload or web`);
}

function httpUrl(v: unknown): string | null {
    if (typeof v !== "string" || v.length > 2000) return null;
    try {
        const u = new URL(v);
        return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
    } catch {
        return null;
    }
}

/** Body types of the generic avatar (same as profile.ailoo.cl BODY_TYPES). */
export const BODY_TYPES = ["rectangle", "triangle", "trapezoid", "oval", "inverted_triangle"] as const;
export type BodyType = (typeof BODY_TYPES)[number];
export const parseBodyType = (v: unknown): BodyType | null => (BODY_TYPES as readonly string[]).includes(String(v)) ? v as BodyType : null;

/** Same gender, same avatar (photo, or generic of a body type) and same item images = same picture. */
export function lookHash(gender: string, items: Partial<Record<SlotId, SavedItem>>, baseImageId?: string | null,
                         bodyType?: string | null): string {
    const key = SLOTS.map(s => `${s.id}=${items[s.id]?.url || ""}`).join("|");
    // the body type only matters for the generic avatar
    const base = baseImageId ? baseImageId : bodyType ? `body:${bodyType}` : "";
    return crypto.createHash("sha256").update(`${gender}|base=${base}|${key}`).digest("hex");
}

export function badRequest(message: string) {
    const e: any = new Error(message);
    e.status = 400;
    return e;
}

// ---------------------------------------------------------------- catalog search

/** Name of a color of the product: colors are product features whose id is the image's colorId. */
function colorName(full: any, colorId: number): string {
    const f = (full?.features || []).find((x: any) => x?.id === colorId);
    return String(f?.name || f?.description || "").trim();
}

/**
 * One entry per color of the product, with the first photo of that color (product.images[].colorId,
 * the same photos the product page shows when a color is picked). Empty when the photos have no colors.
 * `full` is the product as productsService.findProducts returns it (with features and images).
 */
export function colorVariants(full: any, domainId: number) {
    const seen = new Set<number>();
    const variants: { colorId: number, colorName: string, image: string, imageUrl: string, thumbnailUrl: string }[] = [];
    for (const img of full?.images || []) {
        const colorId = Number(img?.colorId) || 0;
        if (!(colorId > 0) || !img?.image || seen.has(colorId)) continue;
        seen.add(colorId);
        variants.push({
            colorId,
            colorName: colorName(full, colorId),
            image: img.image,
            imageUrl: absoluteImageUrl(img.image, 800, domainId)!,
            thumbnailUrl: absoluteImageUrl(img.image, 150, domainId)!,
        });
    }
    return variants;
}

export function toCatalogProduct(p: any, domainId: number, full?: any) {
    return {
        id: p.id,
        name: p.name,
        brand: p.brand?.name || "",
        image: p.image,
        imageUrl: cdnUrl(p.coverImages?.["300"]) || absoluteImageUrl(p.image, 300, domainId),
        url: p.url,
        price: p.minPrice,
        variants: full ? colorVariants(full, domainId) : [],
    };
}

// ---------------------------------------------------------------- product page ("Pruébatelo")

const productSlots = new Map<string, { slot: SlotId | null, at: number, info: ProductSlotInfo }>();

/**
 * Slot a product goes in (helmet, jacket...), from its categories, or null when it is not gear the avatar can wear.
 * Cached 10 minutes per product: the product page asks on every visit.
 */
export interface ProductSlotInfo {
    slot: SlotId | null;
    /** Why, for ?debug=1 on the endpoint */
    debug: { found: boolean, productCategories: number[], slotCategories: Record<string, number | null> };
}

export async function getProductSlot(productId: number, domainId: number): Promise<SlotId | null> {
    return (await getProductSlotInfo(productId, domainId)).slot;
}

/**
 * Slot a product goes in (helmet, jacket...): the slot whose category is one of the product's categories or one
 * of their ancestors (category tree). null when it is not gear the avatar can wear.
 * Cached 10 minutes per product (only positive answers and real "no"s; errors are not cached).
 */
export async function getProductSlotInfo(productId: number, domainId: number, skipCache = false): Promise<ProductSlotInfo> {
    const key = `${domainId}:${productId}`;
    const cached = productSlots.get(key);
    if (!skipCache && cached && Date.now() - cached.at < 10 * 60_000) return cached.info;

    const rs: any = await getElClient().search({
        index: getIndexName(domainId),
        body: {
            query: {bool: {filter: [{term: {id: productId}}]}},
            _source: ["id", "categories", "parentCategories"],
            size: 1,
        },
    });
    const doc = rs.hits.hits[0]?._source;
    const ids = new Set<number>();
    for (const c of [...(doc?.categories || []), ...(doc?.parentCategories || [])]) {
        const id = Number(typeof c === "object" ? c?.id : c);
        if (id > 0) ids.add(id);
    }

    // Load the category tree so ancestors can be checked too
    let treeLoaded = false;
    try {
        await categoryTreeService.getTree(domainId);
        treeLoaded = true;
    } catch (e: any) {
        logger.warn(`avatar-look: category tree not available: ${e.message}`);
    }

    const slotCategories: Record<string, number | null> = {};
    let slot: SlotId | null = null;
    for (const s of SLOTS) {
        const categoryId = await getSlotCategoryId(s.id);
        slotCategories[s.id] = categoryId;
        if (slot || !categoryId) continue;
        if (ids.has(categoryId) || (treeLoaded && [...ids].some(id => categoryTreeService.isOrHasParent(id, categoryId))))
            slot = s.id;
    }

    const info: ProductSlotInfo = {slot, debug: {found: Boolean(doc), productCategories: [...ids], slotCategories}};
    if (doc) {
        productSlots.set(key, {slot, at: Date.now(), info});
        if (productSlots.size > 5000) productSlots.clear();
    }
    if (!slot) logger.info(`avatar-look: product ${productId} not try-on gear (categories ${[...ids].join(",") || "none"}; slots ${JSON.stringify(slotCategories)})`);
    return info;
}
