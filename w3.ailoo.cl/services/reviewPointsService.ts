import type {PoolConnection, ResultSetHeader, RowDataPacket} from "mysql2/promise";
import {pool} from "../connections/mysql.js";
import logger from "@ailoo/shared-libs/logger";

/**
 * Awards points (CustomerAccount, Type 0) for approved product reviews.
 *
 * The star rating is never read here: a 1-star and a 5-star review earn the same.
 * A review is only paid after a moderator approves its points in the ERP (table reviewpointsdecision,
 * see MotoMundi.Admin/Util/ReviewPoints.cs), so "muy bueno" can be published without being paid.
 *
 * Environment variables:
 *   REVIEW_POINTS_MODE         off (default) | dry-run (only logs) | on
 *   REVIEW_POINTS_START        YYYY-MM-DD, required. Earlier reviews never earn points.
 *   REVIEW_POINTS_RETURN_DAYS  days after the invoice before points are awarded (default 30)
 *   REVIEW_POINTS_DOMAIN_ID    default 1
 */

export const POINTS_COMMENT = 2000;
export const POINTS_COMMENT_AND_PHOTO = 5000;
/** Told to the customer and the moderator. The moderator has the last word. */
export const MIN_COMMENT_LENGTH = 100;
export const MAX_AWARDS_PER_ORDER = 2;
export const MAX_AWARDS_PER_YEAR = 6;

const REVIEW_APPROVED = 2;
const POINTS_ACCOUNT = 0; // CustomerAccount.AccountType.PointsAccount
const CREDIT_NOTE = 5; // Invoice.InvoiceType.NOTA_CREDITO
const SALE_DOCUMENTS = [0, 1, 13]; // BOLETA, FACTURA, VOUCHER_TBK
const GENERIC_RUT = "66.666.666-6"; // "walk-in customer", shared by many buyers
const RUN_EVERY_MS = 60 * 60 * 1000;

type Rejection = "STARS_ONLY" | "NO_PURCHASE" | "RETURNED" | "DUPLICATE_PRODUCT" | "ORDER_LIMIT" | "YEAR_LIMIT";
type Outcome = "AWARDED" | Rejection | "WAIT_RETURN_PERIOD";

export interface ReviewPointsConfig {
    domainId: number;
    startDate: string;
    returnDays: number;
    dryRun: boolean;
}

interface Purchase {
    invoiceId: number;
    partyId: number;
    returnPeriodOver: boolean;
    returned: boolean;
}

export function pointsForReview(comments: string | null, model: string | null, decision = "FULL"): number {
    if (!comments?.trim() || decision === "NONE")
        return 0;

    return decision === "FULL" && hasPhoto(model) ? POINTS_COMMENT_AND_PHOTO : POINTS_COMMENT;
}

function hasPhoto(model: string | null): boolean {
    try {
        const images = JSON.parse(model || "null")?.images;
        return Array.isArray(images) && images.length > 0;
    } catch {
        return false;
    }
}

