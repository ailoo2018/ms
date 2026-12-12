import {Router} from "express";
import {validateJWT} from "../../../server.js";
import {
    createReferralCode,
    getReferralDashboard,
    getReferralProgram,
    referrerIneligibility,
    validateReferralCode,
} from "../../../services/referralService.js";

const router = Router();

/** Referral page of the signed-in customer: code, rules, friends and points. */
router.get("/:domainId/account/referrals", validateJWT, async (req: any, res, next) => {
    try {
        const domainId = parseInt(req.params.domainId);
        // The storefront forwards the customer's IP, used to flag friends buying from the same network
        const ip = String(req.headers["x-client-ip"] || "").trim() || null;
        res.json(await getReferralDashboard(req.user.id, domainId, ip));
    } catch (e) {
        next(e);
    }
});

/** Creates the customer's code the first time; afterwards returns the same one. */
router.post("/:domainId/account/referrals/code", validateJWT, async (req: any, res, next) => {
    try {
        const domainId = parseInt(req.params.domainId);
        const {partyId, reason} = await referrerIneligibility(req.user.id, domainId);

        if (reason || !partyId) {
            const messages: Record<string, string> = {
                PROGRAM_OFF: "El programa de referidos no está disponible por ahora",
                NO_ACCOUNT: "No encontramos tu cuenta",
                NOT_ALLOWED: "Tu cuenta no puede participar en el programa de referidos",
                NO_PURCHASE: "Para invitar amigos necesitas haber hecho al menos una compra en Motomundi",
            };
            return res.status(403).json({code: reason, message: messages[reason!] || messages.NO_ACCOUNT});
        }

        res.json({code: await createReferralCode(partyId, domainId)});
    } catch (e) {
        next(e);
    }
});

/** Public: what the invitation page shows to the friend. */
router.get("/:domainId/referrals/validate", async (req, res, next) => {
    try {
        res.json(await validateReferralCode(req.query.code, parseInt(req.params.domainId)));
    } catch (e) {
        next(e);
    }
});

/** Public: rules of the program, for help pages. */
router.get("/:domainId/referrals/program", async (_req, res) => {
    const {enabled, ...rules} = getReferralProgram();
    res.json({enabled, ...rules});
});

export default router;
