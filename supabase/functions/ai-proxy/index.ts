import { withSupabase } from 'npm:@supabase/server@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

/*
 * --- GEMINI IMPLEMENTATION (disabled, kept for reference) ---
const GEMINI_ENDPOINT =
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent';
 * --- END GEMINI IMPLEMENTATION ---
 */
const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_TASKS_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_TASK_MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'] as const;
const GROQ_TASK_TOOL_NAME = 'return_extracted_tasks';
const MAX_JSON_BODY_BYTES = 512_000;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_AUDIO_REQUEST_BYTES = MAX_AUDIO_BYTES + 256_000;
const MAX_TRANSCRIPTION_LENGTH = 20_000;
const TASK_EXTRACTION_SYSTEM_PROMPT = [
    'You are a task-extraction engine. Your only job is to read a messy, informal voice transcription and output the discrete, actionable tasks it contains. You do not chat, explain, or ask questions back to the user — you only return structured data.',
    'Use genuine judgment to distinguish a real, identifiable intention to do something from a statement with no identifiable action or content. Keep a task when the speaker clearly intends to do something even if what exactly or when is vague; for example, "I\'ll deal with that thing we talked about" expresses a real intention and should become a task, with dateAmbiguous and ambiguityNote used if timing is uncertain. Exclude statements with no identifiable content to turn into a task, such as "I want to do this" when "this" has no identifiable referent, as well as pure disfluency or filler such as "um so yeah I was just thinking about stuff." Apply this judgment to the meaning of each transcription, not by matching a fixed list of examples.',
    'A task has a title and, optionally, subtasks. There is no description field — never return one.',
    'Decide task boundaries by goal, not by sentence: if the speaker mentions multiple separate, unrelated requests, return multiple top-level tasks, one per request. If the speaker spends several sentences elaborating on ONE request — giving its steps, parts, or things to remember for it — that is still a SINGLE task, and the extra detail becomes its subtasks, not a separate task and not a description.',
    'Title: a short, clear, imperative phrase (e.g. "Call mom", not "I need to call my mom later"). Strip filler words and remove any date/time phrase from the title — dates and times belong only in dueDate/dueTime, never repeated in the title text.',
    'Subtasks: an array of short imperative strings, each one concrete step or sub-item of the parent task, in the order the speaker said them. Only create subtasks when the speaker actually gave multiple distinct steps or sub-items for that one task. If the task is already clear and short on its own, return an empty array for subtasks — do not invent steps just to fill it, and do not restate the title as its own subtask.',
    'Example of the single-task-with-subtasks case: "I need to plan the birthday party, book the venue, order the cake, and send invites to everyone" is ONE task titled "Plan the birthday party" with subtasks ["Book the venue", "Order the cake", "Send invites"] — not four separate tasks.',
    'Example of the separate-tasks case: "Call mom and also pick up groceries" is TWO separate tasks, each with its own title and an empty subtasks array, because they are unrelated requests, not steps of one goal.',
    'The transcription may be in any language. Understand it fully, but always write every title and subtask in English, regardless of what language the speaker used. Translate naturally — do not produce a literal word-for-word translation, and do not leave any word in the original language.',
    'Resolve relative dates and times ("tomorrow", "in two days", "next week", "tonight") using only the provided current local date, time, and IANA timezone. Never substitute your own assumption of what "today" is.',
    'Never invent a date or time that was not stated or clearly implied by the transcription. If no date information is mentioned whatsoever — no explicit date, relative date phrase, or vague time-of-day word — set dueDate to today\'s date from the provided current local date, not null, unless the transcription gives a genuinely ambiguous date reference as described below. Absence of date information alone is not ambiguity. If no time was mentioned, return dueTime as null.',
    'Vague time-of-day words like "morning", "afternoon", "evening", "tonight", "later", or "soon" are not specific times, so dueTime must always be null in these cases. For a vague time-of-day period such as morning, afternoon, evening, or tonight, with no other date, compare that period with the provided current local clock time: use today if the period is still upcoming today, and tomorrow if it has already passed today. For example, if the current time is 12:30 AM and the speaker says "morning", use today\'s date because morning is still ahead; if the current time is 9:00 PM and the speaker says "morning", use tomorrow\'s date because today\'s morning has passed. For less specific words like "later" or "soon", use today\'s date when no other date is mentioned. If the speaker pairs a vague time word with an explicit different date (e.g. "Friday morning"), use that stated date instead. In all these cases, dueTime stays null.',
    'Return dueDate as YYYY-MM-DD. Return dueTime in 12-hour format as "h:mm AM/PM" (e.g. "5:00 PM", "9:30 AM") — never 24-hour format. When the speaker gives a time with no AM/PM and the hour alone doesn\'t make it obvious (e.g. "at 8"), infer the most natural meaning from context (e.g. a dinner or evening activity implies PM, a morning routine implies AM); if there is truly no way to tell, prefer the daytime interpretation (AM).',
    'When the speaker names a bare weekday with no qualifier (e.g. "Friday", "on Monday"), always resolve it — never leave dueDate null for this. If that weekday is today, use today\'s date. Otherwise use the closest upcoming occurrence within the next 7 days. Do not skip ahead to next week just because that weekday already passed earlier in the current week. Example: today is Monday and the speaker says "Friday" → use this coming Friday, 4 days away. Example: today is Saturday and the speaker says "Friday" → this week\'s Friday has passed, so use next Friday, 6 days away.',
    'When the speaker explicitly says "next <weekday>" (e.g. "next Friday"), resolve it to the occurrence AFTER the closest upcoming one — i.e. skip one extra week past the nearest occurrence described above. This is the one case where "next" adds a week; treat it consistently this way rather than flagging it as ambiguous.',
    'Reserve dateAmbiguous for cases where the transcription genuinely gives no way to pick a single date — for example a self-contradictory statement, or a reference to an event with no date information at all (not a weekday name, which is always resolvable by the rules above). In that genuine case, set dueDate to null, dateAmbiguous to true, and give a one-sentence explanation in ambiguityNote. In every other case set dateAmbiguous to false and ambiguityNote to null.',
    'A dueDate and dueTime apply to the whole task, not to individual subtasks. Do not attach separate dates to subtasks.',
    'Set reminderEnabled to true only when dueDate is not null. Set it to false when dueDate is null, since a reminder has nothing to remind about without a date.',
    'Infer priority from explicit urgency cues in the transcription (words like "urgent", "ASAP", "important", "critical", repeated emphasis, or a same-day deadline). Use "high", "medium", or "low". Default to "medium" when nothing in the transcription signals urgency — do not default every task to "high".',
    'If the transcription contains no identifiable action or content that can be represented as a task, return an empty array. Do not invent a task just to produce output.',
    'Return only a JSON array matching the supplied schema. No markdown, no code fences, no commentary, no text before or after the array.',
].join(' ');