export async function awardReviewPoints(config: ReviewPointsConfig): Promise<Record<string, number>> {
    const summary: Record<string, number> = {};
    const connection = await pool.getConnection();
    let locked = false;

    try {
        // Only one process at a time, even with several instances on the same database
        const [lock] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK('review_points', 0) AS ok");
        locked = lock[0].ok === 1;
        if (!locked)
            return summary;

        const [reviews] = await connection.query<RowDataPacket[]>(`
            SELECT r.Id, r.Comments, r.Model, r.Date, r.ProductId,
                   p.Name AS ProductName, p.ModelId,
                   u.PersonId, u.Username, u.Email, d.Decision
            FROM review r
                     JOIN user u ON u.Id = r.UserId
                     JOIN product p ON p.Id = r.ProductId
                     LEFT JOIN reviewpoints rp ON rp.ReviewId = r.Id
                     LEFT JOIN reviewpointsdecision d ON d.ReviewId = r.Id
            WHERE r.DomainId = ? AND r.State = ? AND r.IsDeleted = 0 AND r.Date >= ?
              AND rp.Id IS NULL
              AND (d.Decision IN ('FULL', 'COMMENT') OR r.Comments IS NULL OR TRIM(r.Comments) = '')
            ORDER BY r.Id`, [config.domainId, REVIEW_APPROVED, config.startDate]);

        // A dry-run is a single transaction that is undone at the end, so the limits are counted too
        if (config.dryRun)
            await connection.beginTransaction();

        for (const review of reviews) {
            try {
                if (!config.dryRun)
                    await connection.beginTransaction();
                const outcome = await processReview(connection, review, config);

                if (!config.dryRun)
                    await connection.commit();

                summary[outcome] = (summary[outcome] || 0) + 1;
                logger.info(`Review points${config.dryRun ? " (dry-run)" : ""}: review ${review.Id} ${outcome}`);
            } catch (e) {
                if (!config.dryRun)
                    await connection.rollback();
                summary.ERROR = (summary.ERROR || 0) + 1;
                logger.error(`Review points: review ${review.Id} failed: ${e.message}`);
            }
        }

        return summary;
    } finally {
        try {
            if (config.dryRun)
                await connection.rollback();
            if (locked)
                await connection.query("SELECT RELEASE_LOCK('review_points')");
            connection.release();
        } catch {
            connection.destroy(); // closing the connection also frees the lock
        }
    }
}

async function processReview(connection: PoolConnection, review: RowDataPacket,
                             config: ReviewPointsConfig): Promise<Outcome> {

    const reject = async (status: Rejection): Promise<Outcome> => {
        await connection.query(
            "INSERT INTO reviewpoints (ReviewId, DomainId, Status, CreateDate) VALUES (?, ?, ?, NOW())",
            [review.Id, config.domainId, status]);
        return status;
    };

    const points = pointsForReview(review.Comments, review.Model, review.Decision || "NONE");
    if (points === 0)
        return reject("STARS_ONLY");

    const purchases = await findPurchases(connection, review, config);
    if (purchases.length === 0)
        return reject("NO_PURCHASE");

    const kept = purchases.filter(p => !p.returned);
    if (kept.length === 0)
        return reject("RETURNED");

    const ready = kept.filter(p => p.returnPeriodOver);
    if (ready.length === 0)
        return "WAIT_RETURN_PERIOD";

    // Sizes and colors of the same model count as one product
    const productKey = review.ModelId > 0 ? `M${review.ModelId}` : `P${review.ProductId}`;
    const partyIds = [...new Set(ready.map(p => p.partyId))];

    const [awards] = await connection.query<RowDataPacket[]>(`
        SELECT PartyId, ProductKey, InvoiceId, YEAR(CreateDate) = YEAR(NOW()) AS ThisYear
        FROM reviewpoints
        WHERE Status = 'AWARDED' AND PartyId IN (?)`, [partyIds]);

    if (awards.some(a => a.ProductKey === productKey))
        return reject("DUPLICATE_PRODUCT");

    if (awards.filter(a => a.ThisYear).length >= MAX_AWARDS_PER_YEAR)
        return reject("YEAR_LIMIT");

    // Prefer the account the customer sees in their profile
    ready.sort((a, b) => Number(b.partyId === review.PersonId) - Number(a.partyId === review.PersonId));
    const purchase = ready.find(p =>
        awards.filter(a => a.InvoiceId === p.invoiceId).length < MAX_AWARDS_PER_ORDER);
    if (!purchase)
        return reject("ORDER_LIMIT");

    const accountId = await findOrCreatePointsAccount(connection, purchase.partyId);

    // Same as CustomerAccount.Abonar(null, ...) in .NET
    const [movement] = await connection.query<ResultSetHeader>(`
        INSERT INTO customeraccountmovement (Date, AmountPrice, AmountCurrency, CustomerAccountId, Description)
        VALUES (NOW(), ?, 'CLP', ?, ?)`,
        [points, accountId, `Mundipesos por opinar #${review.Id}: ${review.ProductName || ""}`.slice(0, 255)]);

    await connection.query(`
        INSERT INTO reviewpoints (ReviewId, DomainId, Status, Points, PartyId, ProductKey, InvoiceId,
                                  CustomerAccountMovementId, CreateDate)
        VALUES (?, ?, 'AWARDED', ?, ?, ?, ?, ?, NOW())`,
        [review.Id, config.domainId, points, purchase.partyId, productKey, purchase.invoiceId, movement.insertId]);

    return "AWARDED";
}

