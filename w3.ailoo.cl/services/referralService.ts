import crypto from "crypto";
import type {PoolConnection, ResultSetHeader, RowDataPacket} from "mysql2/promise";
import logger from "@ailoo/shared-libs/logger";
import {Rut} from "@ailoo/shared-libs/models/rut";
import {pool} from "../connections/mysql.js";
import {OrderItemType, OrderState, ShipmentMethodType} from "../models/domain.js";
import {POINTS_ORDER_ITEM_COMMENT} from "./checkoutPointsService.js";

/**
 * "Invita a tus amigxs": a customer shares a personal link, a friend makes a first web purchase
 * with it, and both receive mundipesos once the purchase can no longer be returned.
 *
 * Flow
 *   1. The customer gets a permanent code (createReferralCode). Only customers who already bought.
 *   2. The friend opens /invitacion/<code>; the storefront keeps the code in a cookie for 30 days.
 *   3. create-order calls attachReferralToOrder: one referral row per order, checked at once for
 *      self-referral and existing customers.
 *   4. An hourly job (startReferralJob) waits for the invoice + REFERRAL_RETURN_DAYS, discounts
 *      returns (credit notes), checks everything again and pays both sides, or flags the referral
 *      for a person to review.
 *
 * Abuse controls: new customer only (no earlier invoice or paid web order by party, email or RUT),
 * referrer and friend may not share account, email, RUT, phone or delivery address, staff and B2B
 * accounts cannot refer, minimum order, cap per referral, cap per referrer and year, payment only
 * after the return period and only for what was kept, flags for shared IPs/addresses and bursts.
 *
 * Environment variables:
 *   REFERRAL_MODE              off (default) | dry-run (only logs, test parties only) | on
 *   REFERRAL_TEST_PARTY_IDS    dry-run only: comma separated parties that may use the program
 *   REFERRAL_RETURN_DAYS       days after the invoice before points are paid (default 30)
 *   REFERRAL_DOMAIN_ID         default 1
 *   REFERRAL_REQUIRE_PURCHASE  "false" lets customers without purchases get a code (default true)
 */

export const REFERRAL_RULES = Object.freeze({
    percent: 5,             // of the friend's first order, for each side
    maxPointsPerSide: 15000,
    minOrder: 50000,        // CLP, products after discounts, without shipping or mundipesos
    maxPerYear: 10,         // rewarded referrals per referrer, rolling 365 days
    cookieDays: 30,         // how long the friend's browser keeps the link
    currency: "CLP",
});

const MAX_PENDING_PER_DAY = 3;   // more referrals than this in 24 h are flagged for review
const UNPAID_DAYS = 7;           // an order still unpaid after this is not a purchase
const MAX_DAYS_TO_INVOICE = 90;
const RUN_EVERY_MS = 60 * 60 * 1000;

const POINTS_ACCOUNT = 0;                    // CustomerAccount.AccountType.PointsAccount
const CREDIT_NOTE = 5;                       // Invoice.InvoiceType.NOTA_CREDITO
const SALE_DOCUMENTS = [0, 1, 13];           // BOLETA, FACTURA, VOUCHER_TBK
const GENERIC_RUT = "666666666";             // "walk-in customer" 66.666.666-6, shared by many buyers
const PAID_ORDER_STATES = [OrderState.Pagado, OrderState.Enviado, OrderState.ListoParaRetiro, OrderState.Retirado,
    OrderState.Entregado, OrderState.ListoParaEnviar, OrderState.EnProceso];
const CANCELLED_ORDER_STATES = [OrderState.Anulado, OrderState.PaymentError];
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, no 0/O or 1/I
const CODE_PATTERN = /^MM[A-HJ-NP-Z2-9]{6}$/;

export type ReferralStatus = "PENDING" | "FLAGGED" | "AWARDED" | "REJECTED";

type Mode = "off" | "dry-run" | "on";
const getMode = (): Mode => {
    const mode = process.env.REFERRAL_MODE;
    return mode === "on" || mode === "dry-run" ? mode : "off";
};
const testPartyIds = () => new Set((process.env.REFERRAL_TEST_PARTY_IDS || "")
    .split(",").map(s => parseInt(s.trim())).filter(n => n > 0));
const returnDays = () => {
    const days = Number(process.env.REFERRAL_RETURN_DAYS ?? 30);
    return days >= 0 ? days : 30;
};

/** Whether this customer can see and use the program right now. */
export function isProgramOpenFor(partyId: number | null | undefined): boolean {
    const mode = getMode();
    if (mode === "on")
        return true;
    return mode === "dry-run" && !!partyId && testPartyIds().has(partyId);
}

/** Mundipesos for each side, for an order base in CLP. */
export function rewardPoints(orderBase: number): number {
    if (!(orderBase >= REFERRAL_RULES.minOrder))
        return 0;
    return Math.min(REFERRAL_RULES.maxPointsPerSide, Math.floor(orderBase * REFERRAL_RULES.percent / 100));
}

