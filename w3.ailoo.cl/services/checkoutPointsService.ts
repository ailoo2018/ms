import jwt from "jsonwebtoken";
import type {PoolConnection, ResultSetHeader, RowDataPacket} from "mysql2/promise";
import logger from "@ailoo/shared-libs/logger";
import {pool} from "../connections/mysql.js";
import {OrderItemType} from "../models/domain.js";

/**
 * Mundipesos used as part of the payment of a web order.
 *
 * 1 mundipeso = $1 CLP (same as the POS, where they are an EXCHANGE_POINTS line).
 * The redemption is saved on the order as a discount line, and the points account is charged
 * only once the payment gateway accepts the payment, so an abandoned or rejected payment
 * keeps the customer's balance untouched.
 */
export const CHECKOUT_POINTS_RULES = Object.freeze({
    // Gateways cannot charge $0, and Webpay/MercadoPago reject very small amounts.
    // TODO: business rule to confirm with Juan
    minToPay: 1000,
    currency: "CLP",
});

/** Comment of the saleorderitem that records the mundipesos used. Admin and boleta show it. */
export const POINTS_ORDER_ITEM_COMMENT = "Canje de mundipesos";

/** pointsDb.describeMovement() shows it to the customer as "Canje en compra N.º <orderId>". */
export const redeemMovementDescription = (orderId: number) => `Canje de puntos Orden web #${orderId}`;

export interface JwtUser {
    id: number;
}

/** Signed-in user of a route that also works for guests (create-order). Null if no valid token. */
export function getOptionalJwtUser(req: any): JwtUser | null {
    const token = (req.headers["authorization"] || "").split(" ")[1];
    if (!token || token === "undefined" || token === "null")
        return null;
    try {
        const user: any = jwt.verify(token, process.env.JWT_SECRET);
        return user?.id > 0 ? user : null;
    } catch {
        return null;
    }
}

/** Most mundipesos that can go to an order of this total (CLP, with taxes and shipping). */
export function maxRedeemablePoints(balance: number, orderTotal: number): number {
    const byOrder = Math.floor(orderTotal - CHECKOUT_POINTS_RULES.minToPay);
    return Math.max(0, Math.min(Math.floor(balance), byOrder));
}

/**
 * Charges the points account for the mundipesos saved on the order. Safe to call more than once
 * for the same order: the movement is written only the first time.
 * Returns the points charged by this call (0 if nothing to charge or already charged).
 */
export async function chargeOrderPoints(orderId: number, domainId: number): Promise<number> {
    const connection: PoolConnection = await pool.getConnection();
    try {
        await connection.beginTransaction();

        const [rows] = await connection.query<RowDataPacket[]>(`
            SELECT so.OrderedBy, COALESCE(SUM(soi.UnitPrice * soi.Quantity), 0) AS Amount
            FROM saleorderitem soi
                     JOIN saleorder so ON so.Id = soi.OrderId
            WHERE soi.OrderId = ? AND so.DomainId = ? AND soi.Type = ? AND soi.Comment = ?
            GROUP BY so.OrderedBy`,
            [orderId, domainId, OrderItemType.Discount, POINTS_ORDER_ITEM_COMMENT]);

        const points = Math.round(Math.abs(Number(rows[0]?.Amount || 0)));
        if (!rows[0] || points === 0) {
            await connection.commit();
            return 0;
        }

        // Lock the account so two confirmations of the same order cannot both write
        const [accounts] = await connection.query<RowDataPacket[]>(
            "SELECT Id FROM customeraccount WHERE PartyId = ? AND Type = 0 AND Currency = 'CLP' ORDER BY Id LIMIT 1 FOR UPDATE",
            [rows[0].OrderedBy]);
        const accountId = accounts[0]?.Id;
        if (!accountId) {
            logger.error(`Order ${orderId} uses ${points} mundipesos but party ${rows[0].OrderedBy} has no points account`);
            await connection.rollback();
            return 0;
        }

        const description = redeemMovementDescription(orderId);
        const [existing] = await connection.query<RowDataPacket[]>(
            "SELECT Id FROM customeraccountmovement WHERE CustomerAccountId = ? AND Description = ? LIMIT 1",
            [accountId, description]);
        if (existing.length > 0) {
            await connection.commit();
            return 0;
        }

        const [balanceRows] = await connection.query<RowDataPacket[]>(
            "SELECT COALESCE(SUM(AmountPrice), 0) AS Balance FROM customeraccountmovement WHERE CustomerAccountId = ?",
            [accountId]);
        const balance = Math.round(Number(balanceRows[0].Balance));
        if (balance < points) {
            // The order was already paid with this discount, so it is charged anyway
            logger.warn(`Order ${orderId}: balance ${balance} is lower than the ${points} mundipesos used; account ${accountId} goes negative`);
        }

        await connection.query<ResultSetHeader>(`
            INSERT INTO customeraccountmovement (Date, AmountPrice, AmountCurrency, CustomerAccountId, Description)
            VALUES (NOW(), ?, 'CLP', ?, ?)`, [-points, accountId, description]);

        await connection.commit();
        logger.info(`Order ${orderId}: charged ${points} mundipesos to account ${accountId}`);
        return points;
    } catch (e) {
        await connection.rollback();
        throw e;
    } finally {
        connection.release();
    }
}