/** Same lookup and defaults as CustomerAccount.FindAccountByCustomerId in .NET. */
async function findOrCreatePointsAccount(connection: PoolConnection, partyId: number): Promise<number> {
    const [accounts] = await connection.query<RowDataPacket[]>(
        "SELECT Id FROM customeraccount WHERE PartyId = ? AND Type = ? AND Currency = 'CLP' ORDER BY Id LIMIT 1",
        [partyId, POINTS_ACCOUNT]);
    if (accounts.length > 0)
        return accounts[0].Id;

    const [account] = await connection.query<ResultSetHeader>(`
        INSERT INTO customeraccount (PartyId, Type, AuthorizedAmount, Number, CreateDate, Currency)
        VALUES (?, ?, 0, 0, NOW(), 'CLP')`, [partyId, POINTS_ACCOUNT]);
    return account.insertId;
}

/** Store and web purchases of the reviewed product by this customer, oldest first. */
async function findPurchases(connection: PoolConnection, review: RowDataPacket,
                             config: ReviewPointsConfig): Promise<Purchase[]> {

    const emails = [review.Username, review.Email].map(e => e?.trim()).filter(e => e?.includes("@"));

    // Returned = credit notes took back every unit. In a credit note, a negative quantity is a
    // product handed over in exchange, so a size change does not count as a return.
    const [rows] = await connection.query<RowDataPacket[]>(`
        SELECT i.Id, i.ReceivedById, i.Date,
               i.Date <= NOW() - INTERVAL ? DAY AS ReturnPeriodOver,
               SUM(ii.Quantity) <= COALESCE((
                   SELECT SUM(nci.Quantity)
                   FROM invoiceitem nci
                   WHERE nci.ProductId = ?
                     AND nci.InvoiceId IN (SELECT nc.Id
                                           FROM documentassociation da
                                                    JOIN invoice nc ON nc.Id = da.ToId
                                           WHERE da.FromId = i.Id AND nc.Type = ? AND nc.Deleted = 0)), 0) AS Returned
        FROM invoiceitem ii
                 JOIN invoice i ON i.Id = ii.InvoiceId
                 JOIN party pty ON pty.Id = i.ReceivedById
        WHERE ii.ProductId = ?
          AND i.DomainId = ? AND i.Deleted = 0 AND i.Status <> 4 AND i.PurchaseSale = 1
          AND i.Type IN (?) AND i.SaleTypeId IN (1, 3)
          AND i.Date <= ?
          AND pty.Deleted = 0 AND (pty.Rut IS NULL OR pty.Rut <> ?)
          AND (pty.Id = ? OR pty.Email IN (?))
        GROUP BY i.Id, i.ReceivedById, i.Date
        ORDER BY i.Date, i.Id`,
        [config.returnDays, review.ProductId, CREDIT_NOTE, review.ProductId, config.domainId, SALE_DOCUMENTS,
            review.Date, GENERIC_RUT, review.PersonId || 0, emails.length > 0 ? emails : [null]]);

    return rows.map(r => ({
        invoiceId: r.Id,
        partyId: r.ReceivedById,
        returnPeriodOver: r.ReturnPeriodOver === 1,
        returned: r.Returned === 1,
    }));
}

/** Rules shown by the storefront, so texts and code always match. */
export function getReviewPointsProgram() {
    return {
        enabled: process.env.REVIEW_POINTS_MODE === "on",
        commentPoints: POINTS_COMMENT,
        photoPoints: POINTS_COMMENT_AND_PHOTO,
        minCommentLength: MIN_COMMENT_LENGTH,
        maxPerOrder: MAX_AWARDS_PER_ORDER,
        maxPerYear: MAX_AWARDS_PER_YEAR,
        returnDays: Number(process.env.REVIEW_POINTS_RETURN_DAYS || 30),
        emailNotifications: process.env.POINTS_EMAIL_MODE === "on",
    };
}