/** Rules shown by the storefront, so texts and code always match. */
export function getReferralProgram(partyId?: number | null) {
    return {
        enabled: isProgramOpenFor(partyId),
        percent: REFERRAL_RULES.percent,
        maxPoints: REFERRAL_RULES.maxPointsPerSide,
        minOrder: REFERRAL_RULES.minOrder,
        maxPerYear: REFERRAL_RULES.maxPerYear,
        cookieDays: REFERRAL_RULES.cookieDays,
        returnDays: returnDays(),
    };
}

// ── Identity helpers ──────────────────────────────────────────────────────────

export function normalizeCode(input: unknown): string | null {
    const code = String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return CODE_PATTERN.test(code) ? code : null;
}

function newCode(): string {
    // 256 is a multiple of 32, so every symbol is equally likely
    return "MM" + Array.from(crypto.randomBytes(6), b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

/** "12.345.678-9" / "12345678-9" / "123456789" -> "123456789", or null if not a valid RUT. */
function rutKey(rut: string | null | undefined): string | null {
    const cleaned = (rut || "").toUpperCase().replace(/[^0-9K]/g, "");
    if (cleaned.length < 2 || cleaned === GENERIC_RUT || !Rut.isValid(cleaned))
        return null;
    return cleaned;
}

/** The ways a RUT is saved in party.Rut, so the indexed column can be searched with IN. */
function rutVariants(key: string | null): string[] {
    if (!key)
        return [];
    const body = key.slice(0, -1);
    const dv = key.slice(-1);
    const dotted = body.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
    return [`${dotted}-${dv}`, `${body}-${dv}`, key, `${dotted}-${dv.toLowerCase()}`, `${body}-${dv.toLowerCase()}`];
}

/** Gmail ignores dots and anything after "+", so juan.perez+1@gmail.com is juanperez@gmail.com. */
function emailKey(email: string | null | undefined): string | null {
    const value = (email || "").trim().toLowerCase();
    const at = value.lastIndexOf("@");
    if (at < 1 || at === value.length - 1)
        return null;
    let user = value.slice(0, at).split("+")[0];
    let domain = value.slice(at + 1);
    if (domain === "gmail.com" || domain === "googlemail.com") {
        user = user.replace(/\./g, "");
        domain = "gmail.com";
    }
    return `${user}@${domain}`;
}

/** Last 8 digits: the same number written as +56 9..., 569..., 9... or with spaces. */
function phoneKey(phone: string | null | undefined): string | null {
    const digits = (phone || "").replace(/\D/g, "");
    return digits.length >= 8 ? digits.slice(-8) : null;
}

function addressKey(address: string | null | undefined, comunaId: number | null | undefined): string | null {
    const text = (address || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");
    return text.length >= 6 ? `${comunaId || 0}:${text}` : null;
}

/** "CAMILA ANDREA RODRIGUEZ" -> "Camila R." The referrer never sees full names. */
function friendLabel(firstName: string | null, name: string | null): string {
    const words = (name || firstName || "").trim().split(/\s+/).filter(Boolean);
    const first = (firstName?.trim().split(/\s+/)[0] || words[0] || "").toLocaleLowerCase("es");
    if (!first)
        return "Amigo/a";
    const last = words.length > 1 ? words[words.length - 1] : "";
    const initial = last && last.toLocaleLowerCase("es") !== first ? ` ${last.charAt(0).toLocaleUpperCase("es")}.` : "";
    return first.charAt(0).toLocaleUpperCase("es") + first.slice(1) + initial;
}

interface PartyRow {
    Id: number;
    Name: string | null;
    FirstName: string | null;
    Email: string | null;
    Rut: string | null;
    Phone: string | null;
    Deleted: number;
}

interface IdentityKeys {
    partyIds: Set<number>;
    emails: Set<string>;
    ruts: Set<string>;
    phones: Set<string>;
}

async function loadParty(connection: PoolConnection, partyId: number): Promise<PartyRow | null> {
    const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT Id, Name, FirstName, Email, Rut, Phone, Deleted FROM party WHERE Id = ?", [partyId]);
    return (rows[0] as PartyRow) || null;
}

/**
 * Every party that is the same person as this one in the eyes of the program: same email or RUT
 * (customers often have several party records), plus the emails of their web users.
 */
async function identityOf(connection: PoolConnection, party: PartyRow, domainId: number): Promise<IdentityKeys> {
    const keys: IdentityKeys = {partyIds: new Set([party.Id]), emails: new Set(), ruts: new Set(), phones: new Set()};

    const [users] = await connection.query<RowDataPacket[]>(
        "SELECT Username, Email FROM user WHERE PersonId = ?", [party.Id]);
    const rawEmails = [party.Email, ...users.flatMap(u => [u.Username, u.Email])]
        .map(e => (e || "").trim().toLowerCase()).filter(e => e.includes("@"));

    const rut = rutKey(party.Rut);
    const phone = phoneKey(party.Phone);
    rawEmails.forEach(e => keys.emails.add(emailKey(e)!));
    if (rut) keys.ruts.add(rut);
    if (phone) keys.phones.add(phone);

    const lookups: Promise<any>[] = [];
    if (rawEmails.length > 0)
        lookups.push(connection.query<RowDataPacket[]>(
            "SELECT Id, Rut, Phone, Email FROM party WHERE DomainId = ? AND Deleted = 0 AND Email IN (?)",
            [domainId, [...new Set(rawEmails)]]));
    if (rut)
        lookups.push(connection.query<RowDataPacket[]>(
            "SELECT Id, Rut, Phone, Email FROM party WHERE DomainId = ? AND Deleted = 0 AND Rut IN (?)",
            [domainId, rutVariants(rut)]));

    for (const [rows] of await Promise.all(lookups)) {
        for (const p of rows as RowDataPacket[]) {
            keys.partyIds.add(p.Id);
            const otherEmail = emailKey(p.Email);
            if (otherEmail) keys.emails.add(otherEmail);
        }
    }
    return keys;
}

/** An earlier store or web purchase by any party of this person, before the given date. */
async function hasPurchasedBefore(connection: PoolConnection, domainId: number, partyIds: number[],
                                  before: Date | string, excludeOrderId: number): Promise<boolean> {
    if (partyIds.length === 0)
        return false;

    const [invoices] = await connection.query<RowDataPacket[]>(`
        SELECT 1
        FROM invoice i
        WHERE i.ReceivedById IN (?) AND i.DomainId = ? AND i.Deleted = 0 AND i.Status <> 4
          AND i.PurchaseSale = 1 AND i.Type IN (?) AND i.Date < ?
          AND i.Id NOT IN (SELECT COALESCE(so.InvoiceId, 0) FROM saleorder so WHERE so.Id = ?)
        LIMIT 1`, [partyIds, domainId, SALE_DOCUMENTS, before, excludeOrderId]);
    if (invoices.length > 0)
        return true;

    const [orders] = await connection.query<RowDataPacket[]>(`
        SELECT 1
        FROM saleorder
        WHERE OrderedBy IN (?) AND DomainId = ? AND COALESCE(Deleted, 0) = 0 AND Id < ? AND State IN (?)
        LIMIT 1`, [partyIds, domainId, excludeOrderId, PAID_ORDER_STATES]);
    return orders.length > 0;
}

/** Delivery address of the order: address key, phone and RUT typed in the checkout. */
async function orderShipping(connection: PoolConnection, orderId: number) {
    const [rows] = await connection.query<RowDataPacket[]>(`
        SELECT so.ShipmentMethodTypeId, pa.Address, pa.ComunaId, pa.Phone, pa.Rut, pa.Email
        FROM saleorder so
                 LEFT JOIN postaladdress pa ON pa.PostalAddressId = so.ShippedToId
        WHERE so.Id = ?`, [orderId]);
    const row = rows[0];
    const isPickup = !row || row.ShipmentMethodTypeId === ShipmentMethodType.StorePickup;
    return {
        // A store pickup "ships" to the store, which many unrelated customers share
        address: isPickup ? null : addressKey(row?.Address, row?.ComunaId),
        phone: phoneKey(row?.Phone),
        rut: rutKey(row?.Rut),
        email: emailKey(row?.Email),
    };
}

/** Why referrer and friend look like the same person, or null. */
async function selfReferralReason(connection: PoolConnection, domainId: number, referrer: IdentityKeys,
                                  referee: IdentityKeys, orderId: number): Promise<string | null> {
    const shares = (a: Set<any>, b: Set<any>) => [...a].some(v => b.has(v));

    if (shares(referrer.partyIds, referee.partyIds)) return "SAME_ACCOUNT";
    if (shares(referrer.emails, referee.emails)) return "SAME_EMAIL";
    if (shares(referrer.ruts, referee.ruts)) return "SAME_RUT";
    if (shares(referrer.phones, referee.phones)) return "SAME_PHONE";

    const shipping = await orderShipping(connection, orderId);
    if (shipping.rut && referrer.ruts.has(shipping.rut)) return "SAME_RUT";
    if (shipping.phone && referrer.phones.has(shipping.phone)) return "SAME_PHONE";
    if (shipping.email && referrer.emails.has(shipping.email)) return "SAME_EMAIL";

    if (shipping.address) {
        const [addresses] = await connection.query<RowDataPacket[]>(`
            SELECT DISTINCT pa.Address, pa.ComunaId
            FROM saleorder so
                     JOIN postaladdress pa ON pa.PostalAddressId = so.ShippedToId
            WHERE so.OrderedBy IN (?) AND so.DomainId = ? AND so.ShipmentMethodTypeId <> ?
            ORDER BY so.Id DESC
            LIMIT 50`, [[...referrer.partyIds], domainId, ShipmentMethodType.StorePickup]);
        if (addresses.some(a => addressKey(a.Address, a.ComunaId) === shipping.address))
            return "SAME_ADDRESS";
    }
    return null;
}

/**
 * CLP the friend paid for products: product and pack lines, discounts and coupons, without
 * shipping, mundipesos, or the contents of a pack (their price is already in the pack line).
 */
async function orderBase(connection: PoolConnection, orderId: number): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>(`
        SELECT COALESCE(SUM(UnitPrice * Quantity), 0) AS Base
        FROM saleorderitem
        WHERE OrderId = ? AND OrderItemId IS NULL AND Type IN (?)
          AND NOT (Type = ? AND COALESCE(Comment, '') = ?)`,
        [orderId, [OrderItemType.Product, OrderItemType.Discount, OrderItemType.Coupon],
            OrderItemType.Discount, POINTS_ORDER_ITEM_COMMENT]);
    return Math.max(0, Math.round(Number(rows[0]?.Base || 0)));
}

/**
 * Share of the invoiced units the customer kept, 0 to 1. In a credit note a negative quantity is a
 * product handed over in exchange, so a size change does not count as a return.
 */
async function keptShare(connection: PoolConnection, invoiceId: number): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>(`
        SELECT COALESCE(SUM(ii.Quantity), 0) AS Sold,
               COALESCE((SELECT SUM(nci.Quantity)
                         FROM invoiceitem nci
                                  JOIN documentassociation da ON da.ToId = nci.InvoiceId
                                  JOIN invoice nc ON nc.Id = da.ToId
                         WHERE da.FromId = ? AND nc.Type = ? AND nc.Deleted = 0
                           AND nci.ProductId IS NOT NULL), 0) AS Returned
        FROM invoiceitem ii
        WHERE ii.InvoiceId = ? AND ii.ProductId IS NOT NULL`, [invoiceId, CREDIT_NOTE, invoiceId]);
    const sold = Number(rows[0]?.Sold || 0);
    const returned = Math.max(0, Number(rows[0]?.Returned || 0));
    if (sold <= 0)
        return 1; // no product lines to compare with: trust the order
    return Math.max(0, 1 - returned / sold);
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

async function creditPoints(connection: PoolConnection, partyId: number, points: number, description: string): Promise<number> {
    const accountId = await findOrCreatePointsAccount(connection, partyId);
    // Same as CustomerAccount.Abonar(null, ...) in .NET. pointsDb.describeMovement() reads the prefix.
    const [movement] = await connection.query<ResultSetHeader>(`
        INSERT INTO customeraccountmovement (Date, AmountPrice, AmountCurrency, CustomerAccountId, Description)
        VALUES (NOW(), ?, 'CLP', ?, ?)`, [points, accountId, description.slice(0, 255)]);
    return movement.insertId;
}

// ── Referrer: eligibility and code ────────────────────────────────────────────

export type ReferrerIneligibility = "PROGRAM_OFF" | "NO_ACCOUNT" | "NOT_ALLOWED" | "NO_PURCHASE";

/** Who may invite: real customers. Staff and B2B (dealer) accounts never. */
export async function referrerIneligibility(userId: number, domainId: number): Promise<{ partyId: number | null, reason: ReferrerIneligibility | null }> {
    const [users] = await pool.query<RowDataPacket[]>(`
        SELECT u.PersonId, u.IsBackEndUser, u.HasAccessToB2B, u.Deleted, p.Deleted AS PartyDeleted, p.Type
        FROM user u
                 LEFT JOIN party p ON p.Id = u.PersonId
        WHERE u.Id = ? AND u.DomainId = ?`, [userId, domainId]);
    const u = users[0];
    const partyId: number | null = u?.PersonId || null;

    if (!partyId || u.PartyDeleted)
        return {partyId, reason: "NO_ACCOUNT"};
    if (!isProgramOpenFor(partyId))
        return {partyId, reason: "PROGRAM_OFF"};
    if (u.IsBackEndUser || u.HasAccessToB2B || u.Deleted || u.Type === "ORGANIZATION")
        return {partyId, reason: "NOT_ALLOWED"};

    if (process.env.REFERRAL_REQUIRE_PURCHASE !== "false") {
        const connection = await pool.getConnection();
        try {
            const party = await loadParty(connection, partyId);
            const identity = await identityOf(connection, party!, domainId);
            const bought = await hasPurchasedBefore(connection, domainId, [...identity.partyIds], new Date(), 0);
            if (!bought)
                return {partyId, reason: "NO_PURCHASE"};
        } finally {
            connection.release();
        }
    }
    return {partyId, reason: null};
}

/** The customer's code, created the first time. Safe to call many times. */
export async function createReferralCode(partyId: number, domainId: number): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
        const [existing] = await pool.query<RowDataPacket[]>(
            "SELECT Code FROM referralcode WHERE PartyId = ?", [partyId]);
        if (existing.length > 0)
            return existing[0].Code;

        try {
            await pool.query(
                "INSERT INTO referralcode (PartyId, DomainId, Code, Active, CreateDate) VALUES (?, ?, ?, 1, NOW())",
                [partyId, domainId, newCode()]);
        } catch (e) {
            // Two clicks at once (PartyId) or a code already taken (Code): look again / try another
            if (e?.code !== "ER_DUP_ENTRY")
                throw e;
        }
    }
    throw new Error("No pudimos crear tu código. Inténtalo de nuevo.");
}