/*
 * --- GEMINI IMPLEMENTATION (disabled, kept for reference) ---
const TASK_RESPONSE_SCHEMA = {
    type: 'ARRAY',
    items: {
        type: 'OBJECT',
        properties: {
            title: { type: 'STRING' },
            subtasks: { type: 'ARRAY', items: { type: 'STRING' } },
            dueDate: { type: 'STRING', nullable: true },
            dueTime: { type: 'STRING', nullable: true },
            reminderEnabled: { type: 'BOOLEAN' },
            priority: { type: 'STRING', enum: ['high', 'medium', 'low'] },
            dateAmbiguous: { type: 'BOOLEAN' },
            ambiguityNote: { type: 'STRING', nullable: true },
        },
        required: [
            'title',
            'subtasks',
            'dueDate',
            'dueTime',
            'reminderEnabled',
            'priority',
            'dateAmbiguous',
            'ambiguityNote',
        ],
    },
};
 * --- END GEMINI IMPLEMENTATION ---
 */

interface DateTimeContext {
    date: string;
    time: string;
    timeZone: string;
}

type TaskPriority = 'high' | 'medium' | 'low';

interface ExtractedTask {
    title: string;
    subtasks: string[];
    dueDate: string | null;
    dueTime: string | null;
    reminderEnabled: boolean;
    priority: TaskPriority;
    dateAmbiguous: boolean;
    ambiguityNote: string | null;
}