/** Points outcome of a customer's own reviews. Reviews without an entry do not take part. */
export async function findReviewPoints(reviewIds: number[]): Promise<Map<number, { status: string, points: number }>> {
    const result = new Map<number, { status: string, points: number }>();
    if (reviewIds.length === 0 || process.env.REVIEW_POINTS_MODE !== "on")
        return result;

    try {
        const [rows] = await pool.query<RowDataPacket[]>(`
            SELECT r.Id, r.Comments, r.Model, rp.Status, rp.Points, d.Decision
            FROM review r
                     LEFT JOIN reviewpointsdecision d ON d.ReviewId = r.Id
                     LEFT JOIN reviewpoints rp ON rp.ReviewId = r.Id
            WHERE r.Id IN (?) AND r.Date >= ? AND r.State <> 1`, [reviewIds, process.env.REVIEW_POINTS_START]);

        for (const r of rows) {
            if (r.Status) {
                result.set(r.Id, {status: r.Status, points: r.Points});
                continue;
            }

            const comment = (r.Comments || "").replace(/\s+/g, " ").trim();
            const lowDetail = r.Decision === "NONE" || (!r.Decision && comment.length < MIN_COMMENT_LENGTH);
            const status = !comment ? "STARS_ONLY" : lowDetail ? "LOW_DETAIL" : "PENDING";
            result.set(r.Id, {
                status,
                points: status === "PENDING" ? pointsForReview(comment, r.Model, r.Decision || "FULL") : 0,
            });
        }
    } catch (e) {
        logger.error("Review points: unable to load the status: " + e.message);
    }

    return result;
}

/** Ids of the given reviews that earned points, so the site can label them. */
export async function findRewardedReviewIds(reviewIds: number[]): Promise<Set<number>> {
    if (reviewIds.length === 0 || process.env.REVIEW_POINTS_MODE !== "on")
        return new Set();

    try {
        const [rows] = await pool.query<RowDataPacket[]>(
            "SELECT ReviewId FROM reviewpoints WHERE Status = 'AWARDED' AND ReviewId IN (?)", [reviewIds]);
        return new Set(rows.map(r => r.ReviewId));
    } catch (e) {
        logger.error("Review points: unable to load labels: " + e.message);
        return new Set();
    }
}

/** Publishes the rules for the ERP, which offers the points decision only to domains listed here. */
export async function saveReviewPointsProgram(domainId: number, startDate: string) {
    await pool.query(`
        REPLACE INTO reviewpointsprogram (DomainId, StartDate, CommentPoints, PhotoPoints, MinCommentLength)
        VALUES (?, ?, ?, ?, ?)`,
        [domainId, startDate, POINTS_COMMENT, POINTS_COMMENT_AND_PHOTO, MIN_COMMENT_LENGTH]);
}

export function startReviewPointsJob() {
    const mode = process.env.REVIEW_POINTS_MODE || "off";
    if (mode !== "on" && mode !== "dry-run")
        return;

    const startDate = process.env.REVIEW_POINTS_START || "";
    const returnDays = Number(process.env.REVIEW_POINTS_RETURN_DAYS || 30);
    const domainId = Number(process.env.REVIEW_POINTS_DOMAIN_ID || 1);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !(returnDays >= 0) || !(domainId > 0)) {
        logger.error("Review points: not started. Check REVIEW_POINTS_START (YYYY-MM-DD), _RETURN_DAYS and _DOMAIN_ID");
        return;
    }

    const run = async () => {
        try {
            await saveReviewPointsProgram(domainId, startDate);
            const summary = await awardReviewPoints({domainId, startDate, returnDays, dryRun: mode === "dry-run"});
            logger.info(`Review points (${mode}): ${JSON.stringify(summary)}`);
        } catch (e) {
            logger.error("Review points: run failed: " + e.message);
        }
    };

    setTimeout(run, 60 * 1000);
    setInterval(run, RUN_EVERY_MS);
}