// ── Friend: link and order ────────────────────────────────────────────────────

/** What the invitation page shows. Only the referrer's first name, nothing else about them. */
export async function validateReferralCode(input: unknown, domainId: number) {
    const code = normalizeCode(input);
    const program = getReferralProgram();
    if (!code)
        return {valid: false, program};

    const [rows] = await pool.query<RowDataPacket[]>(`
        SELECT rc.PartyId, p.FirstName, p.Name
        FROM referralcode rc
                 JOIN party p ON p.Id = rc.PartyId
        WHERE rc.Code = ? AND rc.DomainId = ? AND rc.Active = 1 AND p.Deleted = 0`, [code, domainId]);
    const row = rows[0];
    if (!row || !isProgramOpenFor(row.PartyId))
        return {valid: false, program};

    return {
        valid: true,
        code,
        referrerName: friendLabel(row.FirstName, row.Name).split(" ")[0],
        program: {...program, enabled: true},
    };
}

export interface AttachReferralInput {
    orderId: number;
    domainId: number;
    code: unknown;
    ip?: string | null;
    userAgent?: string | null;
}

/**
 * Records that a web order came with a referral link. Called by create-order after the order is
 * saved; it never throws, so a referral problem can never block a sale.
 */
export async function attachReferralToOrder(input: AttachReferralInput): Promise<void> {
    const code = normalizeCode(input.code);
    if (!code || getMode() === "off")
        return;

    let connection: PoolConnection | null = null;
    try {
        connection = await pool.getConnection();

        const [codes] = await connection.query<RowDataPacket[]>(
            "SELECT PartyId FROM referralcode WHERE Code = ? AND DomainId = ? AND Active = 1", [code, input.domainId]);
        const referrerPartyId: number | undefined = codes[0]?.PartyId;
        if (!referrerPartyId || !isProgramOpenFor(referrerPartyId))
            return;

        const [orders] = await connection.query<RowDataPacket[]>(
            "SELECT Id, OrderedBy, Currency, OrderDate FROM saleorder WHERE Id = ? AND DomainId = ?",
            [input.orderId, input.domainId]);
        const order = orders[0];
        if (!order || !order.OrderedBy || (order.Currency || "CLP") !== REFERRAL_RULES.currency)
            return;

        const [referee, referrer] = await Promise.all([
            loadParty(connection, order.OrderedBy), loadParty(connection, referrerPartyId)]);
        if (!referee || !referrer)
            return;

        const refereeIdentity = await identityOf(connection, referee, input.domainId);

        // A friend is referred once: a second order while the first is pending does not count again
        const [active] = await connection.query<RowDataPacket[]>(
            "SELECT 1 FROM referral WHERE RefereePartyId IN (?) AND Status IN ('PENDING', 'FLAGGED', 'AWARDED') LIMIT 1",
            [[...refereeIdentity.partyIds]]);
        if (active.length > 0)
            return;

        const referrerIdentity = await identityOf(connection, referrer, input.domainId);
        const base = await orderBase(connection, order.Id);

        let status: ReferralStatus = "PENDING";
        let reason: string | null = await selfReferralReason(
            connection, input.domainId, referrerIdentity, refereeIdentity, order.Id);
        if (reason)
            reason = `SELF_REFERRAL:${reason}`;
        else if (await hasPurchasedBefore(connection, input.domainId, [...refereeIdentity.partyIds], order.OrderDate, order.Id))
            reason = "NOT_NEW_CUSTOMER";
        if (reason)
            status = "REJECTED";

        await connection.query(`
            INSERT IGNORE INTO referral (DomainId, Code, ReferrerPartyId, RefereePartyId, OrderId, Status, Reason,
                                         OrderBase, EstimatedPoints, Ip, UserAgent, CreateDate, ProcessedDate)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), IF(? = 'REJECTED', NOW(), NULL))`,
            [input.domainId, code, referrerPartyId, referee.Id, order.Id, status, reason,
                base, rewardPoints(base), (input.ip || "").slice(0, 45) || null,
                (input.userAgent || "").slice(0, 255) || null, status]);

        logger.info(`Referral: order ${order.Id} code ${code} -> ${status}${reason ? " " + reason : ""}`);
    } catch (e) {
        logger.error(`Referral: unable to attach order ${input.orderId}: ${e.message}`);
    } finally {
        connection?.release();
    }
}

