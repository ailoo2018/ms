import path from "path";
import {promises as fs} from "fs";
import {fileURLToPath} from "url";
import ejs from "ejs";
import type {PoolConnection, ResultSetHeader, RowDataPacket} from "mysql2/promise";
import {pool} from "../connections/mysql.js";
import sgMail from "../connections/sendmail.js";
import logger from "@ailoo/shared-libs/logger";
import {getPointsBalance, listPointsMovementsBetween, type PointsMovement} from "../db/pointsDb.js";

/**
 * Emails customers when their points (mundipesos) change, whoever made the change: the POS, the
 * admin, a return or the review rewards. Movements made close together go in a single email.
 *
 * Environment variables:
 *   POINTS_EMAIL_MODE       off (default) | test | on
 *   POINTS_EMAIL_TEST_TO    required in test mode: every email goes to this address, 10 per run at most
 *   POINTS_EMAIL_DOMAIN_ID  default 1
 *
 * The first run only marks the starting point, so older movements are never notified. The same
 * happens after being off for more than two days, to avoid a burst of old notices.
 */

const RUN_EVERY_MS = 15 * 60 * 1000;
const MAX_EMAILS_PER_RUN = 300;
const MAX_TEST_EMAILS_PER_RUN = 10;
const MAX_ATTEMPTS = 3;
const MAX_CUSTOMERS_PER_EMAIL = 5; // more than this is a filler address typed at the till
const GENERIC_RUT = "66.666.666-6";

export interface PointsEmailConfig {
    domainId: number;
    testTo?: string;
}

const formatPoints = (n: number) => Math.round(n).toLocaleString("es-CL", {useGrouping: "always"} as any);
const formatSigned = (n: number) => (n > 0 ? "+" : "−") + formatPoints(Math.abs(n));

export async function renderPointsEmail(name: string | null, balance: number, movements: PointsMovement[]) {
    const firstName = (name?.trim().split(/\s+/)[0] || "").toLocaleLowerCase("es"); // names are often saved in capitals
    const net = movements.reduce((sum, m) => sum + m.amount, 0);
    const onlyReviews = movements.every(m => m.type === "REVIEW");

    let headline = "Tus mundipesos cambiaron";
    if (onlyReviews)
        headline = "¡Gracias por tu opinión!";
    else if (net > 0)
        headline = `Sumaste ${formatPoints(net)} mundipesos`;

    const subject = net === 0
        ? "Movimientos en tus mundipesos"
        : `${formatSigned(net)} mundipesos en tu cuenta`;

    const dir = path.dirname(fileURLToPath(import.meta.url));
    const template = await fs.readFile(path.join(dir, "..", "templates", "points-movement.ejs"), "utf-8");
    const html = ejs.render(template, {
        firstName: firstName.charAt(0).toUpperCase() + firstName.slice(1),
        headline,
        balance: (balance < 0 ? "−" : "") + formatPoints(Math.abs(balance)),
        movements: movements.map(m => ({
            title: m.title,
            date: m.date?.split("-").reverse().join("-") || "",
            amount: formatSigned(m.amount),
            isCredit: m.amount > 0,
        })),
    });

    return {subject, html};
}

/** Moves the cursor and queues one email per account, all or nothing. */
async function queueNotifications(connection: PoolConnection, domainId: number) {
    const [max] = await connection.query<RowDataPacket[]>("SELECT COALESCE(MAX(Id), 0) AS Id FROM customeraccountmovement");
    const [cursors] = await connection.query<RowDataPacket[]>(
        "SELECT ProcessedId, SeenId, ModifiedDate < NOW() - INTERVAL 2 DAY AS Stale FROM pointsnotificationcursor WHERE DomainId = ?", [domainId]);

    if (cursors.length === 0 || cursors[0].Stale) {
        await connection.query("UPDATE pointsnotification SET Status = 'EXPIRED' WHERE DomainId = ? AND Status = 'PENDING'", [domainId]);
        await connection.query(
            "REPLACE INTO pointsnotificationcursor (DomainId, ProcessedId, SeenId, ModifiedDate) VALUES (?, ?, ?, NOW())",
            [domainId, max[0].Id, max[0].Id]);
        return;
    }

    const {ProcessedId: fromId, SeenId: thruId} = cursors[0];

    await connection.beginTransaction();
    try {
        await connection.query(`
            INSERT INTO pointsnotification (DomainId, CustomerAccountId, FromId, ThruId, Status, CreateDate)
            SELECT DISTINCT ?, ca.Id, ?, ?, 'PENDING', NOW()
            FROM customeraccountmovement cam
                     JOIN customeraccount ca ON ca.Id = cam.CustomerAccountId AND ca.Type = 0 AND ca.Currency = 'CLP'
                     JOIN party p ON p.Id = ca.PartyId
            WHERE cam.Id > ? AND cam.Id <= ? AND ROUND(cam.AmountPrice) <> 0
              AND p.DomainId = ? AND p.Deleted = 0 AND (p.Rut IS NULL OR p.Rut <> ?)`,
            [domainId, fromId, thruId, fromId, thruId, domainId, GENERIC_RUT]);

        await connection.query(
            "UPDATE pointsnotificationcursor SET ProcessedId = ?, SeenId = ?, ModifiedDate = NOW() WHERE DomainId = ?",
            [thruId, Math.max(thruId, max[0].Id), domainId]);

        await connection.commit();
    } catch (e) {
        await connection.rollback();
        throw e;
    }
}

