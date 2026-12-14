import {Router} from "express";
import jwt from "jsonwebtoken";
import logger from "@ailoo/shared-libs/logger";
import {qnaClient, type QnaCaller, type QnaResponse} from "../../clients/qnaClient.js";
import {getElClient, getIndexName} from "../../connections/el.js";
import {getLink} from "../../helpers/product-helper.js";
import {absoluteImageUrl} from "../../services/avatarLookService.js";

/**
 * Preguntas y respuestas of the product page (motomundi.cl). Everything is forwarded to qna.ailoo.cl.
 * Guests can ask, answer and vote, so the customer's JWT is optional: when it is there and valid, qna knows who
 * answers (name, "compró este producto", mundipesos); when it is missing or expired the customer is a guest.
 *
 * The storefront (Nuxt server) forwards:
 *   Authorization: Bearer <accessToken>   optional
 *   x-visitor-id   guest_id cookie, so a guest votes once
 *   x-client-ip    the customer's IP, for qna's limits
 */
const router = Router();

function callerOf(req): QnaCaller {
    let userId: number | null = null;
    const auth = req.headers["authorization"] || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (token && token !== "undefined" && token !== "null") {
        try {
            const user: any = jwt.verify(token, process.env.JWT_SECRET);
            userId = Number(user?.id) || null;
        } catch {
            // expired or not ours: continue as a guest
        }
    }
    return {
        userId,
        visitorId: String(req.headers["x-visitor-id"] || "").trim() || null,
        ip: String(req.headers["x-client-ip"] || "").trim() || req.ip || null,
        userAgent: String(req.headers["x-client-ua"] || req.headers["user-agent"] || "").trim() || null,
    };
}

const send = (res, r: QnaResponse) => res.status(r.status).json(r.body);

// ---------------------------------------------------------------- product cards

interface ProductCard {
    imageUrl: string | null;
    url: string | null;
}

/** Product image and link rarely change: 10 minutes in memory per product, so a list costs at most one search. */
const cardCache = new Map<string, { card: ProductCard, at: number }>();
const CARD_TTL = 10 * 60_000;

/**
 * Image (CDN, 150 px) and page of each product, from the catalog index: the same image and link the product lists
 * show (ProductImageHelper, getLink). A product missing from the index (deleted, not published) gets no card.
 */
async function productCards(productIds: number[], domainId: number): Promise<Map<number, ProductCard>> {
    const cards = new Map<number, ProductCard>();
    const missing: number[] = [];
    for (const id of new Set(productIds)) {
        const hit = cardCache.get(`${domainId}:${id}`);
        if (hit && Date.now() - hit.at < CARD_TTL) cards.set(id, hit.card);
        else missing.push(id);
    }
    if (missing.length === 0) return cards;

    try {
        const rs: any = await getElClient().search({
            index: getIndexName(domainId),
            body: {
                query: {bool: {filter: [{terms: {id: missing}}]}},
                _source: ["id", "name", "image", "linkName"],
                size: missing.length,
            },
        });
        for (const hit of rs.hits.hits) {
            const p = hit._source;
            const card: ProductCard = {
                imageUrl: p.image ? absoluteImageUrl(p.image, 150, domainId) : null,
                url: p.linkName ? getLink(p) : null,
            };
            cards.set(Number(p.id), card);
            cardCache.set(`${domainId}:${p.id}`, {card, at: Date.now()});
        }
    } catch (e) {
        // The questions are still useful without the pictures
        logger.error(`qna productCards ${missing.join(",")}: ${e.message}`);
    }
    if (cardCache.size > 5000) cardCache.clear();
    return cards;
}

/** Questions asked on another product of the model show that product's picture and link ("Sobre: ..."). */
async function addProductCards(body: any, domainId: number) {
    const questions: any[] = Array.isArray(body?.questions) ? body.questions : [];
    const ids = questions.filter(q => q.product?.id).map(q => Number(q.product.id));
    if (ids.length === 0) return;
    const cards = await productCards(ids, domainId);
    for (const q of questions) {
        const card = q.product ? cards.get(Number(q.product.id)) : null;
        if (card) Object.assign(q.product, card);
    }
}

const domainOf = req => parseInt(req.params.domainId);
const idOf = (v: unknown) => parseInt(String(v)) || 0;

router.get("/:domainId/qna/program", async (req, res, next) => {
    try {
        send(res, await qnaClient.program(domainOf(req)));
    } catch (e) {
        next(e);
    }
});

router.get("/:domainId/qna/products/:productId/questions", async (req, res, next) => {
    try {
        const {q, sort, limit, offset, questionId} = req.query;
        const r = await qnaClient.list(domainOf(req), idOf(req.params.productId), {q, sort, limit, offset, questionId}, callerOf(req));
        if (r.status === 200) await addProductCards(r.body, domainOf(req));
        send(res, r);
    } catch (e) {
        next(e);
    }
});

router.post("/:domainId/qna/questions", async (req, res, next) => {
    try {
        const {productId, text, pageUrl, website} = req.body || {};
        send(res, await qnaClient.ask(domainOf(req), {productId, text, pageUrl, website}, callerOf(req)));
    } catch (e) {
        next(e);
    }
});

router.post("/:domainId/qna/questions/:id/contact", async (req, res, next) => {
    try {
        const {editToken, firstName, lastName, email, nickname} = req.body || {};
        send(res, await qnaClient.addContact(domainOf(req), idOf(req.params.id), {editToken, firstName, lastName, email, nickname}, callerOf(req)));
    } catch (e) {
        next(e);
    }
});

router.post("/:domainId/qna/questions/:id/resend-confirmation", async (req, res, next) => {
    try {
        send(res, await qnaClient.resendConfirmation(domainOf(req), idOf(req.params.id), {editToken: req.body?.editToken}, callerOf(req)));
    } catch (e) {
        next(e);
    }
});

router.post("/:domainId/qna/questions/:id/answers", async (req, res, next) => {
    try {
        const {text, authorName, website} = req.body || {};
        send(res, await qnaClient.answer(domainOf(req), idOf(req.params.id), {text, authorName, website}, callerOf(req)));
    } catch (e) {
        next(e);
    }
});

router.post("/:domainId/qna/votes", async (req, res, next) => {
    try {
        const {targetType, targetId} = req.body || {};
        send(res, await qnaClient.vote(domainOf(req), {targetType, targetId}, callerOf(req)));
    } catch (e) {
        next(e);
    }
});

router.post("/:domainId/qna/contacts/confirm", async (req, res, next) => {
    try {
        send(res, await qnaClient.confirm(domainOf(req), String(req.body?.token || "")));
    } catch (e) {
        next(e);
    }
});

router.post("/:domainId/qna/subscriptions/unsubscribe", async (req, res, next) => {
    try {
        send(res, await qnaClient.unsubscribe(domainOf(req), String(req.body?.token || "")));
    } catch (e) {
        next(e);
    }
});

export default router;