// ── Job: decide and pay ───────────────────────────────────────────────────────

type Outcome = "AWARDED" | "WAIT" | "FLAGGED" | string;

async function flagReasons(connection: PoolConnection, referral: RowDataPacket, shippingAddress: string | null): Promise<string[]> {
    const flags: string[] = [];

    const [codes] = await connection.query<RowDataPacket[]>(
        "SELECT LastIp FROM referralcode WHERE PartyId = ?", [referral.ReferrerPartyId]);
    if (referral.Ip && codes[0]?.LastIp === referral.Ip)
        flags.push("SAME_IP_AS_REFERRER");

    const [others] = await connection.query<RowDataPacket[]>(`
        SELECT r.Id, r.Ip, r.CreateDate >= ? - INTERVAL 1 DAY AS SameDay, pa.Address, pa.ComunaId, so.ShipmentMethodTypeId
        FROM referral r
                 LEFT JOIN saleorder so ON so.Id = r.OrderId
                 LEFT JOIN postaladdress pa ON pa.PostalAddressId = so.ShippedToId
        WHERE r.ReferrerPartyId = ? AND r.Id <> ? AND r.RefereePartyId <> ? AND r.Status <> 'REJECTED'
          AND r.CreateDate <= ?
        ORDER BY r.Id DESC
        LIMIT 100`, [referral.CreateDate, referral.ReferrerPartyId, referral.Id, referral.RefereePartyId, referral.CreateDate]);

    if (referral.Ip && others.some(o => o.Ip === referral.Ip))
        flags.push("SHARED_IP");
    if (shippingAddress && others.some(o => o.ShipmentMethodTypeId !== ShipmentMethodType.StorePickup
        && addressKey(o.Address, o.ComunaId) === shippingAddress))
        flags.push("SHARED_ADDRESS");
    if (others.filter(o => o.SameDay).length >= MAX_PENDING_PER_DAY)
        flags.push("VELOCITY");

    return flags;
}

