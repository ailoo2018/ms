import {Router} from "express";
import {validateJWT} from "../../../server.js";
import {db as drizzleDb} from "../../../db/drizzle.js";
import {findPointsAccountId, getPointsBalance, listPointsMovements} from "../../../db/pointsDb.js";
import {CHECKOUT_POINTS_RULES} from "../../../services/checkoutPointsService.js";

const router = Router();
const PAGE_SIZE = 20;

router.get("/:domainId/account/points", validateJWT, async (req: any, res, next) => {
    try {
        const domainId = parseInt(req.params.domainId);
        const beforeId = Math.max(0, parseInt(req.query.beforeId as string) || 0);

        // The account always comes from the signed-in user, never from the request
        const user = await drizzleDb.query.user.findFirst({
            where: (user, {and, eq}) => and(eq(user.id, req.user.id), eq(user.domainId, domainId)),
        });

        const accountId = user?.personId ? await findPointsAccountId(user.personId) : null;
        if (!accountId)
            return res.json({balance: 0, movements: [], hasMore: false});

        const [balance, movements] = await Promise.all([
            getPointsBalance(accountId),
            listPointsMovements(accountId, beforeId, PAGE_SIZE + 1),
        ]);

        res.json({
            balance,
            movements: movements.slice(0, PAGE_SIZE),
            hasMore: movements.length > PAGE_SIZE,
        });
    } catch (e) {
        next(e);
    }
});

/** Balance and rules the checkout needs to offer mundipesos as part of the payment. */
router.get("/:domainId/checkout/points", validateJWT, async (req: any, res, next) => {
    try {
        const domainId = parseInt(req.params.domainId);
        const user = await drizzleDb.query.user.findFirst({
            where: (user, {and, eq}) => and(eq(user.id, req.user.id), eq(user.domainId, domainId)),
        });

        const accountId = user?.personId ? await findPointsAccountId(user.personId) : null;

        res.json({
            balance: accountId ? Math.max(0, await getPointsBalance(accountId)) : 0,
            minToPay: CHECKOUT_POINTS_RULES.minToPay,
            currency: CHECKOUT_POINTS_RULES.currency,
        });
    } catch (e) {
        next(e);
    }
});

export default router;