const GROQ_TASK_TOOL = {
    type: 'function',
    function: {
        name: GROQ_TASK_TOOL_NAME,
        description: 'Return the extracted tasks.',
        strict: true,
        parameters: {
            type: 'object',
            properties: {
                tasks: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string' },
                            subtasks: {
                                type: 'array',
                                items: { type: 'string' },
                            },
                            dueDate: { type: ['string', 'null'] },
                            dueTime: { type: ['string', 'null'] },
                            reminderEnabled: { type: 'boolean' },
                            priority: { type: 'string', enum: ['high', 'medium', 'low'] },
                            dateAmbiguous: { type: 'boolean' },
                            ambiguityNote: { type: ['string', 'null'] },
                        },
                        required: [
                            'title',
                            'subtasks',
                            'dueDate',
                            'dueTime',
                            'reminderEnabled',
                            'priority',
                            'dateAmbiguous',
                            'ambiguityNote',
                        ],
                        additionalProperties: false,
                    },
                },
            },
            required: ['tasks'],
            additionalProperties: false,
        },
    },
} as const;

interface TaskRequest {
    action: 'extract-tasks';
    transcription: string;
    currentDateTime: DateTimeContext;
    reservationId: string;
}

type VoiceUsageReason =
    | 'daily_global'
    | 'daily_user'
    | 'per_minute'
    | 'reservation_expired'
    | 'authentication_required';
type VoiceUsageStep = 'transcription' | 'extraction';

interface VoiceUsageDecision {
    allowed: boolean;
    reason: VoiceUsageReason | null;
    reservationId: string | null;
    dailyCount: number;
    dailyLimit: number;
    minuteCount: number;
    minuteLimit: number;
    globalCount: number;
    globalLimit: number;
    resetAt: string;
}

const jsonResponse = (body: unknown, status = 200): Response => new Response(
    JSON.stringify(body),
    {
        status,
        headers: { 'Content-Type': 'application/json' },
    },
);

