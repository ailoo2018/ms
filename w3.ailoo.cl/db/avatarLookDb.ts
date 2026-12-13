import type {ResultSetHeader, RowDataPacket} from "mysql2/promise";
import {pool} from "../connections/mysql.js";

export interface AvatarLookRow {
    partyId: number;
    domainId: number;
    gender: "male" | "female";
    items: Record<string, any>;
    lookHash: string | null;
    imageId: string | null;
    genDate: string | null;
    genCount: number;
    updateDate: Date | null;
}

const toRow = (r: RowDataPacket): AvatarLookRow => {
    let items = {};
    try {
        items = r.Items ? JSON.parse(r.Items) : {};
    } catch {
        items = {};
    }
    return {
        partyId: r.PartyId,
        domainId: r.DomainId,
        gender: r.Gender === "female" ? "female" : "male",
        items,
        lookHash: r.LookHash,
        imageId: r.ImageId,
        genDate: r.GenDay,
        genCount: r.GenCount,
        updateDate: r.UpdateDate,
    };
};

export async function findAvatarLook(partyId: number): Promise<AvatarLookRow | null> {
    const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT *, DATE_FORMAT(GenDate, '%Y-%m-%d') AS GenDay FROM avatarlook WHERE PartyId = ?",
        [partyId]);
    return rows[0] ? toRow(rows[0]) : null;
}

/** Saves the customer's picks. The generated image is only replaced when imageId/lookHash are given (undefined keeps them). */
export async function saveAvatarLook(partyId: number, domainId: number, gender: string, items: object,
                                     image?: { imageId: string | null, lookHash: string | null }) {
    const json = JSON.stringify(items);
    if (image) {
        await pool.query(
            `INSERT INTO avatarlook (PartyId, DomainId, Gender, Items, LookHash, ImageId, CreateDate, UpdateDate)
             VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())
             ON DUPLICATE KEY UPDATE Gender = VALUES(Gender), Items = VALUES(Items), LookHash = VALUES(LookHash),
                                     ImageId = VALUES(ImageId), UpdateDate = NOW()`,
            [partyId, domainId, gender, json, image.lookHash, image.imageId]);
    } else {
        await pool.query(
            `INSERT INTO avatarlook (PartyId, DomainId, Gender, Items, CreateDate, UpdateDate)
             VALUES (?, ?, ?, ?, NOW(), NOW())
             ON DUPLICATE KEY UPDATE Gender = VALUES(Gender), Items = VALUES(Items), UpdateDate = NOW()`,
            [partyId, domainId, gender, json]);
    }
}

/**
 * Takes one generation from today's allowance. Returns false when the customer already used `dailyLimit` today.
 * Atomic, so two clicks at the same time cannot both pass the limit.
 */
export async function takeGeneration(partyId: number, domainId: number, dailyLimit: number): Promise<boolean> {
    await pool.query(
        `INSERT IGNORE INTO avatarlook (PartyId, DomainId, CreateDate, UpdateDate) VALUES (?, ?, NOW(), NOW())`,
        [partyId, domainId]);
    const [rs] = await pool.query<ResultSetHeader>(
        `UPDATE avatarlook
         SET GenCount = IF(GenDate = CURDATE(), GenCount + 1, 1), GenDate = CURDATE()
         WHERE PartyId = ? AND (GenDate IS NULL OR GenDate <> CURDATE() OR GenCount < ?)`,
        [partyId, dailyLimit]);
    return rs.affectedRows > 0;
}

/** Gives back a generation that failed (Gemini error, blocked image...), so the customer does not lose it. */
export async function returnGeneration(partyId: number) {
    await pool.query(
        `UPDATE avatarlook SET GenCount = GREATEST(GenCount - 1, 0) WHERE PartyId = ? AND GenDate = CURDATE()`,
        [partyId]);
}

export async function generationsToday(partyId: number): Promise<number> {
    const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT IF(GenDate = CURDATE(), GenCount, 0) AS N FROM avatarlook WHERE PartyId = ?",
        [partyId]);
    return rows[0]?.N ?? 0;
}

export async function deleteAvatarLook(partyId: number) {
    // Keep the row (and today's count) so deleting does not reset the daily limit.
    await pool.query(
        "UPDATE avatarlook SET Items = NULL, LookHash = NULL, ImageId = NULL, UpdateDate = NOW() WHERE PartyId = ?",
        [partyId]);
}
