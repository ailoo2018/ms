import type {ResultSetHeader, RowDataPacket} from "mysql2/promise";
import {pool} from "../connections/mysql.js";

export interface AvatarLookRow {
    partyId: number;
    domainId: number;
    gender: "male" | "female";
    /** Personal avatar made from the customer's photo; null = generic avatar. */
    baseImageId: string | null;
    /** Body type of the generic avatar (rectangle, triangle, trapezoid, oval, inverted_triangle); null = original. */
    bodyType: string | null;
    items: Record<string, any>;
    lookHash: string | null;
    imageId: string | null;
    /** Saved look ("Mis looks") being edited: "Ver mi look" updates it. null = the next one is saved as a new look. */
    savedLookId: number | null;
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
        baseImageId: r.BaseImageId || null,
        bodyType: r.BodyType || null,
        items,
        lookHash: r.LookHash,
        imageId: r.ImageId,
        savedLookId: r.SavedLookId || null,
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

/** Body type of the customer's generic avatar (null = the original avatar of the gender). */
export async function setBodyType(partyId: number, bodyType: string | null) {
    await pool.query("UPDATE avatarlook SET BodyType = ? WHERE PartyId = ?", [bodyType, partyId]);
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

/**
 * Sets (or with null removes) the customer's personal avatar. The generated look was made on the previous
 * avatar, so it is cleared: the next "Ver mi look" makes a new one.
 */
export async function setBaseImage(partyId: number, domainId: number, gender: string, baseImageId: string | null) {
    await pool.query(
        `INSERT INTO avatarlook (PartyId, DomainId, Gender, BaseImageId, CreateDate, UpdateDate)
         VALUES (?, ?, ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE Gender = VALUES(Gender), BaseImageId = VALUES(BaseImageId),
                                 ImageId = NULL, LookHash = NULL, UpdateDate = NOW()`,
        [partyId, domainId, gender, baseImageId]);
}

export async function deleteAvatarLook(partyId: number) {
    // Keep the row (and today's count) so deleting does not reset the daily limit.
    await pool.query(
        "UPDATE avatarlook SET Items = NULL, LookHash = NULL, ImageId = NULL, SavedLookId = NULL, UpdateDate = NOW() WHERE PartyId = ?",
        [partyId]);
}

// ---------------------------------------------------------------- saved looks ("Mis looks")

export interface SavedLookRow {
    id: number;
    name: string;
    gender: "male" | "female";
    baseImageId: string | null;
    bodyType: string | null;
    items: Record<string, any>;
    imageId: string;
    /** Code of the public link (motomundi.cl/look/<code>); null = never shared */
    shareToken: string | null;
    createDate: Date;
    updateDate: Date;
}

const toSaved = (r: RowDataPacket): SavedLookRow => {
    let items = {};
    try {
        items = r.Items ? JSON.parse(r.Items) : {};
    } catch {
        items = {};
    }
    return {
        id: r.Id,
        name: r.Name,
        gender: r.Gender === "female" ? "female" : "male",
        baseImageId: r.BaseImageId || null,
        bodyType: r.BodyType || null,
        items,
        imageId: r.ImageId,
        shareToken: r.ShareToken || null,
        createDate: r.CreateDate,
        updateDate: r.UpdateDate,
    };
};

/** The customer's saved looks, newest first. */
export async function listSavedLooks(partyId: number): Promise<SavedLookRow[]> {
    const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT * FROM avatarlooksaved WHERE PartyId = ? ORDER BY UpdateDate DESC, Id DESC",
        [partyId]);
    return rows.map(toSaved);
}

export async function countSavedLooks(partyId: number): Promise<number> {
    const [rows] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS N FROM avatarlooksaved WHERE PartyId = ?", [partyId]);
    return rows[0]?.N ?? 0;
}

/** A saved look, only if it belongs to the customer. */
export async function findSavedLook(partyId: number, id: number): Promise<SavedLookRow | null> {
    const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT * FROM avatarlooksaved WHERE Id = ? AND PartyId = ?", [id, partyId]);
    return rows[0] ? toSaved(rows[0]) : null;
}

export async function insertSavedLook(partyId: number, domainId: number, name: string, look: AvatarLookRow): Promise<number> {
    const [rs] = await pool.query<ResultSetHeader>(
        `INSERT INTO avatarlooksaved (PartyId, DomainId, Name, Gender, BodyType, BaseImageId, Items, ImageId, CreateDate, UpdateDate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
        [partyId, domainId, name, look.gender, look.bodyType, look.baseImageId, JSON.stringify(look.items || {}), look.imageId]);
    return rs.insertId;
}

/** Saved look that "Ver mi look" updates; null = the next one is saved as a new look. */
export async function setEditingLook(partyId: number, savedLookId: number | null) {
    await pool.query("UPDATE avatarlook SET SavedLookId = ? WHERE PartyId = ?", [savedLookId, partyId]);
}

/** Replaces a saved look's picks and picture with the current look (name and public link are kept). */
export async function updateSavedLook(partyId: number, id: number, look: AvatarLookRow): Promise<boolean> {
    const [rs] = await pool.query<ResultSetHeader>(
        `UPDATE avatarlooksaved SET Gender = ?, BodyType = ?, BaseImageId = ?, Items = ?, ImageId = ?, UpdateDate = NOW()
         WHERE Id = ? AND PartyId = ?`,
        [look.gender, look.bodyType, look.baseImageId, JSON.stringify(look.items || {}), look.imageId, id, partyId]);
    return rs.affectedRows > 0;
}

/** Names of the customer's saved looks, to number a new "Look N". */
export async function savedLookNames(partyId: number): Promise<string[]> {
    const [rows] = await pool.query<RowDataPacket[]>("SELECT Name FROM avatarlooksaved WHERE PartyId = ?", [partyId]);
    return rows.map(r => String(r.Name));
}

export async function renameSavedLook(partyId: number, id: number, name: string): Promise<boolean> {
    const [rs] = await pool.query<ResultSetHeader>(
        "UPDATE avatarlooksaved SET Name = ?, UpdateDate = NOW() WHERE Id = ? AND PartyId = ?", [name, id, partyId]);
    return rs.affectedRows > 0;
}

export async function deleteSavedLook(partyId: number, id: number): Promise<boolean> {
    const [rs] = await pool.query<ResultSetHeader>("DELETE FROM avatarlooksaved WHERE Id = ? AND PartyId = ?", [id, partyId]);
    if (rs.affectedRows > 0)
        await pool.query("UPDATE avatarlook SET SavedLookId = NULL WHERE PartyId = ? AND SavedLookId = ?", [partyId, id]);
    return rs.affectedRows > 0;
}

/**
 * Makes a saved look the current one: its gender, items and picture, and the look that "Ver mi look" updates. The customer's avatar (BaseImageId) is kept,
 * so opening an old look never throws away the avatar made from their photo.
 */
export async function openSavedLook(partyId: number, domainId: number, saved: SavedLookRow, lookHash: string) {
    await pool.query(
        `INSERT INTO avatarlook (PartyId, DomainId, Gender, BodyType, Items, LookHash, ImageId, SavedLookId, CreateDate, UpdateDate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
         ON DUPLICATE KEY UPDATE Gender = VALUES(Gender), BodyType = VALUES(BodyType), Items = VALUES(Items),
                                 LookHash = VALUES(LookHash), ImageId = VALUES(ImageId), SavedLookId = VALUES(SavedLookId),
                                 UpdateDate = NOW()`,
        [partyId, domainId, saved.gender, saved.bodyType, JSON.stringify(saved.items || {}), lookHash, saved.imageId, saved.id]);
}

/** Public link code of a saved look; created the first time it is shared. */
export async function ensureShareToken(partyId: number, id: number, newToken: () => string): Promise<string | null> {
    const look = await findSavedLook(partyId, id);
    if (!look) return null;
    if (look.shareToken) return look.shareToken;
    for (let attempt = 0; attempt < 5; attempt++) {
        const token = newToken();
        try {
            const [rs] = await pool.query<ResultSetHeader>(
                "UPDATE avatarlooksaved SET ShareToken = ?, SharedDate = NOW() WHERE Id = ? AND PartyId = ? AND ShareToken IS NULL",
                [token, id, partyId]);
            if (rs.affectedRows > 0) return token;
            // shared at the same time by another request
            return (await findSavedLook(partyId, id))?.shareToken ?? null;
        } catch (e: any) {
            if (e?.code !== "ER_DUP_ENTRY") throw e; // same code as another look: try another one
        }
    }
    throw new Error("Could not create a share code");
}

/** A shared look by its public code (no customer check: anyone with the link can see it). */
export async function findSharedLook(token: string): Promise<SavedLookRow | null> {
    const [rows] = await pool.query<RowDataPacket[]>("SELECT * FROM avatarlooksaved WHERE ShareToken = ?", [token]);
    return rows[0] ? toSaved(rows[0]) : null;
}
