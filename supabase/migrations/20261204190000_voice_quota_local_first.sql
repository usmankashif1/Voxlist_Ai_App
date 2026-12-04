alter table public.ai_voice_reservations
    add column client_request_id uuid;

create unique index ai_voice_reservations_user_client_request_idx
    on public.ai_voice_reservations (user_id, client_request_id)
    where client_request_id is not null;

create or replace function public.get_ai_voice_daily_limit(p_is_guest boolean)
returns integer
language sql
immutable
set search_path = ''
as $$
    select case when p_is_guest then 5 else 15 end;
$$;

revoke all on function public.get_ai_voice_daily_limit(boolean)
    from public, anon, authenticated;

create or replace function public.get_ai_voice_quota()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
    caller_id uuid := auth.uid();
    is_guest boolean;
    current_day_utc date := (now() at time zone 'UTC')::date;
    daily_limit integer;
    daily_count integer := 0;
    reset_at text;
begin
    if caller_id is null then
        raise insufficient_privilege using message = 'Authentication required.';
    end if;

    select u.is_anonymous
    into is_guest
    from auth.users as u
    where u.id = caller_id;

    if not found then
        raise insufficient_privilege using message = 'Authentication required.';
    end if;

    daily_limit := public.get_ai_voice_daily_limit(is_guest);
    reset_at := to_char(
        ((current_day_utc + 1)::timestamp at time zone 'UTC') at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS"Z"'
    );

    select case
        when usage.usage_day = current_day_utc then usage.daily_count
        else 0
    end
    into daily_count
    from public.ai_user_usage as usage
    where usage.user_id = caller_id;

    daily_count := coalesce(daily_count, 0);

    return jsonb_build_object(
        'dailyCount', daily_count,
        'dailyLimit', daily_limit,
        'remaining', greatest(daily_limit - daily_count, 0),
        'resetAt', reset_at
    );
end;
$$;

revoke all on function public.get_ai_voice_quota()
    from public, anon, authenticated;
grant execute on function public.get_ai_voice_quota()
    to authenticated;