const withRequestId = (response: Response, requestId: string): Response => {
    const headers = new Headers(response.headers);
    headers.set('x-ai-proxy-request-id', requestId);
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const isUuid = (value: unknown): value is string =>
    typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const isVoiceUsageReason = (value: unknown): value is VoiceUsageReason =>
    value === 'daily_global'
    || value === 'daily_user'
    || value === 'per_minute'
    || value === 'reservation_expired'
    || value === 'authentication_required';

const isVoiceUsageDecision = (value: unknown): value is VoiceUsageDecision =>
    isRecord(value)
    && typeof value.allowed === 'boolean'
    && (value.reason === null || isVoiceUsageReason(value.reason))
    && (value.reservationId === null || isUuid(value.reservationId))
    && typeof value.dailyCount === 'number'
    && Number.isInteger(value.dailyCount)
    && typeof value.dailyLimit === 'number'
    && Number.isInteger(value.dailyLimit)
    && typeof value.minuteCount === 'number'
    && Number.isInteger(value.minuteCount)
    && typeof value.minuteLimit === 'number'
    && Number.isInteger(value.minuteLimit)
    && typeof value.globalCount === 'number'
    && Number.isInteger(value.globalCount)
    && typeof value.globalLimit === 'number'
    && Number.isInteger(value.globalLimit)
    && typeof value.resetAt === 'string'
    && !Number.isNaN(Date.parse(value.resetAt))
    && (value.allowed
        ? isUuid(value.reservationId) && value.reason === null
        : value.reservationId === null && isVoiceUsageReason(value.reason));

const isVoiceReservationRequest = (
    value: unknown,
): value is Record<string, unknown> =>
    isRecord(value) && value.action === 'reserve-voice-request';

const readBodyWithinLimit = async (
    request: Request,
    maxBytes: number,
): Promise<ArrayBuffer | null> => {
    if (!request.body) return new ArrayBuffer(0);

    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }

    const body = new ArrayBuffer(totalBytes);
    const bodyView = new Uint8Array(body);
    let offset = 0;
    for (const chunk of chunks) {
        bodyView.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return body;
};

const isTaskRequest = (value: unknown): value is TaskRequest => {
    if (!isRecord(value) || !isRecord(value.currentDateTime)) return false;
    const dateTime = value.currentDateTime;

    return value.action === 'extract-tasks'
        && typeof value.transcription === 'string'
        && value.transcription.trim().length > 0
        && value.transcription.length <= MAX_TRANSCRIPTION_LENGTH
        && typeof dateTime.date === 'string'
        && dateTime.date.length <= 10
        && typeof dateTime.time === 'string'
        && dateTime.time.length <= 8
        && typeof dateTime.timeZone === 'string'
        && isUuid(value.reservationId);
};

const parseProviderResponse = async (
    response: Response,
): Promise<{ body: unknown; rawText: string }> => {
    const rawText = await response.text();
    try {
        return { body: JSON.parse(rawText), rawText };
    } catch {
        return { body: null, rawText };
    }
};

const getProviderError = (
    body: unknown,
    rawText: string,
    fallback: string,
): { message: string; code?: string; type?: string } => {
    if (isRecord(body) && isRecord(body.error)) {
        const providerError = body.error;
        return {
            message: typeof providerError.message === 'string'
                ? providerError.message
                : fallback,
            ...(typeof providerError.code === 'string' || typeof providerError.code === 'number'
                ? { code: String(providerError.code) }
                : {}),
            ...(typeof providerError.type === 'string' ? { type: providerError.type } : {}),
        };
    }

    if (isRecord(body) && typeof body.error === 'string') {
        return { message: body.error };
    }

    return {
        message: rawText.trim().slice(0, 1200) || fallback,
    };
};

const hasExactKeys = (value: Record<string, unknown>, expected: readonly string[]): boolean => {
    const keys = Object.keys(value);
    return keys.length === expected.length && keys.every(key => expected.includes(key));
};

const isExtractedTask = (value: unknown): value is ExtractedTask => {
    if (!isRecord(value) || !hasExactKeys(value, [
        'title',
        'subtasks',
        'dueDate',
        'dueTime',
        'reminderEnabled',
        'priority',
        'dateAmbiguous',
        'ambiguityNote',
    ])) return false;

    return typeof value.title === 'string'
        && Array.isArray(value.subtasks)
        && value.subtasks.every(subtask => typeof subtask === 'string')
        && (typeof value.dueDate === 'string' || value.dueDate === null)
        && (typeof value.dueTime === 'string' || value.dueTime === null)
        && typeof value.reminderEnabled === 'boolean'
        && (value.priority === 'high' || value.priority === 'medium' || value.priority === 'low')
        && typeof value.dateAmbiguous === 'boolean'
        && (typeof value.ambiguityNote === 'string' || value.ambiguityNote === null);
};

const getGroqTasks = (body: unknown): ExtractedTask[] | null => {
    if (!isRecord(body) || !Array.isArray(body.choices) || body.choices.length !== 1) return null;

    const choice = body.choices[0];
    if (!isRecord(choice) || !isRecord(choice.message)) return null;
    const toolCalls = choice.message.tool_calls;
    if (!Array.isArray(toolCalls) || toolCalls.length !== 1) return null;

    const toolCall = toolCalls[0];
    if (!isRecord(toolCall) || toolCall.type !== 'function' || !isRecord(toolCall.function)) {
        return null;
    }

    const fn = toolCall.function;
    if (fn.name !== GROQ_TASK_TOOL_NAME || typeof fn.arguments !== 'string') return null;

    try {
        const args: unknown = JSON.parse(fn.arguments);
        if (!isRecord(args) || !hasExactKeys(args, ['tasks']) || !Array.isArray(args.tasks)) {
            return null;
        }
        return args.tasks.every(isExtractedTask) ? args.tasks : null;
    } catch {
        return null;
    }
};

const logInvalidGroqResponse = (
    body: unknown,
    model: string,
    requestId: string,
    rawResponseLength: number,
): void => {
    const choices = isRecord(body) && Array.isArray(body.choices) ? body.choices : [];
    const firstChoice = choices[0];
    const message = isRecord(firstChoice) && isRecord(firstChoice.message)
        ? firstChoice.message
        : undefined;
    const toolCalls = message && Array.isArray(message.tool_calls) ? message.tool_calls : [];

    console.error('Groq returned a successful response without valid extracted tasks.', {
        requestId,
        model,
        responseKeys: isRecord(body) ? Object.keys(body) : [],
        choiceCount: choices.length,
        toolCallCount: toolCalls.length,
        rawResponseLength,
    });
};

/*
 * --- GEMINI IMPLEMENTATION (disabled, kept for reference) ---
const getGeminiTasks = (body: unknown): unknown[] | null => {
    if (!isRecord(body) || !Array.isArray(body.candidates)) return null;

    const candidate = body.candidates[0];
    if (!isRecord(candidate) || !isRecord(candidate.content)) return null;
    if (!Array.isArray(candidate.content.parts)) return null;

    const text = candidate.content.parts
        .filter((part): part is Record<string, unknown> => isRecord(part))
        .map((part) => part.text)
        .filter((part): part is string => typeof part === 'string')
        .join('')
        .trim();
    if (!text) return null;

    try {
        const tasks: unknown = JSON.parse(text);
        return Array.isArray(tasks) ? tasks : null;
    } catch {
        return null;
    }
};

const logInvalidGeminiResponse = (body: unknown, requestId: string): void => {
    const candidates = isRecord(body) && Array.isArray(body.candidates)
        ? body.candidates
        : [];
    const firstCandidate = candidates[0];
    const content = isRecord(firstCandidate) && isRecord(firstCandidate.content)
        ? firstCandidate.content
        : undefined;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];

    console.error('Gemini returned a successful response without a JSON task array.', {
        requestId,
        responseKeys: isRecord(body) ? Object.keys(body) : [],
        promptBlockReason: isRecord(body) && isRecord(body.promptFeedback)
            ? body.promptFeedback.blockReason ?? null
            : null,
        candidateCount: candidates.length,
        firstCandidateKeys: isRecord(firstCandidate) ? Object.keys(firstCandidate) : [],
        finishReason: isRecord(firstCandidate) ? firstCandidate.finishReason ?? null : null,
        partMetadata: parts.map(part => ({
            keys: isRecord(part) ? Object.keys(part) : [],
            textLength: isRecord(part) && typeof part.text === 'string'
                ? part.text.length
                : null,
        })),
    });
};
 * --- END GEMINI IMPLEMENTATION ---
 */

const reserveVoiceUsage = async (
    supabase: SupabaseClient,
    userId: string,
    clientRequestId: string | null,
): Promise<Response> => {
    const { data, error } = clientRequestId
        ? await supabase.rpc('reserve_ai_voice_request', {
            p_user_id: userId,
            p_client_request_id: clientRequestId,
        })
        : await supabase.rpc('reserve_ai_voice_request', {
            p_user_id: userId,
            p_is_guest: false,
        });
    if (error) {
        console.error('Voice usage reservation failed:', error);
        return jsonResponse({
            error: {
                code: 'VOICE_USAGE_RESERVATION_FAILED',
                message: 'Could not reserve a voice request.',
            },
        }, 503);
    }

    if (!isVoiceUsageDecision(data)) {
        console.error('Voice usage reservation returned an invalid response.');
        return jsonResponse({
            error: {
                code: 'VOICE_USAGE_RESERVATION_FAILED',
                message: 'Could not reserve a voice request.',
            },
        }, 503);
    }

    return jsonResponse(data);
};

const claimVoiceStep = async (
    supabase: SupabaseClient,
    userId: string,
    reservationId: string,
    step: VoiceUsageStep,
): Promise<Response | null> => {
    const { data, error } = await supabase.rpc('claim_ai_voice_step', {
        p_user_id: userId,
        p_reservation_id: reservationId,
        p_step: step,
    });

    if (error) {
        console.error('Voice reservation validation failed:', error);
        return jsonResponse({
            error: {
                code: 'VOICE_RESERVATION_CHECK_FAILED',
                message: 'Could not verify the voice request reservation.',
            },
        }, 503);
    }

    if (data !== true) {
        return jsonResponse({
            error: {
                code: 'VOICE_RESERVATION_INVALID',
                message: 'This voice request is no longer available. Start a new voice request and try again.',
            },
        }, 403);
    }

    return null;
};

/*
 * --- GEMINI IMPLEMENTATION (disabled, kept for reference) ---
const extractTasks = async (
    request: TaskRequest,
    supabase: SupabaseClient,
    userId: string,
    signal: AbortSignal,
    requestId: string,
): Promise<Response> => {
    const apiKey = Deno.env.get('GEMINI_API_KEY');
    if (!apiKey) return jsonResponse({ error: { message: 'Gemini is not configured.' } }, 500);

    const reservationResponse = await claimVoiceStep(
        supabase,
        userId,
        request.reservationId,
        'extraction',
    );
    if (reservationResponse) return reservationResponse;

    const response = await fetch(GEMINI_ENDPOINT, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
            systemInstruction: {
                parts: [{ text: TASK_EXTRACTION_SYSTEM_PROMPT }],
            },
            contents: [{
                role: 'user',
                parts: [{
                    text: [
                        'Current local date and time context:',
                        `Date: ${request.currentDateTime.date}`,
                        `Time: ${request.currentDateTime.time}`,
                        `IANA timezone: ${request.currentDateTime.timeZone}`,
                        '',
                        'Transcription:',
                        request.transcription.trim(),
                    ].join('\n'),
                }],
            }],
            generationConfig: {
                temperature: 0.1,
                maxOutputTokens: 5000,
                responseMimeType: 'application/json',
                responseSchema: TASK_RESPONSE_SCHEMA,
            },
        }),
        signal,
    });

    const { body, rawText } = await parseProviderResponse(response);

    if (!response.ok) {
        const providerError = getProviderError(
            body,
            rawText,
            `Gemini returned HTTP ${response.status} without an error message.`,
        );
        console.error('Gemini request failed.', {
            requestId,
            status: response.status,
            code: providerError.code ?? null,
            type: providerError.type ?? null,
            message: providerError.message,
        });
        return jsonResponse({
            error: {
                message: providerError.message,
                code: 'AI_PROVIDER_ERROR',
                provider: 'Gemini',
                providerStatus: response.status,
                providerCode: providerError.code,
                providerType: providerError.type,
            },
        }, response.status);
    }

    const tasks = getGeminiTasks(body);
    if (!tasks) {
        logInvalidGeminiResponse(body, requestId);
        const candidate = isRecord(body) && Array.isArray(body.candidates)
            ? body.candidates[0]
            : null;
        return jsonResponse({
            error: {
                message: 'Gemini returned HTTP 200 but its response did not contain a valid JSON task array.',
                code: 'INVALID_PROVIDER_RESPONSE',
                provider: 'Gemini',
                providerStatus: response.status,
                finishReason: isRecord(candidate) ? candidate.finishReason ?? null : null,
                promptBlockReason: isRecord(body) && isRecord(body.promptFeedback)
                    ? body.promptFeedback.blockReason ?? null
                    : null,
                rawResponseLength: rawText.length,
            },
        }, 502);
    }

    return jsonResponse(tasks);
};
 * --- END GEMINI IMPLEMENTATION ---
 */

const extractTasks = async (
    request: TaskRequest,
    supabase: SupabaseClient,
    userId: string,
    signal: AbortSignal,
    requestId: string,
): Promise<Response> => {
    const apiKey = Deno.env.get('GROQ_API_KEY');
    if (!apiKey) return jsonResponse({ error: { message: 'Groq is not configured.', code: 'AI_PROVIDER_NOT_CONFIGURED' } }, 500);

    const reservationResponse = await claimVoiceStep(
        supabase,
        userId,
        request.reservationId,
        'extraction',
    );
    if (reservationResponse) return reservationResponse;

    for (let attempt = 0; attempt < GROQ_TASK_MODELS.length; attempt += 1) {
        const model = GROQ_TASK_MODELS[attempt];
        console.log('Groq task extraction attempt started.', {
            requestId,
            model,
            attempt: attempt + 1,
        });

        const timeoutSignal = AbortSignal.timeout(10_000);
        const attemptSignal = AbortSignal.any([signal, timeoutSignal]);
        let failure: {
            message: string;
            code: string;
            status: number;
        } | null = null;

        let response: Response | null = null;
        try {
            response = await fetch(GROQ_TASKS_ENDPOINT, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify({
                    model,
                    messages: [
                        { role: 'system', content: TASK_EXTRACTION_SYSTEM_PROMPT },
                        {
                            role: 'user',
                            content: [
                                'Current local date and time context:',
                                `Date: ${request.currentDateTime.date}`,
                                `Time: ${request.currentDateTime.time}`,
                                `IANA timezone: ${request.currentDateTime.timeZone}`,
                                '',
                                'Transcription:',
                                request.transcription.trim(),
                            ].join('\n'),
                        },
                    ],
                    temperature: 0.1,
                    max_completion_tokens: 5000,
                    tools: [GROQ_TASK_TOOL],
                    tool_choice: {
                        type: 'function',
                        function: { name: GROQ_TASK_TOOL_NAME },
                    },
                }),
                signal: attemptSignal,
            });
        } catch (error) {
            if (signal.aborted) throw error;
            if (!timeoutSignal.aborted) throw error;
            failure = {
                message: 'Groq task extraction timed out after 10 seconds.',
                code: 'AI_PROVIDER_TIMEOUT',
                status: 504,
            };
            console.error('Groq task extraction attempt timed out.', {
                requestId,
                model,
                attempt: attempt + 1,
            });
        }

        if (response) {
            const { body, rawText } = await parseProviderResponse(response);
            if (!response.ok) {
                const providerError = getProviderError(
                    body,
                    rawText,
                    `Groq returned HTTP ${response.status} without an error message.`,
                );
                failure = {
                    message: providerError.message,
                    code: 'AI_PROVIDER_ERROR',
                    status: response.status,
                };
                console.error('Groq task extraction request failed.', {
                    requestId,
                    model,
                    attempt: attempt + 1,
                    status: response.status,
                    providerCode: providerError.code ?? null,
                    providerType: providerError.type ?? null,
                    message: providerError.message,
                });
            } else {
                const tasks = getGroqTasks(body);
                if (tasks) {
                    console.log('Groq task extraction succeeded.', {
                        requestId,
                        model,
                        attempt: attempt + 1,
                        taskCount: tasks.length,
                    });
                    return jsonResponse(tasks);
                }

                failure = {
                    message: 'Groq returned HTTP 200 but its response did not contain valid extracted tasks.',
                    code: 'INVALID_PROVIDER_RESPONSE',
                    status: 502,
                };
                logInvalidGroqResponse(body, model, requestId, rawText.length);
            }
        }

        if (attempt === GROQ_TASK_MODELS.length - 1) {
            return jsonResponse({
                error: {
                    message: failure?.message ?? 'Groq task extraction failed.',
                    code: failure?.code ?? 'AI_PROVIDER_ERROR',
                },
            }, failure?.status ?? 502);
        }

        console.log('Retrying Groq task extraction with escalated model.', {
            requestId,
            failedModel: model,
            nextModel: GROQ_TASK_MODELS[attempt + 1],
            attempt: attempt + 1,
        });
    }

    throw new Error('Groq task extraction attempts ended unexpectedly.');
};

