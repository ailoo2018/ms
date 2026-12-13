import logger from "@ailoo/shared-libs/logger";
import {db as drizzleDb} from "../db/drizzle.js";
import {listPartyPostalAddresses} from "../db/partyDb.js";
import {countSavedLooks, findAvatarLook} from "../db/avatarLookDb.js";
import container from "../container/index.js";

/**
 * Profile completion shown on motomundi.cl /account/profile.
 * Every step weighs the same; the percentage is completed / total.
 */

export type ProfileStepId = "name" | "avatar" | "birthday" | "gender" | "phone" | "motorcycle" | "gear" | "address";

export interface ProfileStep {
    id: ProfileStepId;
    label: string;
    /** Short call to action shown while the step is pending. */
    hint: string;
    /** Page of motomundi.cl where the customer completes the step. */
    url: string;
    done: boolean;
}

export interface ProfileCompletion {
    percent: number;
    completed: number;
    total: number;
    steps: ProfileStep[];
}

const STEPS: Omit<ProfileStep, "done">[] = [
    {id: "name", label: "Nombre", hint: "Agrega tu nombre y apellido", url: "/account/configuration"},
    {id: "avatar", label: "Foto de perfil", hint: "Sube una foto de perfil", url: "/account/profile"},
    {id: "birthday", label: "Fecha de nacimiento", hint: "Indica tu fecha de nacimiento", url: "/account/configuration"},
    {id: "gender", label: "Sexo", hint: "Indica tu sexo", url: "/account/configuration"},
    {id: "phone", label: "Teléfono", hint: "Agrega tu teléfono", url: "/account/configuration"},
    {id: "motorcycle", label: "Mi moto", hint: "Agrega tu moto al garaje", url: "/account/garage"},
    {id: "gear", label: "Mi equipamiento", hint: "Arma tu equipamiento", url: "/account/mi-look"},
    {id: "address", label: "Dirección", hint: "Agrega una dirección", url: "/account/addresses"},
];

const hasText = (v: unknown, min = 1) => typeof v === "string" && v.trim().length >= min;

/** A failing lookup counts as "not done" instead of breaking the whole answer. */
async function check(id: ProfileStepId, fn: () => Promise<boolean>): Promise<boolean> {
    try {
        return await fn();
    } catch (e: any) {
        logger.error(`profile-completion: check ${id} failed: ${e?.message}`);
        return false;
    }
}

export async function getProfileCompletion(userId: number, domainId: number): Promise<ProfileCompletion> {
    const user: any = await drizzleDb.query.user.findFirst({
        where: (user, {and, eq}) => and(eq(user.id, userId), eq(user.domainId, domainId)),
        with: {person: true},
    });

    const person = user?.person || null;
    const partyId: number = person?.id || 0;
    const motorcyclesService: any = container.resolve("motorcyclesService");

    const [motorcycle, gear, address] = await Promise.all([
        check("motorcycle", async () => {
            const bikes = await motorcyclesService.listUserBikes(userId);
            return (bikes || []).some((b: any) => b?.manufacturer?.id);
        }),
        check("gear", async () => {
            if (!partyId) return false;
            // At least one piece of gear in "Mi look" (current look) or one saved look
            const look = await findAvatarLook(partyId);
            if (Object.values(look?.items || {}).some((i: any) => i?.url)) return true;
            return (await countSavedLooks(partyId)) > 0;
        }),
        check("address", async () => {
            if (!partyId) return false;
            const rows: any = await listPartyPostalAddresses(partyId);
            return Array.isArray(rows) && rows.length > 0;
        }),
    ]);

    const done: Record<ProfileStepId, boolean> = {
        // first and last name; legacy customers may only have the full name in "name"
        name: (hasText(person?.firstName) && hasText(person?.lastName))
            || (hasText(person?.name) && person.name.trim().split(/\s+/).length >= 2),
        avatar: hasText(user?.avatar),
        birthday: !!person?.birthDay,
        // 0 = not set / "prefiero no indicar"
        gender: Number(person?.gender) > 0,
        phone: String(person?.phone || "").replace(/\D/g, "").length >= 8,
        motorcycle,
        gear,
        address,
    };

    const steps = STEPS.map(s => ({...s, done: !!done[s.id]}));
    const completed = steps.filter(s => s.done).length;

    return {
        percent: Math.round(completed * 100 / steps.length),
        completed,
        total: steps.length,
        steps,
    };
}
