import logger from "@ailoo/shared-libs/logger";

/** profile.ailoo.cl: Gemini avatar generation and web image search. */
const baseUrl = () => (process.env.PROFILE_SERVICE_URL || "http://localhost:3095").replace(/\/+$/, "");

const headers = (extra: Record<string, string> = {}) => ({
    ...(process.env.PROFILE_SERVICE_API_KEY ? {"x-api-key": process.env.PROFILE_SERVICE_API_KEY} : {}),
    ...extra,
});

export class ProfileServiceError extends Error {
    constructor(public status: number, public code: string, message: string) {
        super(message);
    }
}

async function fail(res: Response, what: string): Promise<never> {
    let code = "profile_service_error", message = `${what}: HTTP ${res.status}`;
    try {
        const j: any = await res.json();
        code = j?.error?.code || code;
        message = j?.error?.message || message;
    } catch { /* not JSON */ }
    logger.error(`profileClient ${what}: ${res.status} ${code} ${message}`);
    throw new ProfileServiceError(res.status, code, message);
}

export interface LookItemRequest {
    slot: string;
    url: string;
    fallbackUrl?: string;
    title?: string;
}

export const profileClient = {
    /** Undressed avatar: { mimeType, data } */
    async baseAvatar(gender: "male" | "female", bodyType?: string | null) {
        const res = await fetch(`${baseUrl()}/api/avatar/base/${gender}${bodyType ? `?body=${encodeURIComponent(bodyType)}` : ""}`, {
            headers: headers(),
            // the first call per gender generates the image
            signal: AbortSignal.timeout(180_000),
        });
        if (!res.ok) await fail(res, "baseAvatar");
        return {mimeType: res.headers.get("content-type") || "image/png", data: Buffer.from(await res.arrayBuffer())};
    },

    /** Base avatar (generic, or the customer's own when baseImageUrl is given) wearing the items: { mimeType, data } */
    async look(gender: "male" | "female", items: LookItemRequest[], baseImageUrl?: string | null, bodyType?: string | null) {
        const res = await fetch(`${baseUrl()}/api/avatar/look`, {
            method: "POST",
            headers: headers({"Content-Type": "application/json"}),
            body: JSON.stringify({gender, items, ...(baseImageUrl ? {baseImageUrl} : bodyType ? {bodyType} : {})}),
            signal: AbortSignal.timeout(180_000),
        });
        if (!res.ok) await fail(res, "look");
        return {mimeType: res.headers.get("content-type") || "image/png", data: Buffer.from(await res.arrayBuffer())};
    },

    /** The customer's photo turned into their own base avatar: { mimeType, data } */
    async personalAvatar(gender: "male" | "female", photo: Buffer, mimeType: string) {
        const res = await fetch(`${baseUrl()}/api/avatar/personal`, {
            method: "POST",
            headers: headers({"Content-Type": "application/json"}),
            body: JSON.stringify({gender, imageBase64: `data:${mimeType};base64,${photo.toString("base64")}`}),
            signal: AbortSignal.timeout(180_000),
        });
        if (!res.ok) await fail(res, "personalAvatar");
        return {mimeType: res.headers.get("content-type") || "image/png", data: Buffer.from(await res.arrayBuffer())};
    },

    /**
     * Studio picture of a motorcycle ("Mi garaje"): { mimeType, data, generated }.
     * profile.ailoo.cl keeps one per brand/model/year on disk; the first request for a bike generates it.
     */
    async motorcycleImage(brand: string, model: string, year: string, cachedOnly = false) {
        const url = new URL(`${baseUrl()}/api/motorcycle-image`);
        url.searchParams.set("brand", brand);
        url.searchParams.set("model", model);
        url.searchParams.set("year", year);
        if (cachedOnly) url.searchParams.set("cachedOnly", "1");
        const res = await fetch(url, {headers: headers(), signal: AbortSignal.timeout(cachedOnly ? 10_000 : 180_000)});
        if (!res.ok) await fail(res, "motorcycleImage");
        return {
            mimeType: res.headers.get("content-type") || "image/png",
            data: Buffer.from(await res.arrayBuffer()),
            generated: res.headers.get("x-generated") === "1",
        };
    },

    async imageSearch(q: string, page = 0) {
        const url = new URL(`${baseUrl()}/api/image-search`);
        url.searchParams.set("q", q);
        url.searchParams.set("page", String(page));
        const res = await fetch(url, {headers: headers(), signal: AbortSignal.timeout(20_000)});
        if (!res.ok) await fail(res, "imageSearch");
        return res.json();
    },
};