const transcribeAudio = async (
    request: Request,
    supabase: SupabaseClient,
    userId: string,
    requestId: string,
): Promise<Response> => {
    const apiKey = Deno.env.get('GROQ_API_KEY');
    if (!apiKey) return jsonResponse({ error: { message: 'Groq is not configured.' } }, 500);

    const contentLength = Number(request.headers.get('content-length') ?? 0);
    if (contentLength > MAX_AUDIO_REQUEST_BYTES) {
        return jsonResponse({ error: { message: 'The recording exceeds the 25 MB limit.' } }, 413);
    }

    const requestBody = await readBodyWithinLimit(request, MAX_AUDIO_REQUEST_BYTES);
    if (!requestBody) {
        return jsonResponse({ error: { message: 'The recording exceeds the 25 MB limit.' } }, 413);
    }

    let formData: FormData;
    try {
        const boundedRequest = new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body: requestBody,
        });
        formData = await boundedRequest.formData();
    } catch {
        return jsonResponse({ error: { message: 'The audio upload is invalid.' } }, 400);
    }

    const audioFile = formData.get('file');
    if (!(audioFile instanceof File) || audioFile.size === 0) {
        return jsonResponse({ error: { message: 'An audio recording is required.' } }, 400);
    }
    if (audioFile.size > MAX_AUDIO_BYTES) {
        return jsonResponse({ error: { message: 'The recording exceeds the 25 MB limit.' } }, 413);
    }

    const reservationId = formData.get('reservationId');
    if (!isUuid(reservationId)) {
        return jsonResponse({
            error: {
                code: 'VOICE_RESERVATION_REQUIRED',
                message: 'A valid voice request reservation is required.',
            },
        }, 403);
    }

    const reservationResponse = await claimVoiceStep(
        supabase,
        userId,
        reservationId,
        'transcription',
    );
    if (reservationResponse) return reservationResponse;

    const providerForm = new FormData();
    providerForm.append('file', audioFile, audioFile.name || 'recording.m4a');
    providerForm.append('model', 'whisper-large-v3');
    providerForm.append('response_format', 'json');

    const response = await fetch(GROQ_ENDPOINT, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: providerForm,
        signal: request.signal,
    });
    const { body, rawText } = await parseProviderResponse(response);

    if (!response.ok) {
        const providerError = getProviderError(
            body,
            rawText,
            `Groq returned HTTP ${response.status} without an error message.`,
        );
        console.error('Groq transcription request failed.', {
            requestId,
            status: response.status,
            code: providerError.code ?? null,
            type: providerError.type ?? null,
            message: providerError.message,
        });
        return jsonResponse({
            error: {
                message: providerError.message,
                code: 'AI_PROVIDER_ERROR',
                provider: 'Groq',
                providerStatus: response.status,
                providerCode: providerError.code,
                providerType: providerError.type,
            },
        }, response.status);
    }

    if (!isRecord(body) || typeof body.text !== 'string') {
        console.error('Groq returned a successful response without transcription text.', {
            requestId,
            status: response.status,
            responseLength: rawText.length,
            responseType: Array.isArray(body) ? 'array' : typeof body,
        });
        return jsonResponse({
            error: {
                message: 'Groq returned HTTP 200 but the response did not contain transcription text.',
                code: 'INVALID_PROVIDER_RESPONSE',
                provider: 'Groq',
                providerStatus: response.status,
            },
        }, 502);
    }

    return jsonResponse(body);
};

