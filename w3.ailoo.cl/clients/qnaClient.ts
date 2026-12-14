import logger from "@ailoo/shared-libs/logger";

/**
 * qna.ailoo.cl: product questions and answers. w3 only forwards: the rules and the database code live in qna.
 *   QNA_SERVICE_URL      default http://localhost:3096
 *   QNA_SERVICE_API_KEY  SERVICE_API_KEY of qna.ailoo.cl
 */
const baseUrl = () => (process.env.QNA_SERVICE_URL || "http://localhost:3096").replace(/\/+$/, "");

export interface QnaCaller {
    userId?: number | null;
    visitorId?: string | null;
    ip?: string | null;
    userAgent?: string | null;
}

/** qna's answer as it came: the status and the JSON body, errors included ({error: {code, message, details}}). */
export interface QnaResponse {
    status: number;
    body: any;
}

function headers(caller: QnaCaller, json: boolean): Record<string, string> {
    const h: Record<string, string> = {};
    if (process.env.QNA_SERVICE_API_KEY) h["x-api-key"] = process.env.QNA_SERVICE_API_KEY;
    if (json) h["Content-Type"] = "application/json";
    if (caller.userId) h["x-user-id"] = String(caller.userId);
    if (caller.visitorId) h["x-visitor-id"] = String(caller.visitorId).slice(0, 64);
    if (caller.ip) h["x-client-ip"] = String(caller.ip).slice(0, 45);
    if (caller.userAgent) h["x-client-ua"] = String(caller.userAgent).slice(0, 255);
    return h;
}

async function call(method: "GET" | "POST", path: string, caller: QnaCaller, body?: unknown, query?: Record<string, unknown>): Promise<QnaResponse> {
    const url = new URL(baseUrl() + path);
    for (const [k, v] of Object.entries(query || {}))
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));

    try {
        const res = await fetch(url, {
            method,
            headers: headers(caller, body !== undefined),
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(15_000),
        });
        let json: any = null;
        try {
            json = await res.json();
        } catch { /* empty or not JSON */ }
        if (res.status >= 500 || res.status === 401)
            logger.error(`qnaClient ${method} ${path}: ${res.status} ${JSON.stringify(json)?.slice(0, 300)}`);
        return {status: res.status, body: json ?? {}};
    } catch (e) {
        logger.error(`qnaClient ${method} ${path}: ${e.message}`);
        return {status: 503, body: {error: {code: "qna_unavailable", message: "Las preguntas no están disponibles en este momento."}}};
    }
}

export const qnaClient = {
    program: (domainId: number) => call("GET", `/api/${domainId}/program`, {}),

    list: (domainId: number, productId: number, query: Record<string, unknown>, caller: QnaCaller) =>
        call("GET", `/api/${domainId}/products/${productId}/questions`, caller, undefined, query),

    ask: (domainId: number, body: unknown, caller: QnaCaller) => call("POST", `/api/${domainId}/questions`, caller, body),

    addContact: (domainId: number, questionId: number, body: unknown, caller: QnaCaller) =>
        call("POST", `/api/${domainId}/questions/${questionId}/contact`, caller, body),

    resendConfirmation: (domainId: number, questionId: number, body: unknown, caller: QnaCaller) =>
        call("POST", `/api/${domainId}/questions/${questionId}/resend-confirmation`, caller, body),

    answer: (domainId: number, questionId: number, body: unknown, caller: QnaCaller) =>
        call("POST", `/api/${domainId}/questions/${questionId}/answers`, caller, body),

    vote: (domainId: number, body: unknown, caller: QnaCaller) => call("POST", `/api/${domainId}/votes`, caller, body),

    confirm: (domainId: number, token: string) => call("POST", `/api/${domainId}/contacts/confirm`, {}, {token}),

    unsubscribe: (domainId: number, token: string) => call("POST", `/api/${domainId}/subscriptions/unsubscribe`, {}, {token}),
};
