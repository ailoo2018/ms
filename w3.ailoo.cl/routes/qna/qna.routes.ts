import {Router} from "express";
import jwt from "jsonwebtoken";
import {qnaClient, type QnaCaller, type QnaResponse} from "../../clients/qnaClient.js";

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
        send(res, await qnaClient.list(domainOf(req), idOf(req.params.productId), {q, sort, limit, offset, questionId}, callerOf(req)));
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