async function processReferral(connection: PoolConnection, referral: RowDataPacket, domainId: number): Promise<Outcome> {
    const reject = async (reason: string): Promise<Outcome> => {
        await connection.query(
            "UPDATE referral SET Status = 'REJECTED', Reason = ?, ProcessedDate = NOW() WHERE Id = ?", [reason, referral.Id]);
        return "REJECTED_" + reason;
    };

    if (referral.ReviewDecision === "REJECT")
        return reject("MANUAL");

    const [orders] = await connection.query<RowDataPacket[]>(`
        SELECT so.Id, so.State, COALESCE(so.Deleted, 0) AS Deleted, so.InvoiceId, so.OrderedBy, so.OrderDate,
               so.OrderDate < NOW() - INTERVAL ? DAY AS Unpaid,
               so.OrderDate < NOW() - INTERVAL ? DAY AS TooOld
        FROM saleorder so
        WHERE so.Id = ?`, [UNPAID_DAYS, MAX_DAYS_TO_INVOICE, referral.OrderId]);
    const order = orders[0];

    if (!order || order.Deleted || CANCELLED_ORDER_STATES.includes(order.State))
        return reject("ORDER_CANCELLED");

    // Identity checks first: a self-referral is rejected without waiting 30 days
    const [referee, referrer] = await Promise.all([
        loadParty(connection, order.OrderedBy), loadParty(connection, referral.ReferrerPartyId)]);
    if (!referee)
        return reject("ORDER_CANCELLED");
    if (!referrer || referrer.Deleted)
        return reject("REFERRER_INELIGIBLE");

    const [referrerUsers] = await connection.query<RowDataPacket[]>(
        "SELECT 1 FROM user WHERE PersonId = ? AND (IsBackEndUser = 1 OR HasAccessToB2B = 1) LIMIT 1", [referrer.Id]);
    if (referrerUsers.length > 0)
        return reject("REFERRER_INELIGIBLE");

    const [refereeIdentity, referrerIdentity] = await Promise.all([
        identityOf(connection, referee, domainId), identityOf(connection, referrer, domainId)]);

    const selfReason = await selfReferralReason(connection, domainId, referrerIdentity, refereeIdentity, order.Id);
    if (selfReason)
        return reject(`SELF_REFERRAL:${selfReason}`);
    if (await hasPurchasedBefore(connection, domainId, [...refereeIdentity.partyIds], order.OrderDate, order.Id))
        return reject("NOT_NEW_CUSTOMER");

    const [awarded] = await connection.query<RowDataPacket[]>(
        "SELECT 1 FROM referral WHERE RefereePartyId IN (?) AND Status = 'AWARDED' AND Id <> ? LIMIT 1",
        [[...refereeIdentity.partyIds], referral.Id]);
    if (awarded.length > 0)
        return reject("DUPLICATE_FRIEND");

    // Paid and invoiced, and the return period is over
    if (!order.InvoiceId) {
        if (order.TooOld) return reject("NOT_INVOICED");
        if (!PAID_ORDER_STATES.includes(order.State) && order.Unpaid) return reject("NOT_PAID");
        return "WAIT";
    }

    const [invoices] = await connection.query<RowDataPacket[]>(`
        SELECT Id, Deleted, Status, Date <= NOW() - INTERVAL ? DAY AS ReturnPeriodOver
        FROM invoice
        WHERE Id = ?`, [returnDays(), order.InvoiceId]);
    const invoice = invoices[0];
    if (!invoice || invoice.Deleted || invoice.Status === 4)
        return reject("ORDER_CANCELLED");
    if (!invoice.ReturnPeriodOver)
        return "WAIT";

    const kept = await keptShare(connection, invoice.Id);
    if (kept <= 0)
        return reject("RETURNED");

    const base = Math.round(await orderBase(connection, order.Id) * kept);
    if (base < REFERRAL_RULES.minOrder)
        return reject(kept < 1 ? "RETURNED" : "BELOW_MINIMUM");

    if (referral.ReviewDecision !== "APPROVE") {
        const shipping = await orderShipping(connection, order.Id);
        const flags = await flagReasons(connection, referral, shipping.address);
        if (flags.length > 0) {
            await connection.query(
                "UPDATE referral SET Status = 'FLAGGED', FlagReasons = ?, OrderBase = ?, ProcessedDate = NOW() WHERE Id = ?",
                [flags.join(","), base, referral.Id]);
            return "FLAGGED";
        }
    }

    // Pay both sides. The referrer gets nothing past the yearly cap; the friend always does.
    const points = rewardPoints(base);
    const [year] = await connection.query<RowDataPacket[]>(`
        SELECT COUNT(*) AS N
        FROM referral
        WHERE ReferrerPartyId = ? AND Status = 'AWARDED' AND ReferrerPoints > 0
          AND AwardDate > NOW() - INTERVAL 365 DAY`, [referrer.Id]);
    const referrerPoints = Number(year[0].N) >= REFERRAL_RULES.maxPerYear ? 0 : points;

    const refereeMovementId = await creditPoints(connection, referee.Id, points,
        `Mundipesos de bienvenida por referido #${referral.Id}`);
    const referrerMovementId = referrerPoints > 0
        ? await creditPoints(connection, referrer.Id, referrerPoints,
            `Mundipesos por referido #${referral.Id}: ${friendLabel(referee.FirstName, referee.Name)}`)
        : null;

    await connection.query(`
        UPDATE referral
        SET Status = 'AWARDED', Reason = ?, OrderBase = ?, RefereePoints = ?, ReferrerPoints = ?,
            RefereeMovementId = ?, ReferrerMovementId = ?, AwardDate = NOW(), ProcessedDate = NOW()
        WHERE Id = ?`,
        [referrerPoints === 0 ? "REFERRER_YEAR_LIMIT" : null, base, points, referrerPoints,
            refereeMovementId, referrerMovementId, referral.Id]);

    return "AWARDED";
}