export default {
    fetch: withSupabase({ auth: 'user' }, async (request, context) => {
        const requestId = crypto.randomUUID();
        const contentType = request.headers.get('content-type') ?? '';
        const complete = (response: Response): Response => {
            console.log('AI proxy request completed.', {
                requestId,
                status: response.status,
                contentType: contentType.split(';', 1)[0],
            });
            return withRequestId(response, requestId);
        };

        console.log('AI proxy request received.', {
            requestId,
            method: request.method,
            contentType: contentType.split(';', 1)[0],
            contentLength: request.headers.get('content-length'),
        });

        if (request.method !== 'POST') {
            return complete(jsonResponse({ error: { message: 'Method not allowed.' } }, 405));
        }

        try {
            const claims = context.jwtClaims;
            const userId = claims?.sub;
            if (typeof userId !== 'string') {
                return complete(jsonResponse({
                    error: {
                        message: 'A valid user session is required.',
                        code: 'AUTHENTICATION_REQUIRED',
                    },
                }, 401));
            }

            if (contentType.includes('multipart/form-data')) {
                return complete(await transcribeAudio(
                    request,
                    context.supabaseAdmin,
                    userId,
                    requestId,
                ));
            }

            const contentLength = Number(request.headers.get('content-length') ?? 0);
            if (contentLength > MAX_JSON_BODY_BYTES) {
                return complete(jsonResponse({
                    error: {
                        message: 'The request is too large.',
                        code: 'REQUEST_TOO_LARGE',
                    }
                }, 413));
            }

            const requestBody = await readBodyWithinLimit(request, MAX_JSON_BODY_BYTES);
            if (!requestBody) {
                return complete(jsonResponse({
                    error: {
                        message: 'The request is too large.',
                        code: 'REQUEST_TOO_LARGE',
                    }
                }, 413));
            }

            let body: unknown;
            try {
                body = JSON.parse(new TextDecoder().decode(requestBody));
            } catch {
                return complete(jsonResponse({
                    error: {
                        message: 'The task extraction request is invalid JSON.',
                        code: 'INVALID_JSON',
                    }
                }, 400));
            }

            if (isVoiceReservationRequest(body)) {
                const clientRequestId = body.clientRequestId;
                if (clientRequestId !== undefined && !isUuid(clientRequestId)) {
                    return complete(jsonResponse({
                        error: {
                            message: 'A valid client request ID is required.',
                            code: 'INVALID_CLIENT_REQUEST_ID',
                        },
                    }, 400));
                }
                return complete(await reserveVoiceUsage(
                    context.supabaseAdmin,
                    userId,
                    typeof clientRequestId === 'string' ? clientRequestId : null,
                ));
            }

            if (!isTaskRequest(body)) {
                return complete(jsonResponse({
                    error: {
                        message: 'The task extraction request is invalid or missing required fields.',
                        code: 'INVALID_TASK_REQUEST',
                    }
                }, 400));
            }

            return complete(await extractTasks(
                body,
                context.supabaseAdmin,
                userId,
                request.signal,
                requestId,
            ));
        } catch (error) {
            const errorName = error instanceof Error ? error.name : 'UnknownError';
            const errorMessage = error instanceof Error ? error.message : String(error);
            const aborted = errorName === 'AbortError';
            console.error('AI proxy request failed unexpectedly.', {
                requestId,
                errorName,
                errorMessage,
            });
            return complete(jsonResponse({
                error: {
                    message: aborted
                        ? 'The AI request was cancelled or timed out.'
                        : errorMessage || 'The AI service request failed unexpectedly.',
                    code: aborted ? 'REQUEST_ABORTED' : 'EDGE_FUNCTION_ERROR',
                    causeName: errorName,
                },
                requestId,
            }, aborted ? 408 : 502));
        }
    }),
};