const setStatus = (connection: PoolConnection, id: number, status: string) => connection.query<ResultSetHeader>(
    "UPDATE pointsnotification SET Status = ?, SentDate = IF(? = 'SENT', NOW(), NULL) WHERE Id = ?", [status, status, id]);

export async function notifyPointsChanges(config: PointsEmailConfig): Promise<Record<string, number>> {
    const summary: Record<string, number> = {};
    const connection = await pool.getConnection();
    let locked = false;

    try {
        const [lock] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK('points_notifications', 0) AS ok");
        locked = lock[0].ok === 1;
        if (!locked)
            return summary;

        await queueNotifications(connection, config.domainId);

        const [pending] = await connection.query<RowDataPacket[]>(`
            SELECT n.Id, n.CustomerAccountId, n.FromId, n.ThruId, n.Attempts, p.Name, p.FirstName, LOWER(TRIM(p.Email)) AS Email
            FROM pointsnotification n
                     JOIN customeraccount ca ON ca.Id = n.CustomerAccountId
                     JOIN party p ON p.Id = ca.PartyId
            WHERE n.DomainId = ? AND n.Status = 'PENDING'
            ORDER BY n.Id
            LIMIT ?`, [config.domainId, config.testTo ? MAX_TEST_EMAILS_PER_RUN : MAX_EMAILS_PER_RUN]);

        const emails = [...new Set(pending.map(n => n.Email).filter(Boolean))];
        const sharedEmails = new Set<string>();
        if (emails.length > 0) {
            const [shared] = await connection.query<RowDataPacket[]>(`
                SELECT LOWER(TRIM(Email)) AS Email
                FROM party
                WHERE DomainId = ? AND Deleted = 0 AND Email IN (?)
                GROUP BY LOWER(TRIM(Email))
                HAVING COUNT(*) > ?`, [config.domainId, emails, MAX_CUSTOMERS_PER_EMAIL]);
            shared.forEach(s => sharedEmails.add(s.Email));
        }

        for (const n of pending) {
            let status = "SENT";
            try {
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(n.Email || ""))
                    status = "NO_EMAIL";
                else if (sharedEmails.has(n.Email))
                    status = "SHARED_EMAIL";
                else {
                    const movements = await listPointsMovementsBetween(n.CustomerAccountId, n.FromId, n.ThruId);

                    if (movements.length === 0)
                        status = "NO_CHANGES"; // deleted since it was queued
                    else {
                        // Counted before sending, so a crash can never cause endless repeats
                        await connection.query("UPDATE pointsnotification SET Attempts = Attempts + 1 WHERE Id = ?", [n.Id]);

                        const balance = await getPointsBalance(n.CustomerAccountId);
                        const {subject, html} = await renderPointsEmail(n.FirstName || n.Name, balance, movements);
                        await sgMail.send({
                            to: config.testTo || n.Email,
                            from: {email: "ventas@motomundi.cl", name: "Motomundi"},
                            subject: config.testTo ? `[PRUEBA] ${subject}` : subject,
                            html,
                        });
                    }
                }
            } catch (e) {
                status = n.Attempts + 1 >= MAX_ATTEMPTS ? "FAILED" : "PENDING";
                logger.error(`Points email ${n.Id}: ${e.message}`);
            }

            await setStatus(connection, n.Id, status);
            summary[status] = (summary[status] || 0) + 1;
        }

        // What a test run leaves behind must not reach customers when the mode changes to "on"
        if (config.testTo)
            await connection.query("UPDATE pointsnotification SET Status = 'TEST' WHERE DomainId = ? AND Status = 'PENDING'", [config.domainId]);

        return summary;
    } finally {
        try {
            if (locked)
                await connection.query("SELECT RELEASE_LOCK('points_notifications')");
            connection.release();
        } catch {
            connection.destroy(); // closing the connection also frees the lock
        }
    }
}

export function startPointsNotificationJob() {
    const mode = process.env.POINTS_EMAIL_MODE || "off";
    if (mode !== "on" && mode !== "test")
        return;

    const domainId = Number(process.env.POINTS_EMAIL_DOMAIN_ID || 1);
    const testTo = mode === "test" ? process.env.POINTS_EMAIL_TEST_TO : undefined;
    if (!(domainId > 0) || (mode === "test" && !testTo)) {
        logger.error("Points emails: not started. Check POINTS_EMAIL_DOMAIN_ID and POINTS_EMAIL_TEST_TO");
        return;
    }

    const run = async () => {
        try {
            const summary = await notifyPointsChanges({domainId, testTo});
            logger.info(`Points emails (${mode}): ${JSON.stringify(summary)}`);
        } catch (e) {
            logger.error("Points emails: run failed: " + e.message);
        }
    };

    setTimeout(run, 90 * 1000);
    setInterval(run, RUN_EVERY_MS);
}