export async function processReferrals(domainId: number, dryRun: boolean): Promise<Record<string, number>> {
    const summary: Record<string, number> = {};
    const connection = await pool.getConnection();
    let locked = false;

    try {
        // Only one process at a time, even with several instances on the same database
        const [lock] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK('referral_points', 0) AS ok");
        locked = lock[0].ok === 1;
        if (!locked)
            return summary;

        const [referrals] = await connection.query<RowDataPacket[]>(`
            SELECT *
            FROM referral
            WHERE DomainId = ? AND (Status = 'PENDING' OR (Status = 'FLAGGED' AND ReviewDecision IS NOT NULL))
            ORDER BY Id`, [domainId]);

        // A dry-run is a single transaction that is undone at the end, so the caps are counted too
        if (dryRun)
            await connection.beginTransaction();

        for (const referral of referrals) {
            try {
                if (!dryRun)
                    await connection.beginTransaction();
                const outcome = await processReferral(connection, referral, domainId);
                if (!dryRun)
                    await connection.commit();

                summary[outcome] = (summary[outcome] || 0) + 1;
                if (outcome !== "WAIT")
                    logger.info(`Referral${dryRun ? " (dry-run)" : ""}: ${referral.Id} order ${referral.OrderId} ${outcome}`);
            } catch (e) {
                if (!dryRun)
                    await connection.rollback();
                summary.ERROR = (summary.ERROR || 0) + 1;
                logger.error(`Referral: ${referral.Id} failed: ${e.message}`);
            }
        }
        return summary;
    } finally {
        try {
            if (dryRun)
                await connection.rollback();
            if (locked)
                await connection.query("SELECT RELEASE_LOCK('referral_points')");
            connection.release();
        } catch {
            connection.destroy(); // closing the connection also frees the lock
        }
    }
}