create or replace function public.reserve_ai_voice_request_internal(
    p_user_id uuid,
    p_client_request_id uuid,
    p_idempotent boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    current_day_utc date := (now() at time zone 'UTC')::date;
    current_minute timestamptz := date_trunc('minute', now() at time zone 'UTC') at time zone 'UTC';
    reset_at text;
    is_guest boolean;
    daily_limit integer;
    user_usage public.ai_user_usage%rowtype;
    existing_reservation public.ai_voice_reservations%rowtype;
    global_request_count integer;
    daily_count integer;
    minute_count integer;
    new_daily_count integer;
    new_minute_count integer;
    reservation_id uuid;
begin
    reset_at := to_char(
        ((current_day_utc + 1)::timestamp at time zone 'UTC') at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS"Z"'
    );

    if p_user_id is null or (p_idempotent and p_client_request_id is null) then
        return jsonb_build_object(
            'allowed', false,
            'reason', 'authentication_required',
            'reservationId', null,
            'dailyCount', 0,
            'dailyLimit', 0,
            'minuteCount', 0,
            'minuteLimit', 5,
            'globalCount', 0,
            'globalLimit', 480,
            'resetAt', reset_at
        );
    end if;

    select u.is_anonymous
    into is_guest
    from auth.users as u
    where u.id = p_user_id;

    if not found then
        return jsonb_build_object(
            'allowed', false,
            'reason', 'authentication_required',
            'reservationId', null,
            'dailyCount', 0,
            'dailyLimit', 0,
            'minuteCount', 0,
            'minuteLimit', 5,
            'globalCount', 0,
            'globalLimit', 480,
            'resetAt', reset_at
        );
    end if;

    daily_limit := public.get_ai_voice_daily_limit(is_guest);

    insert into public.ai_user_usage (
        user_id,
        usage_day,
        daily_count,
        minute_bucket,
        minute_count
    )
    values (p_user_id, current_day_utc, 0, current_minute, 0)
    on conflict (user_id) do nothing;

    insert into public.ai_global_usage (usage_day, request_count)
    values (current_day_utc, 0)
    on conflict (usage_day) do nothing;

    select *
    into user_usage
    from public.ai_user_usage
    where user_id = p_user_id
    for update;

    daily_count := case
        when user_usage.usage_day = current_day_utc then user_usage.daily_count
        else 0
    end;
    minute_count := case
        when user_usage.minute_bucket = current_minute then user_usage.minute_count
        else 0
    end;

    if p_idempotent then
        select *
        into existing_reservation
        from public.ai_voice_reservations
        where user_id = p_user_id
            and client_request_id = p_client_request_id
        for update;

        if found then
            select request_count
            into global_request_count
            from public.ai_global_usage
            where usage_day = current_day_utc
            for update;

            if existing_reservation.expires_at <= now() then
                return jsonb_build_object(
                    'allowed', false,
                    'reason', 'reservation_expired',
                    'reservationId', null,
                    'dailyCount', daily_count,
                    'dailyLimit', daily_limit,
                    'minuteCount', minute_count,
                    'minuteLimit', 5,
                    'globalCount', global_request_count,
                    'globalLimit', 480,
                    'resetAt', reset_at
                );
            end if;

            return jsonb_build_object(
                'allowed', true,
                'reason', null,
                'reservationId', existing_reservation.id,
                'dailyCount', daily_count,
                'dailyLimit', daily_limit,
                'minuteCount', minute_count,
                'minuteLimit', 5,
                'globalCount', global_request_count,
                'globalLimit', 480,
                'resetAt', reset_at
            );
        end if;
    end if;

    select request_count
    into global_request_count
    from public.ai_global_usage
    where usage_day = current_day_utc
    for update;

    if global_request_count >= 480 then
        return jsonb_build_object(
            'allowed', false,
            'reason', 'daily_global',
            'reservationId', null,
            'dailyCount', daily_count,
            'dailyLimit', daily_limit,
            'minuteCount', minute_count,
            'minuteLimit', 5,
            'globalCount', global_request_count,
            'globalLimit', 480,
            'resetAt', reset_at
        );
    end if;

    if daily_count >= daily_limit then
        return jsonb_build_object(
            'allowed', false,
            'reason', 'daily_user',
            'reservationId', null,
            'dailyCount', daily_count,
            'dailyLimit', daily_limit,
            'minuteCount', minute_count,
            'minuteLimit', 5,
            'globalCount', global_request_count,
            'globalLimit', 480,
            'resetAt', reset_at
        );
    end if;

    if minute_count >= 5 then
        return jsonb_build_object(
            'allowed', false,
            'reason', 'per_minute',
            'reservationId', null,
            'dailyCount', daily_count,
            'dailyLimit', daily_limit,
            'minuteCount', minute_count,
            'minuteLimit', 5,
            'globalCount', global_request_count,
            'globalLimit', 480,
            'resetAt', reset_at
        );
    end if;

    new_daily_count := daily_count + 1;
    new_minute_count := minute_count + 1;
    reservation_id := gen_random_uuid();

    update public.ai_user_usage
    set usage_day = current_day_utc,
        daily_count = new_daily_count,
        minute_bucket = current_minute,
        minute_count = new_minute_count
    where user_id = p_user_id;

    update public.ai_global_usage
    set request_count = global_request_count + 1
    where usage_day = current_day_utc;

    insert into public.ai_voice_reservations (
        id,
        user_id,
        expires_at,
        client_request_id
    )
    values (
        reservation_id,
        p_user_id,
        now() + interval '30 minutes',
        case when p_idempotent then p_client_request_id else null end
    );

    delete from public.ai_voice_reservations
    where expires_at < now() - interval '1 day'
        and client_request_id is null;

    return jsonb_build_object(
        'allowed', true,
        'reason', null,
        'reservationId', reservation_id,
        'dailyCount', new_daily_count,
        'dailyLimit', daily_limit,
        'minuteCount', new_minute_count,
        'minuteLimit', 5,
        'globalCount', global_request_count + 1,
        'globalLimit', 480,
        'resetAt', reset_at
    );
end;
$$;

revoke all on function public.reserve_ai_voice_request_internal(uuid, uuid, boolean)
    from public, anon, authenticated;

create or replace function public.reserve_ai_voice_request(
    p_user_id uuid,
    p_is_guest boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
    if p_is_guest is null then
        return public.reserve_ai_voice_request_internal(null, null, false);
    end if;
    return public.reserve_ai_voice_request_internal(p_user_id, null, false);
end;
$$;

revoke all on function public.reserve_ai_voice_request(uuid, boolean)
    from public, anon, authenticated;
grant execute on function public.reserve_ai_voice_request(uuid, boolean)
    to service_role;

create or replace function public.reserve_ai_voice_request(
    p_user_id uuid,
    p_client_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
    return public.reserve_ai_voice_request_internal(
        p_user_id,
        p_client_request_id,
        true
    );
end;
$$;

revoke all on function public.reserve_ai_voice_request(uuid, uuid)
    from public, anon, authenticated;
grant execute on function public.reserve_ai_voice_request(uuid, uuid)
    to service_role;
