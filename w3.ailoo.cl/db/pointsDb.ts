import type {RowDataPacket} from "mysql2/promise";
import {pool} from "../connections/mysql.js";

export type PointsMovementType = "PURCHASE" | "REDEEM" | "RETURN" | "REFUND" | "REVIEW" | "REFERRAL" | "ANSWER" | "OTHER";

export interface PointsMovement {
    id: number;
    date: string; // yyyy-mm-dd, no time zone conversions
    amount: number;
    type: PointsMovementType;
    title: string;
}

const MOVEMENT_COLUMNS = "cam.Id, DATE_FORMAT(cam.Date, '%Y-%m-%d') AS Day, cam.AmountPrice, cam.Description";

/** Turns the internal descriptions written by .NET (CustomerAccount.cs) into text for customers. */
export function describeMovement(description: string | null): { type: PointsMovementType, title: string } {
    const text = description?.trim() || "";
    const number = text.match(/#\s*(\w+)/)?.[1];
    const suffix = number ? ` N.º ${number}` : "";

    if (/^abono puntos factura/i.test(text))
        return {type: "PURCHASE", title: `Compra${suffix}`};
    if (/^canje de puntos/i.test(text))
        return {type: "REDEEM", title: `Canje en compra${suffix}`};
    if (/^cargo puntos factura/i.test(text))
        return {type: "RETURN", title: "Descuento por devolución de una compra"};
    if (/^anulaci.n de factura/i.test(text))
        return {type: "REFUND", title: "Reintegro por devolución de una compra"};
    if (/^mundipesos por opinar/i.test(text))
        return {type: "REVIEW", title: `Opinión: ${text.replace(/^[^:]*:\s*/, "") || "producto"}`};
    if (/^mundipesos de bienvenida por referido/i.test(text))
        return {type: "REFERRAL", title: "Bienvenida por invitación de un amigo"};
    if (/^mundipesos por referido/i.test(text))
        return {type: "REFERRAL", title: `Invitaste a ${text.replace(/^[^:]*:\s*/, "") || "un amigo"}`};
    // Written by qna.ailoo.cl (services/points.ts) when an answer is approved, or rejected after being paid
    if (/^mundipesos por responder/i.test(text))
        return {type: "ANSWER", title: `Respuesta: ${text.replace(/^[^:]*:\s*/, "") || "producto"}`};
    if (/^anulaci.n de mundipesos por responder/i.test(text))
        return {type: "ANSWER", title: `Respuesta retirada: ${text.replace(/^[^:]*:\s*/, "") || "producto"}`};

    return {type: "OTHER", title: text || "Ajuste de mundipesos"};
}

const toMovement = (row: RowDataPacket): PointsMovement => ({
    id: row.Id,
    date: row.Day,
    amount: Math.round(row.AmountPrice),
    ...describeMovement(row.Description),
});

/** Same account that the profile shows and .NET uses: points, in pesos. */
export async function findPointsAccountId(partyId: number): Promise<number | null> {
    const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT Id FROM customeraccount WHERE PartyId = ? AND Type = 0 AND Currency = 'CLP' ORDER BY Id LIMIT 1",
        [partyId]);
    return rows[0]?.Id ?? null;
}

export async function getPointsBalance(accountId: number): Promise<number> {
    const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT COALESCE(SUM(AmountPrice), 0) AS Balance FROM customeraccountmovement WHERE CustomerAccountId = ?",
        [accountId]);
    return Math.round(rows[0].Balance);
}

/** Newest first. Pass the last id received to get the next page. */
export async function listPointsMovements(accountId: number, beforeId: number, limit: number): Promise<PointsMovement[]> {
    const [rows] = await pool.query<RowDataPacket[]>(`
        SELECT ${MOVEMENT_COLUMNS}
        FROM customeraccountmovement cam
        WHERE cam.CustomerAccountId = ? AND (? = 0 OR cam.Id < ?) AND ROUND(cam.AmountPrice) <> 0
        ORDER BY cam.Id DESC
        LIMIT ?`, [accountId, beforeId, beforeId, limit]);
    return rows.map(toMovement);
}

export async function listPointsMovementsBetween(accountId: number, fromId: number, thruId: number): Promise<PointsMovement[]> {
    const [rows] = await pool.query<RowDataPacket[]>(`
        SELECT ${MOVEMENT_COLUMNS}
        FROM customeraccountmovement cam
        WHERE cam.CustomerAccountId = ? AND cam.Id > ? AND cam.Id <= ? AND ROUND(cam.AmountPrice) <> 0
        ORDER BY cam.Id`, [accountId, fromId, thruId]);
    return rows.map(toMovement);
}