export function startReferralJob() {
    const mode = getMode();
    if (mode === "off")
        return;

    const domainId = Number(process.env.REFERRAL_DOMAIN_ID || 1);
    if (!(domainId > 0)) {
        logger.error("Referrals: not started. Check REFERRAL_DOMAIN_ID");
        return;
    }

    const run = async () => {
        try {
            const summary = await processReferrals(domainId, mode === "dry-run");
            logger.info(`Referrals (${mode}): ${JSON.stringify(summary)}`);
        } catch (e) {
            logger.error("Referrals: run failed: " + e.message);
        }
    };

    setTimeout(run, 2 * 60 * 1000);
    setInterval(run, RUN_EVERY_MS);
}

// ── Referrer dashboard ────────────────────────────────────────────────────────

const REASON_TEXT: Record<string, string> = {
    NOT_NEW_CUSTOMER: "Ya era cliente de Motomundi",
    DUPLICATE_FRIEND: "Ya había sido invitado por otra persona",
    ORDER_CANCELLED: "La compra no se concretó",
    NOT_PAID: "La compra no se concretó",
    NOT_INVOICED: "La compra no se concretó",
    RETURNED: "La compra fue devuelta",
    BELOW_MINIMUM: `La compra fue menor al mínimo del programa`,
    REFERRER_YEAR_LIMIT: "Alcanzaste el máximo anual de invitaciones premiadas",
};

export async function getReferralDashboard(userId: number, domainId: number, ip?: string | null) {
    const {partyId, reason} = await referrerIneligibility(userId, domainId);
    const program = getReferralProgram(partyId);
    const empty = {program, eligible: false, reason, code: null, stats: null, referrals: []};
    if (!partyId || reason === "PROGRAM_OFF" || reason === "NO_ACCOUNT")
        return empty;

    const [codes] = await pool.query<RowDataPacket[]>(
        "SELECT Code, Active FROM referralcode WHERE PartyId = ?", [partyId]);
    if (codes.length > 0 && !codes[0].Active)
        return {...empty, reason: "NOT_ALLOWED" as ReferrerIneligibility};
    const code = codes[0]?.Code || null;
    if (codes.length > 0 && ip)
        await pool.query("UPDATE referralcode SET LastIp = ?, LastSeenDate = NOW() WHERE PartyId = ?",
            [ip.slice(0, 45), partyId]);

    const [rows] = await pool.query<RowDataPacket[]>(`
        SELECT r.Id, r.Status, r.Reason, DATE_FORMAT(r.CreateDate, '%Y-%m-%d') AS Day, r.EstimatedPoints,
               r.ReferrerPoints, DATE_FORMAT(r.AwardDate, '%Y-%m-%d') AS AwardDay,
               r.AwardDate > NOW() - INTERVAL 365 DAY AS AwardedThisYear, p.FirstName, p.Name
        FROM referral r
                 LEFT JOIN party p ON p.Id = r.RefereePartyId
        WHERE r.ReferrerPartyId = ?
        ORDER BY r.Id DESC
        LIMIT 200`, [partyId]);

    const referrals = rows.map(r => {
        // A flagged referral is still "in process" for the customer
        const status = r.Status === "FLAGGED" ? "PENDING" : r.Status;
        const reasonCode = r.Reason as string | null;
        return {
            id: r.Id,
            friend: friendLabel(r.FirstName, r.Name),
            date: r.Day,
            awardDate: r.AwardDay,
            status,
            points: status === "AWARDED" ? r.ReferrerPoints : status === "PENDING" ? r.EstimatedPoints : 0,
            note: reasonCode ? (REASON_TEXT[reasonCode.split(":")[0]] || "No cumple las condiciones del programa") : null,
        };
    });

    const awardedThisYear = rows.filter(r => r.Status === "AWARDED" && r.ReferrerPoints > 0 && r.AwardedThisYear).length;

    return {
        program,
        eligible: reason === null,
        reason,
        code: reason === null ? code : null,
        stats: {
            invited: referrals.length,
            earned: referrals.filter(r => r.status === "AWARDED").reduce((sum, r) => sum + r.points, 0),
            pending: referrals.filter(r => r.status === "PENDING").reduce((sum, r) => sum + r.points, 0),
            remainingThisYear: Math.max(0, REFERRAL_RULES.maxPerYear - awardedThisYear),
        },
        referrals,
    };
}
